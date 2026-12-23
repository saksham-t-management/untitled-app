// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Office } from "@/lib/offices";
import { parseReportSettings } from "@/lib/reportSettings";
import { parseStage4Settings } from "@/lib/stage4Settings";
import {
  assembleSheet,
  DEFAULT_SNAPSHOT_SETTINGS,
  elapsedWorkingDays,
  monthWorkingDays,
  nextSort,
  priorYearFigures,
  ratio,
  type SnapshotOffice,
  snapshotCsv,
  sortOffices,
  validateSnapshotSettings,
} from "@/lib/stage4/snapshot";
import { practiceClock, zonedInstant } from "@/lib/stage4/time";
import { OdClient } from "@/server/od/client";
import { validateShortQuery } from "@/server/od/readonly";
import { storeLedgerMonth } from "@/server/reports/ledger";
import {
  dueNpMonths,
  fetchNewPatients,
  fetchPriorYear,
  fetchScheduled,
  readCache,
  refreshNewPatients,
  refreshPriorYear,
  refreshScheduled,
} from "@/server/stage4/caches";
import { renderSnapshotPdf } from "@/server/stage4/snapshotPdf";
import { computeSheet, getSheet, writeSetting } from "@/server/stage4/snapshot";
import { S4_SQL } from "@/server/stage4/sql";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import { createOdTenant, type OdTenant } from "@/server/stage4/__tests__/odPg";

const rs = parseReportSettings({}).settings;
const s4 = parseStage4Settings({}).settings;
const BASE = "https://od.test/api/v1";
const client = (t: OdTenant, office = "x") =>
  new OdClient({
    office,
    developerKey: "d",
    customerKey: "c",
    baseUrl: BASE,
    fetch: t.fetch,
    retries: 0,
    retryBaseMs: 1,
  });

const S = (o: Partial<typeof DEFAULT_SNAPSHOT_SETTINGS> = {}) =>
  validateSnapshotSettings({ ...DEFAULT_SNAPSHOT_SETTINGS, ...o });

describe("working days", () => {
  it("counts weekdays excluding closed dates, explicit months win and cap elapsed", () => {
    // December 2026: 23 weekdays.
    expect(monthWorkingDays("2026-12", S())).toBe(23);
    const s = S({ closedDates: ["2026-12-25"] });
    expect(monthWorkingDays("2026-12", s)).toBe(22);
    expect(elapsedWorkingDays("2026-12-23", s)).toBe(17);
    expect(elapsedWorkingDays("2026-12-25", s)).toBe(18); // closed day not counted
    const ex = S({ workingDays: { "2026-12": 15, "2025-12": 19 } });
    expect(monthWorkingDays("2026-12", ex)).toBe(15);
    expect(elapsedWorkingDays("2026-12-31", ex)).toBe(15); // capped
    expect(monthWorkingDays("2025-12", ex)).toBe(19); // prior-year month explicit
    // Saturday 1st → no elapsed days yet.
    expect(elapsedWorkingDays("2026-08-01", S())).toBe(0);
  });
  it("rejects invalid settings", () => {
    expect(() =>
      validateSnapshotSettings({ workingDays: { "2026-13": 2 } }),
    ).toThrow();
    expect(() =>
      validateSnapshotSettings({ workingDays: { "2026-02": 30 } }),
    ).toThrow();
    expect(() =>
      validateSnapshotSettings({ closedDates: ["2026-02-30"] }),
    ).toThrow();
    expect(() =>
      validateSnapshotSettings({
        priorYear: { x: { "2025-12": { production: -1 } } },
      }),
    ).toThrow();
  });
  it("converts practice wall time across DST", () => {
    expect(
      zonedInstant("2026-12-23", "18:00", "America/New_York").toISOString(),
    ).toBe("2026-12-23T23:00:00.000Z");
    expect(
      zonedInstant("2026-07-01", "18:00", "America/New_York").toISOString(),
    ).toBe("2026-07-01T22:00:00.000Z");
    expect(
      practiceClock(new Date("2026-12-24T03:30:00Z"), "America/New_York"),
    ).toMatchObject({ date: "2026-12-23", hhmm: "22:30" });
  });
});

