/**
 * Authoritative ledger cache: read-only ShortQuery totals by office, day and
 * provider, stored per calendar month. ShortQuery returns at most 100 or 1,000
 * rows per call depending on the office, so every query is ordered and paged by Offset with a page cap; a cap
 * hit is a truncated (failed) refresh, never a silently short month.
 */
import { and, eq, sql } from "drizzle-orm";
import { DEFAULT_TZ, practiceToday } from "@/lib/dates";
import type { ReportSettings } from "@/lib/reportSettings";
import { addDays, type Range } from "@/lib/reports/ranges";
import type { CheckDay, LedgerDay } from "@/lib/reports/provider";
import { mustStop } from "@/server/db/problem";
import {
  odLedgerChecks,
  odLedgerDaily,
  odLedgerMonths,
} from "@/server/db/schema";
import {
  MAX_PAGE,
  mayHaveMore,
  type OdClient,
  OdError,
} from "@/server/od/client";
import {
  amount,
  flag,
  LEDGER_NULLABLE_SUMS,
  reqDate,
  reqId,
} from "@/server/reports/validate";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export class TruncatedError extends Error {}

const lit = (d: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`bad date ${d}`);
  return `'${d}'`;
};

/** Database-level definitions (Open Dental MySQL). */
export const LEDGER_SQL = {
  production: (a: string, b: string) =>
    `SELECT DATE(ProcDate) AS d, ProvNum AS p, SUM(ProcFee * (UnitQty + BaseUnits)) AS v FROM procedurelog WHERE ProcStatus = 2 AND ProcDate BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(ProcDate), ProvNum ORDER BY d, p`,
  adjustments: (a: string, b: string) =>
    `SELECT DATE(AdjDate) AS d, ProvNum AS p, SUM(AdjAmt) AS v FROM adjustment WHERE AdjDate BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(AdjDate), ProvNum ORDER BY d, p`,
  claimprocs: (a: string, b: string) =>
    `SELECT DATE(DateCP) AS d, ProvNum AS p, -SUM(WriteOff) AS wo, SUM(InsPayAmt) AS ins FROM claimproc WHERE Status IN (1, 4) AND DateCP BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(DateCP), ProvNum ORDER BY d, p`,
  paysplits: (a: string, b: string) =>
    `SELECT DATE(DatePay) AS d, ProvNum AS p, (UnearnedType <> 0) AS u, SUM(SplitAmt) AS v FROM paysplit WHERE DatePay BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(DatePay), ProvNum, (UnearnedType <> 0) ORDER BY d, p, u`,
  checks: (a: string, b: string) =>
    `SELECT DATE(CheckDate) AS d, SUM(CheckAmt) AS v FROM claimpayment WHERE CheckDate BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(CheckDate) ORDER BY d`,
} as const;

/** Run one ShortQuery to completion, whatever page size the office uses. */
export async function shortQueryAll(
  client: OdClient,
  sqlText: string,
  maxPages: number,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 0; page < maxPages; page++) {
    const rows = await client.shortQuery(sqlText, out.length);
    if (rows.length > MAX_PAGE)
      throw new OdError(
        "malformed",
        `ShortQuery returned more than ${MAX_PAGE} rows`,
      );
    out.push(...rows);
    if (!mayHaveMore(rows.length)) return out;
  }
  throw new TruncatedError(
    `ShortQuery exceeded ${maxPages} pages (${out.length} rows); result treated as truncated`,
  );
}

/**
 * Run a date-ranged query; a gateway timeout (504) splits the range in half,
 * down to single days. Refusals and other errors are not split.
 */
