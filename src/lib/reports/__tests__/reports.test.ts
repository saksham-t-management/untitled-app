// @vitest-environment node
import { describe, expect, it } from "vitest";
import { practiceToday } from "@/lib/dates";
import {
  buildOfficeReport,
  filterSections,
  type ReportInput,
} from "@/lib/reports/build";
import {
  csvCell,
  FINANCE_COLUMNS,
  financeCsv,
  PROVIDER_COLUMNS,
  providerCsv,
} from "@/lib/reports/csv";
import { buildFinance } from "@/lib/reports/finance";
import { day, pct, ratio, round2 } from "@/lib/reports/normalize";
import {
  buildProviderReport,
  rawProviderDays,
  selectionTotals,
} from "@/lib/reports/provider";
import { parseRangeRequest, presetRange } from "@/lib/reports/ranges";

const ALL = [
  "patients",
  "appointments",
  "procedurelogs",
  "providers",
  "operatories",
  "claims",
  "claimprocs",
  "insplans",
  "carriers",
  "benefits",
  "payments",
  "paysplits",
  "adjustments",
  "procedurecodes",
  "fees",
  "feescheds",
  "recalls",
  "treatplans",
  "medications",
  "commlogs",
  "documents",
  "patientnotes",
  "sheets",
  "labcases",
  "securitylogs",
  "userods",
  "usergroups",
  "subscriptions",
  "statements",
];

function input(
  rows: ReportInput["rows"],
  extra: Partial<ReportInput> = {},
): ReportInput {
  return {
    office: "x",
    range: { from: "2026-12-01", to: "2026-12-31" },
    asOf: "2026-12-23",
    rows,
    available: Object.fromEntries(ALL.map((r) => [r, true])),
    finance: {
      payments: rows.payments ?? [],
      payNumsWithSplits: new Set(
        (rows.paysplits ?? []).map((s) => Number(s.PayNum)),
      ),
      failedSplitLookups: new Set(),
      joinClaimprocs: rows.claimprocs ?? [],
    },
    documentSampling: null,
    ...extra,
  };
}

/** The specification's worked example. */
const example = {
  providers: [{ ProvNum: 1, Abbr: "DOC1", ItemOrder: 0 }],
  procedurelogs: [
    {
      ProcNum: 1,
      PatNum: 10,
      ProvNum: 1,
      ProcDate: "2026-12-05",
      ProcStatus: "C",
      ProcFee: 1000,
      Discount: 25,
    },
  ],
  adjustments: [
    { AdjNum: 1, PatNum: 10, ProvNum: 1, AdjDate: "2026-12-06", AdjAmt: -100 },
  ],
  claimprocs: [
    {
      ClaimProcNum: 1,
      ProcNum: 1,
      ProvNum: 1,
      Status: 1,
      DateCP: "2026-12-07",
      WriteOff: 50,
      InsPayAmt: 150,
    },
  ],
  paysplits: [
    {
      SplitNum: 1,
      PayNum: 5,
      PatNum: 10,
      ProvNum: 1,
      DatePay: "2026-12-08",
      SplitAmt: 200,
      UnearnedType: 0,
    },
    {
      SplitNum: 2,
      PayNum: 5,
      PatNum: 10,
      ProvNum: 1,
      DatePay: "2026-12-08",
      SplitAmt: 25,
      UnearnedType: 288,
    },
  ],
  payments: [
    {
      PayNum: 5,
      PatNum: 10,
      PayDate: "2026-12-08",
      PayAmt: 225,
      PayType: 69,
      payType: "Check",
      CheckNum: "101",
    },
  ],
};

