// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseReportSettings } from "@/lib/reportSettings";
import type { RangeRequest } from "@/lib/reports/ranges";
import { parseSyncSettings } from "@/lib/syncSettings";
import { type FetchLike, OdClient, OdError } from "@/server/od/client";
import { validateShortQuery } from "@/server/od/readonly";
import { fetchAging, readAr, refreshAr, sumAging } from "@/server/reports/ar";
import {
  dueMonths,
  LEDGER_SQL,
  ledgerCoverage,
  querySplitting,
  refreshLedger,
  retainedMonths,
  shortQueryAll,
  storeLedgerMonth,
  TruncatedError,
} from "@/server/reports/ledger";
import {
  officeReport,
  overviewOffice,
  sumOverview,
} from "@/server/reports/serve";
import { createTaskQueue } from "@/server/reports/tasks";
import { drainTasks, scheduleReportTasks } from "@/server/reports/worker";
import { createQueue, PRIORITY } from "@/server/sync/queue";
import { serveView, viewUpkeep } from "@/server/reports/views";
import { runFullSync, runIncrementalSync } from "@/server/sync/engine";
import { createSyncStore, type SyncStore } from "@/server/sync/store";
import { fakeOd, syntheticPractice } from "@/server/sync/__tests__/fakeOd";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";

const BASE = "https://od.test/api/v1";
const sync = {
  ...parseSyncSettings({
    SYNC_RETRY_DELAY_SECONDS: "0",
    SYNC_SAMPLE_PATIENTS: "2",
  }).settings,
  // Pacing has its own fake-clock tests.
  odIntervalSec: 0,
};
const rs = parseReportSettings({}).settings;
const TODAY = "2026-12-23";
const all: RangeRequest = {
  kind: "preset",
  preset: "all",
  range: { from: null, to: null },
};
const dec: RangeRequest = {
  kind: "custom",
  range: { from: "2026-12-01", to: "2026-12-31" },
};

const client = (fetch: FetchLike, office = "x") =>
  new OdClient({
    office,
    developerKey: "d",
    customerKey: "c",
    baseUrl: BASE,
    fetch,
    retryBaseMs: 1,
    retries: 0,
  });

/** Synthetic ShortQuery service: rows per table, optional 504 for long ranges. */
function fakeShortQuery(opts: {
  tables: Record<string, Array<Record<string, unknown>>>;
  gatewayTimeoutOverDays?: number;
  refuse?: boolean;
}) {
  const log: Array<{ sql: string; offset: number }> = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const body = JSON.parse(String(init.body ?? "{}")) as {
      SqlCommand: string;
    };
    const offset = Number(u.searchParams.get("Offset") ?? 0);
    log.push({ sql: body.SqlCommand, offset });
    if (opts.refuse) return new Response("forbidden", { status: 403 });
    const m = /BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/.exec(
      body.SqlCommand,
    );
    const [a, b] = m ? [m[1], m[2]] : ["0000-01-01", "9999-12-31"];
    const days = (Date.parse(b) - Date.parse(a)) / 86400000 + 1;
    if (opts.gatewayTimeoutOverDays && days > opts.gatewayTimeoutOverDays)
      return new Response("gateway timeout", { status: 504 });
    const table = /FROM (\w+)/.exec(body.SqlCommand)?.[1] ?? "";
    const rows = (opts.tables[table] ?? []).filter(
      (r) => String(r.d) >= a && String(r.d) <= b,
    );
    return Response.json(rows.slice(offset, offset + 100));
  };
  return { fetch, log };
}

