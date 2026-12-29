// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Office } from "@/lib/offices";
import { parseSyncSettings } from "@/lib/syncSettings";
import type { FetchLike } from "@/server/od/client";
import { dbPaceStore, paceKey } from "@/server/od/pacing";
import { createQueue, type Queue } from "@/server/sync/queue";
import { drain } from "@/server/sync/runner";
import { createSyncStore, type SyncStore } from "@/server/sync/store";
import { fakeOd, syntheticPractice } from "./fakeOd";
import { createTestDb, hasDb } from "./testDb";

const settings = {
  ...parseSyncSettings({
    SYNC_OFFICE_CONCURRENCY: "2",
    SYNC_RETRY_DELAY_SECONDS: "0",
    SYNC_SAMPLE_PATIENTS: "0",
  }).settings,
  odRetries: 0,
  odIntervalSec: 0,
};
const authOf = (s: string) => `ODFHIR dev-${s}/cust-${s}`;
const office = (slug: string): Office => ({
  slug,
  prefix: slug.toUpperCase(),
  name: slug,
  status: "configured",
  credentials: { developerKey: `dev-${slug}`, customerKey: `cust-${slug}` },
});

describe.skipIf(!hasDb)(
  "parallel office syncs (isolated schema)",
  { timeout: 240_000 },
  () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let store: SyncStore;
    let q: Queue;
    beforeAll(async () => {
      t = await createTestDb();
      store = createSyncStore(t.db);
      q = createQueue(t.db);
    }, 120_000);
    beforeEach(async () => {
      await t.raw(`DELETE FROM jobs`);
    });
    afterAll(async () => {
      await t?.drop();
    });

    const enqueue = async (...slugs: string[]) => {
      for (const [i, s] of slugs.entries())
        await q.enqueue(s, "full", i, 3, "t");
    };

    /** Offices in `hold` stop at their first request until released. */
    const rig = (slugs: string[], hold: string[], down: string[] = []) => {
      const f = fakeOd({
        tenants: Object.fromEntries(
          slugs
            .filter((s) => !down.includes(s))
            .map((s, i) => [authOf(s), syntheticPractice(i * 1000)]),
        ),
      });
      const seen: string[] = [];
      const wakers = new Map<string, () => void>();
      const arrivals = new Map<string, () => void>();
      const gates = new Map(
        hold.map((s) => [s, new Promise<void>((r) => wakers.set(s, r))]),
      );
      const arrived = new Map(
        slugs.map((s) => [s, new Promise<void>((r) => arrivals.set(s, r))]),
      );
      const fetch: FetchLike = async (url, init) => {
        const auth = (init.headers as Record<string, string>).Authorization;
        const s = slugs.find((x) => authOf(x) === auth) as string;
        if (!seen.includes(s)) {
          seen.push(s);
          arrivals.get(s)?.();
        }
        await gates.get(s);
        return f.fetch(url, init);
      };
      return {
        seen,
        started: (s: string) => arrived.get(s),
        release: (s: string) => wakers.get(s)?.(),
        deps: {
          store,
          queue: q,
          offices: slugs.map(office),
          settings,
          tz: "America/New_York",
          fetch,
          sleep: async () => {},
          workerId: "w-test",
        },
      };
    };

    it("two offices overlap, a third waits, and a slow office blocks nobody else", async () => {
      const r = rig(["a", "b", "c"], ["a", "b"]);
      await enqueue("a", "b", "c");
      const done = drain(r.deps);
      await Promise.all([r.started("a"), r.started("b")]);
      // Another worker finds the limit reached.
      expect(await drain({ ...r.deps, workerId: "w-2" })).toEqual([]);
      expect(r.seen).toEqual(expect.arrayContaining(["a", "b"]));
      expect(r.seen).not.toContain("c");
      r.release("b");
      await r.started("c"); // while "a" is still held
      r.release("a");
      expect(
        (await done).sort((x, y) =>
          String(x.office).localeCompare(String(y.office)),
        ),
      ).toEqual([
        { office: "a", status: "published" },
        { office: "b", status: "published" },
        { office: "c", status: "published" },
      ]);
    });

    it("a failing office frees its place while a slow one is still running", async () => {
      const r = rig(["slow", "bad", "next"], ["slow"], ["bad"]);
      await enqueue("slow", "bad", "next");
      const done = drain(r.deps);
      await r.started("next");
      r.release("slow");
      expect((await done).map((x) => [x.office, x.status]).sort()).toEqual([
        ["bad", "failed"],
        ["next", "published"],
        ["slow", "published"],
      ]);
    });

    it("concurrent claimers never exceed the limit or share an office", async () => {
      await enqueue("o1", "o2", "o3", "o4", "o5");
      const got = (
        await Promise.all(
          Array.from({ length: 12 }, (_, i) => q.claim(`w${i}`, 60, 2)),
        )
      ).filter((j) => j !== null);
      expect(got.map((j) => j.office).sort()).toEqual(["o1", "o2"]);
      expect(
        await t.raw(
          `SELECT count(*)::int n FROM jobs WHERE status = 'running'`,
        ),
      ).toEqual([{ n: 2 }]);
      // Asking again for a running office does not start it twice.
      await enqueue("o1");
      expect(await q.claim("w", 60, 2)).toBeNull();
      expect((await q.claim("w", 60, 3))?.office).toBe("o3");
    });

    it("updates have their own places; one that needs a full pull goes back to the queue", async () => {
      const r = rig(["u1", "f1", "f2", "f3"], ["f1", "f2", "f3"]);
      await enqueue("u1");
      expect(await drain(r.deps)).toEqual([
        { office: "u1", status: "published" },
      ]);
      await enqueue("f1", "f2", "f3");
      const fulls = drain(r.deps);
      await Promise.all([r.started("f1"), r.started("f2")]);
      const update = async (now?: () => Date) => {
        await q.enqueue("u1", "auto", 100, 3, "schedule");
        return drain({ ...r.deps, workerId: "w-2", now });
      };
      // Every full place is taken and a full pull with a higher priority waits.
      expect(await update()).toEqual([{ office: "u1", status: "published" }]);
      expect(r.seen).not.toContain("f3");
      await t.raw(
        `UPDATE od_sync_state SET last_full_at = '2026-01-01' WHERE office = 'u1'`,
      );
      const saturday = () => new Date("2027-01-02T12:00:00Z");
      expect(await update(saturday)).toEqual([
        { office: "u1", status: "requeued" },
      ]);
      expect(
        await t.raw(
          `SELECT status, attempts, payload->>'mode' AS mode FROM jobs WHERE office = 'u1' AND status = 'queued'`,
        ),
      ).toEqual([{ status: "queued", attempts: 0, mode: "full" }]);
      for (const s of ["f1", "f2", "f3"]) r.release(s);
      expect((await fulls).map((x) => [x.office, x.status]).sort()).toEqual([
        ["f1", "published"],
        ["f2", "published"],
        ["f3", "published"],
        ["u1", "published"],
      ]);
    });

    it("failure, cancellation and lease expiry free capacity; a lost lease cannot be revived", async () => {
      await enqueue("p1", "p2", "p3", "p4");
      const a = await q.claim("wa", 60, 2);
      const b = await q.claim("wb", 60, 2);
      expect(await q.claim("wx", 60, 2)).toBeNull();
      await q.fail(a?.id as number, "wa", "boom", false, 0);
      expect((await q.claim("wc", 60, 2))?.office).toBe("p3");
      // Cancelled from outside: the worker's next heartbeat tells it.
      await t.raw(`UPDATE jobs SET status = 'failed' WHERE id = $1`, [b?.id]);
      expect(await q.heartbeat(b?.id as number, "wb", 60)).toBe(false);
      const d = await q.claim("wd", 60, 2);
      expect(d?.office).toBe("p4");
      await t.raw(
        `UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1`,
        [d?.id],
      );
      expect(await q.heartbeat(d?.id as number, "wd", 60)).toBe(false);
      expect((await q.claim("we", 60, 2))?.id).toBe(d?.id);
    });

    it("a worker that lost its lease neither publishes nor touches the office's state", async () => {
      const r = rig(["lost"], ["lost"]);
      await enqueue("lost");
      const done = drain(r.deps);
      await r.started("lost");
      await t.raw(`UPDATE jobs SET worker_id = 'new-owner'`);
      r.release("lost");
      expect(await done).toEqual([{ office: "lost", status: "lost" }]);
      expect(await store.live("lost")).toBeNull();
      expect(
        await t.raw(
          `SELECT last_error, last_success_at FROM od_sync_state WHERE office = 'lost'`,
        ),
      ).toEqual([{ last_error: null, last_success_at: null }]);
      expect(await t.raw(`SELECT status, worker_id FROM jobs`)).toEqual([
        { status: "running", worker_id: "new-owner" },
      ]);
    });

    it("processes sharing a customer key take separate slots; a cooldown moves them all", async () => {
      const [p1, p2] = [dbPaceStore(t.db), dbPaceStore(t.db)];
      const k = paceKey("shared-key");
      const waits = (
        await Promise.all(
          [p1, p2, p1, p2].map((p) => p.reserve(k, 60_000, 900_000)),
        )
      ).sort((x, y) => Number(x) - Number(y));
      expect(waits[0]).toBe(0);
      waits.slice(1).forEach((w, i) => {
        expect(w).toBeGreaterThan((i + 1) * 60_000 - 15_000);
        expect(w).toBeLessThanOrEqual((i + 1) * 60_000);
      });
      expect(await p2.reserve(paceKey("other-key"), 60_000, 900_000)).toBe(0);
      await p1.cooldown(k, 600_000);
      await p1.cooldown(k, 1000); // never shortens
      expect(await p2.cooldownLeft(k)).toBeGreaterThan(550_000);
      expect(await p2.reserve(k, 60_000, 900_000)).toBeGreaterThan(550_000);
      expect(await p2.reserve(k, 60_000, 1000)).toBeNull();
      const rows = await t.raw(`SELECT * FROM od_request_pace`);
      expect(JSON.stringify(rows)).not.toMatch(/shared-key|other-key/);
    });
  },
);
