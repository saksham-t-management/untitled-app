// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSyncSettings } from "@/lib/syncSettings";
import { OdClient } from "@/server/od/client";
import {
  type EngineCtx,
  runFullSync,
  runIncrementalSync,
} from "@/server/sync/engine";
import { createSyncStore, type SyncStore } from "@/server/sync/store";
import {
  type Dataset,
  type FakeOptions,
  fakeOd,
  syntheticPractice,
} from "./fakeOd";
import { createTestDb, hasDb } from "./testDb";

const settings = {
  ...parseSyncSettings({
    SYNC_RETRY_DELAY_SECONDS: "0",
    SYNC_SAMPLE_PATIENTS: "2",
  }).settings,
  odIntervalSec: 0,
};
const NOW = new Date("2026-12-16T17:00:00Z");

/** Enough patients for several census pages, with a payment only the wider sweep finds. */
const practice = (): Dataset => {
  const d = syntheticPractice();
  for (let i = 13; i <= 230; i++)
    d.patients.push({
      PatNum: i,
      LName: `Synthetic${i}`,
      FName: "Test",
      PatStatus: "Patient",
    });
  d.adjustments.push({
    AdjNum: 750,
    PatNum: 220,
    AdjDate: "2026-11-01",
    AdjAmt: -5,
  });
  d.payments.push({
    PayNum: 900,
    PatNum: 9,
    PayDate: "2026-09-07",
    PayAmt: 75,
    DateEntry: "2026-09-07",
  });
  d.procedurelogs.push({
    ProcNum: 902,
    PatNum: 9,
    ProcDate: "2026-09-01",
    ProcFee: 75,
    DateTStamp: "2026-09-01 10:00:00",
  });
  return d;
};