describe("prior-year comparison", () => {
  const cache = {
    days: { "2025-12-01": 1000, "2025-12-02": 500, "2025-12-29": 2000 },
    fetchedAt: "2026-12-20T00:00:00Z",
  };
  it("derives MTD daily average from cached days and elapsed prior-year working days", () => {
    const f = priorYearFigures({
      office: "a",
      date: "2026-12-02",
      settings: S(),
      cache,
    });
    // 2025-12-01 Mon, 12-02 Tue → 2 elapsed; MTD 1500.
    expect(f).toMatchObject({
      month: "2025-12",
      mtdDailyAverage: 750,
      monthProduction: 3500,
      overridden: [],
    });
  });
  it("manual overrides take priority; daily average derived when absent", () => {
    const s = S({
      priorYear: { a: { "2025-12": { production: 46000, workingDays: 23 } } },
    });
    const f = priorYearFigures({
      office: "a",
      date: "2026-12-02",
      settings: s,
      cache,
    });
    expect(f.monthProduction).toBe(46000);
    expect(f.mtdDailyAverage).toBe(2000);
    const s2 = S({ priorYear: { a: { "2025-12": { dailyAverage: 1234.5 } } } });
    expect(
      priorYearFigures({ office: "a", date: "2026-12-02", settings: s2, cache })
        .mtdDailyAverage,
    ).toBe(1234.5);
    expect(
      priorYearFigures({
        office: "a",
        date: "2026-12-02",
        settings: S(),
        cache: null,
      }).monthProduction,
    ).toBeNull();
  });
});

const office = (code: string, over: Partial<SnapshotOffice>): SnapshotOffice =>
  withPct({
    slug: code.toLowerCase(),
    code,
    name: `${code} Office`,
    state: "ok",
    reasons: [],
    remedies: [],
    notices: [],
    mtdProduction: null,
    mtdCollections: null,
    mtdPct: null,
    mtdNewPatients: null,
    dayProduction: null,
    dayCollections: null,
    dayPct: null,
    projected: null,
    financialSource: "ledger",
    sourceTimes: {
      financial: null,
      newPatients: null,
      scheduled: null,
      priorYear: null,
    },
    priorYear: null,
    ...over,
  });
function withPct(o: SnapshotOffice): SnapshotOffice {
  return {
    ...o,
    mtdPct: ratio(o.mtdCollections, o.mtdProduction),
    dayPct: ratio(o.dayCollections, o.dayProduction),
  };
}

