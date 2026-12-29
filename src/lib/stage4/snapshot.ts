/**
 * Daily SnapShot: definitions, working days, summary rows, ordering and CSV.
 * Pure and browser-safe. Unavailable values are null, never 0.
 */
import { csvCell, cents } from "@/lib/reports/csv";
import {
  addDays,
  daysInMonth,
  monthBounds,
  monthOf,
  priorYearDate,
  weekdayOf,
} from "@/lib/stage4/time";

export type PriorYearOverride = {
  production?: number | null;
  workingDays?: number | null;
  dailyAverage?: number | null;
};

export type SnapshotSettings = {
  /** Explicit working days per YYYY-MM (prior-year months included). */
  workingDays: Record<string, number>;
  /** Closed dates / holidays (YYYY-MM-DD). */
  closedDates: string[];
  /** Manual prior-year overrides: office slug → YYYY-MM → values. */
  priorYear: Record<string, Record<string, PriorYearOverride>>;
};

export const DEFAULT_SNAPSHOT_SETTINGS: SnapshotSettings = {
  workingDays: {},
  closedDates: [],
  priorYear: {},
};

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s: unknown): s is string =>
  typeof s === "string" &&
  DATE.test(s) &&
  new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const optNum = (v: unknown, ctx: string, opts: { int?: boolean } = {}) => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n < 0 || (opts.int && !Number.isInteger(n)))
    throw new Error(
      `${ctx} must be a non-negative ${opts.int ? "whole " : ""}number.`,
    );
  return n;
};

export function validateSnapshotSettings(input: unknown): SnapshotSettings {
  const o = (input ?? {}) as Record<string, unknown>;
  const workingDays: Record<string, number> = {};
  for (const [m, v] of Object.entries(
    (o.workingDays ?? {}) as Record<string, unknown>,
  )) {
    if (!MONTH.test(m)) throw new Error(`Working days: "${m}" is not YYYY-MM.`);
    const n = optNum(v, `Working days for ${m}`, { int: true });
    if (n === null) continue;
    if (n > daysInMonth(m))
      throw new Error(`Working days for ${m} exceed the days in the month.`);
    workingDays[m] = n;
  }
  const closed = Array.isArray(o.closedDates) ? o.closedDates : [];
  for (const d of closed)
    if (!isDate(d)) throw new Error(`Closed date "${String(d)}" is invalid.`);
  const priorYear: SnapshotSettings["priorYear"] = {};
  for (const [office, months] of Object.entries(
    (o.priorYear ?? {}) as Record<string, Record<string, unknown>>,
  )) {
    if (!/^[a-z0-9-]{1,80}$/.test(office))
      throw new Error(`Prior-year override office "${office}" is invalid.`);
    for (const [m, v] of Object.entries(months ?? {})) {
      if (!MONTH.test(m))
        throw new Error(`Prior-year override month "${m}" is not YYYY-MM.`);
      const x = (v ?? {}) as Record<string, unknown>;
      const ov: PriorYearOverride = {
        production: optNum(x.production, `${office} ${m} production`),
        workingDays: optNum(x.workingDays, `${office} ${m} working days`, {
          int: true,
        }),
        dailyAverage: optNum(x.dailyAverage, `${office} ${m} daily average`),
      };
      if (
        ov.workingDays !== null &&
        ov.workingDays !== undefined &&
        ov.workingDays > daysInMonth(m)
      )
        throw new Error(`${office} ${m} working days exceed the month.`);
      if (Object.values(ov).every((n) => n === null)) continue;
      priorYear[office] ??= {};
      priorYear[office][m] = ov;
    }
  }
  return {
    workingDays,
    closedDates: [...new Set(closed as string[])].sort(),
    priorYear,
  };
}

/** Weekdays (Mon–Fri) in the month on or before `through`, excluding closed dates. */
function weekdaysThrough(month: string, through: string, closed: Set<string>) {
  const { first, last } = monthBounds(month);
  const end = through < last ? through : last;
  let n = 0;
  for (let d = first; d <= end; d = addDays(d, 1)) {
    const w = weekdayOf(d);
    if (w !== 0 && w !== 6 && !closed.has(d)) n++;
  }
  return n;
}

/** Explicit month total, else weekdays excluding closed dates. */
export function monthWorkingDays(month: string, s: SnapshotSettings): number {
  const explicit = s.workingDays[month];
  if (explicit !== undefined) return explicit;
  return weekdaysThrough(
    month,
    monthBounds(month).last,
    new Set(s.closedDates),
  );
}