describe("ledger queries (synthetic ShortQuery)", () => {
  it("SQL is read-only valid and uses quantity units, statuses and signs", () => {
    for (const f of Object.values(LEDGER_SQL))
      expect(validateShortQuery(f("2026-12-01", "2026-12-31")).ok).toBe(true);
    expect(LEDGER_SQL.production("2026-12-01", "2026-12-31")).toMatch(
      /ProcFee \* \(UnitQty \+ BaseUnits\)/,
    );
    expect(LEDGER_SQL.production("2026-12-01", "2026-12-31")).toMatch(
      /ProcStatus = 2/,
    );
    expect(LEDGER_SQL.claimprocs("2026-12-01", "2026-12-31")).toMatch(
      /Status IN \(1, 4\).*-SUM\(WriteOff\)|-SUM\(WriteOff\).*Status IN \(1, 4\)/,
    );
    expect(LEDGER_SQL.checks("2026-12-01", "2026-12-31")).toMatch(
      /SUM\(CheckAmt\) AS v FROM claimpayment/,
    );
    expect(() => LEDGER_SQL.production("2026-12-01' OR '1", "x")).toThrow();
  });

  it("pages ShortQuery in 100-row steps and detects truncation", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({
      d: "2026-12-01",
      p: i,
      v: 1,
    }));
    const f = fakeShortQuery({ tables: { procedurelog: rows } });
    const got = await shortQueryAll(
      client(f.fetch),
      LEDGER_SQL.production("2026-12-01", "2026-12-31"),
      10,
    );
    expect(got).toHaveLength(250);
    expect(f.log.map((l) => l.offset)).toEqual([0, 100, 200]);
    await expect(
      shortQueryAll(
        client(f.fetch),
        LEDGER_SQL.production("2026-12-01", "2026-12-31"),
        2,
      ),
    ).rejects.toBeInstanceOf(TruncatedError);
  });

  it("accepts offices that return 1,000 rows per page, and AR pages of 100", async () => {
    const rows = Array.from({ length: 1150 }, (_, i) => ({ p: i }));
    const seen: number[] = [];
    const paged =
      (size: number): FetchLike =>
      async (url) => {
        const off = Number(new URL(url).searchParams.get("Offset"));
        seen.push(off);
        return Response.json(
          rows.slice(off, off + size).map((r) => ({ PatNum: r.p })),
        );
      };
    expect(
      await shortQueryAll(client(paged(1000)), "SELECT p FROM t", 5),
    ).toHaveLength(1150);
    expect(seen).toEqual([0, 1000]);
    const aging = await fetchAging(client(paged(100)), "2026-12-28");
    expect(new Set(aging.map((r) => r.PatNum)).size).toBe(1150);
  });

  it("splits gateway timeouts down to single days; refusals are not split", async () => {
    const tables = {
      procedurelog: [
        { d: "2026-12-01", p: 1, v: 5 },
        { d: "2026-12-31", p: 1, v: 7 },
      ],
    };
    const f = fakeShortQuery({ tables, gatewayTimeoutOverDays: 1 });
    const stats = { splits: 0 };
    const got = await querySplitting(
      client(f.fetch),
      LEDGER_SQL.production,
      "2026-12-01",
      "2026-12-31",
      5,
      stats,
    );
    expect(got.map((r) => r.v).sort()).toEqual([5, 7]);
    expect(stats.splits).toBe(30);
    const always = fakeShortQuery({ tables, gatewayTimeoutOverDays: 0.5 });
    await expect(
      querySplitting(
        client(always.fetch),
        LEDGER_SQL.production,
        "2026-12-01",
        "2026-12-04",
        5,
      ),
    ).rejects.toMatchObject({ status: 504 });
    const refused = fakeShortQuery({ tables, refuse: true });
    await expect(
      querySplitting(
        client(refused.fetch),
        LEDGER_SQL.production,
        "2026-12-01",
        "2026-12-31",
        5,
      ),
    ).rejects.toMatchObject({ kind: "refused" });
    expect(refused.log).toHaveLength(1);
  });

  it("refresh cadence and retention window", () => {
    expect(retainedMonths("2026-12-23", 1)[0]).toBe("2025-01");
    expect(retainedMonths("2026-12-23", 1).at(-1)).toBe("2026-12");
    const now = new Date("2026-12-23T12:00:00Z");
    const ago = (min: number) =>
      new Date(now.getTime() - min * 60000).toISOString();
    const months = retainedMonths(TODAY, 1).map((m) => ({
      month: m,
      status: "ok",
      fetched_at: ago(m === "2026-12" ? 16 : m === "2026-11" ? 100 : 60 * 23),
      attempted_at: ago(1),
      error: null,
    }));
    expect(dueMonths(months, TODAY, now, rs)).toEqual(["2026-12"]);
  });
});