describe("sheet summary, ordering and CSV", () => {
  const offices = [
    office("AAA", {
      mtdProduction: 1000,
      mtdCollections: 800,
      mtdNewPatients: 3,
      dayProduction: 0,
      dayCollections: 50,
      projected: 1500,
    }),
    office("BBB", {
      mtdProduction: 3000,
      mtdCollections: 1500,
      mtdNewPatients: 1,
      dayProduction: 200,
      dayCollections: 100,
      projected: 3300,
    }),
    office("ZZZ", { state: "unavailable", reasons: ["No ledger"] }),
    office("CCC", {
      state: "unconfigured",
      reasons: ["Not configured (not in OD_LOCATIONS)."],
      financialSource: "none",
    }),
  ];
  const sheet = assembleSheet({
    date: "2026-12-23",
    tz: "America/New_York",
    isToday: true,
    mode: "live",
    offices,
    settings: S(),
    generatedAt: "2026-12-23T20:00:00Z",
  });
  it("totals, ratios from amounts, averages and projections", () => {
    expect(sheet.totals).toMatchObject({
      mtdProduction: 4000,
      mtdCollections: 2300,
      mtdPct: 57.5,
      dayProduction: 200,
      dayCollections: 150,
      dayPct: 75,
      projected: 4800,
      mtdNewPatients: 4,
    });
    expect(sheet.summary.workingDays).toEqual({
      month: "2026-12",
      total: 23,
      elapsed: 17,
    });
    expect(sheet.summary.dailyAverage.production).toBe(235.29);
    expect(sheet.summary.monthlyProjection.production).toBe(5411.67);
    expect(sheet.summary.annualized.production).toBe(64940.04);
    expect(sheet.complete).toBe(false);
    expect(sheet.incomplete.map((i) => i.code)).toEqual(["CCC", "ZZZ"]);
  });
  it("zero denominators give unavailable ratios", () => {
    const a = sheet.offices.find((o) => o.code === "AAA");
    expect(a?.dayProduction).toBe(0);
    const z = assembleSheet({
      date: "2026-08-01",
      tz: "UTC",
      isToday: false,
      mode: "computed",
      offices: [office("Q", { mtdProduction: 0, mtdCollections: 10 })],
      settings: S(),
      generatedAt: "x",
    });
    expect(z.totals.mtdPct).toBeNull();
    expect(z.summary.dailyAverage.production).toBeNull(); // 0 elapsed days
  });
  it("default order: MTD production descending, unavailable last; clicks reverse", () => {
    expect(sheet.offices.map((o) => o.code)).toEqual([
      "BBB",
      "AAA",
      "CCC",
      "ZZZ",
    ]);
    let s = nextSort({ key: "mtdProduction", dir: "desc" }, "mtdProduction");
    expect(s.dir).toBe("asc");
    expect(sortOffices(sheet.offices, s.key, s.dir).map((o) => o.code)).toEqual(
      ["AAA", "BBB", "CCC", "ZZZ"],
    );
    s = nextSort(s, "code");
    expect(s).toEqual({ key: "code", dir: "asc" });
  });
  it("CSV follows UI order, includes Totals at cents, excludes summary rows, escapes", () => {
    const ordered = sortOffices(sheet.offices, "code", "asc");
    const withComma = ordered.map((o) =>
      o.code === "AAA" ? { ...o, name: 'Smith, "Jones" =Dental' } : o,
    );
    const csv = snapshotCsv(sheet, withComma);
    const lines = csv.trim().split("\r\n");
    expect(lines.map((l) => l.split(",")[0])).toEqual([
      "Office",
      "AAA",
      "BBB",
      "CCC",
      "ZZZ",
      "Totals",
    ]);
    expect(lines[1]).toContain('"Smith, ""Jones"" =Dental"');
    expect(lines[1]).toContain(
      "1000.00,800.00,80.00,3,0.00,50.00,unavailable,1500.00",
    );
    expect(lines[5]).toContain(
      "4000.00,2300.00,57.50,4,200.00,150.00,75.00,4800.00",
    );
    expect(csv).not.toMatch(/average|projection|annual/i);
    expect(lines[4]).toContain("unavailable");
  });
  it("PDF is one branded page in production order with incomplete offices named", () => {
    const { bytes, text } = renderSnapshotPdf(sheet);
    const s = Buffer.from(bytes).toString("latin1");
    expect(s.startsWith("%PDF-1.4")).toBe(true);
    expect(s.match(/\/Type \/Page /g)?.length).toBe(1);
    expect(text).toContain("T Management");
    expect(text).toContain("Daily SnapShot");
    expect(text).toMatch(/DATA INCOMPLETE — ZZZ: No ledger/);
    expect(text.indexOf("BBB")).toBeLessThan(text.indexOf("AAA"));
    expect(text).toContain("Monthly projection vs prior-year month");
  });
});

