/**
 * Office report sections, computed deterministically from stored rows of one
 * published generation. Dated resources arrive already limited to the range
 * (inclusive practice-calendar dates); census/reference resources arrive whole.
 */
import { buildFinance, type FinanceReport } from "@/lib/reports/finance";
import {
  ageOn,
  aptStatus,
  claimprocStatus,
  countBy,
  day,
  intKey,
  median,
  month,
  num,
  pct,
  procStatus,
  ratio,
  round2,
  type Row,
  sumBy,
  truthy,
} from "@/lib/reports/normalize";
import {
  COLUMN_SOURCES,
  MONEY_KEYS,
  buildProviderReport,
  type ProviderReport,
  providerDirectory,
  rawProviderDays,
} from "@/lib/reports/provider";

export const REPORT_FORMAT_VERSION = 3;

export type Range = { from: string | null; to: string | null };
export type Bar = { label: string; value: number };

export const DATED_RESOURCES: Record<string, string> = {
  appointments: "AptDateTime",
  procedurelogs: "ProcDate",
  claims: "DateService",
  claimprocs: "DateCP",
  payments: "PayDate",
  paysplits: "DatePay",
  adjustments: "AdjDate",
  commlogs: "CommDateTime",
  statements: "DateSent",
  documents: "DateCreated",
  labcases: "DateTimeCreated",
  securitylogs: "LogDateTime",
};

export type ReportInput = {
  office: string;
  range: Range;
  asOf: string;
  rows: Record<string, Row[]>;
  /** false when a resource failed or was never retrieved (not the same as empty). */
  available: Record<string, boolean>;
  finance: {
    payments: Row[];
    payNumsWithSplits: Set<number>;
    failedSplitLookups: Set<number>;
    joinClaimprocs: Row[];
  };
  documentSampling: string | null;
};

type Section = { missing: string[] };