describe("two financial definitions", () => {
  it("provider report: Tot Prod 850, Total Income 375, practice collections 725", () => {
    const range = { from: "2026-12-01", to: "2026-12-31" };
    const days = rawProviderDays(example, range);
    const r = buildProviderReport({
      days,
      providers: example.providers,
      range,
      source: "ledger",
      sourceAt: null,
      checks: [{ day: "2026-12-09", amount: 500 }],
    });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      label: "DOC1",
      production: 1000,
      adjustments: -100,
      writeoff: -50,
      totProd: 850,
      ptIncome: 200,
      unearned: 25,
      insIncome: 150,
      totalIncome: 375,
    });
    expect(r.insuranceChecks).toBe(500);
    expect(r.practiceCollections).toBe(725);
  });

  it("financial card subtracts the discount (975) and is not the provider report", () => {
    const rep = buildOfficeReport(input(example));
    expect(rep.financial.completedProduction).toBe(975);
    expect(rep.providerReport.rows[0].production).toBe(1000);
    expect(rep.providerReport.practiceCollections).toBeNull(); // raw has no checks
  });

  it("acceptance, average fee and zero denominators", () => {
    const rep = buildOfficeReport(
      input({
        procedurelogs: [
          {
            ProcNum: 1,
            ProcStatus: 2,
            ProcFee: 300,
            Discount: 0,
            ProcDate: "2026-12-02",
          },
          {
            ProcNum: 2,
            ProcStatus: 2,
            ProcFee: 100.005,
            Discount: 0,
            ProcDate: "2026-12-02",
          },
          {
            ProcNum: 3,
            ProcStatus: 1,
            ProcFee: 600,
            Discount: 0,
            ProcDate: "2026-12-02",
          },
        ],
      }),
    );
    expect(rep.financial.completedProduction).toBe(400.01);
    expect(rep.financial.plannedValue).toBe(600);
    expect(rep.financial.acceptancePct).toBe(40);
    expect(rep.financial.averageFee).toBe(200);
    const empty = buildOfficeReport(input({}));
    expect(empty.financial.acceptancePct).toBeNull();
    expect(empty.financial.averageFee).toBeNull();
    expect(JSON.stringify(empty)).not.toMatch(/NaN|Infinity/);
    expect(pct(1, 0)).toBeNull();
    expect(ratio(5, 0)).toBeNull();
    expect(round2(-0.005)).toBe(-0.01);
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-0.001)).toBe(0);
  });

  it("missing resources are unavailable, not zero", () => {
    const i = input({});
    i.available.claims = false;
    delete i.available.medications;
    const rep = buildOfficeReport(i);
    expect(rep.insurance.claims).toBeNull();
    expect(rep.insurance.missing).toContain("claims");
    expect(rep.clinical.medications).toBeNull();
    expect(rep.clinical.recalls).toBe(0);
  });
});

