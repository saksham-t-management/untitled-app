// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Office } from "@/lib/offices";
import { parseSyncSettings } from "@/lib/syncSettings";
import { OdClient } from "@/server/od/client";
import {
  type EngineCtx,
  odFilterValue,
  runFullSync,
  runIncrementalSync,
} from "@/server/sync/engine";
import { createQueue, PRIORITY } from "@/server/sync/queue";
import { drain } from "@/server/sync/runner";
import { isPreviousError } from "@/server/sync/status";
import { createSyncStore, type SyncStore } from "@/server/sync/store";
import {
  type Dataset,
  type FakeOptions,
  fakeOd,
  syntheticPractice,
} from "./fakeOd";
import { createTestDb, hasDb } from "./testDb";

const BASE = "https://od.test/api/v1";
const TZ = "America/New_York";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const REJECTED =
  'HTTP 400 GET /payments: "DateEntry format must be yyyy-MM-dd."';
const settings = {
  ...parseSyncSettings({
    SYNC_RETRY_DELAY_SECONDS: "0",
    SYNC_SAMPLE_PATIENTS: "0",
    OD_BASE_URL: BASE,
  }).settings,
  // Pacing has its own fake-clock tests.
  odIntervalSec: 0,
};

const clientFor = (office: string, fetch: ReturnType<typeof fakeOd>["fetch"]) =>
  new OdClient({
    office,
    developerKey: `dev-${office}`,
    customerKey: `cust-${office}`,
    baseUrl: BASE,
    fetch,
    retryBaseMs: 1,
    retries: 0,
  });
const authOf = (office: string) => `ODFHIR dev-${office}/cust-${office}`;
const rejectPayments: FakeOptions["fail"] = (q) =>
  q.path === "/payments"
    ? Response.json("DateEntry format must be yyyy-MM-dd.", { status: 400 })
    : undefined;

/** Enough payments for several pages, all on one entry date. */
const withPayments = (n: number, day: string): Dataset => {
  const data = syntheticPractice();
  data.payments = Array.from({ length: n }, (_, i) => ({
    PayNum: 5000 + i,
    PatNum: (i % 12) + 1,
    PayDate: day,
    PayAmt: 10,
    DateEntry: day,
  }));
  return data;
};

describe("payments filter format", () => {
  it("the simulated service rejects a timestamp with the live error and accepts a date", async () => {
    const f = fakeOd({ tenants: { [authOf("a")]: syntheticPractice() } });
    const c = clientFor("a", f.fetch);
    await expect(
      c.list("/payments", { DateEntry: "2026-10-28 08:16:25" }),
    ).rejects.toThrow(REJECTED);
    await expect(
      c.list("/payments", { DateEntry: "2026-10-28T00:00:00Z" }),
    ).rejects.toThrow(REJECTED);
    expect(await c.list("/payments", { DateEntry: "2026-10-28" })).toHaveLength(
      1,
    );
  });

  it("uses the practice's calendar date around UTC and New York midnight", () => {
    const v = (iso: string, filter = "DateEntry") =>
      odFilterValue(filter, new Date(iso), TZ);
    expect(v("2026-12-27T00:30:00Z")).toBe("2026-12-26");
    expect(v("2026-12-27T04:59:59Z")).toBe("2026-12-26");
    expect(v("2026-12-27T05:00:00Z")).toBe("2026-12-27");
    expect(v("2026-07-01T03:59:59Z")).toBe("2026-06-30");
    expect(v("2026-07-01T04:00:00Z")).toBe("2026-07-01");
    expect(v("2026-12-27T04:59:59Z", "DateTStamp")).toBe("2026-12-26 23:59:59");
    expect(v("2026-12-27T05:00:00Z", "SecDateTEdit")).toBe(
      "2026-12-27 00:00:00",
    );
  });

  it("labels an error as previous only when a newer attempt exists", () => {
    const early = "2026-12-27T12:00:00.000Z";
    const late = "2026-12-27T13:00:00.000Z";
    expect(isPreviousError(late, early, false)).toBe(false);
    expect(isPreviousError(late, early, true)).toBe(true);
    expect(isPreviousError(early, late, false)).toBe(true);
    expect(isPreviousError(null, late, true)).toBe(false);
  });
});

