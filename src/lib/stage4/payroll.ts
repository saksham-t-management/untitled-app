/**
 * Payroll reporting inputs (not compensation or payroll submission):
 * calendar settings, periods, freeze timing and comparisons. Pure.
 */
import { csvCell, cents } from "@/lib/reports/csv";
import type { ProviderRow } from "@/lib/reports/provider";
import {
  addDays,
  addMonths,
  daysBetween,
  monthBounds,
  monthOf,
} from "@/lib/stage4/time";
import { isHhmm } from "@/lib/stage4Settings";

export type PayPeriodMode =
  | { mode: "none" }
  | { mode: "weekly"; anchor: string }
  | { mode: "biweekly"; anchor: string }
  | { mode: "semimonthly"; days: [number, number] }
  | { mode: "explicit"; periods: Array<{ from: string; to: string }> };

export type PayrollSettings = {
  monthlyFreezeDay: number;
  monthlyFreezeTime: string;
  payPeriod: PayPeriodMode;
  periodFreezeDays: number;
  periodFreezeTime: string;
};

export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = {
  monthlyFreezeDay: 1,
  monthlyFreezeTime: "06:00",
  payPeriod: { mode: "none" },
  periodFreezeDays: 1,
  periodFreezeTime: "06:00",
};

const isDate = (s: unknown): s is string =>
  typeof s === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const intIn = (v: unknown, lo: number, hi: number, name: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi)
    throw new Error(`${name} must be a whole number from ${lo} to ${hi}.`);
  return n;
};

export const MAX_PERIOD_DAYS = 62;

export function validatePayrollSettings(input: unknown): PayrollSettings {
  const o = {
    ...DEFAULT_PAYROLL_SETTINGS,
    ...((input ?? {}) as Record<string, unknown>),
  } as Record<string, unknown>;
  const monthlyFreezeDay = intIn(
    o.monthlyFreezeDay,
    1,
    28,
    "Monthly freeze day",
  );
  const periodFreezeDays = intIn(
    o.periodFreezeDays,
    1,
    14,
    "Pay-period freeze delay (days)",
  );
  for (const k of ["monthlyFreezeTime", "periodFreezeTime"] as const)
    if (!isHhmm(o[k])) throw new Error(`${k} must be HH:MM.`);
  const pp = (o.payPeriod ?? { mode: "none" }) as Record<string, unknown>;
  let payPeriod: PayPeriodMode;
  switch (pp.mode) {
    case "none":
      payPeriod = { mode: "none" };
      break;
    case "weekly":
    case "biweekly":
      if (!isDate(pp.anchor))
        throw new Error("Pay-period anchor must be a date.");
      payPeriod = { mode: pp.mode, anchor: pp.anchor };
      break;
    case "semimonthly": {
      const d = Array.isArray(pp.days) ? pp.days : [];
      const a = intIn(d[0], 1, 28, "First start day");
      const b = intIn(d[1], 1, 28, "Second start day");
      if (a === b) throw new Error("Semimonthly start days must be different.");
      payPeriod = {
        mode: "semimonthly",
        days: [Math.min(a, b), Math.max(a, b)],
      };
      break;
    }
    case "explicit": {
      const list = Array.isArray(pp.periods) ? pp.periods : [];
      const periods = list.map((p, i) => {
        const x = p as { from?: unknown; to?: unknown };
        if (!isDate(x.from) || !isDate(x.to))
          throw new Error(`Period ${i + 1} needs from/to dates.`);
        if (x.from > x.to)
          throw new Error(`Period ${i + 1} ends before it starts.`);
        if (daysBetween(x.from, x.to) + 1 > MAX_PERIOD_DAYS)
          throw new Error(
            `Period ${i + 1} is longer than ${MAX_PERIOD_DAYS} days.`,
          );
        return { from: x.from, to: x.to };
      });
      periods.sort((a, b) => a.from.localeCompare(b.from));
      for (let i = 1; i < periods.length; i++)
        if (periods[i].from <= periods[i - 1].to)
          throw new Error("Explicit pay periods overlap.");
      payPeriod = { mode: "explicit", periods };
      break;
    }
    default:
      throw new Error("Unknown pay-period mode.");
  }
  return {
    monthlyFreezeDay,
    monthlyFreezeTime: o.monthlyFreezeTime as string,
    payPeriod,
    periodFreezeDays,
    periodFreezeTime: o.periodFreezeTime as string,
  };
}

