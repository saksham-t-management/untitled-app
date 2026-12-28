// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareRows } from "@/lib/resources";
import { parseSyncSettings } from "@/lib/syncSettings";
import type { Office } from "@/lib/offices";
import { OdClient } from "@/server/od/client";
import {
  runFullSync,
  runIncrementalSync,
  type EngineCtx,
} from "@/server/sync/engine";
import { createQueue, PRIORITY } from "@/server/sync/queue";
import { drain, dueInfo, scheduleDue } from "@/server/sync/runner";
import { createSyncStore, type SyncStore } from "@/server/sync/store";
import { type Dataset, fakeOd, syntheticPractice } from "./fakeOd";
import { createTestDb, hasDb } from "./testDb";

const BASE = "https://od.test/api/v1";
const settings = {
  ...parseSyncSettings({
    SYNC_RETRY_DELAY_SECONDS: "0",
    SYNC_SAMPLE_PATIENTS: "2",
  }).settings,
  // Pacing has its own fake-clock tests.
  odIntervalSec: 0,
};
const noSleep = async () => {};

describe.skipIf(!hasDb)(
  "sync storage, engine and queue (isolated schema)",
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
      extra: Partial<Parameters<typeof fakeOd>[0]> = {},
      s = settings,
    ) => {
      const f = fakeOd({
        tenants: { [`ODFHIR dev-${office}/cust-${office}`]: data },
        ...extra,
      });
      const client = new OdClient({
        office,
        developerKey: `dev-${office}`,
        customerKey: `cust-${office}`,
        baseUrl: BASE,
        fetch: f.fetch,
        retryBaseMs: 1,
        retries: 1,
      });
      const ctx: EngineCtx = {
        office,
        client,
        store,
        settings: s,
        tz: "America/New_York",
        sleep: noSleep,
      };
      return { ctx, f };
    };

    const errText = async (p: Promise<unknown>) => {
      try {
        await p;
        return "resolved";
      } catch (e) {
        const err = e as Error & { cause?: Error };
        return `${err.message} ${err.cause?.message ?? ""}`;
      }
    };
    const recordsOf = (gen: number, resource: string) =>
      t.raw(
        `SELECT * FROM od_records WHERE generation_id = $1 AND resource = $2 ORDER BY record_key`,
        [gen, resource],
      );
    const liveOf = async (office: string) =>
      (
        await t.raw(`SELECT generation_id FROM od_live WHERE office = $1`, [
          office,
        ])
      )[0]?.generation_id ?? null;

    describe("database guards", () => {
      it("rejects writes to non-building generations and cross-office rows", async () => {
        const g = await store.begin("guard-a", "full", null);
        const rows = prepareRows("patients", [{ PatNum: 1 }]).rows;
        await expect(
          store.write(g.id, "guard-b", "patients", rows),
        ).rejects.toThrow();
        await store.write(g.id, "guard-a", "patients", rows);
        expect(
          await store.publish(g.id, {
            complete: true,
            counts: {},
            coverage: {},
            failures: [],
            findings: [],
          }),
        ).toBe("published");
        expect(
          await errText(store.write(g.id, "guard-a", "patients", rows)),
        ).toMatch(/is not building/);
        await expect(
          t.raw(
            `INSERT INTO od_live (office, generation_id) VALUES ('guard-b', $1)`,
            [g.id],
          ),
        ).rejects.toThrow();
        const g2 = await store.begin("guard-a", "full", null);
        await expect(
          t.raw(
            `INSERT INTO od_view_cache (office, view, format_version, generation_id, data) VALUES ('guard-a','v',1,$1,'{}')`,
            [g2.id],
          ),
        ).rejects.toThrow(/view cache must reference a published generation/);
        await store.fail(g2.id, "x", []);
      });

      it("publish/fail are conditional; older generations cannot replace newer ones", async () => {
        const meta = {
          complete: true,
          counts: {},
          coverage: {},
          failures: [],
          findings: [],
        };
        const older = await store.begin("pub", "full", null);
        const newer = await store.begin("pub", "full", null);
        expect(await store.publish(newer.id, meta)).toBe("published");
        expect(await store.publish(older.id, meta)).toBe("stale");
        expect(await liveOf("pub")).toBe(newer.id);
        expect(await errText(store.publish(newer.id, meta))).toMatch(
          /is published, not building/,
        );
        expect(await store.fail(newer.id, "late failure", [])).toBe(false);
        expect(await liveOf("pub")).toBe(newer.id);
      });

      it("concurrent publication leaves exactly one, newest, live generation", async () => {
        const meta = {
          complete: true,
          counts: {},
          coverage: {},
          failures: [],
          findings: [],
        };
        const gens = await Promise.all(
          [1, 2, 3].map(() => store.begin("conc", "full", null)),
        );
        const res = await Promise.all(
          gens.map((g) => store.publish(g.id, meta)),
        );
        const max = Math.max(...gens.map((g) => g.id));
        expect(await liveOf("conc")).toBe(max);
        expect(
          res.filter((r) => r === "published").length,
        ).toBeGreaterThanOrEqual(1);
        const published = await t.raw(
          `SELECT count(*)::int n FROM od_generations WHERE office='conc' AND status='published'`,
        );
        expect(published[0].n).toBe(1);
      });

      it("a database failure surfaces as an error, not an empty snapshot", async () => {
        expect(await store.live("never-synced")).toBeNull();
        const broken = createSyncStore(
          (await import("drizzle-orm/neon-http")).drizzle(
            (await import("@neondatabase/serverless")).neon(
              "postgresql://u:p@invalid.invalid/db",
            ),
          ) as never,
        );
        await expect(broken.live("x")).rejects.toThrow();
      });
    });

    describe("full synchronization", () => {
      let firstGen: number;
      it("pulls all resources, dedupes, normalizes dates, publishes atomically", async () => {
        const data = syntheticPractice();
        data.appointments.push({
          AptNum: 106,
          PatNum: 12,
          AptDateTime: "2026-12-20 09:00:00",
          AptStatus: "Scheduled",
        });
        data.procedurelogs.push({ ...data.procedurelogs[0] }); // duplicate row upstream
        const { ctx, f } = ctxFor("full-a", data);
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        firstGen = res.generationId as number;
        expect(await liveOf("full-a")).toBe(firstGen);
        const counts = await store.counts(firstGen);
        expect(counts).toMatchObject({
          patients: 12,
          procedurelogs: 4,
          claimprocs: 1,
          paysplits: 1,
          providers: 2,
          subscriptions: 1,
        });
        expect(counts.adjustments).toBe(1); // inactive patient 12 included by default
        const procs = await recordsOf(firstGen, "procedurelogs");
        expect(procs[0].record_date).toBe("2026-12-11");
        expect((procs[0].data as { ProcDate: string }).ProcDate).toBe(
          "2026-12-11T00:00:00",
        );
        const pulls = await t.raw(
          `SELECT resource, status, rows FROM od_pulls WHERE generation_id = $1`,
          [firstGen],
        );
        expect(pulls.find((p) => p.resource === "operatories")).toMatchObject({
          status: "ok",
          rows: 0,
        });
        // Reads only: GETs, and the guarded single-SELECT ShortQuery.
        expect(
          f.log.every(
            (l) =>
              l.method === "GET" ||
              (l.method === "PUT" && l.path === "/queries/ShortQuery"),
          ),
        ).toBe(true);
        expect(new Set(f.log.map((l) => l.auth))).toEqual(
          new Set(["ODFHIR dev-full-a/cust-full-a"]),
        );
      });

      it("a failed census rejects the pull and keeps the previous live snapshot", async () => {
        const { ctx } = ctxFor("full-a", syntheticPractice(), {
          fail: (q) =>
            q.path === "/patients"
              ? new Response("down", { status: 500 })
              : undefined,
        });
        const res = await runFullSync(ctx);
        expect(res.status).toBe("failed");
        expect(await liveOf("full-a")).toBe(firstGen);
        const g = await t.raw(
          `SELECT status, findings FROM od_generations WHERE id = $1`,
          [res.generationId],
        );
        expect(g[0].status).toBe("failed");
      });

      it("a failed optional resource is recorded as a failure, not an empty table", async () => {
        const { ctx } = ctxFor("opt", syntheticPractice(), {
          fail: (q) =>
            q.path === "/carriers"
              ? new Response("refused", { status: 403 })
              : undefined,
        });
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        expect(
          res.findings.find((x) => x.code === "resource_failed")?.resource,
        ).toBe("carriers");
        const g = await t.raw(
          `SELECT complete FROM od_generations WHERE id = $1`,
          [res.generationId],
        );
        expect(g[0].complete).toBe(false);
        const pull = await t.raw(
          `SELECT status FROM od_pulls WHERE generation_id=$1 AND resource='carriers'`,
          [res.generationId],
        );
        expect(pull[0].status).toBe("failed");
      });

      it("retries transient patient failures and uses single-row fallback", async () => {
        let first = true;
        const { ctx } = ctxFor("repair", syntheticPractice(), {
          fail: (q) => {
            if (
              q.path === "/procedurelogs" &&
              q.params.get("PatNum") === "1" &&
              first
            ) {
              first = false;
              return new Response("err", { status: 400 });
            }
            if (
              q.path === "/procedurelogs" &&
              q.params.get("PatNum") === "2" &&
              q.params.get("Limit") !== "1"
            )
              return new Response("bad row", { status: 400 });
            return undefined;
          },
        });
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        expect(
          res.findings.some((x) => x.code === "patient_history_dropped"),
        ).toBe(false);
        const procs = await recordsOf(
          res.generationId as number,
          "procedurelogs",
        );
        expect(procs.map((p) => Number(p.pat_num)).sort()).toEqual([
          1, 2, 3, 4,
        ]);
      });

      it("rejects when dropped lookups exceed both thresholds, preserving live", async () => {
        const prior = await liveOf("repair");
        const s = { ...settings, dropMin: 1, dropPct: 10 };
        const { ctx } = ctxFor(
          "repair",
          syntheticPractice(),
          {
            fail: (q) =>
              q.path === "/claimprocs" && q.params.has("PatNum")
                ? new Response("x", { status: 400 })
                : undefined,
          },
          s,
        );
        const res = await runFullSync(ctx);
        expect(res.status).toBe("rejected");
        expect(await liveOf("repair")).toBe(prior);
        const g = await t.raw(
          `SELECT status, findings FROM od_generations WHERE id = $1`,
          [res.generationId],
        );
        expect(g[0].status).toBe("failed");
        expect(
          (g[0].findings as Array<{ code: string }>).some(
            (x) => x.code === "patient_history_dropped",
          ),
        ).toBe(true);
      });

      it("accepts nonfatal gaps but persists findings (below thresholds)", async () => {
        const { ctx } = ctxFor("gaps", syntheticPractice(), {
          fail: (q) =>
            q.path === "/claimprocs" && q.params.get("PatNum") === "3"
              ? new Response("x", { status: 400 })
              : undefined,
        });
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        const g = await t.raw(
          `SELECT complete, findings FROM od_generations WHERE id = $1`,
          [res.generationId],
        );
        expect(g[0].complete).toBe(false);
        expect(
          (g[0].findings as Array<{ code: string }>).map((x) => x.code),
        ).toContain("patient_history_dropped");
      });
    });

    describe("incremental synchronization", () => {
      it("replaces affected patient histories, preserves others, publishes atomically", async () => {
        const data = syntheticPractice();
        const { ctx } = ctxFor("inc", data);
        const full = await runFullSync(ctx);
        expect(full.status).toBe("published");
        // Upstream changes: patient 1's procedure deleted (appointment edited), new proc for patient 3.
        data.procedurelogs = data.procedurelogs.filter((p) => p.PatNum !== 1);
        data.appointments[0] = {
          ...data.appointments[0],
          DateTStamp: "2099-01-01 00:00:00",
        };
        data.procedurelogs.push({
          ProcNum: 299,
          PatNum: 3,
          ProcDate: "2026-12-22",
          DateTStamp: "2099-01-01 00:00:00",
        });
        const { ctx: c2, f } = ctxFor("inc", data);
        const res = await runIncrementalSync(c2);
        expect(res.status).toBe("published");
        const gen = res.generationId as number;
        expect(await liveOf("inc")).toBe(gen);
        const procs = (await recordsOf(gen, "procedurelogs"))
          .map((p) => Number(p.record_key))
          .sort((a, b) => a - b);
        expect(procs).toEqual([202, 203, 204, 299]);
        // Unaffected data copied from parent, old live untouched.
        expect((await store.counts(gen)).patients).toBe(12);
        expect(
          (await recordsOf(full.generationId as number, "procedurelogs"))
            .length,
        ).toBe(4);
        const since = f.log
          .find((l) => l.path === "/appointments")
          ?.params.get("DateTStamp");
        expect(since).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        expect(
          f.log.find((l) => l.path === "/payments")?.params.get("DateEntry"),
        ).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(f.log.some((l) => l.path === "/patients")).toBe(false);
      });

      it("an unsupported change filter fails the incremental and requests a full rebuild", async () => {
        const prior = await liveOf("inc");
        const { ctx } = ctxFor("inc", syntheticPractice(), {
          unsupportedFilters: ["SecDateTEdit"],
        });
        const res = await runIncrementalSync(ctx);
        expect(res.status).toBe("failed");
        expect(res.needsFull).toBe(true);
        expect(await liveOf("inc")).toBe(prior);
      });

      it("without a live snapshot incremental requires a full rebuild", async () => {
        const { ctx } = ctxFor("nolive", syntheticPractice());
        expect(await runIncrementalSync(ctx)).toMatchObject({
          status: "failed",
          needsFull: true,
        });
      });
    });

    describe("stage 2 review regressions", () => {
      const codes = (fs: Array<{ code: string }>) => fs.map((x) => x.code);
      const genRow = async (id: number | null) =>
        (
          await t.raw(
            `SELECT complete, findings FROM od_generations WHERE id = $1`,
            [id],
          )
        )[0] as {
          complete: boolean;
          findings: Array<{
            code: string;
            resource?: string;
            targets?: number[];
            inheritedFrom?: number;
          }>;
        };

      it("full rebuild scans adjustments for the whole census, not just the recent roster", async () => {
        const data = syntheticPractice();
        // Patient 12: inactive, no appointments/payments/claims. Patient 9: active, outside roster.
        data.adjustments.push({
          AdjNum: 701,
          PatNum: 9,
          AdjDate: "2025-03-01",
          AdjAmt: -25,
        });
        const { ctx, f } = ctxFor("adj-census", data);
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        const gen = res.generationId as number;
        const adj = await recordsOf(gen, "adjustments");
        expect(adj.map((a) => Number(a.pat_num)).sort((a, b) => a - b)).toEqual(
          [9, 12],
        );
        const adjPats = new Set(
          f.log
            .filter((l) => l.path === "/adjustments")
            .map((l) => l.params.get("PatNum")),
        );
        expect(adjPats.size).toBe(12);
        // Roster histories stay separate: no procedure lookup for non-roster patients.
        expect(
          f.log.some(
            (l) =>
              l.path === "/procedurelogs" && l.params.get("PatNum") === "9",
          ),
        ).toBe(false);
        const pull = await t.raw(
          `SELECT status FROM od_pulls WHERE generation_id=$1 AND resource='adjustments'`,
          [gen],
        );
        expect(pull[0].status).toBe("ok");
      });

      it("excluding inactive patients leaves the adjustment scan marked partial and the snapshot incomplete", async () => {
        const s = { ...settings, adjIncludeInactive: false };
        const { ctx } = ctxFor("adj-skip", syntheticPractice(), {}, s);
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        const gen = res.generationId as number;
        expect(await recordsOf(gen, "adjustments")).toHaveLength(0);
        const pull = await t.raw(
          `SELECT status FROM od_pulls WHERE generation_id=$1 AND resource='adjustments'`,
          [gen],
        );
        expect(pull[0].status).toBe("partial");
        const g = await genRow(gen);
        expect(g.complete).toBe(false);
        expect(codes(g.findings)).toContain("inactive_adjustments_skipped");
        // The notice survives an incremental with no related changes.
        const { ctx: c2 } = ctxFor("adj-skip", syntheticPractice(), {}, s);
        const inc = await runIncrementalSync(c2);
        expect(inc.status).toBe("published");
        const g2 = await genRow(inc.generationId);
        expect(g2.complete).toBe(false);
        const carried = g2.findings.find(
          (x) => x.code === "inactive_adjustments_skipped",
        );
        expect(carried?.inheritedFrom).toBe(gen);
        expect(codes(g2.findings)).toContain("document_sample");
      });

      it("a failed reference resource stays incomplete after an unrelated incremental, and clears once repaired", async () => {
        const data = syntheticPractice();
        const carriersDown = {
          fail: (q: { path: string }) =>
            q.path === "/carriers"
              ? new Response("refused", { status: 403 })
              : undefined,
        };
        const { ctx } = ctxFor("ref-fail", data, carriersDown);
        const full = await runFullSync(ctx);
        expect(full.status).toBe("published");
        data.procedurelogs.push({
          ProcNum: 298,
          PatNum: 3,
          ProcDate: "2026-12-22",
          DateTStamp: "2099-01-01 00:00:00",
        });
        const { ctx: c2 } = ctxFor("ref-fail", data, carriersDown);
        const inc = await runIncrementalSync(c2);
        expect(inc.status).toBe("published");
        const g = await genRow(inc.generationId);
        expect(g.complete).toBe(false);
        const f = g.findings.find((x) => x.code === "resource_failed");
        expect(f?.resource).toBe("carriers");
        expect(f?.inheritedFrom).toBe(full.generationId);
        const fail = await t.raw(
          `SELECT failures FROM od_generations WHERE id=$1`,
          [inc.generationId],
        );
        expect(
          (fail[0].failures as Array<{ resource: string }>).map(
            (x) => x.resource,
          ),
        ).toContain("carriers");

        data.carriers = [{ CarrierNum: 1, CarrierName: "Synthetic Carrier" }];
        const { ctx: c3 } = ctxFor("ref-fail", data);
        const fixed = await runIncrementalSync(c3);
        expect(fixed.status).toBe("published");
        const g3 = await genRow(fixed.generationId);
        expect(codes(g3.findings)).not.toContain("resource_failed");
        expect(g3.complete).toBe(true);
        expect(
          await recordsOf(fixed.generationId as number, "carriers"),
        ).toHaveLength(1);
      });

      it("previously dropped patients are retried without new changes; findings clear only on success", async () => {
        const failing = {
          fail: (q: { path: string; params: URLSearchParams }) =>
            (q.path === "/claimprocs" && q.params.get("PatNum") === "3") ||
            (q.path === "/adjustments" && q.params.get("PatNum") === "10")
              ? new Response("x", { status: 400 })
              : undefined,
        };
        const data = syntheticPractice();
        data.adjustments.push({
          AdjNum: 702,
          PatNum: 10,
          AdjDate: "2026-01-02",
          AdjAmt: -5,
        });
        const { ctx } = ctxFor("retry", data, failing);
        const full = await runFullSync(ctx);
        expect(full.status).toBe("published");
        const g1 = await genRow(full.generationId);
        expect(
          g1.findings.find((x) => x.code === "patient_history_dropped")
            ?.targets,
        ).toEqual([3]);
        expect(
          g1.findings.find((x) => x.code === "adjustment_scan_dropped")
            ?.targets,
        ).toEqual([10]);

        // Still failing, no upstream changes: retried, finding retained.
        const { ctx: c2, f: f2 } = ctxFor("retry", data, failing);
        const inc = await runIncrementalSync(c2);
        expect(inc.status).toBe("published");
        expect(
          f2.log.some(
            (l) => l.path === "/claimprocs" && l.params.get("PatNum") === "3",
          ),
        ).toBe(true);
        const g2 = await genRow(inc.generationId);
        expect(g2.complete).toBe(false);
        const kept = g2.findings.find(
          (x) => x.code === "patient_history_dropped",
        );
        expect(kept?.targets).toEqual([3]);
        expect(kept?.inheritedFrom).toBe(full.generationId);
        expect(codes(g2.findings)).toContain("adjustment_scan_dropped");

        // Upstream recovers, still no changes: repaired and cleared.
        const { ctx: c3, f: f3 } = ctxFor("retry", data);
        const inc2 = await runIncrementalSync(c3);
        expect(inc2.status).toBe("published");
        expect(
          f3.log.some(
            (l) => l.path === "/adjustments" && l.params.get("PatNum") === "10",
          ),
        ).toBe(true);
        const g3 = await genRow(inc2.generationId);
        expect(codes(g3.findings)).not.toContain("patient_history_dropped");
        expect(codes(g3.findings)).not.toContain("adjustment_scan_dropped");
        expect(g3.complete).toBe(true);
        const adj = await recordsOf(inc2.generationId as number, "adjustments");
        expect(adj.map((a) => Number(a.pat_num))).toContain(10);
      });

      it("an interrupted census body fails the pull and keeps the previous live snapshot", async () => {
        const { ctx } = ctxFor("body", syntheticPractice());
        const first = await runFullSync(ctx);
        expect(first.status).toBe("published");
        const { ctx: c2 } = ctxFor("body", syntheticPractice(), {
          fail: (q) =>
            q.path === "/patients"
              ? new Response(
                  new ReadableStream({
                    start(c) {
                      c.enqueue(new TextEncoder().encode('[{"PatNum":'));
                      c.error(new Error("connection reset"));
                    },
                  }),
                  { status: 200 },
                )
              : undefined,
        });
        const res = await runFullSync(c2);
        expect(res.status).toBe("failed");
        expect(res.error).toMatch(/network error reading body/);
        expect(await liveOf("body")).toBe(first.generationId);
      });
    });

    describe("durable queue", () => {
      it("dedupes, prioritizes office refresh, runs one job at a time, recovers abandoned jobs", async () => {
        const q = createQueue(t.db);
        const a1 = await q.enqueue(
          "q-a",
          "auto",
          PRIORITY.scheduled,
          3,
          "schedule",
        );
        const a2 = await q.enqueue(
          "q-a",
          "full",
          PRIORITY.scheduled,
          3,
          "schedule",
        );
        expect(a2.id).toBe(a1.id);
        expect(a2.inserted).toBe(false);
        await q.enqueue("q-b", "auto", PRIORITY.overview, 3, "refresh");
        await q.enqueue("q-c", "auto", PRIORITY.office, 3, "refresh");
        const pos = await q.active();
        expect(
          pos.sort((x, y) => x.position - y.position).map((j) => j.office),
        ).toEqual(["q-c", "q-b", "q-a"]);
        expect(pos.find((j) => j.office === "q-a")?.payload.mode).toBe("full");

        const j1 = await q.claim("w1", 60);
        expect(j1?.office).toBe("q-c");
        expect(await q.claim("w2", 60)).toBeNull(); // one at a time
        expect(await q.heartbeat(j1!.id, "w2", 60)).toBe(false);
        expect(await q.heartbeat(j1!.id, "w1", 60)).toBe(true);
        // Simulate a dead worker: lease expires, another worker reclaims.
        await t.raw(
          `UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1`,
          [j1!.id],
        );
        const again = await q.claim("w2", 60);
        expect(again?.id).toBe(j1!.id);
        expect(again?.attempts).toBe(1); // an interruption is not a failed attempt
        await q.complete(again!.id, "w1", {}); // stale worker cannot complete
        expect(
          (await t.raw(`SELECT status FROM jobs WHERE id=$1`, [j1!.id]))[0]
            .status,
        ).toBe("running");
        await q.complete(again!.id, "w2", { ok: true });
        // A job interrupted again and again is marked failed.
        const interrupted = (n: number) =>
          t.raw(
            `UPDATE jobs SET lease_until = now() - interval '1 second', attempts = max_attempts,
              payload = jsonb_set(payload, '{interruptions}', to_jsonb($2::int)) WHERE id = $1`,
            [j2?.id, n],
          );
        const j2 = await q.claim("w1", 60);
        await interrupted(49);
        expect(await q.recover()).toBe(0);
        await interrupted(50);
        expect(await q.recover()).toBe(1);
        await t.raw(`DELETE FROM jobs`);
      });

      it("drains offices in order; one office failure does not stop the queue; pending offices are skipped", async () => {
        const q = createQueue(t.db);
        const ok = syntheticPractice();
        const f = fakeOd({ tenants: { "ODFHIR dev-ok/cust-ok": ok } });
        const offices: Office[] = [
          {
            slug: "bad",
            prefix: "BAD",
            name: "Bad",
            status: "configured",
            credentials: { developerKey: "wrong", customerKey: "keys" },
          },
          {
            slug: "ok",
            prefix: "OK",
            name: "Ok",
            status: "configured",
            credentials: { developerKey: "dev-ok", customerKey: "cust-ok" },
          },
          {
            slug: "waiting",
            prefix: "WAITING",
            name: "Waiting",
            status: "pending",
          },
        ];
        const deps = {
          store,
          queue: q,
          offices,
          settings: { ...settings, odRetries: 0 },
          tz: "America/New_York",
          fetch: f.fetch,
          sleep: noSleep,
          workerId: "w-test",
        };
        const queued = await scheduleDue(deps);
        expect(queued).toEqual(["bad", "ok"]);
        const results = await drain(deps);
        expect(results.map((r) => [r.office, r.status])).toEqual([
          ["bad", "failed"],
          ["ok", "published"],
        ]);
        expect(f.log.some((l) => l.auth.includes("waiting"))).toBe(false);
        const st = await t.raw(
          `SELECT office, last_success_at IS NOT NULL ok, verified_at IS NOT NULL v, last_error FROM od_sync_state WHERE office IN ('bad','ok') ORDER BY office`,
        );
        expect(st[0]).toMatchObject({ office: "bad", ok: false, v: false });
        expect(st[1]).toMatchObject({ office: "ok", ok: true, v: true });
        // Scheduling: nothing due right after success; failure gated one interval.
        const states = await t.raw(
          `SELECT * FROM od_sync_state WHERE office='ok'`,
        );
        expect(dueInfo(states[0] as never, settings, new Date()).due).toBe(
          false,
        );
        expect(
          dueInfo(
            states[0] as never,
            settings,
            new Date(Date.now() + 61 * 60000),
          ),
        ).toMatchObject({ due: true, mode: "incremental" });
        expect(
          dueInfo(
            states[0] as never,
            settings,
            new Date(Date.now() + 25 * 3600000),
          ).mode,
        ).toBe("full");
      });
    });
  },
);