describe("provider report", () => {
  const providers = [
    { ProvNum: 3, Abbr: "HIDDEN", IsHidden: true, ItemOrder: 0 },
    { ProvNum: 2, Abbr: "HYG", ItemOrder: 2 },
    { ProvNum: 1, Abbr: "DOC", ItemOrder: 1 },
    { ProvNum: 4, Abbr: "IDLE", ItemOrder: 3 },
  ];
  const procs = [
    { ProvNum: 3, ProcStatus: "C", ProcFee: 10, ProcDate: "2026-12-01" },
    { ProvNum: 2, ProcStatus: "C", ProcFee: 20, ProcDate: "2026-12-01" },
    { ProvNum: 1, ProcStatus: "C", ProcFee: 30, ProcDate: "2026-12-01" },
    {
      ProvNum: 1,
      ProcStatus: "C",
      ProcFee: 30,
      ProcDate: "2026-12-31 16:00:00",
    },
    { ProvNum: 0, ProcStatus: "C", ProcFee: 5, ProcDate: "2026-12-02" },
    { ProvNum: 1, ProcStatus: "C", ProcFee: 999, ProcDate: "2027-01-01" },
    {
      ProvNum: 1,
      ProcStatus: "C",
      ProcFee: 999,
      ProcDate: "2026-11-30 23:59:59",
    },
    { ProvNum: 2, ProcStatus: "TP", ProcFee: 999, ProcDate: "2026-12-03" },
  ];
  const range = { from: "2026-12-01", to: "2026-12-31" };
  const r = buildProviderReport({
    days: rawProviderDays(
      { procedurelogs: procs, adjustments: [], claimprocs: [], paysplits: [] },
      range,
    ),
    providers,
    range,
    source: "raw",
    sourceAt: null,
  });

  it("orders No Provider, visible, hidden; omits inactive providers", () => {
    expect(r.rows.map((x) => x.label)).toEqual([
      "No Provider",
      "DOC",
      "HYG",
      "HIDDEN",
    ]);
  });
  it("uses inclusive calendar-date boundaries", () => {
    expect(r.rows.find((x) => x.label === "DOC")?.production).toBe(60);
    expect(r.totals.production).toBe(95);
  });
  it("counts days worked and exposes daily rows for ranges up to 92 days", () => {
    expect(r.rows.find((x) => x.label === "DOC")?.daysWorked).toBe(2);
    expect(r.totals.daysWorked).toBe(3);
    expect(r.daily?.length).toBe(5);
    const long = buildProviderReport({
      days: [],
      providers,
      range: { from: "2026-01-01", to: "2026-12-31" },
      source: "raw",
      sourceAt: null,
    });
    expect(long.daily).toBeNull();
  });
  it("selection totals sum only selected providers", () => {
    const t = selectionTotals(r.rows, new Set([1, 2]));
    expect(t.production).toBe(80);
    expect(t.totProd).toBe(80);
  });
  it("keeps providers office scoped (same abbreviation, different offices)", () => {
    const a = buildProviderReport({
      days: [
        {
          day: "2026-12-01",
          prov: 1,
          production: 100,
          adjustments: 0,
          writeoff: 0,
          ptIncome: 0,
          unearned: 0,
          insIncome: 0,
        },
      ],
      providers: [{ ProvNum: 1, Abbr: "DOC" }],
      range,
      source: "raw",
      sourceAt: null,
    });
    const b = buildProviderReport({
      days: [
        {
          day: "2026-12-01",
          prov: 7,
          production: 50,
          adjustments: 0,
          writeoff: 0,
          ptIncome: 0,
          unearned: 0,
          insIncome: 0,
        },
      ],
      providers: [{ ProvNum: 7, Abbr: "DOC" }],
      range,
      source: "raw",
      sourceAt: null,
    });
    expect(a.rows).toHaveLength(1);
    expect(b.rows).toHaveLength(1);
    expect(a.rows[0].production).toBe(100);
    expect(b.rows[0]).toMatchObject({ provNum: 7, production: 50 });
  });
  it("period totals stay authoritative when daily rounding differs", () => {
    const days = [1, 2, 3].map((d) => ({
      day: `2026-12-0${d}`,
      prov: 1,
      production: 0.005,
      adjustments: 0,
      writeoff: 0,
      ptIncome: 0,
      unearned: 0,
      insIncome: 0,
    }));
    const x = buildProviderReport({
      days,
      providers: [],
      range,
      source: "ledger",
      sourceAt: null,
    });
    expect(x.totals.production).toBe(0.02);
    expect(x.daily?.reduce((s, d) => s + (d.production ?? 0), 0)).toBeCloseTo(
      0.03,
    );
  });
});

describe("finance reconciliation", () => {
  const base = {
    insplans: [{ PlanNum: 7, CarrierNum: 70 }],
    carriers: [{ CarrierNum: 70, CarrierName: "Synthetic Mutual" }],
    providerLabel: (n: number) => (n ? `P${n}` : "No Provider"),
  };
  it("one row per split, carrier via received claimproc, blank when unresolved, fallbacks", () => {
    const f = buildFinance({
      ...base,
      splits: [
        {
          SplitNum: 1,
          PayNum: 1,
          PatNum: 10,
          ProvNum: 1,
          DatePay: "2026-12-02",
          SplitAmt: 60,
          ProcNum: 100,
        },
        {
          SplitNum: 2,
          PayNum: 1,
          PatNum: 10,
          ProvNum: 2,
          DatePay: "2026-12-02",
          SplitAmt: 40,
          ProcNum: 0,
        },
        {
          SplitNum: 3,
          PayNum: 2,
          PatNum: 11,
          ProvNum: 1,
          DatePay: "2026-12-01",
          SplitAmt: 15.5,
          ProcNum: 999,
        },
      ],
      payments: [
        { PayNum: 1, payType: "Check", CheckNum: "20" },
        { PayNum: 2, payType: "Cash", CheckNum: "" },
      ],
      paymentsInRange: [
        {
          PayNum: 3,
          PatNum: 12,
          PayDate: "2026-12-03",
          PayAmt: 80,
          payType: "Check",
          CheckNum: "5",
        },
        {
          PayNum: 4,
          PatNum: 13,
          PayDate: "2026-12-04",
          PayAmt: 9,
          payType: "Check",
          CheckNum: "9",
        },
      ],
      payNumsWithSplits: new Set([1, 2]),
      failedSplitLookups: new Set([4]),
      claimprocs: [
        { ProcNum: 100, Status: 6, PlanNum: 999 },
        { ProcNum: 100, Status: 1, PlanNum: 7 },
      ],
    });
    expect(f.groups.map((g) => g.label)).toEqual(["Cash", "Check"]);
    const check = f.groups[1];
    expect(check.rows.map((r) => r.checkNum)).toEqual(["20", "20", "5", "9"]);
    expect(check.rows.find((r) => r.splitNum === 1)?.carrier).toBe(
      "Synthetic Mutual",
    );
    expect(check.rows.find((r) => r.splitNum === 2)?.carrier).toBe("");
    expect(f.groups[0].rows[0].carrier).toBe("");
    expect(check.rows.find((r) => r.payNum === 3)?.kind).toBe(
      "payment_without_splits",
    );
    expect(check.rows.find((r) => r.payNum === 4)?.kind).toBe(
      "split_detail_unavailable",
    );
    expect(check.subtotal).toBe(189);
    expect(f.total).toBe(204.5);
    expect(f.rowCount).toBe(5);
  });
});