describe.skipIf(!hasDb)(
  "continuing an interrupted full pull (isolated schema)",
  { timeout: 600_000 },
  () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let store: SyncStore;
    beforeAll(async () => {
      t = await createTestDb();
      store = createSyncStore(t.db);
    }, 120_000);
    afterAll(async () => {
      await t?.drop();
    });

    /** `stopAt`: the worker stops when it is about to send this request. */
    const rig = (
      office: string,
      data: Dataset,
      stopAt = Number.POSITIVE_INFINITY,
      extra: Partial<FakeOptions> = {},
      s: Partial<typeof settings> = {},
    ) => {
      const ctrl = new AbortController();
      const f = fakeOd({
        tenants: { [`ODFHIR dev-${office}/cust-${office}`]: data },
        ...extra,
      });
      const ctx: EngineCtx = {
        office,
        client: new OdClient({
          office,
          developerKey: `dev-${office}`,
          customerKey: `cust-${office}`,
          baseUrl: "https://od.test/api/v1",
          fetch: async (url, init) => {
            if (f.log.length >= stopAt) {
              ctrl.abort();
              throw new Error("worker stopped");
            }
            return f.fetch(url, init);
          },
          retryBaseMs: 1,
          retries: 0,
          signal: ctrl.signal,
        }),
        store,
        settings: { ...settings, ...s },
        tz: "America/New_York",
        now: () => NOW,
        sleep: async () => {},
        signal: ctrl.signal,
      };
      return { ctx, f };
    };
    const snapshot = async (gen: number | null) => ({
      records: await t.raw(
        `SELECT resource, record_key, pat_num, record_date, ref_key, data FROM od_records
         WHERE generation_id = $1 ORDER BY resource, record_key`,
        [gen],
      ),
      meta: (
        await t.raw(
          `SELECT status, complete, counts, coverage, failures, findings FROM od_generations WHERE id = $1`,
          [gen],
        )
      )[0],
    });

    it("stopped at any stage, it ends with exactly the uninterrupted result", async () => {
      const whole = rig("whole", practice());
      const ref = await runFullSync(whole.ctx);
      expect(ref.status).toBe("published");
      const expected = await snapshot(ref.generationId);
      const total = whole.f.log.length;
      const at = (path: string, nth = 0) =>
        whole.f.log.filter((l) => l.path === path)[nth].n;
      const points = [
        at("/patients", 1),
        at("/claims"),
        at("/claimprocs", 2),
        at("/adjustments", 100),
        at("/paysplits"),
        at("/carriers"),
        at("/documents", 1),
      ];
      for (const [i, stop] of points.entries()) {
        const office = `cut${i}`;
        const first = rig(office, practice(), stop);
        const a = await runFullSync(first.ctx);
        expect(a.status, office).toBe("failed");
        expect(await store.live(office)).toBeNull();
        // Killed outright, the pull is still marked as building.
        if (i % 2)
          await t.raw(
            `UPDATE od_generations SET status = 'building' WHERE id = $1`,
            [a.generationId],
          );
        const second = rig(office, practice());
        const b = await runFullSync(second.ctx);
        expect(b.status, office).toBe("published");
        expect(b.generationId).toBe(a.generationId);
        expect(await snapshot(b.generationId), office).toEqual(expected);
        // At most the unfinished step and the patients in flight are read again.
        expect(
          first.f.log.length + second.f.log.length - total,
          office,
        ).toBeLessThanOrEqual(10);
        expect(
          await t.raw(`SELECT 1 FROM od_progress WHERE generation_id = $1`, [
            b.generationId,
          ]),
        ).toEqual([]);
      }
    });

    it("the next quick update covers everything changed since the original start", async () => {
      const cut = await runFullSync(rig("since", practice(), 60).ctx);
      await t.raw(
        `UPDATE od_generations SET started_at = now() - interval '20 hours' WHERE id = $1`,
        [cut.generationId],
      );
      expect((await runFullSync(rig("since", practice()).ctx)).status).toBe(
        "published",
      );
      const next = rig("since", practice());
      expect((await runIncrementalSync(next.ctx)).status).toBe("published");
      const [{ v }] = await t.raw(
        `SELECT to_char((started_at - interval '1 hour') AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') v
         FROM od_generations WHERE id = $1`,
        [cut.generationId],
      );
      expect(
        next.f.log
          .find((l) => l.path === "/appointments")
          ?.params.get("DateTStamp"),
      ).toBe(v);
    });

    it("starts fresh when the partial pull is too old, older than the live snapshot, or was rejected", async () => {
      const old = await runFullSync(rig("old", practice(), 60).ctx);
      await t.raw(
        `UPDATE od_generations SET started_at = now() - interval '49 hours' WHERE id = $1`,
        [old.generationId],
      );
      const fresh = await runFullSync(rig("old", practice()).ctx);
      expect(fresh.status).toBe("published");
      expect(fresh.generationId).not.toBe(old.generationId);

      const behind = await runFullSync(rig("behind", practice(), 60).ctx);
      const newer = await store.begin("behind", "full", null);
      await store.publish(newer.id, {
        complete: true,
        counts: {},
        coverage: {},
        failures: [],
        findings: [],
      });
      expect(await store.resumeFull("behind", 48)).toBeNull();
      expect(behind.generationId).toBeLessThan(newer.id);

      const rejected = await runFullSync(
        rig(
          "rej",
          practice(),
          undefined,
          {
            fail: (q) =>
              q.path === "/claimprocs"
                ? new Response("x", { status: 400 })
                : undefined,
          },
          { dropMin: 1, dropPct: 1 },
        ).ctx,
      );
      expect(rejected.status).toBe("rejected");
      expect(await store.resumeFull("rej", 48)).toBeNull();
    });

    it("patients already accepted as deleted do not reject quick updates; newly missing ones do", async () => {
      const data = practice();
      const claim = (n: number, edited: string) => ({
        ClaimNum: 4000 + n,
        PatNum: 9000 + n,
        DateService: "2026-12-12",
        SecDateTEdit: edited,
      });
      for (let n = 0; n < 3; n++)
        data.claims.push(claim(n, "2026-12-12 10:00:00"));
      const deleted: Partial<FakeOptions> = {
        fail: (q) =>
          /^\/patients\/9/.test(q.path)
            ? Response.json("Patient has been deleted.", { status: 400 })
            : undefined,
      };
      const s = { dropMin: 1, dropPct: 2 };
      const go = () => rig("deleted", data, undefined, deleted, s).ctx;
      expect((await runFullSync(go())).status).toBe("published");
      const quick = await runIncrementalSync(go());
      expect(quick.status).toBe("published");
      expect(quick.findings).toContainEqual(
        expect.objectContaining({ code: "patient_lookup_failed", count: 3 }),
      );
      for (let n = 3; n < 6; n++)
        data.claims.push(claim(n, "2099-01-01 00:00:00"));
      expect((await runIncrementalSync(go())).status).toBe("rejected");
    });

    it("a worker that lost its job cannot fail the pull its successor continues", async () => {
      const g = await store.begin("owner", "full", null);
      const [job] = await t.raw(
        `INSERT INTO jobs (kind, office, dedupe_key, status, payload, worker_id, lease_until)
         VALUES ('pull', 'owner', 'sync:owner', 'running', '{}', 'new', now() + interval '1 minute') RETURNING id`,
      );
      const as = (workerId: string) =>
        store.fail(g.id, "x", [], { jobId: Number(job.id), workerId });
      expect(await as("old")).toBe(false);
      expect(await as("new")).toBe(true);
    });
  },
);