describe.skipIf(!hasDb)(
  "payments pull and recovery (isolated schema)",
  { timeout: 240_000 },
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

    const ctxFor = (
      office: string,
      data: Dataset,
      extra: Partial<FakeOptions> & { now?: () => Date } = {},
    ) => {
      const { now, ...opts } = extra;
      const f = fakeOd({ tenants: { [authOf(office)]: data }, ...opts });
      const logs: string[] = [];
      const ctx: EngineCtx = {
        office,
        client: clientFor(office, f.fetch),
        store,
        settings,
        tz: TZ,
        now,
        sleep: async () => {},
        log: (m) => logs.push(m),
      };
      return { ctx, f, logs };
    };
    const sent = (f: ReturnType<typeof fakeOd>, path: string, param: string) =>
      f.log.filter((l) => l.path === path).map((l) => l.params.get(param));
    const liveOf = async (office: string) =>
      (await store.live(office))?.id ?? null;

    it("full and incremental pulls send the practice date on every page, without duplicates", async () => {
      const data = withPayments(230, "2026-12-26");
      const { ctx, f, logs } = ctxFor("pages", data, {
        now: () => new Date("2026-12-27T03:30:00Z"),
      });
      const full = await runFullSync(ctx);
      expect(full.status).toBe("published");
      // 60 days before 26 Dec 22:30 New York time.
      // Then the roster-only sweep, 180 days back.
      expect(sent(f, "/payments", "DateEntry")).toEqual([
        ...Array(3).fill("2026-10-27"),
        ...Array(3).fill("2026-06-29"),
      ]);
      expect(sent(f, "/claims", "SecDateTEdit")[0]).toMatch(DATE_TIME);
      expect((await store.counts(full.generationId as number)).payments).toBe(
        230,
      );
      expect(logs.join("\n")).toContain("GET /payments DateEntry=2026-10-27");
      expect(logs.join("\n")).not.toMatch(/ODFHIR|dev-|cust-|PatNum/);

      // Pull began 00:30 New York; the 60-minute overlap reaches the day before.
      await t.raw(`UPDATE od_generations SET started_at = $2 WHERE id = $1`, [
        full.generationId,
        "2026-12-27T05:30:00Z",
      ]);
      data.payments.push({
        PayNum: 9000,
        PatNum: 1,
        PayDate: "2026-12-26",
        PayAmt: 5,
        DateEntry: "2026-12-26",
      });
      const { ctx: c2, f: f2 } = ctxFor("pages", data);
      const inc = await runIncrementalSync(c2);
      expect(inc.status).toBe("published");
      expect(sent(f2, "/payments", "DateEntry")).toEqual(
        Array(3).fill("2026-12-26"),
      );
      for (const [path, param] of [
        ["/appointments", "DateTStamp"],
        ["/procedurelogs", "DateTStamp"],
        ["/claims", "SecDateTEdit"],
      ])
        expect(sent(f2, path, param)[0]).toBe("2026-12-26 23:30:00");
      expect((await store.counts(inc.generationId as number)).payments).toBe(
        231,
      );

      // The same boundary day fetched again adds nothing.
      await t.raw(`UPDATE od_generations SET started_at = $2 WHERE id = $1`, [
        inc.generationId,
        "2026-12-27T05:30:00Z",
      ]);
      const again = await runIncrementalSync(ctxFor("pages", data).ctx);
      expect(again.status).toBe("published");
      expect((await store.counts(again.generationId as number)).payments).toBe(
        231,
      );
    });

    it("a genuine payments failure fails the pull and leaves the previous snapshot live", async () => {
      const data = syntheticPractice();
      const first = await runFullSync(ctxFor("keep", data).ctx);
      expect(first.status).toBe("published");
      for (const run of [runFullSync, runIncrementalSync]) {
        const { ctx } = ctxFor("keep", data, { fail: rejectPayments });
        const res = await run(ctx);
        expect(res.status).toBe("failed");
        expect(res.error).toContain(REJECTED);
        expect(await liveOf("keep")).toBe(first.generationId);
      }
    });

    it("an exhausted first pull is followed by a new queued attempt that publishes; offices stay isolated", async () => {
      const q = createQueue(t.db);
      const office = (slug: string): Office => ({
        slug,
        prefix: slug.toUpperCase(),
        name: slug,
        status: "configured",
        credentials: {
          developerKey: `dev-${slug}`,
          customerKey: `cust-${slug}`,
        },
      });
      let broken = true;
      const f = fakeOd({
        tenants: {
          [authOf("first")]: syntheticPractice(),
          [authOf("other")]: syntheticPractice(1000),
        },
        fail: (r) =>
          broken && r.auth === authOf("first")
            ? rejectPayments?.(r)
            : undefined,
      });
      const deps = {
        store,
        queue: q,
        offices: [office("first"), office("other")],
        settings: { ...settings, odRetries: 0 },
        tz: TZ,
        fetch: f.fetch,
        sleep: async () => {},
        workerId: "w-test",
      };
      const failedJob = await q.enqueue("first", "full", 0, 1, "schedule");
      await q.enqueue("other", "full", PRIORITY.overview, 1, "schedule");
      expect(await drain(deps)).toEqual([
        { office: "first", status: "failed" },
        { office: "other", status: "published" },
      ]);
      expect(await liveOf("first")).toBeNull();
      const otherLive = await liveOf("other");

      broken = false;
      const retry = await q.enqueue("first", "auto", 0, 3, "refresh");
      const dup = await q.enqueue("first", "auto", 0, 3, "refresh");
      expect(retry.id).not.toBe(failedJob.id);
      expect(dup.id).toBe(retry.id);
      expect(await drain(deps)).toEqual([
        { office: "first", status: "published" },
      ]);
      expect(await liveOf("first")).not.toBeNull();
      expect(await liveOf("other")).toBe(otherLive);
      const jobs = await t.raw(
        `SELECT status, error FROM jobs WHERE office = 'first' ORDER BY id`,
      );
      expect(jobs.map((j) => j.status)).toEqual(["failed", "done"]);
      expect(jobs[0].error).toContain(REJECTED);
      const state = await t.raw(
        `SELECT last_error FROM od_sync_state WHERE office = 'first'`,
      );
      expect(state[0].last_error).toBeNull();
      for (const v of sent(f, "/payments", "DateEntry"))
        expect(v).toMatch(DATE);
    });
  },
);