describe("CSV", () => {
  it("escapes quotes, commas, newlines and formula prefixes; keeps negatives numeric", () => {
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("-100.00")).toBe("-100.00");
    expect(csvCell(null)).toBe("");
  });
  it("provider CSV: column order, selection, totals at cent precision", () => {
    const range = { from: "2026-12-01", to: "2026-12-31" };
    const r = buildProviderReport({
      days: rawProviderDays(example, range),
      providers: [
        { ProvNum: 1, Abbr: 'Dr "Q", DDS' },
        { ProvNum: 2, Abbr: "B" },
      ],
      range,
      source: "raw",
      sourceAt: null,
    });
    const csv = providerCsv(r.rows, new Set([1]));
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe(PROVIDER_COLUMNS.join(","));
    expect(lines[1]).toBe(
      '"Dr ""Q"", DDS",1000.00,-100.00,-50.00,850.00,200.00,25.00,150.00,375.00',
    );
    expect(lines[2]).toBe(
      "Total (selected),1000.00,-100.00,-50.00,850.00,200.00,25.00,150.00,375.00",
    );
    expect(providerCsv(r.rows, new Set()).trim().split("\r\n")[1]).toMatch(
      /^Total \(selected\),0\.00/,
    );
  });
  it("finance CSV has subtotals and a grand total", () => {
    const f = buildFinance({
      splits: [
        {
          SplitNum: 1,
          PayNum: 1,
          DatePay: "2026-12-02",
          SplitAmt: 10.1,
          PatNum: 1,
        },
        {
          SplitNum: 2,
          PayNum: 1,
          DatePay: "2026-12-02",
          SplitAmt: 0.2,
          PatNum: 1,
        },
      ],
      payments: [{ PayNum: 1, payType: "Visa, MC" }],
      paymentsInRange: [],
      payNumsWithSplits: new Set([1]),
      failedSplitLookups: new Set(),
      claimprocs: [],
      insplans: [],
      carriers: [],
      providerLabel: () => "No Provider",
    });
    const lines = financeCsv(f).trim().split("\r\n");
    expect(lines[0]).toBe(FINANCE_COLUMNS.join(","));
    expect(lines[1]).toBe('"Visa, MC",2026-12-02,,1,No Provider,,10.10,Split');
    expect(lines[3]).toBe('"Subtotal: Visa, MC",,,,,,10.30,');
    expect(lines[4]).toBe("Grand total,,,,,,10.30,");
  });
});