describe.skipIf(!hasDb)(
  "Open Dental aggregate queries (synthetic Postgres-backed ShortQuery)",
  () => {
    let t: OdTenant;
    beforeAll(async () => {
      t = await createOdTenant("q");
      await t.seed({
        patient: [1, 2, 3, 4, 5].map((n) => ({
          PatNum: n,
          FName: `Test${n}`,
          LName: `Synthetic${n}`,
        })),
        appointment: [
          {
            AptNum: 1,
            PatNum: 1,
            AptStatus: 2,
            AptDateTime: "2026-11-20 09:00:00",
          },
          {
            AptNum: 2,
            PatNum: 1,
            AptStatus: 2,
            AptDateTime: "2026-12-05 09:00:00",
          },
          {
            AptNum: 3,
            PatNum: 2,
            AptStatus: 5,
            AptDateTime: "2026-11-01 09:00:00",
          }, // broken
          {
            AptNum: 4,
            PatNum: 2,
            AptStatus: 2,
            AptDateTime: "2026-12-03 10:00:00",
          },
          {
            AptNum: 5,
            PatNum: 3,
            AptStatus: 2,
            AptDateTime: "2025-06-01 10:00:00",
          },
          {
            AptNum: 6,
            PatNum: 3,
            AptStatus: 2,
            AptDateTime: "2026-12-10 10:00:00",
            IsNewPatient: 1,
          },
          {
            AptNum: 7,
            PatNum: 4,
            AptStatus: 2,
            AptDateTime: "2026-12-15 11:00:00",
          },
          {
            AptNum: 8,
            PatNum: 5,
            AptStatus: 1,
            AptDateTime: "2026-12-02 08:00:00",
          }, // past, still Scheduled
          {
            AptNum: 9,
            PatNum: 5,
            AptStatus: 1,
            AptDateTime: "2026-12-28 08:00:00",
          },
          {
            AptNum: 10,
            PatNum: 5,
            AptStatus: 1,
            AptDateTime: "2027-01-04 08:00:00",
          }, // next month
          {
            AptNum: 11,
            PatNum: 4,
            AptStatus: 2,
            AptDateTime: "2026-12-29 08:00:00",
          }, // complete
        ],
        procedurelog: [
          // Patient 4's first completed procedure predates the first completed appointment.
          {
            ProcNum: 100,
            PatNum: 4,
            ProcStatus: 2,
            ProcDate: "2026-12-01",
            ProcFee: 50,
          },
          {
            ProcNum: 101,
            PatNum: 5,
            AptNum: 8,
            ProcStatus: 1,
            ProcFee: 100,
            UnitQty: 2,
            BaseUnits: 1,
            Discount: 10,
            DiscountPlanAmt: 5,
          },
          { ProcNum: 102, PatNum: 5, AptNum: 9, ProcStatus: 1, ProcFee: 200 },
          { ProcNum: 103, PatNum: 5, AptNum: 10, ProcStatus: 1, ProcFee: 999 },
          { ProcNum: 104, PatNum: 4, AptNum: 11, ProcStatus: 1, ProcFee: 777 },
          { ProcNum: 105, PatNum: 5, AptNum: 9, ProcStatus: 2, ProcFee: 333 },
          // prior year
          {
            ProcNum: 200,
            PatNum: 1,
            ProcStatus: 2,
            ProcDate: "2025-12-01",
            ProcFee: 100,
            UnitQty: 3,
          },
          {
            ProcNum: 201,
            PatNum: 1,
            ProcStatus: 1,
            ProcDate: "2025-12-02",
            ProcFee: 500,
          },
        ],
        claimproc: [
          {
            ClaimProcNum: 1,
            ProcNum: 101,
            Status: 6,
            WriteOffEst: 30,
            WriteOffEstOverride: -1,
          },
          {
            ClaimProcNum: 2,
            ProcNum: 101,
            Status: 6,
            WriteOffEst: 40,
            WriteOffEstOverride: 12,
          }, // second estimate; override
          { ClaimProcNum: 3, ProcNum: 102, Status: 8, WriteOffEst: 25 },
          { ClaimProcNum: 4, ProcNum: 103, Status: 8, WriteOffEst: 500 },
          {
            ClaimProcNum: 5,
            ProcNum: 200,
            Status: 1,
            DateCP: "2025-12-05",
            WriteOff: 40,
          },
          {
            ClaimProcNum: 6,
            ProcNum: 200,
            Status: 0,
            DateCP: "2025-12-05",
            WriteOff: 999,
          },
        ],
        adjustment: [{ AdjNum: 1, AdjDate: "2025-12-03", AdjAmt: -15 }],
        preference: [
          { PrefName: "ReportPandIschedProdSubtractsWO", ValueString: "0" },
        ],
      });
    }, 60000);
    afterAll(async () => {
      await t?.drop();
    });

    it("all Stage 4 statements pass the read-only guard", () => {
      for (const q of [
        S4_SQL.newPatients("2026-12-01", "2027-01-01"),
        S4_SQL.priorFees("2025-12-01", "2025-12-31"),
        S4_SQL.schedFees("2026-12-01", "2027-01-01"),
        S4_SQL.schedWriteoffs("2026-12-01", "2027-01-01"),
        S4_SQL.preference("ReportPandIschedProdSubtractsWO"),
        S4_SQL.appointments("2026-12-23"),
        S4_SQL.apptProcs([1, 2]),
        S4_SQL.apptWriteoffs([1]),
        S4_SQL.apptAdjustments([1]),
        S4_SQL.blockouts("2026-12-23"),
        S4_SQL.operatories(),
        S4_SQL.providers(),
      ])
        expect(validateShortQuery(q)).toEqual({ ok: true });
      expect(() => S4_SQL.preference("x' OR '1")).toThrow();
    });

    it("new patients: first completed appointment ever, not creation/procedure/IsNewPatient", async () => {
      const dec = await fetchNewPatients(
        client(t),
        "2026-12",
        "2026-12-31",
        10,
      );
      // Patient 2 (first completed 12-03) and patient 4 (12-15). Patient 1 first was
      // November; patient 3 first was 2025 even though flagged IsNewPatient.
      expect(dec).toEqual({ "2026-12-03": 1, "2026-12-15": 1 });
      expect(
        await fetchNewPatients(client(t), "2026-11", "2026-12-31", 10),
      ).toEqual({ "2026-11-20": 1 });
      // Through the 10th only.
      expect(
        await fetchNewPatients(client(t), "2026-12", "2026-12-10", 10),
      ).toEqual({ "2026-12-03": 1 });
    });

    it("scheduled production: units, discounts, cap estimates, PPO only with the preference, fees once", async () => {
      const off = await fetchScheduled(client(t), "2026-12", 10);
      // Fees: 100×3 + 200 = 500 (completed appointment, next month and complete procedures excluded).
      expect(off).toMatchObject({
        procedures: 2,
        gross: 500,
        discounts: 15,
        capWriteoff: 25,
        ppoWriteoff: 42,
        subtractPpo: false,
        net: 460,
      });
      await t.run(
        `UPDATE preference SET ValueString = '1' WHERE PrefName = 'ReportPandIschedProdSubtractsWO'`,
      );
      const on = await fetchScheduled(client(t), "2026-12", 10);
      expect(on).toMatchObject({ subtractPpo: true, net: 418 });
    });

    it("prior-year production: fees with units + adjustments − received write-offs by DateCP", async () => {
      const days = await fetchPriorYear(client(t), "2025-12", 10);
      expect(days).toEqual({
        "2025-12-01": 300,
        "2025-12-03": -15,
        "2025-12-05": -40,
      });
    });
  },
);

