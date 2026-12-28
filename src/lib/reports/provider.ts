/**
 * Provider Production & Income. Office-scoped: ProvNum is only meaningful
 * inside one office, and nothing here ever merges providers across offices.
 */
import {
  claimprocReceived,
  day,
  daysBetween,
  inRange,
  intKey,
  num,
  procStatus,
  round2,
  type Row,
  truthy,
} from "@/lib/reports/normalize";

export type Money = {
  production: number;
  adjustments: number;
  writeoff: number;
  ptIncome: number;
  unearned: number;
  insIncome: number;
};
export type MoneyN = { [K in keyof Money]: number | null };
export type LedgerDay = Money & { day: string; prov: number };
/** Daily row as reported: unavailable columns are null. */
export type DailyRow = MoneyN & { day: string; prov: number };

/** Raw resource each provider-report column depends on. */
export const COLUMN_SOURCES: Record<keyof Money, string> = {
  production: "procedurelogs",
  adjustments: "adjustments",
  writeoff: "claimprocs",
  insIncome: "claimprocs",
  ptIncome: "paysplits",
  unearned: "paysplits",
};
export type CheckDay = { day: string; amount: number };

export type ProviderInfo = {
  provNum: number;
  label: string;
  hidden: boolean;
  order: number;
};

export type ProviderRow = MoneyN & {
  provNum: number;
  label: string;
  hidden: boolean;
  totProd: number | null;
  totalIncome: number | null;
  daysWorked: number | null;
};

export type ProviderReport = {
  source: "ledger" | "raw";
  sourceAt: string | null;
  warnings: string[];
  /** Columns whose source data is unavailable (shown as null, never 0). */
  unavailable: Array<keyof Money>;
  range: { from: string | null; to: string | null };
  rows: ProviderRow[];
  totals: Omit<ProviderRow, "provNum" | "label" | "hidden">;
  monthly: Array<{
    month: string;
    provNum: number;
    production: number | null;
    ptIncome: number | null;
  }>;
  daily: Array<DailyRow> | null;
  insuranceChecks: number | null;
  practiceCollections: number | null;
};

export const MONEY_KEYS: Array<keyof Money> = [
  "production",
  "adjustments",
  "writeoff",
  "ptIncome",
  "unearned",
  "insIncome",
];
const zero = (): Money => ({
  production: 0,
  adjustments: 0,
  writeoff: 0,
  ptIncome: 0,
  unearned: 0,
  insIncome: 0,
});

/** "No Provider" (0) first, then visible providers, then hidden, in source order. */
export function providerDirectory(providers: Row[]): Map<number, ProviderInfo> {
  const out = new Map<number, ProviderInfo>();
  out.set(0, { provNum: 0, label: "No Provider", hidden: false, order: -1 });
  providers.forEach((p, i) => {
    const n = intKey(p.ProvNum);
    if (n === null || n === 0) return;
    const order = intKey(p.ItemOrder) ?? i;
    const abbr = String(p.Abbr ?? "").trim();
    const name = [p.FName, p.LName].filter(Boolean).join(" ").trim();
    out.set(n, {
      provNum: n,
      label: abbr || name || `Provider #${n}`,
      hidden: truthy(p.IsHidden),
      order,
    });
  });
  return out;
}

export function sortProviders(a: ProviderInfo, b: ProviderInfo) {
  if (a.provNum === 0) return -1;
  if (b.provNum === 0) return 1;
  if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
  return a.order - b.order || a.provNum - b.provNum;
}

/** The same report with nothing known in its range: no rows, no zeros. */
export function unavailableReport(
  r: ProviderReport,
  reason: string,
): ProviderReport {
  const un = new Set(MONEY_KEYS);
  return {
    ...r,
    warnings: [reason, ...r.warnings],
    unavailable: [...MONEY_KEYS],
    rows: [],
    totals: { ...finish(zero(), un), daysWorked: null },
    monthly: [],
    daily: null,
    insuranceChecks: null,
    practiceCollections: null,
  };
}

/** Raw-data fallback: gross ProcFee, signed AdjAmt, -WriteOff, InsPayAmt, splits. */
export function rawProviderDays(
  rows: {
    procedurelogs: Row[];
    adjustments: Row[];
    claimprocs: Row[];
    paysplits: Row[];
  },
  range: { from: string | null; to: string | null },
): LedgerDay[] {
  const m = new Map<string, LedgerDay>();
  const at = (d: string | null, prov: unknown) => {
    if (!d || !inRange(d, range)) return null;
    const p = intKey(prov) ?? 0;
    const k = `${d}|${p}`;
    let x = m.get(k);
    if (!x) {
      x = { day: d, prov: p, ...zero() };
      m.set(k, x);
    }
    return x;
  };
  for (const r of rows.procedurelogs) {
    if (procStatus(r.ProcStatus) !== "C") continue;
    const x = at(day(r.ProcDate), r.ProvNum);
    if (x) x.production += num(r.ProcFee);
  }
  for (const r of rows.adjustments) {
    const x = at(day(r.AdjDate), r.ProvNum);
    if (x) x.adjustments += num(r.AdjAmt);
  }
  for (const r of rows.claimprocs) {
    if (!claimprocReceived(r.Status)) continue;
    const x = at(day(r.DateCP), r.ProvNum);
    if (!x) continue;
    x.writeoff -= num(r.WriteOff);
    x.insIncome += num(r.InsPayAmt);
  }
  for (const r of rows.paysplits) {
    const x = at(day(r.DatePay), r.ProvNum);
    if (!x) continue;
    if (num(r.UnearnedType) === 0) x.ptIncome += num(r.SplitAmt);
    else x.unearned += num(r.SplitAmt);
  }
  return [...m.values()];
}