/** Elapsed working days through `date`; never exceeds the month total. */
export function elapsedWorkingDays(date: string, s: SnapshotSettings): number {
  const month = monthOf(date);
  const total = monthWorkingDays(month, s);
  return Math.min(total, weekdaysThrough(month, date, new Set(s.closedDates)));
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
/** Percentage from amounts; zero or unavailable denominators → null. */
export function ratio(num: number | null, den: number | null): number | null {
  if (num === null || den === null || den === 0) return null;
  return round2((num / den) * 100);
}
export function perDay(v: number | null, days: number): number | null {
  if (v === null || !days) return null;
  return round2(v / days);
}

export type OfficeState =
  | "ok"
  | "partial"
  | "unavailable"
  | "unconfigured"
  | "pending";

export type PriorYearFigures = {
  month: string;
  /** Prior-year MTD daily average (production through the same day / elapsed days). */
  mtdDailyAverage: number | null;
  /** Prior-year full-month production. */
  monthProduction: number | null;
  workingDays: number | null;
  overridden: Array<"production" | "workingDays" | "dailyAverage">;
  source: string;
  fetchedAt: string | null;
};

export type SnapshotOffice = {
  slug: string;
  code: string;
  name: string;
  state: OfficeState;
  /** Plain-language reasons an office is incomplete/unavailable. */
  reasons: string[];
  /** Remedies attempted (cutoff capture). */
  remedies: string[];
  notices: string[];
  mtdProduction: number | null;
  mtdCollections: number | null;
  mtdPct: number | null;
  mtdNewPatients: number | null;
  dayProduction: number | null;
  dayCollections: number | null;
  dayPct: number | null;
  /** Projected production (today's sheet only): completed month + qualifying scheduled work. */
  projected: number | null;
  financialSource: "ledger" | "raw" | "none";
  sourceTimes: {
    financial: string | null;
    newPatients: string | null;
    scheduled: string | null;
    priorYear: string | null;
  };
  priorYear: PriorYearFigures | null;
};

export type SnapshotTotals = {
  mtdProduction: number | null;
  mtdCollections: number | null;
  mtdPct: number | null;
  mtdNewPatients: number | null;
  dayProduction: number | null;
  dayCollections: number | null;
  dayPct: number | null;
  projected: number | null;
};

export type SnapshotSummary = {
  workingDays: { month: string; total: number; elapsed: number };
  dailyAverage: {
    production: number | null;
    collections: number | null;
    newPatients: number | null;
  };
  monthlyProjection: {
    production: number | null;
    collections: number | null;
    newPatients: number | null;
  };
  annualized: {
    production: number | null;
    collections: number | null;
    newPatients: number | null;
  };
  priorYear: {
    month: string;
    mtdDailyAverage: number | null;
    monthProduction: number | null;
    missingOffices: string[];
  };
  comparison: {
    projection: number | null;
    priorYearMonth: number | null;
    difference: number | null;
    pct: number | null;
  };
};

/** Starts the reason given while an office's figures are built in the background. */
export const PREPARING = "Figures are being prepared";

export type SnapshotSheet = {
  version: 1;
  date: string;
  month: string;
  tz: string;
  /** today's sheet (projected column applies). */
  isToday: boolean;
  generatedAt: string;
  mode: "live" | "saved" | "computed";
  saved: {
    artifactId: number;
    cutoffAt: string | null;
    capturedAt: string | null;
    frozen: boolean;
    late: boolean;
    jobRef: string | null;
  } | null;
  offices: SnapshotOffice[];
  totals: SnapshotTotals;
  summary: SnapshotSummary;
  incomplete: Array<{
    slug: string;
    code: string;
    name: string;
    reasons: string[];
  }>;
  complete: boolean;
  notices: string[];
};

const sumOf = (vals: Array<number | null>) => {
  const present = vals.filter((v): v is number => v !== null);
  return present.length ? round2(present.reduce((s, v) => s + v, 0)) : null;
};

/** Prior-year figures with manual overrides taking priority. */
export function priorYearFigures(opts: {
  office: string;
  date: string;
  settings: SnapshotSettings;
  cache: { days: Record<string, number>; fetchedAt: string | null } | null;
}): PriorYearFigures {
  const pyDate = priorYearDate(opts.date);
  const month = monthOf(pyDate);
  const ov = opts.settings.priorYear[opts.office]?.[month] ?? {};
  const overridden: PriorYearFigures["overridden"] = [];
  const cacheTotal = opts.cache
    ? round2(Object.values(opts.cache.days).reduce((s, v) => s + v, 0))
    : null;
  const has = (v: number | null | undefined): v is number =>
    v !== null && v !== undefined;
  const monthProduction = has(ov.production) ? ov.production : cacheTotal;
  if (has(ov.production)) overridden.push("production");
  const workingDays = has(ov.workingDays)
    ? ov.workingDays
    : monthWorkingDays(month, opts.settings);
  if (has(ov.workingDays)) overridden.push("workingDays");
  let mtdDailyAverage: number | null;
  if (has(ov.dailyAverage)) {
    overridden.push("dailyAverage");
    mtdDailyAverage = ov.dailyAverage;
  } else if (has(ov.production) || has(ov.workingDays)) {
    // Derived: production / working days.
    mtdDailyAverage = perDay(monthProduction, workingDays);
  } else if (opts.cache) {
    const mtd = Object.entries(opts.cache.days)
      .filter(([d]) => d <= pyDate)
      .reduce((s, [, v]) => s + v, 0);
    mtdDailyAverage = perDay(
      round2(mtd),
      elapsedWorkingDays(pyDate, opts.settings),
    );
  } else mtdDailyAverage = null;
  return {
    month,
    mtdDailyAverage,
    monthProduction,
    workingDays,
    overridden,
    source: overridden.length
      ? `manual override (${overridden.join(", ")})`
      : opts.cache
        ? "prior-year production cache"
        : "unavailable",
    fetchedAt: opts.cache?.fetchedAt ?? null,
  };
}

const REPORTING: OfficeState[] = ["ok", "partial"];

export function assembleSheet(opts: {
  date: string;
  tz: string;
  isToday: boolean;
  mode: SnapshotSheet["mode"];
  offices: SnapshotOffice[];
  settings: SnapshotSettings;
  generatedAt: string;
  notices?: string[];
}): SnapshotSheet {
  const offices = defaultOrder(opts.offices);
  const rep = offices.filter((o) => REPORTING.includes(o.state));
  const t = (k: keyof SnapshotTotals) =>
    sumOf(rep.map((o) => o[k] as number | null));
  const totals: SnapshotTotals = {
    mtdProduction: t("mtdProduction"),
    mtdCollections: t("mtdCollections"),
    mtdPct: null,
    mtdNewPatients: t("mtdNewPatients"),
    dayProduction: t("dayProduction"),
    dayCollections: t("dayCollections"),
    dayPct: null,
    projected: opts.isToday ? t("projected") : null,
  };
  totals.mtdPct = ratio(totals.mtdCollections, totals.mtdProduction);
  totals.dayPct = ratio(totals.dayCollections, totals.dayProduction);
  const month = monthOf(opts.date);
  const wd = {
    month,
    total: monthWorkingDays(month, opts.settings),
    elapsed: elapsedWorkingDays(opts.date, opts.settings),
  };
  const avg = {
    production: perDay(totals.mtdProduction, wd.elapsed),
    collections: perDay(totals.mtdCollections, wd.elapsed),
    newPatients: perDay(totals.mtdNewPatients, wd.elapsed),
  };
  const proj = (v: number | null) => (v === null ? null : round2(v * wd.total));
  const monthlyProjection = {
    production: proj(avg.production),
    collections: proj(avg.collections),
    newPatients: proj(avg.newPatients),
  };
  const ann = (v: number | null) => (v === null ? null : round2(v * 12));
  const pyMissing = rep
    .filter((o) => !o.priorYear || o.priorYear.monthProduction === null)
    .map((o) => o.code);
  const pyMonth = monthOf(priorYearDate(opts.date));
  const pyDaily = rep.some(
    (o) => o.priorYear?.mtdDailyAverage === null || !o.priorYear,
  )
    ? null
    : sumOf(rep.map((o) => o.priorYear?.mtdDailyAverage ?? null));
  const pyMonthProd = pyMissing.length
    ? null
    : sumOf(rep.map((o) => o.priorYear?.monthProduction ?? null));
  const diff =
    monthlyProjection.production === null || pyMonthProd === null
      ? null
      : round2(monthlyProjection.production - pyMonthProd);
  const incomplete = offices
    .filter((o) => o.state !== "ok")
    .map((o) => ({
      slug: o.slug,
      code: o.code,
      name: o.name,
      reasons: o.reasons,
    }));
  const configuredIncomplete = incomplete.filter(
    (o) => offices.find((x) => x.slug === o.slug)?.state !== "unconfigured",
  );
  return {
    version: 1,
    date: opts.date,
    month,
    tz: opts.tz,
    isToday: opts.isToday,
    generatedAt: opts.generatedAt,
    mode: opts.mode,
    saved: null,
    offices,
    totals,
    summary: {
      workingDays: wd,
      dailyAverage: avg,
      monthlyProjection,
      annualized: {
        production: ann(monthlyProjection.production),
        collections: ann(monthlyProjection.collections),
        newPatients: ann(monthlyProjection.newPatients),
      },
      priorYear: {
        month: pyMonth,
        mtdDailyAverage: pyDaily,
        monthProduction: pyMonthProd,
        missingOffices: pyMissing,
      },
      comparison: {
        projection: monthlyProjection.production,
        priorYearMonth: pyMonthProd,
        difference: diff,
        pct: diff === null ? null : ratio(diff, pyMonthProd),
      },
    },
    incomplete,
    complete: configuredIncomplete.length === 0 && rep.length > 0,
    notices: opts.notices ?? [],
  };
}

export type SortKey =
  | "code"
  | "name"
  | "mtdProduction"
  | "mtdCollections"
  | "mtdPct"
  | "mtdNewPatients"
  | "dayProduction"
  | "dayCollections"
  | "dayPct"
  | "projected";
export type SortDir = "asc" | "desc";

export const SNAPSHOT_COLUMNS: Array<{
  key: SortKey;
  label: string;
  kind: "text" | "money" | "pct" | "count";
}> = [
  { key: "code", label: "Office", kind: "text" },
  { key: "name", label: "Office name", kind: "text" },
  { key: "mtdProduction", label: "MTD net production", kind: "money" },
  { key: "mtdCollections", label: "MTD collections", kind: "money" },
  { key: "mtdPct", label: "MTD coll/prod %", kind: "pct" },
  { key: "mtdNewPatients", label: "MTD new patients", kind: "count" },
  { key: "dayProduction", label: "Day net production", kind: "money" },
  { key: "dayCollections", label: "Day collections", kind: "money" },
  { key: "dayPct", label: "Day coll/prod %", kind: "pct" },
  {
    key: "projected",
    label: "Projected production (today's sheet)",
    kind: "money",
  },
];

const available = (o: SnapshotOffice) => REPORTING.includes(o.state);

/** Default: MTD production descending, unavailable offices last. */
export function defaultOrder(offices: SnapshotOffice[]): SnapshotOffice[] {
  return sortOffices(offices, "mtdProduction", "desc");
}

/** Sort; unavailable offices and null values always go last. */
export function sortOffices(
  offices: SnapshotOffice[],
  key: SortKey,
  dir: SortDir,
): SnapshotOffice[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...offices].sort((a, b) => {
    if (available(a) !== available(b)) return available(a) ? -1 : 1;
    const va = a[key];
    const vb = b[key];
    if (va === null && vb !== null) return 1;
    if (vb === null && va !== null) return -1;
    if (va !== null && vb !== null && va !== vb) {
      const c =
        typeof va === "string"
          ? va.localeCompare(vb as string)
          : (va as number) - (vb as number);
      if (c) return c * sign;
    }
    return a.code.localeCompare(b.code);
  });
}