export type OfficeReport = {
  formatVersion: number;
  range: Range;
  patients: Section & {
    count: number | null;
    medianAge: number | null;
    ageMin: number | null;
    ageMax: number | null;
    /** Nonempty WirelessPhone (original measure). */
    withMobile: number | null;
    /** Nonempty Email (original measure). */
    withEmail: number | null;
    /** Nonempty HmPhone (original measure). */
    withHomePhone: number | null;
    /** Distinct primary-provider labels on patients, incl. the unassigned bucket (original measure). */
    providerCount: number | null;
    /** Non-hidden providers in the directory (additional measure). */
    activeProviders: number | null;
    /** Original chart: patients with nonempty Email / WirelessPhone / HmPhone. */
    contactFields: Bar[];
    ageBands: Bar[];
    providerLoad: Bar[];
    contactability: Bar[];
    states: Bar[];
    roster: Array<{
      patNum: number | null;
      status: string;
      age: number | null;
      provider: string;
      city: string;
      state: string;
      phone: string;
      billingType: string;
    }>;
    rosterAvailable: number;
  };
  scheduling: Section & {
    count: number | null;
    completionPct: number | null;
    brokenPct: number | null;
    hygiene: number | null;
    newPatientFlags: number | null;
    operatories: number | null;
    status: Bar[];
    bookedMonth: Bar[];
    startHour: Bar[];
    confirmation: Bar[];
    provider: Bar[];
    operatory: Bar[];
    newest: Array<{
      aptNum: number | null;
      patNum: number | null;
      dateTime: string;
      status: string;
      provider: string;
      operatory: string;
      confirmation: string;
      procedures: string;
    }>;
  };
  clinical: Section & {
    procedures: number | null;
    completed: number | null;
    planned: number | null;
    treatPlans: number | null;
    recalls: number | null;
    medications: number | null;
    status: Bar[];
    topCodes: Bar[];
    providerVolume: Bar[];
    byMonth: Bar[];
    recallStatus: Bar[];
    teeth: Bar[];
    recallTable: Array<{
      patNum: number | null;
      due: string | null;
      previous: string | null;
      interval: string;
      scheduled: string | null;
    }>;
    recallAvailable: number;
  };
  financial: Section & {
    completedProduction: number | null;
    plannedValue: number | null;
    acceptancePct: number | null;
    averageFee: number | null;
    completedCount: number | null;
    paymentCount: number | null;
    adjustmentCount: number | null;
    productionByProvider: Bar[];
    productionByMonth: Bar[];
    completedVsPlanned: Array<{
      month: string;
      completed: number;
      planned: number;
    }>;
    collectionsByMonth: Bar[];
    feeSchedules: Array<{
      feeSchedNum: number | null;
      description: string;
      type: string;
      hidden: boolean;
      fees: number;
    }>;
    topProcedures: Array<{
      procNum: number | null;
      patNum: number | null;
      date: string | null;
      code: string;
      description: string;
      status: string;
      provider: string;
      fee: number;
    }>;
  };
  finance: Section & FinanceReport;
  providerReport: ProviderReport;
  insurance: Section & {
    claims: number | null;
    billed: number | null;
    estimated: number | null;
    paid: number | null;
    outstandingEstimate: number | null;
    plans: number | null;
    carriers: number | null;
    benefitRules: number | null;
    estVsReceived: Array<{
      month: string;
      estimated: number;
      received: number;
    }>;
    claimStatus: Bar[];
    lineStatus: Bar[];
    carrierExposure: Bar[];
    benefitTypes: Bar[];
    claimsTable: Array<{
      claimNum: number | null;
      patNum: number | null;
      carrier: string;
      service: string | null;
      sent: string | null;
      status: string;
      billed: number;
      estimated: number;
      paid: number;
      gap: number;
    }>;
    claimsAvailable: number;
    plansTable: Array<{
      groupName: string;
      groupNum: string;
      carrier: string;
      planType: string;
      medical: boolean;
    }>;
    plansAvailable: number;
  };
  comms: Section & {
    documents: number | null;
    notesWithContent: number | null;
    labCases: number | null;
    commlogs: number | null;
    sheets: number | null;
    docCategories: Bar[];
    docPatients: Bar[];
    commsByMonth: Bar[];
    documentTable: Array<{
      docNum: number | null;
      patNum: number | null;
      description: string;
      category: string;
      created: string | null;
      fileName: string;
    }>;
    documentsAvailable: number;
    sampling: string | null;
  };
  admin: Section & {
    auditEntries: number | null;
    users: number | null;
    groups: number | null;
    providers: number | null;
    subscriptions: number | null;
    permissions: Bar[];
    sources: Bar[];
    providerTable: Array<{
      provNum: number | null;
      abbr: string;
      name: string;
      specialty: string;
      hidden: boolean;
    }>;
    operatoryTable: Array<{
      opNum: number | null;
      name: string;
      abbrev: string;
      hygiene: boolean;
      hidden: boolean;
    }>;
    subscriptionTable: Array<{ table: string; url: string; enabled: string }>;
    securityLog: Array<{
      id: number | null;
      when: string;
      permission: string;
      user: string;
      patNum: number | null;
      source: string;
      text: string;
    }>;
  };
};

const str = (v: unknown) =>
  v === null || v === undefined ? "" : String(v).trim();
const isProc = (r: Row, s: string) => procStatus(r.ProcStatus) === s;
const net = (r: Row) => num(r.ProcFee) - num(r.Discount);