describe("AR aging pagination (synthetic)", () => {
  const agingFetch = (n: number, failAt?: number) => {
    const calls: number[] = [];
    const fetch: FetchLike = async (url) => {
      const u = new URL(url);
      const off = Number(u.searchParams.get("Offset"));
      calls.push(off);
      expect(u.searchParams.get("Limit")).toBe("1000");
      expect(u.searchParams.get("DateAsOf")).toBe(TODAY);
      if (failAt !== undefined && off === failAt)
        return new Response("boom", { status: 500 });
      const rows = Array.from(
        { length: Math.max(0, Math.min(1000, n - off)) },
        (_, i) => ({
          PatNum: off + i,
          Bal_0_30: 1,
          Bal_31_60: 2,
          Bal_61_90: 3,
          BalOver90: 4,
          InsWoEst: 0.5,
          InsPayEst: 0.25,
          BalTotal: 10,
          PatientPortion: 999,
        }),
      );
      return Response.json(rows);
    };
    return { fetch, calls };
  };
  it("fetches every 1000-row page and sums buckets (patient portion from buckets)", async () => {
    const f = agingFetch(2500);
    const rows = await fetchAging(client(f.fetch), TODAY);
    expect(rows).toHaveLength(2500);
    expect(f.calls).toEqual([0, 1000, 2000]);
    const t = sumAging(rows);
    expect(t.patientPortion).toBe(25000);
    expect(t.balTotal).toBe(25000);
    expect(t.insPayEst).toBe(625);
  });
  it("a failed page invalidates the attempted refresh", async () => {
    await expect(
      fetchAging(client(agingFetch(2500, 1000).fetch), TODAY),
    ).rejects.toBeInstanceOf(OdError);
  });
});