export type PayrollPeriod = {
  kind: "month" | "payperiod" | "custom";
  key: string;
  from: string;
  to: string;
  label: string;
};

export const monthPeriod = (m: string): PayrollPeriod => {
  const b = monthBounds(m);
  return {
    kind: "month",
    key: `month:${m}`,
    from: b.first,
    to: b.last,
    label: m,
  };
};
export const payPeriod = (from: string, to: string): PayrollPeriod => ({
  kind: "payperiod",
  key: `payperiod:${from}..${to}`,
  from,
  to,
  label: `${from} – ${to}`,
});
export const customPeriod = (from: string, to: string): PayrollPeriod => ({
  kind: "custom",
  key: `custom:${from}..${to}`,
  from,
  to,
  label: `${from} – ${to}`,
});

/** Pay periods intersecting [from, to]. */
export function payPeriodsBetween(
  s: PayrollSettings,
  from: string,
  to: string,
): PayrollPeriod[] {
  const pp = s.payPeriod;
  const out: PayrollPeriod[] = [];
  if (pp.mode === "weekly" || pp.mode === "biweekly") {
    const len = pp.mode === "weekly" ? 7 : 14;
    const k = Math.floor(daysBetween(pp.anchor, from) / len);
    for (
      let start = addDays(pp.anchor, k * len);
      start <= to;
      start = addDays(start, len)
    ) {
      const end = addDays(start, len - 1);
      if (end >= from) out.push(payPeriod(start, end));
    }
  } else if (pp.mode === "semimonthly") {
    const [a, b] = pp.days;
    for (
      let m = addMonths(monthOf(from), -1);
      m <= monthOf(to);
      m = addMonths(m, 1)
    ) {
      const d = (mm: string, day: number) =>
        `${mm}-${String(day).padStart(2, "0")}`;
      const p1 = payPeriod(d(m, a), addDays(d(m, b), -1));
      const p2 = payPeriod(d(m, b), addDays(d(addMonths(m, 1), a), -1));
      for (const p of [p1, p2]) if (p.to >= from && p.from <= to) out.push(p);
    }
  } else if (pp.mode === "explicit") {
    for (const p of pp.periods)
      if (p.to >= from && p.from <= to) out.push(payPeriod(p.from, p.to));
  }
  return out;
}

export function isConfiguredPayPeriod(
  s: PayrollSettings,
  from: string,
  to: string,
) {
  return payPeriodsBetween(s, from, to).some(
    (p) => p.from === from && p.to === to,
  );
}

/** Practice-local freeze date/time for a period. */
export function freezeWallTime(
  p: PayrollPeriod,
  s: PayrollSettings,
): { date: string; time: string } {
  if (p.kind === "month") {
    const next = addMonths(p.from.slice(0, 7), 1);
    return {
      date: `${next}-${String(s.monthlyFreezeDay).padStart(2, "0")}`,
      time: s.monthlyFreezeTime,
    };
  }
  return { date: addDays(p.to, s.periodFreezeDays), time: s.periodFreezeTime };
}

export type PayrollOffice = {
  slug: string;
  code: string;
  name: string;
  available: boolean;
  reason: string | null;
  source: "ledger" | "raw" | "none";
  sourceAt: string | null;
  warnings: string[];
  rows: ProviderRow[];
  totals: Omit<ProviderRow, "provNum" | "label" | "hidden"> | null;
  daily: Array<Record<string, unknown>> | null;
  stale?: boolean;
};

export type PayrollReport = {
  version: 1;
  period: PayrollPeriod;
  generatedAt: string;
  source: "current" | "frozen";
  frozen: {
    artifactId: number;
    capturedAt: string;
    late: boolean;
    manual: boolean;
    staleOffices: string[];
  } | null;
  offices: PayrollOffice[];
  dailyAllowed: boolean;
};