describe.skipIf(!hasDb)("Daily SnapShot from stored data", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let t: OdTenant;
  const offices: Office[] = [
    {
      slug: "midtown-smile-center",
      prefix: "MSC",
      name: "Midtown Smile Center",
      status: "configured",
      credentials: { developerKey: "d", customerKey: "c" },
    },
    {
      slug: "buckhead-atlanta",
      prefix: "BA",
      name: "Buckhead Atlanta Dentistry",
      status: "configured",
      credentials: { developerKey: "d2", customerKey: "c2" },
    },
    {
      slug: "peachtree-smiles",
      prefix: "PS",
      name: "Peachtree Smiles",
      status: "pending",
    },
  ];
  beforeAll(async () => {
    tdb = await createTestDb();
    t = await createOdTenant("snap");
    await t.seed({
      appointment: [
        {
          AptNum: 1,
          PatNum: 1,
          AptStatus: 2,
          AptDateTime: "2026-12-22 09:00:00",
        },
      ],
      procedurelog: [],
      preference: [],
    });
    await storeLedgerMonth(tdb.db, "midtown-smile-center", "2026-12", {
      days: [
        {
          day: "2026-12-01",
          prov: 1,
          production: 1000,
          adjustments: -50,
          writeoff: -100,
          ptIncome: 300,
          unearned: 20,
          insIncome: 400,
        },
        {
          day: "2026-12-22",
          prov: 1,
          production: 500,
          adjustments: 0,
          writeoff: -25,
          ptIncome: 100,
          unearned: 0,
          insIncome: 0,
        },
        {
          day: "2026-12-23",
          prov: 2,
          production: 200,
          adjustments: 10,
          writeoff: 0,
          ptIncome: 40,
          unearned: 0,
          insIncome: 999,
        },
      ],
      checks: [
        { day: "2026-12-10", amount: 600 },
        { day: "2026-12-23", amount: 70 },
      ],
    });
  }, 60000);
  afterAll(async () => {
    await tdb?.drop();
    await t?.drop();
  });

  it("refreshes caches through background functions, then reads only stored data", async () => {
    const c = client(t, "midtown-smile-center");
    await refreshNewPatients(
      tdb.db,
      c,
      "midtown-smile-center",
      ["2026-12"],
      "2026-12-23",
      rs,
    );
    await refreshScheduled(tdb.db, c, "midtown-smile-center", "2026-12", rs);
    await refreshPriorYear(tdb.db, c, "midtown-smile-center", ["2025-12"], rs);
    expect(
      (await readCache(tdb.db, "np", "midtown-smile-center", "2026-12"))
        ?.status,
    ).toBe("ok");
    await writeSetting(
      tdb.db,
      "snapshot.settings",
      {
        workingDays: {},
        closedDates: ["2026-12-25"],
        priorYear: {
          "midtown-smile-center": { "2025-12": { production: 22000 } },
        },
      },
      "test",
    );

    const before = t.log.length;
    const spy = vi.spyOn(globalThis, "fetch");
    const sheet = await computeSheet({
      db: tdb.db,
      date: "2026-12-23",
      today: "2026-12-23",
      tz: "America/New_York",
      offices,
      rs,
    });
    expect(t.log.length).toBe(before);
    const external = spy.mock.calls
      .map((c) => String(c[0]))
      .filter((u) => !u.includes("neon.tech"));
    expect(external).toEqual([]);
    spy.mockRestore();

    const m = sheet.offices.find((o) => o.code === "MSC");
    // Tot Prod MTD = 850 + 475 + 210; collections = splits 320 + 100 + 40 + checks 670 (not Ins Income).
    expect(m).toMatchObject({
      state: "ok",
      mtdProduction: 1535,
      mtdCollections: 1130,
      dayProduction: 210,
      dayCollections: 110,
      mtdNewPatients: 1,
      financialSource: "ledger",
    });
    expect(m?.projected).toBe(1535); // no scheduled work in this tenant
    expect(m?.priorYear?.monthProduction).toBe(22000);
    const bad = sheet.offices.find((o) => o.code === "BAD");
    expect(bad?.state).toBe("unavailable");
    expect(bad?.mtdProduction).toBeNull();
    expect(sheet.offices.find((o) => o.code === "PTS")?.state).toBe("pending");
    expect(sheet.offices.find((o) => o.code === "LDA")?.state).toBe(
      "unconfigured",
    );
    expect(sheet.complete).toBe(false);
    expect(sheet.offices[0].code).toBe("MSC");
    // Past date: projected not applicable, computed from stored data.
    const past = await getSheet({
      db: tdb.db,
      date: "2026-12-22",
      today: "2026-12-23",
      tz: "America/New_York",
      offices,
      rs,
      live: false,
    });
    expect(past.mode).toBe("computed");
    expect(past.offices.find((o) => o.code === "MSC")?.projected).toBeNull();
  });

  it("due new-patient months follow the cadences", () => {
    const now = new Date("2026-12-23T12:00:00Z");
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const rows = [
      { month: "2026-12", fetchedAt: ago(20 * 60000) },
      { month: "2026-11", fetchedAt: ago(5 * 3600000) },
      { month: "2026-10", fetchedAt: ago(6 * 86400000) },
      { month: "2026-09", fetchedAt: ago(8 * 86400000) },
    ].map((r) => ({
      ...r,
      office: "x",
      kind: "np" as const,
      status: "ok" as const,
      attemptedAt: r.fetchedAt,
      error: null,
      data: null,
    }));
    const due = dueNpMonths(rows, "2026-12-23", now, s4);
    expect(due).not.toContain("2026-12");
    expect(due).not.toContain("2026-11");
    expect(due).not.toContain("2026-10");
    expect(due).toContain("2026-09");
    expect(due).toContain("2026-01");
    expect(due).toHaveLength(9);
  });
});
