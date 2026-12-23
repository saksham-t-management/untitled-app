// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  customPeriod,
  freezeWallTime,
  monthPeriod,
  payPeriodsBetween,
  payrollDailyCsv,
  payrollDeltas,
  payrollSummaryCsv,
  validatePayrollSettings,
} from "@/lib/stage4/payroll";
import { storeLedgerMonth } from "@/server/reports/ledger";
import {
  advanceCutoffs,
  readCutoff,
  registerCutoff,
} from "@/server/stage4/cutoff";
import { drainOps, scheduleOps } from "@/server/stage4/ops";
import {
  advanceFreezes,
  buildPayrollReport,
  freezeEligibility,
  freezePeriod,
  listPeriods,
  readFrozenPayroll,
} from "@/server/stage4/payroll";
import { getSheet, writeSetting } from "@/server/stage4/snapshot";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  authOf,
  et,
  makeDeps,
  office,
  publishGeneration,
  rs,
  TZ,
} from "@/server/stage4/__tests__/helpers";
import {
  createOdTenant,
  multiTenant,
  type OdTenant,
} from "@/server/stage4/__tests__/odPg";

describe("payroll calendar", () => {
  const s = (pp: unknown, extra: Record<string, unknown> = {}) =>
    validatePayrollSettings({ payPeriod: pp, ...extra });
  it("semimonthly 1 and 16 / 9 and 24", () => {
    expect(
      payPeriodsBetween(
        s({ mode: "semimonthly", days: [16, 1] }),
        "2026-02-01",
        "2026-02-28",
      ).map((p) => [p.from, p.to]),
    ).toEqual([
      ["2026-02-01", "2026-02-15"],
      ["2026-02-16", "2026-02-28"],
    ]);
    const p = payPeriodsBetween(
      s({ mode: "semimonthly", days: [9, 24] }),
      "2026-12-10",
      "2026-12-31",
    ).map((x) => [x.from, x.to]);
    expect(p).toEqual([
      ["2026-12-09", "2026-12-23"],
      ["2026-12-24", "2027-01-08"],
    ]);
  });
  it("weekly / biweekly from an anchor; explicit list limits", () => {
    const w = payPeriodsBetween(
      s({ mode: "weekly", anchor: "2026-01-05" }),
      "2026-12-20",
      "2026-12-27",
    );
    expect(w.map((x) => x.from)).toEqual(["2026-12-14", "2026-12-21"]);
    const b = payPeriodsBetween(
      s({ mode: "biweekly", anchor: "2026-01-05" }),
      "2026-12-20",
      "2026-12-20",
    );
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ from: "2026-12-07", to: "2026-12-20" });
    expect(() =>
      s({
        mode: "explicit",
        periods: [{ from: "2026-01-01", to: "2026-03-04" }],
      }),
    ).toThrow(/62/);
    expect(() =>
      s({
        mode: "explicit",
        periods: [
          { from: "2026-01-01", to: "2026-01-10" },
          { from: "2026-01-10", to: "2026-01-20" },
        ],
      }),
    ).toThrow(/overlap/);
    expect(() => s({ mode: "semimonthly", days: [5, 5] })).toThrow();
    expect(() => s({ mode: "none" }, { monthlyFreezeDay: 29 })).toThrow();
    expect(() => s({ mode: "none" }, { periodFreezeDays: 15 })).toThrow();
  });
  it("freeze times: month on day N of next month, pay periods N days after end", () => {
    const st = s(
      { mode: "none" },
      { monthlyFreezeDay: 3, monthlyFreezeTime: "07:30", periodFreezeDays: 2 },
    );
    expect(freezeWallTime(monthPeriod("2026-11"), st)).toEqual({
      date: "2026-12-03",
      time: "07:30",
    });
    expect(
      freezeWallTime(
        { ...customPeriod("2026-11-01", "2026-11-15"), kind: "payperiod" },
        st,
      ),
    ).toEqual({ date: "2026-11-17", time: "06:00" });
  });
});