describe("dates and ranges", () => {
  it("practice-time boundaries", () => {
    // 03:00 UTC on Dec 1 is still Nov 30 in New York.
    expect(
      practiceToday(new Date("2026-12-01T03:00:00Z"), "America/New_York"),
    ).toBe("2026-11-30");
    expect(day("2026-12-31 23:59:59")).toBe("2026-12-31");
    expect(day("0001-01-01")).toBeNull();
  });
  it("presets resolve to concrete inclusive ranges", () => {
    expect(presetRange("today", "2026-12-23")).toEqual({
      from: "2026-12-23",
      to: "2026-12-23",
    });
    expect(presetRange("yesterday", "2026-01-01")).toEqual({
      from: "2025-12-31",
      to: "2025-12-31",
    });
    expect(presetRange("last-month", "2026-03-15")).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(presetRange("ytd", "2026-03-15")).toEqual({
      from: "2026-01-01",
      to: "2026-03-15",
    });
    expect(presetRange("all", "2026-03-15")).toEqual({ from: null, to: null });
  });
  it("parses requests: custom wins, swapped bounds fixed, bad dates rejected", () => {
    const now = new Date("2026-12-23T15:00:00Z");
    expect(
      parseRangeRequest(
        { from: "2026-12-10", to: "2026-12-01" },
        now,
        "America/New_York",
      ),
    ).toEqual({
      kind: "custom",
      range: { from: "2026-12-01", to: "2026-12-10" },
    });
    expect(
      parseRangeRequest({ from: "2026-02-30" }, now, "UTC"),
    ).toHaveProperty("error");
    expect(parseRangeRequest({ preset: "nope" }, now, "UTC")).toHaveProperty(
      "error",
    );
    expect(parseRangeRequest({}, now, "UTC")).toMatchObject({
      kind: "preset",
      preset: "all",
    });
  });
});

describe("feature-flag filtering", () => {
  it("removes extended sections when FEATURE_EXTENDED_TABS=false", () => {
    const rep = buildOfficeReport(input(example));
    const off = filterSections({ meta: {}, ...rep }, false);
    for (const k of [
      "patients",
      "scheduling",
      "clinical",
      "insurance",
      "comms",
      "admin",
    ])
      expect(off).not.toHaveProperty(k);
    for (const k of ["meta", "financial", "finance", "providerReport"])
      expect(off).toHaveProperty(k);
    expect(filterSections(rep, true)).toHaveProperty("patients");
  });
});

describe("dashboard sections", () => {
  it("excludes Planned appointments from booked panels and shows patient numbers only", () => {
    const rep = buildOfficeReport(
      input({
        patients: [
          {
            PatNum: 1,
            LName: "Synthetic",
            FName: "Person",
            Birthdate: "2000-12-24",
            State: "ny",
            PatStatus: "Patient",
          },
        ],
        appointments: [
          {
            AptNum: 1,
            PatNum: 1,
            AptStatus: "Planned",
            AptDateTime: "2026-12-05 09:00:00",
          },
          {
            AptNum: 2,
            PatNum: 1,
            AptStatus: "Complete",
            AptDateTime: "2026-12-04 10:00:00",
            IsNewPatient: "true",
          },
          {
            AptNum: 3,
            PatNum: 1,
            AptStatus: "Broken",
            AptDateTime: "2026-12-03 11:00:00",
          },
        ],
      }),
    );
    expect(rep.scheduling.count).toBe(2);
    expect(rep.scheduling.bookedMonth).toEqual([
      { label: "2026-12", value: 2 },
    ]);
    expect(rep.scheduling.completionPct).toBe(50);
    expect(rep.scheduling.newPatientFlags).toBe(1);
    expect(rep.patients.roster[0]).toMatchObject({
      patNum: 1,
      age: 25,
      state: "ny",
    });
    expect(JSON.stringify(rep.patients)).not.toContain("Synthetic");
    expect(rep.patients.ageBands.find((b) => b.label === "18–34")?.value).toBe(
      1,
    );
  });
});