export type PayrollDelta = {
  office: string;
  provNum: number;
  label: string;
  totProd: number | null;
  totalIncome: number | null;
};

/** Changes since frozen: current − frozen per provider; unknown on either side → null. */
export function payrollDeltas(
  current: PayrollReport,
  frozen: PayrollReport,
): PayrollDelta[] {
  const out: PayrollDelta[] = [];
  const d = (a: number | null | undefined, b: number | null | undefined) =>
    a === null || a === undefined || b === null || b === undefined
      ? null
      : Math.round((a - b) * 100) / 100;
  for (const o of current.offices) {
    const f = frozen.offices.find((x) => x.slug === o.slug);
    const keys = new Set([
      ...o.rows.map((r) => r.provNum),
      ...(f?.rows ?? []).map((r) => r.provNum),
    ]);
    for (const k of keys) {
      const c = o.rows.find((r) => r.provNum === k);
      const z = f?.rows.find((r) => r.provNum === k);
      const zero = { totProd: 0, totalIncome: 0 };
      const cc = c ?? (o.available ? zero : null);
      const zz = z ?? (f?.available ? zero : null);
      out.push({
        office: o.slug,
        provNum: k,
        label: c?.label ?? z?.label ?? `Provider #${k}`,
        totProd: d(cc?.totProd, zz?.totProd),
        totalIncome: d(cc?.totalIncome, zz?.totalIncome),
      });
    }
  }
  return out;
}

const PAY_COLS = [
  "Office",
  "Provider",
  "Production",
  "Adjustments",
  "Write-off",
  "Tot Prod",
  "Pt Income",
  "Unearned Pt Income",
  "Ins Income",
  "Total Income",
  "Days worked",
];
type V = number | null | undefined;
const c = (v: V) => (v === null || v === undefined ? "unavailable" : cents(v));

export function payrollSummaryCsv(
  r: PayrollReport,
  providers?: Set<string>,
): string {
  const rows: unknown[][] = [
    [
      `Payroll ${r.period.label} (${r.source}${r.frozen ? ` #${r.frozen.artifactId}` : ""})`,
    ],
    PAY_COLS,
  ];
  for (const o of r.offices) {
    if (!o.available) {
      rows.push([o.code, `Unavailable: ${o.reason ?? "no data"}`]);
      continue;
    }
    for (const p of o.rows) {
      if (providers && !providers.has(`${o.slug}:${p.provNum}`)) continue;
      rows.push([
        o.code,
        p.label,
        c(p.production),
        c(p.adjustments),
        c(p.writeoff),
        c(p.totProd),
        c(p.ptIncome),
        c(p.unearned),
        c(p.insIncome),
        c(p.totalIncome),
        p.daysWorked ?? "unavailable",
      ]);
    }
    const t = o.totals;
    if (t)
      rows.push([
        o.code,
        "Office total",
        c(t.production),
        c(t.adjustments),
        c(t.writeoff),
        c(t.totProd),
        c(t.ptIncome),
        c(t.unearned),
        c(t.insIncome),
        c(t.totalIncome),
        t.daysWorked ?? "unavailable",
      ]);
  }
  return `${rows.map((x) => x.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function payrollDailyCsv(
  r: PayrollReport,
  providers?: Set<string>,
): string {
  const rows: unknown[][] = [
    [
      "Office",
      "Date",
      "Provider",
      "Production",
      "Adjustments",
      "Write-off",
      "Pt Income",
      "Unearned Pt Income",
      "Ins Income",
    ],
  ];
  for (const o of r.offices) {
    if (!o.daily) continue;
    for (const d of o.daily) {
      const prov = Number(d.prov);
      if (providers && !providers.has(`${o.slug}:${prov}`)) continue;
      const label =
        o.rows.find((x) => x.provNum === prov)?.label ?? `Provider #${prov}`;
      rows.push([
        o.code,
        d.day,
        label,
        c(d.production as V),
        c(d.adjustments as V),
        c(d.writeoff as V),
        c(d.ptIncome as V),
        c(d.unearned as V),
        c(d.insIncome as V),
      ]);
    }
  }
  return `${rows.map((x) => x.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