/** Repeated clicks on the same heading reverse; a new heading starts sensibly. */
export function nextSort(
  cur: { key: SortKey; dir: SortDir },
  key: SortKey,
): { key: SortKey; dir: SortDir } {
  if (cur.key === key) return { key, dir: cur.dir === "asc" ? "desc" : "asc" };
  return { key, dir: key === "code" || key === "name" ? "asc" : "desc" };
}

/**
 * CSV in the current UI order, with Totals, at cent precision. Average and
 * comparison summary rows are excluded. Unavailable values say so.
 */
export function snapshotCsv(
  sheet: SnapshotSheet,
  ordered: SnapshotOffice[],
): string {
  const head = [
    "Office",
    "Office name",
    "Status",
    "MTD net production",
    "MTD practice collections",
    "MTD collections/production %",
    "MTD new patients",
    `Net production ${sheet.date}`,
    `Practice collections ${sheet.date}`,
    `Collections/production % ${sheet.date}`,
    "Projected production",
    "Notes",
  ];
  const money = (v: number | null, na = "unavailable") =>
    v === null ? na : cents(v);
  const pct = (v: number | null) => (v === null ? "unavailable" : v.toFixed(2));
  const cnt = (v: number | null) => (v === null ? "unavailable" : String(v));
  const proj = (v: number | null) =>
    sheet.isToday ? money(v) : "not applicable (past date)";
  const rows: unknown[][] = [head];
  for (const o of ordered)
    rows.push([
      o.code,
      o.name,
      o.state,
      money(o.mtdProduction),
      money(o.mtdCollections),
      pct(o.mtdPct),
      cnt(o.mtdNewPatients),
      money(o.dayProduction),
      money(o.dayCollections),
      pct(o.dayPct),
      available(o) ? proj(o.projected) : "unavailable",
      o.reasons.join(" "),
    ]);
  const t = sheet.totals;
  rows.push([
    "Totals",
    sheet.incomplete.length
      ? `Excludes: ${sheet.incomplete.map((i) => i.code).join(" ")}`
      : "All offices",
    sheet.complete ? "complete" : "incomplete",
    money(t.mtdProduction),
    money(t.mtdCollections),
    pct(t.mtdPct),
    cnt(t.mtdNewPatients),
    money(t.dayProduction),
    money(t.dayCollections),
    pct(t.dayPct),
    proj(t.projected),
    "",
  ]);
  return `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** Selected-month first/last helpers for UI defaults. */
export const monthStart = (d: string) => monthBounds(monthOf(d)).first;
