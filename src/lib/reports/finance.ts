/** Payment reconciliation: one row per paysplit, grouped by payment type. */
import {
  claimprocReceived,
  day,
  intKey,
  num,
  round2,
  type Row,
} from "@/lib/reports/normalize";

export type FinanceRow = {
  kind: "split" | "payment_without_splits" | "split_detail_unavailable";
  section: string;
  date: string | null;
  carrier: string;
  patNum: number | null;
  provider: string;
  checkNum: string;
  amount: number;
  payNum: number | null;
  splitNum: number | null;
};

export type FinanceGroup = {
  label: string;
  rows: FinanceRow[];
  subtotal: number;
};

export type FinanceReport = {
  groups: FinanceGroup[];
  total: number;
  rowCount: number;
  fallbackCount: number;
};

export function paymentTypeLabel(p: Row | undefined): string {
  if (!p) return "Unknown payment";
  const text = String(p.payType ?? p.PayTypeName ?? "").trim();
  if (text) return text;
  const n = intKey(p.PayType);
  if (n === 0) return "Income transfer";
  return n !== null ? `Payment type #${n}` : "Unknown payment type";
}

export function buildFinance(opts: {
  splits: Row[];
  /** Payments referenced by the splits, plus payments dated in range. */
  payments: Row[];
  /** Payments dated in range (for split-less fallbacks). */
  paymentsInRange: Row[];
  /** PayNums that have any stored split (any date). */
  payNumsWithSplits: Set<number>;
  /** PayNums whose split lookup failed during sync. */
  failedSplitLookups: Set<number>;
  claimprocs: Row[];
  insplans: Row[];
  carriers: Row[];
  providerLabel: (prov: number) => string;
}): FinanceReport {
  const payBy = new Map<number, Row>();
  for (const p of opts.payments) {
    const k = intKey(p.PayNum);
    if (k !== null) payBy.set(k, p);
  }
  const plans = new Map<number, Row>();
  for (const p of opts.insplans) {
    const k = intKey(p.PlanNum);
    if (k !== null) plans.set(k, p);
  }
  const carriers = new Map<number, string>();
  for (const c of opts.carriers) {
    const k = intKey(c.CarrierNum);
    if (k !== null) carriers.set(k, String(c.CarrierName ?? "").trim());
  }
  const cpByProc = new Map<number, Row[]>();
  for (const cp of opts.claimprocs) {
    const k = intKey(cp.ProcNum);
    if (k === null || k === 0) continue;
    const list = cpByProc.get(k) ?? [];
    list.push(cp);
    cpByProc.set(k, list);
  }
  const carrierFor = (procNum: number | null): string => {
    if (!procNum) return "";
    const cps = cpByProc.get(procNum);
    if (!cps?.length) return "";
    const cp = cps.find((c) => claimprocReceived(c.Status)) ?? cps[0];
    const plan = plans.get(intKey(cp.PlanNum) ?? -1);
    if (!plan) return "";
    return carriers.get(intKey(plan.CarrierNum) ?? -1) ?? "";
  };

  const rows: FinanceRow[] = opts.splits.map((s) => {
    const payNum = intKey(s.PayNum);
    const pay = payNum !== null ? payBy.get(payNum) : undefined;
    return {
      kind: "split",
      section: paymentTypeLabel(pay),
      date: day(s.DatePay),
      carrier: carrierFor(intKey(s.ProcNum)),
      patNum: intKey(s.PatNum),
      provider: opts.providerLabel(intKey(s.ProvNum) ?? 0),
      checkNum: String(pay?.CheckNum ?? "").trim(),
      amount: round2(num(s.SplitAmt)),
      payNum,
      splitNum: intKey(s.SplitNum),
    };
  });
  for (const p of opts.paymentsInRange) {
    const payNum = intKey(p.PayNum);
    if (payNum === null || opts.payNumsWithSplits.has(payNum)) continue;
    const failed = opts.failedSplitLookups.has(payNum);
    rows.push({
      kind: failed ? "split_detail_unavailable" : "payment_without_splits",
      section: paymentTypeLabel(p),
      date: day(p.PayDate),
      carrier: "",
      patNum: intKey(p.PatNum),
      provider: failed ? "Split detail unavailable" : "Payment has no splits",
      checkNum: String(p.CheckNum ?? "").trim(),
      amount: round2(num(p.PayAmt)),
      payNum,
      splitNum: null,
    });
  }
  rows.sort(
    (a, b) =>
      a.section.localeCompare(b.section) ||
      (a.date ?? "").localeCompare(b.date ?? "") ||
      a.checkNum.localeCompare(b.checkNum, undefined, { numeric: true }) ||
      (a.splitNum ?? 0) - (b.splitNum ?? 0),
  );
  const groups: FinanceGroup[] = [];
  for (const r of rows) {
    let g = groups[groups.length - 1];
    if (!g || g.label !== r.section) {
      g = { label: r.section, rows: [], subtotal: 0 };
      groups.push(g);
    }
    g.rows.push(r);
  }
  let total = 0;
  for (const g of groups) {
    const cents = g.rows.reduce((s, r) => s + Math.round(r.amount * 100), 0);
    g.subtotal = cents / 100;
    total += cents;
  }
  return {
    groups,
    total: total / 100,
    rowCount: rows.length,
    fallbackCount: rows.filter((r) => r.kind !== "split").length,
  };
}