describe.skipIf(!hasDb)(
  "reports on stored snapshots (isolated schema)",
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

    const syncOffice = async (office: string, data = syntheticPractice()) => {
      const f = fakeOd({
        tenants: { [`ODFHIR dev-${office}/cust-${office}`]: data },
      });
      const c = new OdClient({
        office,
        developerKey: `dev-${office}`,
        customerKey: `cust-${office}`,
        baseUrl: BASE,
        fetch: f.fetch,
        retryBaseMs: 1,
        retries: 1,
      });
      const ctx = {
        office,
        client: c,
        store,
        settings: sync,
        tz: "America/New_York",
        sleep: async () => {},
      };
      return { ctx, f };
    };

    it("office and provider isolation: same ProvNum/abbreviation never merge", async () => {
      const a = syntheticPractice();
      const b = syntheticPractice();
      for (const p of a.procedurelogs)
        Object.assign(p, {
          ProcStatus: "C",
          ProvNum: 1,
          ProcDate: "2026-12-11",
        });
      for (const p of b.procedurelogs)
        Object.assign(p, {
          ProcStatus: "C",
          ProvNum: 1,
          ProcDate: "2026-12-11",
          ProcFee: 1,
        });
      const ra = await runFullSync((await syncOffice("iso-a", a)).ctx);
      const rb = await runFullSync((await syncOffice("iso-b", b)).ctx);
      expect([ra.status, rb.status]).toEqual(["published", "published"]);
      const repA = await officeReport(t.db, {
        office: "iso-a",
        req: dec,
        today: TODAY,
        extended: true,
        settings: { ...rs, ledgerEnabled: false },
      });
      const repB = await officeReport(t.db, {
        office: "iso-b",
        req: dec,
        today: TODAY,
        extended: true,
        settings: { ...rs, ledgerEnabled: false },
      });
      const prod = (r: typeof repA) =>
        r?.providerReport?.rows
          .filter((x) => x.provNum !== 0)
          .map((x) => [x.label, x.production]);
      expect(prod(repA)).toEqual([["DOC1", 1000]]);
      expect(prod(repB)).toEqual([["DOC1", 4]]);
      // The unassigned payment split stays on each office's own "No Provider" row.
      expect(repA?.providerReport?.rows[0]).toMatchObject({
        provNum: 0,
        ptIncome: 50,
      });
      const ov = await Promise.all(
        ["iso-a", "iso-b"].map((o) => overviewOffice(t.db, o, dec, TODAY)),
      );
      const sum = sumOverview(ov);
      expect(sum.completedProduction).toBe(1004);
      expect(sum.acceptancePct).toBe(100);
      expect(ov.map((o) => o.completedProduction)).toEqual([1000, 4]);
    });

    it("page reads make no Open Dental requests; feature flag filters sections", async () => {
      const { ctx, f } = await syncOffice("reads");
      await runFullSync(ctx);
      const before = f.log.length;
      const tasks = createTaskQueue(t.db);
      const off = await officeReport(t.db, {
        office: "reads",
        req: all,
        today: TODAY,
        extended: false,
        settings: rs,
        tasks,
      });
      await officeReport(t.db, {
        office: "reads",
        req: dec,
        today: TODAY,
        extended: true,
        settings: rs,
        tasks,
      });
      await overviewOffice(t.db, "reads", all, TODAY, tasks);
      expect(f.log.length).toBe(before);
      expect(off).not.toHaveProperty("patients");
      expect(off).not.toHaveProperty("admin");
      expect(off).toHaveProperty("financial");
      expect(off?.meta.source).toBe("stored snapshot");
      expect(off?.providerReport?.source).toBe("raw");
      expect(off?.providerReport?.warnings.join(" ")).toMatch(
        /Ledger not used/,
      );
      expect(off?.meta.notices[0]).toMatch(/not proof of complete history/);
    });

    it("missing (failed) resources are reported, not shown as zero", async () => {
      const { ctx } = await syncOffice("failres");
      const failing = fakeOd({
        tenants: { "ODFHIR dev-failres/cust-failres": syntheticPractice() },
        fail: (q) =>
          q.path === "/carriers"
            ? new Response("no", { status: 403 })
            : undefined,
      });
      ctx.client = new OdClient({
        office: "failres",
        developerKey: "dev-failres",
        customerKey: "cust-failres",
        baseUrl: BASE,
        fetch: failing.fetch,
        retryBaseMs: 1,
        retries: 0,
      });
      expect((await runFullSync(ctx)).status).toBe("published");
      const r = await officeReport(t.db, {
        office: "failres",
        req: all,
        today: TODAY,
        extended: true,
        settings: rs,
      });
      expect(r?.meta.failedResources).toContain("carriers");
      expect(r?.insurance?.carriers).toBeNull();
      expect(r?.insurance?.plans).toBe(0); // retrieved and genuinely empty
    });

    it("views: stale view keeps its own generation label; upkeep rebuilds; retention keeps referenced generations", async () => {
      const data = syntheticPractice();
      const { ctx } = await syncOffice("views", data);
      const g1 = (await runFullSync(ctx)).generationId as number;
      const v1 = await serveView(t.db, {
        office: "views",
        req: all,
        today: TODAY,
      });
      expect(v1).toMatchObject({ generationId: g1, state: "fresh" });
      data.procedurelogs.push({
        ProcNum: 299,
        PatNum: 3,
        ProcDate: "2026-12-22",
        ProcStatus: "C",
        ProcFee: 50,
        DateTStamp: "2099-01-01 00:00:00",
      });
      const g2 = (
        await runIncrementalSync((await syncOffice("views", data)).ctx)
      ).generationId as number;
      expect(g2).toBeGreaterThan(g1);
      const tasks = createTaskQueue(t.db);
      const v2 = await serveView(t.db, {
        office: "views",
        req: all,
        today: TODAY,
        tasks,
      });
      expect(v2).toMatchObject({ generationId: g1, state: "building" });
      expect(v2?.live.id).toBe(g2);
      expect((await tasks.active("views")).map((x) => x.kind)).toContain(
        "views",
      );
      // Retention must not delete g1 while a view still references it.
      await store.retention("views", 0);
      expect(
        (await t.raw(`SELECT id FROM od_generations WHERE id = $1`, [g1]))
          .length,
      ).toBe(1);
      const up = await viewUpkeep(t.db, "views", TODAY);
      expect(up.failed).toEqual([]);
      expect(up.built.length).toBeGreaterThanOrEqual(8);
      const v3 = await serveView(t.db, {
        office: "views",
        req: all,
        today: TODAY,
      });
      expect(v3).toMatchObject({ generationId: g2, state: "fresh" });
      // Practice-day rollover makes presets stale again.
      const v4 = await serveView(t.db, {
        office: "views",
        req: all,
        today: "2026-12-24",
      });
      expect(v4?.state).toBe("stale");
      // An older generation can never overwrite a newer view.
      await expect(
        t.raw(
          `UPDATE od_view_cache SET generation_id = $1 WHERE office = 'views' AND view = 'all'`,
          [g1],
        ),
      ).rejects.toThrow(/older generation/);
      await store.retention("views", 0);
      expect(
        (await t.raw(`SELECT id FROM od_generations WHERE id = $1`, [g1]))
          .length,
      ).toBe(0);
    });

    it("custom ranges: computed on first request, tracked, refreshed while used, purged after 3 unused days", async () => {
      const data = syntheticPractice();
      const { ctx } = await syncOffice("custom", data);
      await runFullSync(ctx);
      const r1: RangeRequest = {
        kind: "custom",
        range: { from: "2026-12-10", to: "2026-12-12" },
      };
      const r2: RangeRequest = {
        kind: "custom",
        range: { from: "2026-12-13", to: "2026-12-14" },
      };
      expect(
        (await serveView(t.db, { office: "custom", req: r1, today: TODAY }))
          ?.state,
      ).toBe("fresh");
      await serveView(t.db, { office: "custom", req: r2, today: TODAY });
      expect(
        (
          await t.raw(
            `SELECT count(*)::int n FROM od_view_cache WHERE office='custom' AND view='custom'`,
          )
        )[0].n,
      ).toBe(2);
      await runIncrementalSync((await syncOffice("custom", data)).ctx);
      await t.raw(
        `UPDATE od_view_cache SET last_used_at = now() - interval '4 days' WHERE office='custom' AND range_from = '2026-12-13'`,
      );
      const up = await viewUpkeep(t.db, "custom", TODAY);
      expect(up.built).toContain("custom:2026-12-10:2026-12-12");
      expect(up.built).not.toContain("custom:2026-12-13:2026-12-14");
      expect(up.purged).toBe(1);
    });

    it("ledger: provider report uses the ledger only when it fully covers the range", async () => {
      const { ctx } = await syncOffice("ledger");
      await runFullSync(ctx);
      const day = (d: string, prov: number, production: number) => ({
        day: d,
        prov,
        production,
        adjustments: -100,
        writeoff: -50,
        ptIncome: 200,
        unearned: 25,
        insIncome: 150,
      });
      await storeLedgerMonth(t.db, "ledger", "2026-12", {
        days: [day("2026-12-05", 1, 1000)],
        checks: [{ day: "2026-12-09", amount: 500 }],
      });
      const covered = await officeReport(t.db, {
        office: "ledger",
        req: dec,
        today: TODAY,
        extended: true,
        settings: rs,
      });
      const pr = covered?.providerReport;
      expect(pr?.source).toBe("ledger");
      expect(pr?.totals).toMatchObject({
        production: 1000,
        totProd: 850,
        totalIncome: 375,
      });
      expect(pr?.practiceCollections).toBe(725);
      expect(pr?.daily?.length).toBe(1);
      expect(pr?.rows[0].daysWorked).toBe(1);
      const cov = await ledgerCoverage(
        t.db,
        "ledger",
        { from: "2026-11-01", to: "2026-12-31" },
        TODAY,
        rs,
      );
      expect(cov).toMatchObject({ covered: false });
      const wider = await officeReport(t.db, {
        office: "ledger",
        req: {
          kind: "custom",
          range: { from: "2026-11-01", to: "2026-12-31" },
        },
        today: TODAY,
        extended: true,
        settings: rs,
      });
      expect(wider?.providerReport?.source).toBe("raw");
      expect(wider?.providerReport?.warnings[0]).toMatch(
        /not completed 2026-11/,
      );
    });

    it("ledger refresh: failed month keeps previous rows; refusal stops the run", async () => {
      const tables = {
        procedurelog: [{ d: "2026-12-02", p: 2, v: 300 }],
        adjustment: [{ d: "2026-12-02", p: 2, v: -30 }],
        claimproc: [{ d: "2026-12-03", p: 2, wo: -10, ins: 40 }],
        paysplit: [
          { d: "2026-12-04", p: 2, u: 0, v: 20 },
          { d: "2026-12-04", p: 2, u: 1, v: 5 },
        ],
        claimpayment: [{ d: "2026-12-05", v: 70 }],
      };
      const ok = fakeShortQuery({ tables });
      const s = { ...rs, ledgerRetainYears: 0 };
      const res = await refreshLedger(
        t.db,
        client(ok.fetch, "lr"),
        "lr",
        TODAY,
        new Date(),
        s,
        { force: true },
      );
      expect(res.failed).toEqual([]);
      const cov = await ledgerCoverage(
        t.db,
        "lr",
        { from: "2026-12-01", to: "2026-12-31" },
        TODAY,
        s,
      );
      expect(cov.covered).toBe(true);
      const daily = await t.raw(
        `SELECT * FROM od_ledger_daily WHERE office='lr' ORDER BY day`,
      );
      expect(
        daily.map((d) => [
          d.day,
          d.production,
          d.writeoff,
          d.pt_income,
          d.unearned,
        ]),
      ).toEqual([
        ["2026-12-02", 300, 0, 0, 0],
        ["2026-12-03", 0, -10, 0, 0],
        ["2026-12-04", 0, 0, 20, 5],
      ]);
      const refused = fakeShortQuery({ tables, refuse: true });
      const r2 = await refreshLedger(
        t.db,
        client(refused.fetch, "lr"),
        "lr",
        TODAY,
        new Date(),
        s,
        { force: true },
      );
      expect(r2.failed).toHaveLength(1);
      expect(refused.log).toHaveLength(1);
      expect(
        (
          await t.raw(
            `SELECT count(*)::int n FROM od_ledger_daily WHERE office='lr'`,
          )
        )[0].n,
      ).toBe(3);
      const cov2 = await ledgerCoverage(
        t.db,
        "lr",
        { from: "2026-12-01", to: "2026-12-31" },
        TODAY,
        s,
      );
      expect(cov2).toMatchObject({ covered: true });
      expect((cov2 as { warnings: string[] }).warnings[0]).toMatch(/failed/);
    });

    it("AR: stores totals and monthly trend; failure and empty-after-nonempty keep the last good report", async () => {
      const rows = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          PatNum: i,
          Bal_0_30: 10,
          Bal_31_60: 0,
          Bal_61_90: 0,
          BalOver90: 5,
          InsWoEst: 0,
          InsPayEst: 2,
          BalTotal: 15,
        }));
      let mode: "ok" | "fail" | "empty" = "ok";
      const fetch: FetchLike = async (url) => {
        const off = Number(new URL(url).searchParams.get("Offset"));
        if (mode === "fail" && off === 1000)
          return new Response("x", { status: 500 });
        if (mode === "empty") return Response.json([]);
        return Response.json(rows(1200).slice(off, off + 1000));
      };
      const now = new Date("2026-12-23T12:00:00Z");
      expect(
        (
          await refreshAr(t.db, client(fetch, "ar"), "ar", TODAY, now, {
            refreshHours: 20,
          })
        ).status,
      ).toBe("refreshed");
      let s = await readAr(t.db, "ar");
      expect(s.patientCount).toBe(1200);
      expect(s.totals?.patientPortion).toBe(18000);
      expect(s.trend).toHaveLength(1);
      expect(
        (
          await refreshAr(t.db, client(fetch, "ar"), "ar", TODAY, now, {
            refreshHours: 20,
          })
        ).status,
      ).toBe("fresh");
      mode = "fail";
      expect(
        (
          await refreshAr(t.db, client(fetch, "ar"), "ar", TODAY, now, {
            refreshHours: 20,
            force: true,
          })
        ).status,
      ).toBe("failed");
      mode = "empty";
      const e = await refreshAr(t.db, client(fetch, "ar"), "ar", TODAY, now, {
        refreshHours: 20,
        force: true,
      });
      expect(e.error).toMatch(/no rows/);
      s = await readAr(t.db, "ar");
      expect(s.patientCount).toBe(1200);
      expect(s.lastError).toMatch(/no rows/);
      mode = "ok";
      await refreshAr(
        t.db,
        client(fetch, "ar"),
        "ar",
        "2027-01-02",
        new Date("2027-01-02T12:00:00Z"),
        { refreshHours: 20, force: true },
      );
      expect((await readAr(t.db, "ar")).trend.map((x) => x.month)).toEqual([
        "2026-12",
        "2027-01",
      ]);
    });

    describe("stage 3 review regressions", () => {
      const goodTables = () => ({
        procedurelog: [{ d: "2026-12-02", p: 2, v: 300 }],
        adjustment: [{ d: "2026-12-02", p: 2, v: null }],
        claimproc: [{ d: "2026-12-03", p: 2, wo: -10, ins: "40.50" }],
        paysplit: [{ d: "2026-12-04", p: 2, u: 0, v: 20 }],
        claimpayment: [{ d: "2026-12-05", v: 70 }],
      });
      const s0 = { ...rs, ledgerRetainYears: 0 };

      it("malformed ledger rows are rejected and the last good month is preserved", async () => {
        const ok = fakeShortQuery({ tables: goodTables() });
        const first = await refreshLedger(
          t.db,
          client(ok.fetch, "lv"),
          "lv",
          TODAY,
          new Date(),
          s0,
          { force: true },
        );
        expect(first.failed).toEqual([]);
        const snapshot = async () =>
          t.raw(
            `SELECT day, prov_num, production, adjustments, ins_income FROM od_ledger_daily WHERE office='lv' ORDER BY day, prov_num`,
          );
        const good = await snapshot();
        // Documented nullable SUM → 0; numeric strings accepted.
        expect(good.find((r) => r.day === "2026-12-02")).toMatchObject({
          production: 300,
          adjustments: 0,
        });
        expect(good.find((r) => r.day === "2026-12-03")?.ins_income).toBe(40.5);
        const cases: Array<
          [string, (t: ReturnType<typeof goodTables>) => void, RegExp]
        > = [
          [
            "missing alias",
            (x) => {
              delete (x.procedurelog[0] as Record<string, unknown>).v;
            },
            /missing field "v"/,
          ],
          [
            "invalid date",
            (x) => {
              x.procedurelog[0].d = "2026-12-0x";
            },
            /invalid date/,
          ],
          [
            "unparseable amount",
            (x) => {
              x.claimproc[0].ins = "12abc";
            },
            /invalid amount/,
          ],
          [
            "nonfinite amount",
            (x) => {
              x.procedurelog[0].v = "Infinity" as unknown as number;
            },
            /invalid amount/,
          ],
          [
            "invalid provider",
            (x) => {
              x.paysplit[0].p = -1;
            },
            /invalid identifier/,
          ],
          [
            "invalid unearned flag",
            (x) => {
              x.paysplit[0].u = 7;
            },
            /invalid flag/,
          ],
          [
            "null required provider",
            (x) => {
              (x.adjustment[0] as Record<string, unknown>).p = null;
            },
            /invalid identifier/,
          ],
        ];
        for (const [name, mutate, msg] of cases) {
          const tables = goodTables();
          mutate(tables);
          const r = await refreshLedger(
            t.db,
            client(fakeShortQuery({ tables }).fetch, "lv"),
            "lv",
            TODAY,
            new Date(),
            s0,
            { force: true },
          );
          expect(r.failed, name).toHaveLength(1);
          expect(r.failed[0].error, name).toMatch(msg);
          expect(await snapshot(), name).toEqual(good);
        }
        const m = await t.raw(
          `SELECT status, fetched_at IS NOT NULL AS has FROM od_ledger_months WHERE office='lv' AND month = '2026-12'`,
        );
        expect(m[0]).toMatchObject({ status: "failed", has: true });
      });

      it("malformed AR rows are rejected and the last good report is preserved", async () => {
        const row = (o: Record<string, unknown> = {}) => ({
          PatNum: 1,
          Bal_0_30: 10,
          Bal_31_60: 0,
          Bal_61_90: 0,
          BalOver90: 5,
          InsWoEst: null,
          InsPayEst: null,
          BalTotal: 15,
          ...o,
        });
        let rows: Array<Record<string, unknown>> = [row()];
        const fetch: FetchLike = async () => Response.json(rows);
        const now = new Date("2026-12-23T12:00:00Z");
        expect(
          (
            await refreshAr(t.db, client(fetch, "arv"), "arv", TODAY, now, {
              refreshHours: 20,
            })
          ).status,
        ).toBe("refreshed");
        const good = await readAr(t.db, "arv");
        expect(good.totals).toMatchObject({
          patientPortion: 15,
          insPayEst: 0,
        });
        const bads: Array<Record<string, unknown>> = [
          (() => {
            const r: Record<string, unknown> = row();
            delete r.BalTotal;
            return r;
          })(),
          row({ Bal_0_30: "abc" }),
          row({ BalOver90: null }),
          row({ PatNum: "x" }),
          row({ Bal_31_60: Number.NaN }),
        ];
        for (const b of bads) {
          rows = [row(), b];
          const r = await refreshAr(
            t.db,
            client(fetch, "arv"),
            "arv",
            TODAY,
            now,
            { refreshHours: 20, force: true },
          );
          expect(r.status).toBe("failed");
          const after = await readAr(t.db, "arv");
          expect(after.totals).toEqual(good.totals);
          expect(after.fetchedAt).toBe(good.fetchedAt);
          expect(after.lastError).toMatch(/aging row 1/);
        }
      });

      it("ledger upkeep becomes due and runs while a full sync is still running", async () => {
        const office = "busy";
        await runFullSync((await syncOffice(office)).ctx);
        // A long full sync holds the one-at-a-time sync lane with a live lease.
        const q = createQueue(t.db);
        await q.enqueue(office, "full", PRIORITY.office, 3, "refresh");
        const running = await q.claim("sync-worker", 3600);
        expect(running?.office).toBe(office);
        expect(await q.claim("other", 60)).toBeNull();
        const tasks = createTaskQueue(t.db);
        const ledgerFetch = fakeShortQuery({ tables: goodTables() });
        const deps = {
          db: t.db,
          tasks,
          offices: [
            {
              slug: office,
              prefix: "BUSY",
              name: "Busy",
              status: "configured" as const,
              credentials: { developerKey: "d", customerKey: "c" },
            },
          ],
          sync,
          report: s0,
          tz: "America/New_York",
          fetch: ledgerFetch.fetch,
          now: () => new Date("2026-12-23T17:00:00Z"),
          workerId: "report-worker",
        };
        const queued = await scheduleReportTasks(deps, { arCheck: false });
        expect(queued).toContain(`ledger:${office}`);
        // Deduplicated: scheduling again does not add a second job.
        await scheduleReportTasks(deps, { arCheck: false });
        const active = await tasks.active(office);
        expect(active.filter((x) => x.kind === "ledger")).toHaveLength(1);
        const results = await drainTasks(deps);
        expect(results).toContainEqual({ kind: "ledger", office, ok: true });
        expect(ledgerFetch.log.length).toBeGreaterThan(0);
        const st = await t.raw(
          `SELECT status, worker_id FROM jobs WHERE id = $1`,
          [running?.id],
        );
        expect(st[0]).toMatchObject({
          status: "running",
          worker_id: "sync-worker",
        });
        expect(
          (
            await t.raw(
              `SELECT status FROM od_ledger_months WHERE office = $1`,
              [office],
            )
          )[0].status,
        ).toBe("ok");
        await q.complete(running?.id as number, "sync-worker", {});
      });
    });
  },
);