export async function querySplitting(
  client: OdClient,
  build: (a: string, b: string) => string,
  from: string,
  to: string,
  maxPages: number,
  stats = { splits: 0 },
): Promise<Record<string, unknown>[]> {
  try {
    return await shortQueryAll(client, build(from, to), maxPages);
  } catch (e) {
    const err = e as OdError;
    if (!(err instanceof OdError) || err.status !== 504 || from === to) throw e;
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
    const mid = addDays(from, Math.floor(days / 2));
    stats.splits++;
    const left = await querySplitting(
      client,
      build,
      from,
      mid,
      maxPages,
      stats,
    );
    const right = await querySplitting(
      client,
      build,
      addDays(mid, 1),
      to,
      maxPages,
      stats,
    );
    return [...left, ...right];
  }
}

export const monthOf = (d: string) => d.slice(0, 7);
export function monthBounds(m: string): { first: string; last: string } {
  const [y, mo] = m.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
  return { first: `${m}-01`, last };
}
export function monthsBetween(a: string, b: string): string[] {
  const out: string[] = [];
  let [y, m] = a.split("-").map(Number);
  const [by, bm] = b.split("-").map(Number);
  while (y < by || (y === by && m <= bm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/** January of (current year - retainYears) through the current month. */
export function retainedMonths(today: string, retainYears: number): string[] {
  const y = Number(today.slice(0, 4)) - retainYears;
  return monthsBetween(`${y}-01`, monthOf(today));
}

/**
 * Fetch one whole month and aggregate. Later-dated completed entries are kept
 * (projected production uses the whole month); range reads stop at their own end.
 */
export async function fetchLedgerMonth(
  client: OdClient,
  m: string,
  today: string,
  maxPages: number,
) {
  void today;
  const { first, last } = monthBounds(m);
  const to = last;
  const stats = { splits: 0 };
  const q = (k: keyof typeof LEDGER_SQL) =>
    querySplitting(client, LEDGER_SQL[k], first, to, maxPages, stats);
  const prod = await q("production");
  const adj = await q("adjustments");
  const cps = await q("claimprocs");
  const splits = await q("paysplits");
  const checks = await q("checks");
  // Validate every row before anything is aggregated or stored.
  const N = LEDGER_NULLABLE_SUMS;
  const inMonth = (d: string, ctx: string) => {
    if (monthOf(d) !== m)
      throw new OdError("malformed", `${ctx}: row dated ${d} outside ${m}`);
    return d;
  };
  const days = new Map<string, LedgerDay>();
  const at = (r: Record<string, unknown>, ctx: string) => {
    const d = inMonth(reqDate(r, "d", ctx), ctx);
    const p = reqId(r, "p", ctx);
    const k = `${d}|${p}`;
    let x = days.get(k);
    if (!x) {
      x = {
        day: d,
        prov: p,
        production: 0,
        adjustments: 0,
        writeoff: 0,
        ptIncome: 0,
        unearned: 0,
        insIncome: 0,
      };
      days.set(k, x);
    }
    return x;
  };
  prod.forEach((r, i) => {
    const c = `ledger production row ${i}`;
    at(r, c).production += amount(r, "v", c, N);
  });
  adj.forEach((r, i) => {
    const c = `ledger adjustment row ${i}`;
    at(r, c).adjustments += amount(r, "v", c, N);
  });
  cps.forEach((r, i) => {
    const c = `ledger claimproc row ${i}`;
    const x = at(r, c);
    x.writeoff += amount(r, "wo", c, N);
    x.insIncome += amount(r, "ins", c, N);
  });
  splits.forEach((r, i) => {
    const c = `ledger paysplit row ${i}`;
    const x = at(r, c);
    const v = amount(r, "v", c, N);
    if (flag(r, "u", c)) x.unearned += v;
    else x.ptIncome += v;
  });
  const checkDays: CheckDay[] = checks.map((r, i) => {
    const c = `ledger check row ${i}`;
    return {
      day: inMonth(reqDate(r, "d", c), c),
      amount: amount(r, "v", c, N),
    };
  });
  return { days: [...days.values()], checks: checkDays, splits: stats.splits };
}

/** Atomically replace a month's rows; `fetchedAt` is when its reads began. */
export async function storeLedgerMonth(
  db: Db,
  office: string,
  m: string,
  data: { days: LedgerDay[]; checks: CheckDay[] },
  fetchedAt = new Date(),
) {
  const now = fetchedAt;
  const ops = [
    db
      .delete(odLedgerDaily)
      .where(and(eq(odLedgerDaily.office, office), eq(odLedgerDaily.month, m))),
    db
      .delete(odLedgerChecks)
      .where(
        and(eq(odLedgerChecks.office, office), eq(odLedgerChecks.month, m)),
      ),
  ] as unknown[];
  for (let i = 0; i < data.days.length; i += 400)
    ops.push(
      db.insert(odLedgerDaily).values(
        data.days.slice(i, i + 400).map((d) => ({
          office,
          month: m,
          day: d.day,
          provNum: d.prov,
          production: d.production,
          adjustments: d.adjustments,
          writeoff: d.writeoff,
          insIncome: d.insIncome,
          ptIncome: d.ptIncome,
          unearned: d.unearned,
        })),
      ),
    );
  if (data.checks.length)
    ops.push(
      db.insert(odLedgerChecks).values(
        data.checks.map((c) => ({
          office,
          month: m,
          day: c.day,
          amount: c.amount,
        })),
      ),
    );
  const row = {
    office,
    month: m,
    status: "ok" as const,
    fetchedAt: now,
    attemptedAt: now,
    error: null,
    rows: data.days.length + data.checks.length,
  };
  ops.push(
    db
      .insert(odLedgerMonths)
      .values(row)
      .onConflictDoUpdate({
        target: [odLedgerMonths.office, odLedgerMonths.month],
        set: row,
      }),
  );
  await db.batch(ops as never);
}

/** A failed refresh keeps the month's previous rows and fetch time. */
export async function markLedgerFailure(
  db: Db,
  office: string,
  m: string,
  status: "failed" | "truncated",
  error: string,
  now = new Date(),
) {
  await db
    .insert(odLedgerMonths)
    .values({
      office,
      month: m,
      status,
      attemptedAt: now,
      error: error.slice(0, 500),
    })
    .onConflictDoUpdate({
      target: [odLedgerMonths.office, odLedgerMonths.month],
      set: { status, attemptedAt: now, error: error.slice(0, 500) },
    });
}

type MonthRow = {
  month: string;
  status: string;
  fetched_at: string | null;
  attempted_at: string;
  error: string | null;
};

export async function ledgerMonths(
  db: Db,
  office: string,
): Promise<MonthRow[]> {
  const r = await db.execute(sql`
    SELECT month, status, fetched_at, attempted_at, error FROM od_ledger_months
    WHERE office = ${office} ORDER BY month`);
  return rowsOf<MonthRow>(r);
}

/** Months due for refresh: current 15 min, previous 2 h, older 24 h (defaults). */
export function dueMonths(
  months: MonthRow[],
  today: string,
  now: Date,
  s: ReportSettings,
): string[] {
  const keep = retainedMonths(today, s.ledgerRetainYears);
  const cur = monthOf(today);
  const prev = keep.length > 1 ? keep[keep.length - 2] : null;
  const by = new Map(months.map((m) => [m.month, m]));
  return keep
    .filter((m) => {
      const r = by.get(m);
      if (!r) return true;
      const interval =
        m === cur
          ? s.ledgerCurrentMin * 60000
          : m === prev
            ? s.ledgerPreviousMin * 60000
            : s.ledgerOlderHours * 3600000;
      const base =
        r.status === "ok" && r.fetched_at ? r.fetched_at : r.attempted_at;
      return new Date(base).getTime() + interval <= now.getTime();
    })
    .sort((a, b) => (a === cur ? -1 : b === cur ? 1 : b.localeCompare(a)));
}

export async function purgeOldMonths(
  db: Db,
  office: string,
  today: string,
  s: ReportSettings,
) {
  const first = retainedMonths(today, s.ledgerRetainYears)[0];
  await db.batch([
    db.execute(
      sql`DELETE FROM od_ledger_daily WHERE office = ${office} AND month < ${first}`,
    ),
    db.execute(
      sql`DELETE FROM od_ledger_checks WHERE office = ${office} AND month < ${first}`,
    ),
    db.execute(
      sql`DELETE FROM od_ledger_months WHERE office = ${office} AND month < ${first}`,
    ),
  ] as never);
}

export type LedgerCoverage =
  | {
      covered: true;
      sourceAt: string;
      warnings: string[];
      range: { from: string; to: string };
      /** Whether the stored months are recent enough for the range. */
      freshness: Freshness;
    }
  | { covered: false; reason: string };

/**
 * How far a source reaches into a range, by the practice date it was read:
 * current = read on or after the last day; partial = some later days are
 * missing; stale = read before the range began, so nothing in it is known.
 */
export type Freshness = {
  state: "current" | "partial" | "stale";
  /** Practice date the oldest needed source was read. */
  sourceDay: string;
  reason: string | null;
};

const stampIn = (at: string | Date, tz: string) =>
  `${practiceToday(new Date(at), tz)} ${new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(at))}`;

/** Freshness of sources that each hold the part of the range up to `last`. */
export function sourceFreshness(
  sources: Array<{ at: string | Date; first: string; last: string }>,
  range: { from: string; to: string },
  today: string,
  tz: string,
  what: string,
): Freshness {
  const xs = sources
    .map((s) => ({
      ...s,
      day: practiceToday(new Date(s.at), tz),
      from: s.first > range.from ? s.first : range.from,
      to: s.last < range.to ? s.last : range.to,
    }))
    .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  const sourceDay = xs[0].day;
  const behind = xs.filter((x) => x.day < x.to);
  if (xs.every((x) => x.day < x.from))
    return {
      state: "stale",
      sourceDay,
      reason: `Stale data: ${what} was last read ${stampIn(xs[xs.length - 1].at, tz)} practice time, before ${range.from}.`,
    };
  if (behind.length)
    return {
      state: "partial",
      sourceDay,
      reason: `Stale data: ${what} was last read ${stampIn(behind[0].at, tz)} practice time; activity after that, through ${behind[0].to}, is not included.`,
    };
  // A finished day read while it was still open may miss its last entries.
  const open = xs.find((x) => x.day === x.to && x.to < today);
  if (open)
    return {
      state: "partial",
      sourceDay,
      reason: `${what[0].toUpperCase()}${what.slice(1)} was last read ${stampIn(open.at, tz)} practice time, before ${open.to} ended; later entries that day are not included.`,
    };
  return { state: "current", sourceDay, reason: null };
}

/**
 * The ledger covers a range only when every month in it has a complete fetch.
 * Coverage says the months are stored; `freshness` says whether they are recent
 * enough, in practice time.
 */
export async function ledgerCoverage(
  db: Db,
  office: string,
  range: Range,
  today: string,
  s: ReportSettings,
  tz = DEFAULT_TZ,
): Promise<LedgerCoverage> {
  if (!s.ledgerEnabled)
    return {
      covered: false,
      reason: "The ledger is disabled (LEDGER_ENABLED=false).",
    };
  if (!range.from)
    return {
      covered: false,
      reason: "All-time ranges extend before the retained ledger months.",
    };
  const to = !range.to || range.to > today ? today : range.to;
  if (range.from > to)
    return { covered: false, reason: "Range is in the future." };
  const keep = new Set(retainedMonths(today, s.ledgerRetainYears));
  const need = monthsBetween(monthOf(range.from), monthOf(to));
  const out = need.filter((m) => !keep.has(m));
  if (out.length)
    return {
      covered: false,
      reason: `Ledger does not retain ${out[0]}${out.length > 1 ? ` and ${out.length - 1} more month(s)` : ""}.`,
    };
  const rows = new Map(
    (await ledgerMonths(db, office)).map((m) => [m.month, m]),
  );
  const missing = need.filter((m) => !rows.get(m)?.fetched_at);
  if (missing.length)
    return {
      covered: false,
      reason: `Ledger has not completed ${missing.join(", ")} yet.`,
    };
  const warnings = need
    .map((m) => rows.get(m) as MonthRow)
    .filter((m) => m.status !== "ok")
    .map(
      (m) =>
        `Latest ledger refresh for ${m.month} failed (${m.error ?? m.status}); showing the last complete fetch.`,
    );
  const sourceAt = need
    .map((m) => new Date(rows.get(m)?.fetched_at as string).toISOString())
    .sort()[0];
  const effective = { from: range.from, to };
  const freshness = sourceFreshness(
    need.map((m) => ({
      at: rows.get(m)?.fetched_at as string,
      ...monthBounds(m),
    })),
    effective,
    today,
    tz,
    "the ledger",
  );
  return { covered: true, sourceAt, warnings, range: effective, freshness };
}

export async function readLedger(
  db: Db,
  office: string,
  range: { from: string; to: string },
): Promise<{ days: LedgerDay[]; checks: CheckDay[] }> {
  const [d, c] = await Promise.all([
    db.execute(sql`SELECT day, prov_num, production, adjustments, writeoff, ins_income, pt_income, unearned
      FROM od_ledger_daily WHERE office = ${office} AND day >= ${range.from} AND day <= ${range.to}`),
    db.execute(sql`SELECT day, amount FROM od_ledger_checks
      WHERE office = ${office} AND day >= ${range.from} AND day <= ${range.to}`),
  ]);
  return {
    days: rowsOf<Record<string, unknown>>(d).map((r) => ({
      day: String(r.day),
      prov: Number(r.prov_num),
      production: Number(r.production),
      adjustments: Number(r.adjustments),
      writeoff: Number(r.writeoff),
      insIncome: Number(r.ins_income),
      ptIncome: Number(r.pt_income),
      unearned: Number(r.unearned),
    })),
    checks: rowsOf<{ day: string; amount: number }>(c).map((r) => ({
      day: r.day,
      amount: Number(r.amount),
    })),
  };
}

/** Refresh every due month for one office. Each month succeeds or fails on its own. */
export async function refreshLedger(
  db: Db,
  client: OdClient,
  office: string,
  today: string,
  now: Date,
  s: ReportSettings,
  opts: { force?: boolean; months?: string[]; clock?: () => Date } = {},
) {
  const keep = new Set(retainedMonths(today, s.ledgerRetainYears));
  const requested = (opts.months ?? []).filter((m) => keep.has(m));
  const base = opts.force
    ? retainedMonths(today, s.ledgerRetainYears).reverse()
    : dueMonths(await ledgerMonths(db, office), today, now, s);
  // Explicitly requested months (e.g. a payroll period) refresh regardless of interval.
  const months = [...new Set([...requested, ...base])];
  const result = {
    refreshed: [] as string[],
    failed: [] as Array<{ month: string; error: string }>,
  };
  const clock = opts.clock ?? (() => new Date());
  for (const m of months) {
    const startedAt = clock();
    try {
      const data = await fetchLedgerMonth(client, m, today, s.ledgerMaxPages);
      await storeLedgerMonth(db, office, m, data, startedAt);
      result.refreshed.push(m);
    } catch (e) {
      const err = e as Error;
      if (mustStop(e)) throw e;
      await markLedgerFailure(
        db,
        office,
        m,
        err instanceof TruncatedError ? "truncated" : "failed",
        err.message,
        startedAt,
      );
      result.failed.push({ month: m, error: err.message });
      // A refusal applies to every month: stop instead of repeating it.
      if (err instanceof OdError && err.kind === "refused") break;
    }
  }
  await purgeOldMonths(db, office, today, s);
  return result;
}