describe("stage 3 review regressions", () => {
  it("unavailable raw resources make provider columns and dependent totals null; empty ones give genuine zeros", () => {
    const missingSplits = input(example);
    missingSplits.available.paysplits = false;
    const a = buildOfficeReport(missingSplits).providerReport;
    expect(a.unavailable).toEqual(["ptIncome", "unearned"]);
    expect(a.rows[0]).toMatchObject({
      production: 1000,
      totProd: 850,
      ptIncome: null,
      unearned: null,
      insIncome: 150,
      totalIncome: null,
    });
    expect(a.totals.totalIncome).toBeNull();
    // Retrieved but genuinely empty: zero, not unavailable.
    const empty = buildOfficeReport(
      input({ ...example, paysplits: [] }),
    ).providerReport;
    expect(empty.unavailable).toEqual([]);
    expect(empty.rows[0]).toMatchObject({
      ptIncome: 0,
      unearned: 0,
      totalIncome: 150,
    });
    // Production unavailable: days worked unknown too.
    const noProcs = input(example);
    noProcs.available.procedurelogs = false;
    const b = buildOfficeReport(noProcs).providerReport;
    expect(b.rows[0]).toMatchObject({
      production: null,
      totProd: null,
      daysWorked: null,
    });
  });

  it("null propagates through selection totals and CSV", () => {
    const i = input(example);
    i.available.claimprocs = false;
    const r = buildOfficeReport(i).providerReport;
    const t = selectionTotals(r.rows, new Set([1]));
    expect(t).toMatchObject({
      production: 1000,
      writeoff: null,
      insIncome: null,
      totProd: null,
      totalIncome: null,
      ptIncome: 200,
    });
    expect(selectionTotals(r.rows, new Set()).writeoff).toBe(0);
    const lines = providerCsv(r.rows, new Set([1]))
      .trim()
      .split("\r\n");
    expect(lines[1]).toBe(
      "DOC1,1000.00,-100.00,unavailable,unavailable,200.00,25.00,unavailable,unavailable",
    );
    expect(lines[2]).toBe(
      "Total (selected),1000.00,-100.00,unavailable,unavailable,200.00,25.00,unavailable,unavailable",
    );
  });

  it("outstanding estimate = estimated − paid, including received-but-underpaid claims", () => {
    const rep = buildOfficeReport(
      input({
        insplans: [{ PlanNum: 7, CarrierNum: 70 }],
        carriers: [{ CarrierNum: 70, CarrierName: "Synthetic Mutual" }],
        claims: [
          {
            ClaimNum: 1,
            PlanNum: 7,
            ClaimStatus: "S",
            DateService: "2026-12-02",
            ClaimFee: 150,
            InsPayEst: 100,
            InsPayAmt: 40,
          },
          {
            ClaimNum: 2,
            PlanNum: 7,
            ClaimStatus: "R",
            DateService: "2026-12-03",
            ClaimFee: 300,
            InsPayEst: 200,
            InsPayAmt: 150,
          },
          {
            ClaimNum: 3,
            PlanNum: 7,
            ClaimStatus: "R",
            DateService: "2026-12-04",
            ClaimFee: 100,
            InsPayEst: 80,
            InsPayAmt: 80,
          },
        ],
      }),
    ).insurance;
    expect(rep.outstandingEstimate).toBe(110);
    expect(rep.claimsTable.map((c) => c.gap)).toEqual([0, 50, 60]);
    expect(rep.claimsTable.reduce((s, c) => s + c.gap, 0)).toBe(
      rep.outstandingEstimate,
    );
    expect(rep.carrierExposure).toEqual([
      { label: "Synthetic Mutual", value: 110 },
    ]);
  });

  it("highest-value procedures span all statuses, ranked by ProcFee", () => {
    const rep = buildOfficeReport(
      input({
        procedurecodes: [
          {
            CodeNum: 9,
            ProcCode: "D2740",
            Descript: "Crown - porcelain/ceramic",
          },
        ],
        procedurelogs: [
          {
            ProcNum: 1,
            PatNum: 11,
            ProcStatus: "C",
            ProcFee: 120,
            Discount: 0,
            CodeNum: 9,
            ProcDate: "2026-12-02",
          },
          {
            ProcNum: 2,
            PatNum: 12,
            ProcStatus: "TP",
            ProcFee: 1350,
            Discount: 100,
            CodeNum: 9,
            ProcDate: "2026-12-03",
          },
        ],
      }),
    ).financial.topProcedures;
    expect(top(rep)).toEqual([
      {
        patNum: 12,
        status: "TP",
        fee: 1350,
        description: "Crown - porcelain/ceramic",
      },
      {
        patNum: 11,
        status: "C",
        fee: 120,
        description: "Crown - porcelain/ceramic",
      },
    ]);
  });
});

const top = (
  r: Array<{
    patNum: number | null;
    status: string;
    fee: number;
    description: string;
  }>,
) =>
  r.map(({ patNum, status, fee, description }) => ({
    patNum,
    status,
    fee,
    description,
  }));