const PROD_PARTS = ["production", "adjustments", "writeoff"] as const;
const INCOME_PARTS = ["ptIncome", "unearned", "insIncome"] as const;

/** Round, masking unavailable columns and any total that depends on them. */
function finish(m: Money, un: Set<keyof Money>) {
  const out = {} as MoneyN;
  for (const k of MONEY_KEYS) out[k] = un.has(k) ? null : round2(m[k]);
  return {
    ...out,
    totProd: PROD_PARTS.some((k) => un.has(k))
      ? null
      : round2(m.production + m.adjustments + m.writeoff),
    totalIncome: INCOME_PARTS.some((k) => un.has(k))
      ? null
      : round2(m.ptIncome + m.unearned + m.insIncome),
  };
}

const active = (m: Money) => MONEY_KEYS.some((k) => Math.abs(m[k]) >= 0.005);

export function buildProviderReport(opts: {
  days: LedgerDay[];
  providers: Row[];
  range: { from: string | null; to: string | null };
  source: "ledger" | "raw";
  sourceAt: string | null;
  warnings?: string[];
  checks?: CheckDay[] | null;
  unavailable?: Array<keyof Money>;
}): ProviderReport {
  const un = new Set(opts.unavailable ?? []);
  const dir = providerDirectory(opts.providers);
  const per = new Map<number, Money>();
  const worked = new Map<number, Set<string>>();
  const monthly = new Map<
    string,
    { month: string; provNum: number; production: number; ptIncome: number }
  >();
  const total = zero();
  for (const d of opts.days) {
    const m = per.get(d.prov) ?? zero();
    for (const k of MONEY_KEYS) {
      m[k] += d[k];
      total[k] += d[k];
    }
    per.set(d.prov, m);
    if (Math.abs(d.production) >= 0.005) {
      const s = worked.get(d.prov) ?? new Set<string>();
      s.add(d.day);
      worked.set(d.prov, s);
    }
    const mk = `${d.day.slice(0, 7)}|${d.prov}`;
    const mm = monthly.get(mk) ?? {
      month: d.day.slice(0, 7),
      provNum: d.prov,
      production: 0,
      ptIncome: 0,
    };
    mm.production += d.production;
    mm.ptIncome += d.ptIncome;
    monthly.set(mk, mm);
  }
  const rows: ProviderRow[] = [...per]
    .filter(([, m]) => active(m))
    .map(([prov, m]) => {
      const info = dir.get(prov) ?? {
        provNum: prov,
        label: `Provider #${prov}`,
        hidden: false,
        order: Number.MAX_SAFE_INTEGER,
      };
      return {
        provNum: prov,
        label: info.label,
        hidden: info.hidden,
        ...finish(m, un),
        daysWorked: un.has("production") ? null : (worked.get(prov)?.size ?? 0),
      };
    })
    .sort((a, b) =>
      sortProviders(
        dir.get(a.provNum) ?? { ...a, order: Number.MAX_SAFE_INTEGER },
        dir.get(b.provNum) ?? { ...b, order: Number.MAX_SAFE_INTEGER },
      ),
    );
  const allDays = new Set<string>();
  for (const s of worked.values()) for (const d of s) allDays.add(d);
  const { from, to } = opts.range;
  const short = !!from && !!to && daysBetween(from, to) <= 92;
  const checks =
    opts.checks === undefined || opts.checks === null
      ? null
      : opts.checks
          .filter((c) => inRange(c.day, opts.range))
          .reduce((s, c) => s + c.amount, 0);
  return {
    source: opts.source,
    sourceAt: opts.sourceAt,
    warnings: opts.warnings ?? [],
    range: opts.range,
    rows,
    unavailable: MONEY_KEYS.filter((k) => un.has(k)),
    totals: {
      ...finish(total, un),
      daysWorked: un.has("production") ? null : allDays.size,
    },
    monthly: [...monthly.values()]
      .map((x) => ({
        ...x,
        production: un.has("production") ? null : round2(x.production),
        ptIncome: un.has("ptIncome") ? null : round2(x.ptIncome),
      }))
      .sort((a, b) => a.month.localeCompare(b.month) || a.provNum - b.provNum),
    daily: short
      ? opts.days
          .filter((d) => active(d))
          .map((d) => {
            const r: DailyRow = { ...d };
            for (const k of MONEY_KEYS) r[k] = un.has(k) ? null : round2(d[k]);
            return r;
          })
          .sort((a, b) => a.day.localeCompare(b.day) || a.prov - b.prov)
      : null,
    insuranceChecks: checks === null ? null : round2(checks),
    practiceCollections:
      checks === null || un.has("ptIncome") || un.has("unearned")
        ? null
        : round2(total.ptIncome + total.unearned + checks),
  };
}

/**
 * Totals over a provider selection (sum of the displayed, rounded rows).
 * A column that is unavailable in any selected row is unavailable in total.
 */
export function selectionTotals(
  rows: ProviderRow[],
  selected: Set<number>,
): MoneyN & { totProd: number | null; totalIncome: number | null } {
  const keys = [...MONEY_KEYS, "totProd", "totalIncome"] as const;
  const t = {} as Record<(typeof keys)[number], number | null>;
  for (const k of keys) {
    let sum: number | null = 0;
    for (const r of rows) {
      if (!selected.has(r.provNum)) continue;
      const v = r[k];
      if (v === null) {
        sum = null;
        break;
      }
      sum += v;
    }
    t[k] = sum === null ? null : round2(sum);
  }
  return t;
}