describe.skipIf(!hasDb)(
  "cutoff capture, saved sheets and payroll freezes",
  () => {
    let tdb: Awaited<ReturnType<typeof createTestDb>>;
    let tA: OdTenant;
    let tB: OdTenant;
    const offices = [
      office("midtown-smile-center", "MSC", "Midtown Smile Center", "1"),
      office("buckhead-atlanta", "BA", "Buckhead Atlanta Dentistry", "2"),
    ];
    const clock = { t: et("2026-12-23 14:30") };
    let deps: ReturnType<typeof makeDeps>;
    let bDown = true;

    beforeAll(async () => {
      tdb = await createTestDb();
      tA = await createOdTenant("a");
      tB = await createOdTenant("b");
      await tA.seed({
        procedurelog: [
          {
            ProcNum: 1,
            PatNum: 1,
            ProvNum: 1,
            ProcStatus: 2,
            ProcDate: "2026-12-01",
            ProcFee: 1000,
          },
          {
            ProcNum: 2,
            PatNum: 2,
            ProvNum: 1,
            ProcStatus: 2,
            ProcDate: "2026-12-23",
            ProcFee: 250,
            UnitQty: 2,
          },
          {
            ProcNum: 3,
            PatNum: 2,
            ProvNum: 2,
            ProcStatus: 2,
            ProcDate: "2026-11-10",
            ProcFee: 400,
          },
        ],
        paysplit: [
          {
            SplitNum: 1,
            PayNum: 1,
            ProvNum: 1,
            DatePay: "2026-12-23",
            SplitAmt: 120,
          },
        ],
        claimpayment: [
          { ClaimPaymentNum: 1, CheckDate: "2026-12-22", CheckAmt: 300 },
        ],
        appointment: [
          {
            AptNum: 1,
            PatNum: 2,
            AptStatus: 2,
            AptDateTime: "2026-12-23 09:00:00",
          },
        ],
        preference: [
          { PrefName: "ReportPandIschedProdSubtractsWO", ValueString: "1" },
        ],
      });
      tB.setFail(() =>
        bDown
          ? new Response("upstream unavailable", { status: 503 })
          : undefined,
      );
      const fetch = multiTenant({ [authOf("1")]: tA, [authOf("2")]: tB });
      deps = makeDeps({ db: tdb.db, fetch, offices, clock });
      await writeSetting(
        tdb.db,
        "snapshot.settings",
        { workingDays: {}, closedDates: ["2026-12-25"], priorYear: {} },
        "test",
      );
    }, 90000);
    afterAll(async () => {
      await tdb?.drop();
      await tA?.drop();
      await tB?.drop();
    });

    it("prepares three hours before cutoff by queueing updates, recounts and repairs", async () => {
      await registerCutoff(
        tdb.db,
        "2026-12-23",
        et("2026-12-23 18:00"),
        deps.s4.prepHours,
      );
      expect(await advanceCutoffs(deps)).toEqual([]); // 14:30: before preparation
      clock.t = et("2026-12-23 15:05");
      expect(await advanceCutoffs(deps)).toEqual(["prepare:2026-12-23"]);
      const jobs = await tdb.raw(
        `SELECT kind, office, payload FROM jobs ORDER BY id`,
      );
      expect(
        jobs
          .filter((j) => j.kind === "sync")
          .map((j) => j.office)
          .sort(),
      ).toEqual(["buckhead-atlanta", "midtown-smile-center"]);
      expect(
        jobs
          .filter((j) => j.kind === "sync")
          .every((j) => (j.payload as { mode: string }).mode === "incremental"),
      ).toBe(true);
      expect(jobs.filter((j) => j.kind === "np").length).toBe(2);
      expect(jobs.filter((j) => j.kind === "sched").length).toBe(2);
      clock.t = et("2026-12-23 15:10");
      expect(await advanceCutoffs(deps)).toEqual([]); // retry interval not reached
      clock.t = et("2026-12-23 15:16");
      expect(await advanceCutoffs(deps)).toEqual(["prepare:2026-12-23"]);
      expect((await readCutoff(tdb.db, "2026-12-23"))?.prep_rounds).toBe(2);
      await tdb.raw(`DELETE FROM jobs`);
    });

    it("at cutoff retries an unavailable office, then saves with a regular-read fallback notice", async () => {
      // Office B had a regular read 30 minutes before cutoff.
      await storeLedgerMonth(tdb.db, "buckhead-atlanta", "2026-12", {
        days: [
          {
            day: "2026-12-20",
            prov: 1,
            production: 900,
            adjustments: 0,
            writeoff: 0,
            ptIncome: 50,
            unearned: 0,
            insIncome: 0,
          },
        ],
        checks: [],
      });
      await tdb.raw(
        `UPDATE od_ledger_months SET fetched_at = $1 WHERE office = 'buckhead-atlanta'`,
        [et("2026-12-23 17:30").toISOString()],
      );
      clock.t = et("2026-12-23 18:00");
      expect(await advanceCutoffs(deps)).toEqual(["capture:2026-12-23"]);
      let res = await drainOps(deps);
      expect(res[0].outcome).toMatchObject({
        done: false,
        pending: ["buckhead-atlanta"],
      });
      const job = (
        await tdb.raw(
          `SELECT status, attempts, run_after > now() + interval '100 seconds' AS later FROM jobs WHERE kind = 'capture'`,
        )
      )[0];
      expect(job).toMatchObject({ status: "queued", later: true });
      // Two minutes later: still down.
      clock.t = et("2026-12-23 18:02");
      await tdb.raw(`UPDATE jobs SET run_after = now() WHERE kind = 'capture'`);
      res = await drainOps(deps);
      expect(res[0].outcome).toMatchObject({ done: false });
      // Window closes: save with fallback.
      clock.t = et("2026-12-23 18:09");
      await tdb.raw(`UPDATE jobs SET run_after = now() WHERE kind = 'capture'`);
      res = await drainOps(deps);
      expect(res[0].outcome).toMatchObject({ done: true, inserted: true });
      const cut = await readCutoff(tdb.db, "2026-12-23");
      expect(cut?.state).toBe("captured");
      expect(cut?.notes.capture?.["buckhead-atlanta"]).toMatchObject({
        ok: false,
        attempts: 3,
      });
      const art = (
        await tdb.raw(
          `SELECT * FROM report_artifacts WHERE kind = 'daily-snapshot'`,
        )
      )[0];
      expect(art).toMatchObject({
        frozen: true,
        period_key: "2026-12-23",
        financial_source: "ledger",
        late: false,
        complete: false,
      });
      expect(new Date(art.cutoff_at as string).toISOString()).toBe(
        et("2026-12-23 18:00").toISOString(),
      );
      expect(new Date(art.captured_at as string).toISOString()).toBe(
        et("2026-12-23 18:09").toISOString(),
      );
      expect(art.job_ref).toMatch(/^job:/);
      const sheet = await getSheet({
        db: tdb.db,
        date: "2026-12-23",
        today: "2026-12-23",
        tz: TZ,
        offices,
        rs,
        live: false,
      });
      expect(sheet.mode).toBe("saved");
      const a = sheet.offices.find((o) => o.code === "MSC");
      // Tot Prod: 1000 + 500 (units) ; collections: split 120 + check 300.
      expect(a).toMatchObject({
        mtdProduction: 1500,
        dayProduction: 500,
        mtdCollections: 420,
        dayCollections: 120,
        mtdNewPatients: 1,
        projected: 1500,
      });
      const b = sheet.offices.find((o) => o.code === "BAD");
      expect(b?.mtdProduction).toBe(900);
      expect(b?.notices.join(" ")).toMatch(/regular financial read from 17:30/);
      expect(b?.remedies.join(" ")).toMatch(/attempted 3 time/);
    });

    it("later postings do not change the saved sheet; live=1 bypasses it", async () => {
      await tA.seed({
        procedurelog: [
          {
            ProcNum: 9,
            PatNum: 3,
            ProvNum: 1,
            ProcStatus: 2,
            ProcDate: "2026-12-23",
            ProcFee: 77,
          },
        ],
      });
      const { fetchLedgerMonth } = await import("@/server/reports/ledger");
      const { clientFor } = await import("@/server/reports/worker");
      await storeLedgerMonth(
        tdb.db,
        "midtown-smile-center",
        "2026-12",
        await fetchLedgerMonth(
          clientFor(deps, offices[0]),
          "2026-12",
          "2026-12-23",
          10,
        ),
      );
      const saved = await getSheet({
        db: tdb.db,
        date: "2026-12-23",
        today: "2026-12-23",
        tz: TZ,
        offices,
        rs,
        live: false,
      });
      const live = await getSheet({
        db: tdb.db,
        date: "2026-12-23",
        today: "2026-12-23",
        tz: TZ,
        offices,
        rs,
        live: true,
      });
      expect(saved.offices.find((o) => o.code === "MSC")?.dayProduction).toBe(
        500,
      );
      expect(live.mode).toBe("live");
      expect(live.offices.find((o) => o.code === "MSC")?.dayProduction).toBe(
        577,
      );
      // The capture is never redone.
      const again = await (await import("@/server/stage4/cutoff")).runCapture(
        deps,
        "2026-12-23",
        "job:x",
      );
      expect(again).toMatchObject({ done: true, inserted: false });
      expect(
        (
          await tdb.raw(
            `SELECT count(*)::int AS n FROM report_artifacts WHERE kind = 'daily-snapshot'`,
          )
        )[0].n,
      ).toBe(1);
    });

    it("a restart across cutoff captures when service returns and records the later time", async () => {
      clock.t = et("2026-12-24 10:00");
      await registerCutoff(
        tdb.db,
        "2026-12-24",
        et("2026-12-24 18:00"),
        deps.s4.prepHours,
      );
      // Process down from 10:00 until 21:30 (no ticks). Service returns:
      clock.t = et("2026-12-24 21:30");
      bDown = false;
      const sch = await scheduleOps(deps);
      expect(sch).toContain("capture:2026-12-24");
      const res = await drainOps(deps);
      expect(res.find((r) => r.kind === "capture")?.outcome).toMatchObject({
        done: true,
        inserted: true,
      });
      const art = (
        await tdb.raw(
          `SELECT late, captured_at, cutoff_at, complete FROM report_artifacts WHERE kind = 'daily-snapshot' AND period_key = '2026-12-24'`,
        )
      )[0];
      expect(art.late).toBe(true);
      expect(new Date(art.captured_at as string).toISOString()).toBe(
        et("2026-12-24 21:30").toISOString(),
      );
      const sheet = await getSheet({
        db: tdb.db,
        date: "2026-12-24",
        today: "2026-12-24",
        tz: TZ,
        offices,
        rs,
        live: false,
      });
      expect(sheet.notices.join(" ")).toMatch(/later than the .* cutoff/);
    });

    it("restart persistence: an abandoned capture job is reclaimed by another worker", async () => {
      clock.t = et("2026-12-22 19:00");
      await registerCutoff(tdb.db, "2026-12-22", et("2026-12-22 18:00"), 3);
      await deps.ops.enqueue(
        "capture",
        "2026-12-22",
        { date: "2026-12-22" },
        5,
      );
      const claimed = await deps.ops.claim("w-dead", 60);
      expect(claimed?.kind).toBe("capture");
      await tdb.raw(
        `UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1`,
        [claimed?.id],
      );
      const other = makeDeps({
        db: tdb.db,
        fetch: deps.fetch as never,
        offices,
        clock,
        workerId: "w-new",
      });
      const res = await drainOps(other);
      expect(res[0]).toMatchObject({ kind: "capture", key: "2026-12-22" });
      expect((await readCutoff(tdb.db, "2026-12-22"))?.state).toBe("captured");
    });

    describe("payroll", () => {
      beforeAll(async () => {
        await publishGeneration(tdb.db, "midtown-smile-center", {
          providers: [
            { ProvNum: 1, Abbr: "DOC1" },
            { ProvNum: 2, Abbr: "HYG1" },
          ],
          procedurelogs: [],
          adjustments: [],
          claimprocs: [],
          paysplits: [],
        });
        await storeLedgerMonth(tdb.db, "midtown-smile-center", "2026-11", {
          days: [
            {
              day: "2026-11-02",
              prov: 1,
              production: 1000,
              adjustments: -100,
              writeoff: -50,
              ptIncome: 200,
              unearned: 10,
              insIncome: 300,
            },
            {
              day: "2026-11-30",
              prov: 2,
              production: 400,
              adjustments: 0,
              writeoff: 0,
              ptIncome: 40,
              unearned: 0,
              insIncome: 0,
            },
          ],
          checks: [],
        });
        await tdb.raw(
          `UPDATE od_ledger_months SET fetched_at = $1 WHERE office = 'midtown-smile-center' AND month = '2026-11'`,
          [et("2026-11-30 20:00").toISOString()],
        );
      });

      it("builds provider rows and office totals per office; unavailable offices identified", async () => {
        const r = await buildPayrollReport({
          db: tdb.db,
          offices,
          period: monthPeriod("2026-11"),
          today: "2026-12-23",
          rs,
        });
        const a = r.offices.find((o) => o.slug === "midtown-smile-center");
        expect(a?.source).toBe("ledger");
        expect(
          a?.rows.map((x) => [x.label, x.totProd, x.totalIncome, x.daysWorked]),
        ).toEqual([
          ["DOC1", 850, 510, 1],
          ["HYG1", 400, 40, 1],
        ]);
        expect(a?.totals?.totProd).toBe(1250);
        expect(
          r.offices.find((o) => o.slug === "buckhead-atlanta"),
        ).toMatchObject({
          available: false,
          reason: "No stored snapshot yet.",
        });
        expect(r.dailyAllowed).toBe(true);
        const csv = payrollSummaryCsv(r);
        expect(csv).toContain(
          "MSC,DOC1,1000.00,-100.00,-50.00,850.00,200.00,10.00,300.00,510.00,1",
        );
        expect(csv).toContain("MSC,Office total");
        expect(csv).toContain("BAD,Unavailable: No stored snapshot yet.");
        expect(payrollDailyCsv(r)).toContain("MSC,2026-11-30,HYG1,400.00");
        const long = await buildPayrollReport({
          db: tdb.db,
          offices,
          period: customPeriod("2026-01-01", "2026-11-30"),
          today: "2026-12-23",
          rs,
        });
        expect(long.dailyAllowed).toBe(false);
      });

      it("freeze workflow: prepare 90 min ahead, wait for a post-period refresh, then freeze once with stale offices", async () => {
        clock.t = et("2026-12-01 04:20");
        expect(await advanceFreezes(deps)).toEqual([]);
        clock.t = et("2026-12-01 04:35");
        expect(await advanceFreezes(deps)).toEqual(["prepare:month:2026-11"]);
        clock.t = et("2026-12-01 06:01");
        expect(await advanceFreezes(deps)).toEqual([
          "await-refresh:month:2026-11",
        ]);
        clock.t = et("2026-12-01 06:10");
        expect(await advanceFreezes(deps)).toEqual([]); // still waiting, refresh already requested
        clock.t = et("2026-12-01 09:05");
        expect(await advanceFreezes(deps)).toEqual(["freeze:month:2026-11"]);
        const res = await drainOps(deps);
        expect(res.find((r) => r.kind === "freeze")?.outcome).toMatchObject({
          inserted: true,
        });
        const f = await readFrozenPayroll(tdb.db, "month:2026-11");
        expect(f?.frozen?.staleOffices.sort()).toEqual([
          "buckhead-atlanta",
          "midtown-smile-center",
        ]);
        expect(f?.frozen?.manual).toBe(false);
        clock.t = et("2026-12-01 09:10");
        expect(await advanceFreezes(deps)).toEqual([]);
      });

      it("never overwrites: concurrent freezes create exactly one artifact; ineligible captures rejected", async () => {
        const p = monthPeriod("2026-10");
        const args = {
          db: tdb.db,
          offices,
          period: p,
          today: "2026-12-23",
          rs,
          tz: TZ,
          manual: true,
          late: true,
          by: "x@example.test",
          jobRef: null,
          stale: [],
        };
        const [x, y] = await Promise.all([
          freezePeriod(args),
          freezePeriod(args),
        ]);
        expect([x.inserted, y.inserted].sort()).toEqual([false, true]);
        expect(x.id).toBe(y.id);
        const now = et("2026-12-23 12:00");
        const s = validatePayrollSettings({});
        expect(await freezeEligibility(tdb.db, p, s, now, TZ)).toEqual({
          ok: false,
          reason: "This period is already frozen.",
        });
        expect(
          await freezeEligibility(tdb.db, monthPeriod("2026-12"), s, now, TZ),
        ).toMatchObject({
          ok: false,
          reason: expect.stringMatching(/not ended/),
        });
        expect(
          await freezeEligibility(
            tdb.db,
            customPeriod("2026-11-01", "2026-11-05"),
            s,
            now,
            TZ,
          ),
        ).toMatchObject({ ok: false });
        expect(
          await freezeEligibility(
            tdb.db,
            { ...customPeriod("2026-11-01", "2026-11-05"), kind: "payperiod" },
            s,
            now,
            TZ,
          ),
        ).toMatchObject({
          ok: false,
          reason: expect.stringMatching(/configured/),
        });
        expect(
          await freezeEligibility(tdb.db, monthPeriod("2026-09"), s, now, TZ),
        ).toMatchObject({ ok: true, late: true });
        const f = await readFrozenPayroll(tdb.db, "month:2026-10");
        expect(f?.frozen?.manual).toBe(true);
        const meta = (
          await tdb.raw(
            `SELECT meta FROM report_artifacts WHERE period_key = 'month:2026-10'`,
          )
        )[0].meta as { label: string };
        expect(meta.label).toBe("Manual late capture");
      });

      it("missed by more than seven days is not captured automatically", async () => {
        clock.t = et("2026-12-23 12:00");
        await tdb.raw(
          `DELETE FROM report_artifacts WHERE period_key = 'month:2026-11'`,
        );
        expect(await advanceFreezes(deps)).not.toContain(
          "freeze:month:2026-11",
        );
        const l = await listPeriods(
          tdb.db,
          validatePayrollSettings({}),
          clock.t,
          TZ,
          7,
        );
        expect(l.months.find((m) => m.key === "month:2026-11")?.status).toMatch(
          /missed/,
        );
      });

      it("compare shows changes since frozen; calendar changes preserve freezes", async () => {
        const s = validatePayrollSettings({
          payPeriod: {
            mode: "explicit",
            periods: [{ from: "2026-11-01", to: "2026-11-15" }],
          },
        });
        await writeSetting(tdb.db, "payroll.settings", s, "test");
        const p = payPeriodsBetween(s, "2026-11-01", "2026-11-30")[0];
        const now = et("2026-12-23 12:00");
        const el = await freezeEligibility(tdb.db, p, s, now, TZ);
        expect(el.ok).toBe(true);
        await freezePeriod({
          db: tdb.db,
          offices,
          period: p,
          today: "2026-12-23",
          rs,
          tz: TZ,
          manual: true,
          late: true,
          by: null,
          jobRef: null,
          stale: [],
        });
        await storeLedgerMonth(tdb.db, "midtown-smile-center", "2026-11", {
          days: [
            {
              day: "2026-11-02",
              prov: 1,
              production: 1100,
              adjustments: -100,
              writeoff: -50,
              ptIncome: 200,
              unearned: 10,
              insIncome: 345,
            },
            {
              day: "2026-11-30",
              prov: 2,
              production: 400,
              adjustments: 0,
              writeoff: 0,
              ptIncome: 40,
              unearned: 0,
              insIncome: 0,
            },
          ],
          checks: [],
        });
        const cur = await buildPayrollReport({
          db: tdb.db,
          offices,
          period: p,
          today: "2026-12-23",
          rs,
        });
        const frozen = await readFrozenPayroll(tdb.db, p.key);
        const d = payrollDeltas(cur, frozen as NonNullable<typeof frozen>);
        expect(d.find((x) => x.provNum === 1)).toMatchObject({
          totProd: 100,
          totalIncome: 45,
        });
        expect(frozen?.offices[0].rows[0].totProd).toBe(850); // frozen unchanged
        await writeSetting(
          tdb.db,
          "payroll.settings",
          validatePayrollSettings({ payPeriod: { mode: "none" } }),
          "test",
        );
        const l = await listPeriods(
          tdb.db,
          validatePayrollSettings({}),
          now,
          TZ,
          7,
        );
        expect(l.earlier.map((x) => x.key)).toContain(p.key);
        expect(l.months.find((m) => m.key === "month:2026-10")?.status).toBe(
          "frozen",
        );
      });
    });
  },
);