export function buildOfficeReport(input: ReportInput): OfficeReport {
  const R = (name: string) => input.rows[name] ?? [];
  const ok = (name: string) => input.available[name] === true;
  const missingOf = (...names: string[]) => names.filter((n) => !ok(n));
  const when = <T>(names: string[], v: () => T): T | null =>
    names.every(ok) ? v() : null;

  const providers = R("providers");
  const dir = providerDirectory(providers);
  const provLabel = (v: unknown) => {
    const n = intKey(v) ?? 0;
    return dir.get(n)?.label ?? `Provider #${n}`;
  };
  const ops = new Map<number, string>();
  for (const o of R("operatories")) {
    const k = intKey(o.OperatoryNum);
    if (k !== null) ops.set(k, str(o.Abbrev) || str(o.OpName) || `Op #${k}`);
  }
  const opLabel = (v: unknown) => {
    const k = intKey(v);
    return k === null || k === 0 ? "No operatory" : (ops.get(k) ?? `Op #${k}`);
  };
  const codes = new Map<number, string>();
  const descripts = new Map<number, string>();
  for (const c of R("procedurecodes")) {
    const k = intKey(c.CodeNum);
    if (k !== null) {
      codes.set(k, str(c.ProcCode));
      descripts.set(k, str(c.Descript) || str(c.AbbrDesc));
    }
  }
  const codeOf = (p: Row) =>
    str(p.procCode) ||
    codes.get(intKey(p.CodeNum) ?? -1) ||
    `Code #${str(p.CodeNum)}`;
  const carriers = new Map<number, string>();
  for (const c of R("carriers")) {
    const k = intKey(c.CarrierNum);
    if (k !== null) carriers.set(k, str(c.CarrierName));
  }
  const plans = new Map<number, Row>();
  for (const p of R("insplans")) {
    const k = intKey(p.PlanNum);
    if (k !== null) plans.set(k, p);
  }
  const carrierOfPlan = (planNum: unknown) => {
    const p = plans.get(intKey(planNum) ?? -1);
    return p ? (carriers.get(intKey(p.CarrierNum) ?? -1) ?? "") : "";
  };

  // A. Patients
  const pats = R("patients");
  const ages = pats
    .map((p) => ageOn(p.Birthdate, input.asOf))
    .filter((a): a is number => a !== null);
  const band = (a: number) =>
    a < 18
      ? "0–17"
      : a < 35
        ? "18–34"
        : a < 50
          ? "35–49"
          : a < 65
            ? "50–64"
            : "65+";
  const filled = (v: unknown) => str(v).trim() !== "";
  const hasMobile = (p: Row) => filled(p.WirelessPhone);
  const hasEmail = (p: Row) => /@/.test(str(p.Email));
  const patProv = (p: Row) =>
    (intKey(p.PriProv) ?? 0) === 0 ? "Unassigned" : provLabel(p.PriProv);
  const patients: OfficeReport["patients"] = {
    missing: missingOf("patients"),
    count: when(["patients"], () => pats.length),
    medianAge: when(["patients"], () => median(ages)),
    ageMin: ages.length ? Math.min(...ages) : null,
    ageMax: ages.length ? Math.max(...ages) : null,
    withMobile: when(["patients"], () => pats.filter(hasMobile).length),
    withEmail: when(
      ["patients"],
      () => pats.filter((p) => filled(p.Email)).length,
    ),
    withHomePhone: when(
      ["patients"],
      () => pats.filter((p) => filled(p.HmPhone)).length,
    ),
    providerCount: when(["patients"], () => new Set(pats.map(patProv)).size),
    activeProviders: when(
      ["providers"],
      () => providers.filter((p) => !truthy(p.IsHidden)).length,
    ),
    contactFields: [
      { label: "Email", value: pats.filter((p) => filled(p.Email)).length },
      {
        label: "Wireless phone",
        value: pats.filter((p) => filled(p.WirelessPhone)).length,
      },
      {
        label: "Home phone",
        value: pats.filter((p) => filled(p.HmPhone)).length,
      },
    ],
    ageBands: ["0–17", "18–34", "35–49", "50–64", "65+"].map((label) => ({
      label,
      value: ages.filter((a) => band(a) === label).length,
    })),
    providerLoad: countBy(pats, patProv, 15),
    contactability: [
      {
        label: "Mobile and email",
        value: pats.filter((p) => hasMobile(p) && hasEmail(p)).length,
      },
      {
        label: "Mobile only",
        value: pats.filter((p) => hasMobile(p) && !hasEmail(p)).length,
      },
      {
        label: "Email only",
        value: pats.filter((p) => !hasMobile(p) && hasEmail(p)).length,
      },
      {
        label: "Neither",
        value: pats.filter((p) => !hasMobile(p) && !hasEmail(p)).length,
      },
    ],
    states: countBy(pats, (p) => str(p.State).toUpperCase() || "Unknown", 15),
    roster: [...pats]
      .sort((a, b) => num(a.PatNum) - num(b.PatNum))
      .slice(0, 50)
      .map((p) => ({
        patNum: intKey(p.PatNum),
        status: str(p.PatStatus),
        age: ageOn(p.Birthdate, input.asOf),
        provider: provLabel(p.PriProv),
        city: str(p.City),
        state: str(p.State),
        phone: str(p.WirelessPhone) || str(p.HmPhone),
        billingType: str(p.billingType) || str(p.BillingType),
      })),
    rosterAvailable: pats.length,
  };

  // B. Scheduling
  const apts = R("appointments");
  const booked = apts.filter(
    (a) =>
      !["Planned", "UnschedList", "PtNote", "PtNoteCompleted"].includes(
        aptStatus(a.AptStatus),
      ),
  );
  const st = (s: string) =>
    apts.filter((a) => aptStatus(a.AptStatus) === s).length;
  const completeN = st("Complete");
  const brokenN = st("Broken");
  const schedN = st("Scheduled");
  const scheduling: OfficeReport["scheduling"] = {
    missing: missingOf("appointments", "operatories"),
    count: when(["appointments"], () => booked.length),
    completionPct: when(["appointments"], () =>
      pct(completeN, completeN + brokenN + schedN),
    ),
    brokenPct: when(["appointments"], () =>
      pct(brokenN, completeN + brokenN + schedN),
    ),
    hygiene: when(
      ["appointments"],
      () => booked.filter((a) => truthy(a.IsHygiene)).length,
    ),
    newPatientFlags: when(
      ["appointments"],
      () => booked.filter((a) => truthy(a.IsNewPatient)).length,
    ),
    operatories: when(
      ["operatories"],
      () => R("operatories").filter((o) => !truthy(o.IsHidden)).length,
    ),
    status: countBy(apts, (a) => aptStatus(a.AptStatus)),
    bookedMonth: countBy(booked, (a) => month(a.AptDateTime)).sort((a, b) =>
      a.label.localeCompare(b.label),
    ),
    startHour: countBy(booked, (a) => {
      const m = /[ T](\d{2}):/.exec(str(a.AptDateTime));
      return m ? `${m[1]}:00` : null;
    }).sort((a, b) => a.label.localeCompare(b.label)),
    confirmation: countBy(
      apts,
      (a) => str(a.confirmed) || str(a.Confirmed) || "Unknown",
      12,
    ),
    provider: countBy(booked, (a) => provLabel(a.ProvNum), 15),
    operatory: countBy(booked, (a) => opLabel(a.Op), 15),
    newest: [...apts]
      .sort((a, b) => str(b.AptDateTime).localeCompare(str(a.AptDateTime)))
      .slice(0, 20)
      .map((a) => ({
        aptNum: intKey(a.AptNum),
        patNum: intKey(a.PatNum),
        dateTime: str(a.AptDateTime),
        status: aptStatus(a.AptStatus),
        provider: provLabel(a.ProvNum),
        operatory: opLabel(a.Op),
        confirmation: str(a.confirmed) || str(a.Confirmed),
        procedures: str(a.ProcDescript),
      })),
  };

  // C. Clinical
  const procs = R("procedurelogs");
  const recalls = R("recalls");
  const clinical: OfficeReport["clinical"] = {
    missing: missingOf("procedurelogs", "recalls", "treatplans", "medications"),
    procedures: when(["procedurelogs"], () => procs.length),
    completed: when(
      ["procedurelogs"],
      () => procs.filter((p) => isProc(p, "C")).length,
    ),
    planned: when(
      ["procedurelogs"],
      () => procs.filter((p) => isProc(p, "TP")).length,
    ),
    treatPlans: when(["treatplans"], () => R("treatplans").length),
    recalls: when(["recalls"], () => recalls.length),
    medications: when(["medications"], () => R("medications").length),
    status: countBy(procs, (p) => procStatus(p.ProcStatus)),
    topCodes: countBy(procs, codeOf, 15),
    providerVolume: countBy(procs, (p) => provLabel(p.ProvNum), 15),
    byMonth: countBy(procs, (p) => month(p.ProcDate)).sort((a, b) =>
      a.label.localeCompare(b.label),
    ),
    recallStatus: countBy(recalls, (r) =>
      truthy(r.IsDisabled)
        ? "Disabled"
        : day(r.DateScheduled)
          ? "Scheduled"
          : day(r.DateDue) && (day(r.DateDue) as string) < input.asOf
            ? "Past due"
            : "Due later",
    ),
    teeth: countBy(procs, (p) => str(p.ToothNum) || null, 32),
    recallTable: [...recalls]
      .sort((a, b) => str(a.DateDue).localeCompare(str(b.DateDue)))
      .slice(0, 25)
      .map((r) => ({
        patNum: intKey(r.PatNum),
        due: day(r.DateDue),
        previous: day(r.DatePrevious),
        interval: str(r.RecallInterval),
        scheduled: day(r.DateScheduled),
      })),
    recallAvailable: recalls.length,
  };

  // D. Financial (legacy dashboard definitions: fee minus discount)
  const comp = procs.filter((p) => isProc(p, "C"));
  const tp = procs.filter((p) => isProc(p, "TP"));
  const compSum = comp.reduce((s, p) => s + net(p), 0);
  const tpSum = tp.reduce((s, p) => s + net(p), 0);
  const months = new Map<string, { completed: number; planned: number }>();
  for (const p of [...comp, ...tp]) {
    const m = month(p.ProcDate);
    if (!m) continue;
    const x = months.get(m) ?? { completed: 0, planned: 0 };
    if (isProc(p, "C")) x.completed += net(p);
    else x.planned += net(p);
    months.set(m, x);
  }
  const feeCount = new Map<number, number>();
  for (const f of R("fees")) {
    const k = intKey(f.FeeSched);
    if (k !== null) feeCount.set(k, (feeCount.get(k) ?? 0) + 1);
  }
  const financial: OfficeReport["financial"] = {
    missing: missingOf("procedurelogs", "payments", "adjustments"),
    completedProduction: when(["procedurelogs"], () => round2(compSum)),
    plannedValue: when(["procedurelogs"], () => round2(tpSum)),
    acceptancePct: when(["procedurelogs"], () => pct(compSum, compSum + tpSum)),
    averageFee: when(["procedurelogs"], () => ratio(compSum, comp.length)),
    completedCount: when(["procedurelogs"], () => comp.length),
    paymentCount: when(["payments"], () => R("payments").length),
    adjustmentCount: when(["adjustments"], () => R("adjustments").length),
    productionByProvider: sumBy(comp, (p) => provLabel(p.ProvNum), net).sort(
      (a, b) => b.value - a.value,
    ),
    productionByMonth: sumBy(comp, (p) => month(p.ProcDate), net).sort((a, b) =>
      a.label.localeCompare(b.label),
    ),
    completedVsPlanned: [...months]
      .map(([m, v]) => ({
        month: m,
        completed: round2(v.completed),
        planned: round2(v.planned),
      }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    collectionsByMonth: sumBy(
      R("payments"),
      (p) => month(p.PayDate),
      (p) => num(p.PayAmt),
    ).sort((a, b) => a.label.localeCompare(b.label)),
    feeSchedules: R("feescheds").map((f) => ({
      feeSchedNum: intKey(f.FeeSchedNum),
      description: str(f.Description),
      type: str(f.FeeSchedType),
      hidden: truthy(f.IsHidden),
      fees: feeCount.get(intKey(f.FeeSchedNum) ?? -1) ?? 0,
    })),
    // Across all statuses, ranked by gross ProcFee.
    topProcedures: [...procs]
      .sort(
        (a, b) =>
          num(b.ProcFee) - num(a.ProcFee) || num(a.ProcNum) - num(b.ProcNum),
      )
      .slice(0, 15)
      .map((p) => ({
        procNum: intKey(p.ProcNum),
        patNum: intKey(p.PatNum),
        date: day(p.ProcDate),
        code: codeOf(p),
        description:
          str(p.descript) ||
          descripts.get(intKey(p.CodeNum) ?? -1) ||
          str(p.ProcDescript),
        status: procStatus(p.ProcStatus),
        provider: provLabel(p.ProvNum),
        fee: round2(num(p.ProcFee)),
      })),
  };

  // E. Finance reconciliation
  const finance: OfficeReport["finance"] = {
    missing: missingOf("paysplits", "payments", "carriers", "insplans"),
    ...buildFinance({
      splits: R("paysplits"),
      payments: input.finance.payments,
      paymentsInRange: R("payments"),
      payNumsWithSplits: input.finance.payNumsWithSplits,
      failedSplitLookups: input.finance.failedSplitLookups,
      claimprocs: input.finance.joinClaimprocs,
      insplans: R("insplans"),
      carriers: R("carriers"),
      providerLabel: (n) => provLabel(n),
    }),
  };

  // F. Provider report — raw fallback (the ledger is applied at read time).
  const rawMissing = missingOf(
    "procedurelogs",
    "adjustments",
    "claimprocs",
    "paysplits",
  );
  const providerReport = buildProviderReport({
    days: rawProviderDays(
      {
        procedurelogs: procs,
        adjustments: R("adjustments"),
        claimprocs: R("claimprocs"),
        paysplits: R("paysplits"),
      },
      input.range,
    ),
    providers,
    range: input.range,
    source: "raw",
    sourceAt: null,
    unavailable: MONEY_KEYS.filter((k) => !ok(COLUMN_SOURCES[k])),
    warnings: rawMissing.length
      ? [
          `Raw data unavailable for ${rawMissing.join(", ")}; dependent columns and totals are shown as unavailable, not zero.`,
        ]
      : [],
  });

  // G. Insurance
  const claims = R("claims");
  const cps = R("claimprocs");
  const claimCarrier = (c: Row) => carrierOfPlan(c.PlanNum);
  // Outstanding estimate = estimated − paid on every claim (same as the row gap),
  // including received claims that were underpaid.
  const gapOf = (c: Row) => num(c.InsPayEst) - num(c.InsPayAmt);
  const estMonth = new Map<string, { estimated: number; received: number }>();
  for (const c of claims) {
    const m = month(c.DateService);
    if (!m) continue;
    const x = estMonth.get(m) ?? { estimated: 0, received: 0 };
    x.estimated += num(c.InsPayEst);
    x.received += num(c.InsPayAmt);
    estMonth.set(m, x);
  }
  const insurance: OfficeReport["insurance"] = {
    missing: missingOf(
      "claims",
      "claimprocs",
      "insplans",
      "carriers",
      "benefits",
    ),
    claims: when(["claims"], () => claims.length),
    billed: when(["claims"], () =>
      round2(claims.reduce((s, c) => s + num(c.ClaimFee), 0)),
    ),
    estimated: when(["claims"], () =>
      round2(claims.reduce((s, c) => s + num(c.InsPayEst), 0)),
    ),
    paid: when(["claims"], () =>
      round2(claims.reduce((s, c) => s + num(c.InsPayAmt), 0)),
    ),
    outstandingEstimate: when(["claims"], () =>
      round2(claims.reduce((s, c) => s + gapOf(c), 0)),
    ),
    plans: when(["insplans"], () => R("insplans").length),
    carriers: when(["carriers"], () => R("carriers").length),
    benefitRules: when(["benefits"], () => R("benefits").length),
    estVsReceived: [...estMonth]
      .map(([m, v]) => ({
        month: m,
        estimated: round2(v.estimated),
        received: round2(v.received),
      }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    claimStatus: countBy(claims, (c) => str(c.ClaimStatus) || "Unknown"),
    lineStatus: countBy(cps, (c) => claimprocStatus(c.Status)),
    carrierExposure: sumBy(
      claims,
      (c) => claimCarrier(c) || "Unresolved carrier",
      gapOf,
    )
      .sort((a, b) => b.value - a.value)
      .slice(0, 15),
    benefitTypes: countBy(
      R("benefits"),
      (b) => str(b.BenefitType) || "Unknown",
      12,
    ),
    claimsTable: [...claims]
      .sort((a, b) => str(b.DateService).localeCompare(str(a.DateService)))
      .slice(0, 25)
      .map((c) => ({
        claimNum: intKey(c.ClaimNum),
        patNum: intKey(c.PatNum),
        carrier: claimCarrier(c),
        service: day(c.DateService),
        sent: day(c.DateSent),
        status: str(c.ClaimStatus),
        billed: round2(num(c.ClaimFee)),
        estimated: round2(num(c.InsPayEst)),
        paid: round2(num(c.InsPayAmt)),
        gap: round2(gapOf(c)),
      })),
    claimsAvailable: claims.length,
    plansTable: R("insplans")
      .slice(0, 25)
      .map((p) => ({
        groupName: str(p.GroupName),
        groupNum: str(p.GroupNum),
        carrier: carriers.get(intKey(p.CarrierNum) ?? -1) ?? "",
        planType: str(p.PlanType) || "Category percentage",
        medical: truthy(p.IsMedical),
      })),
    plansAvailable: R("insplans").length,
  };

  // H. Comms & documents (metadata only)
  const docs = R("documents");
  const notes = R("patientnotes").filter((n) =>
    ["FamFinancial", "Medical", "Service", "MedicalComp", "Treatment"].some(
      (k) => str(n[k]) !== "",
    ),
  );
  const comms: OfficeReport["comms"] = {
    missing: missingOf(
      "documents",
      "patientnotes",
      "labcases",
      "commlogs",
      "sheets",
    ),
    documents: when(["documents"], () => docs.length),
    notesWithContent: when(["patientnotes"], () => notes.length),
    labCases: when(["labcases"], () => R("labcases").length),
    commlogs: when(["commlogs"], () => R("commlogs").length),
    sheets: when(["sheets"], () => R("sheets").length),
    docCategories: countBy(
      docs,
      (d) => str(d.docCategory) || str(d.DocCategory) || "Unknown",
      12,
    ),
    docPatients: countBy(docs, (d) => str(d.PatNum) || null, 12),
    commsByMonth: countBy(R("commlogs"), (c) => month(c.CommDateTime)).sort(
      (a, b) => a.label.localeCompare(b.label),
    ),
    documentTable: [...docs]
      .sort((a, b) => str(b.DateCreated).localeCompare(str(a.DateCreated)))
      .slice(0, 25)
      .map((d) => ({
        docNum: intKey(d.DocNum),
        patNum: intKey(d.PatNum),
        description: str(d.Description),
        category: str(d.docCategory) || str(d.DocCategory),
        created: day(d.DateCreated),
        fileName: str(d.FileName),
      })),
    documentsAvailable: docs.length,
    sampling: input.documentSampling,
  };

  // I. Admin & system (read-only listing)
  const sec = R("securitylogs");
  const admin: OfficeReport["admin"] = {
    missing: missingOf(
      "securitylogs",
      "userods",
      "usergroups",
      "providers",
      "subscriptions",
    ),
    auditEntries: when(["securitylogs"], () => sec.length),
    users: when(["userods"], () => R("userods").length),
    groups: when(["usergroups"], () => R("usergroups").length),
    providers: when(["providers"], () => providers.length),
    subscriptions: when(["subscriptions"], () => R("subscriptions").length),
    permissions: countBy(sec, (s) => str(s.PermType) || "Unknown", 15),
    sources: countBy(sec, (s) => str(s.LogSource) || "Unknown", 10),
    providerTable: providers.map((p) => ({
      provNum: intKey(p.ProvNum),
      abbr: str(p.Abbr),
      name: [p.FName, p.LName].map(str).filter(Boolean).join(" "),
      specialty: str(p.Specialty),
      hidden: truthy(p.IsHidden),
    })),
    operatoryTable: R("operatories").map((o) => ({
      opNum: intKey(o.OperatoryNum),
      name: str(o.OpName),
      abbrev: str(o.Abbrev),
      hygiene: truthy(o.IsHygiene),
      hidden: truthy(o.IsHidden),
    })),
    subscriptionTable: R("subscriptions").map((s) => ({
      table: str(s.WatchTable),
      url: str(s.EndPointUrl),
      enabled: str(s.SubscriptionStatus) || str(s.Enabled),
    })),
    securityLog: [...sec]
      .sort((a, b) => str(b.LogDateTime).localeCompare(str(a.LogDateTime)))
      .slice(0, 15)
      .map((s) => ({
        id: intKey(s.SecurityLogNum),
        when: str(s.LogDateTime),
        permission: str(s.PermType),
        user: str(s.UserNum),
        patNum: intKey(s.PatNum) || null,
        source: str(s.LogSource),
        text: str(s.LogText).slice(0, 200),
      })),
  };

  return {
    formatVersion: REPORT_FORMAT_VERSION,
    range: input.range,
    patients,
    scheduling,
    clinical,
    financial,
    finance,
    providerReport,
    insurance,
    comms,
    admin,
  };
}

/** Sections hidden when FEATURE_EXTENDED_TABS=false. */
export const EXTENDED_SECTIONS = [
  "patients",
  "scheduling",
  "clinical",
  "insurance",
  "comms",
  "admin",
] as const;

export function filterSections<T extends Record<string, unknown>>(
  report: T,
  extended: boolean,
): T {
  if (extended) return report;
  const out = { ...report };
  for (const k of EXTENDED_SECTIONS) delete out[k];
  return out;
}
