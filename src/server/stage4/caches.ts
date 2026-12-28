/**
 * Per-office monthly caches filled only by background jobs (read-only
 * ShortQuery): new-patient counts, prior-year production and scheduled
 * production. Page reads use what is stored here and never call Open Dental.
 * A failed refresh keeps the previous successful data and records the error.
 */
import { sql } from "drizzle-orm";
import type { ReportSettings } from "@/lib/reportSettings";
import type { Stage4Settings } from "@/lib/stage4Settings";
import { addDays, addMonths, monthBounds, monthOf } from "@/lib/stage4/time";
import { mustStop } from "@/server/db/problem";
import type { OdClient } from "@/server/od/client";
import { OdError } from "@/server/od/client";
import { shortQueryAll, TruncatedError } from "@/server/reports/ledger";
import { amount, reqDate, reqId } from "@/server/reports/validate";
import { S4_SQL } from "@/server/stage4/sql";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export type CacheKind = "np" | "prior" | "sched" | "totals";
export type CacheRow = {
  office: string;
  kind: CacheKind;
  month: string;
  status: "ok" | "failed" | "truncated";
  fetchedAt: string | null;
  attemptedAt: string;
  error: string | null;
  data: Record<string, unknown> | null;
};

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function readCaches(
  db: Db,
  kind: CacheKind,
  office?: string,
): Promise<CacheRow[]> {
  const r = await db.execute(sql`
    SELECT * FROM od_month_cache WHERE kind = ${kind}
      AND (${office ?? null}::text IS NULL OR office = ${office ?? null}) ORDER BY office, month`);
  return rowsOf<Record<string, unknown>>(r).map((x) => ({
    office: String(x.office),
    kind,
    month: String(x.month),
    status: x.status as CacheRow["status"],
    fetchedAt: iso(x.fetched_at),
    attemptedAt: iso(x.attempted_at) as string,
    error: (x.error as string) ?? null,
    data: (x.data as Record<string, unknown>) ?? null,
  }));
}

export async function readCache(
  db: Db,
  kind: CacheKind,
  office: string,
  month: string,
): Promise<CacheRow | null> {
  return (
    (await readCaches(db, kind, office)).find((c) => c.month === month) ?? null
  );
}

export async function storeOk(
  db: Db,
  office: string,
  kind: CacheKind,
  month: string,
  data: Record<string, unknown>,
  startedAt: Date,
  extra: unknown[] = [],
) {
  // Freshness counts from the start of the read, not from when it was stored.
  const now = startedAt.toISOString();
  await db.batch([
    ...(extra as never[]),
    db.execute(sql`
      INSERT INTO od_month_cache (office, kind, month, status, fetched_at, attempted_at, error, data)
      VALUES (${office}, ${kind}, ${month}, 'ok', ${now}, ${now}, NULL, ${JSON.stringify(data)}::jsonb)
      ON CONFLICT (office, kind, month) DO UPDATE SET status = 'ok', fetched_at = EXCLUDED.fetched_at,
        attempted_at = EXCLUDED.attempted_at, error = NULL, data = EXCLUDED.data`),
  ] as never);
}

export async function storeFailure(
  db: Db,
  office: string,
  kind: CacheKind,
  month: string,
  e: unknown,
  startedAt: Date,
) {
  const status = e instanceof TruncatedError ? "truncated" : "failed";
  const msg = String((e as Error).message ?? e).slice(0, 500);
  await db.execute(sql`
    INSERT INTO od_month_cache (office, kind, month, status, attempted_at, error)
    VALUES (${office}, ${kind}, ${month}, ${status}, ${startedAt.toISOString()}, ${msg})
    ON CONFLICT (office, kind, month) DO UPDATE SET status = EXCLUDED.status,
      attempted_at = EXCLUDED.attempted_at, error = EXCLUDED.error`);
}

// ---------- New patients ----------

/** Months due: current every 30 min, previous every 6 h, ten earlier ≈ weekly. */
export function dueNpMonths(
  rows: CacheRow[],
  today: string,
  now: Date,
  s: Stage4Settings,
): string[] {
  const cur = monthOf(today);
  const by = new Map(rows.map((r) => [r.month, r]));
  const out: string[] = [];
  for (let i = 0; i < 12; i++) {
    const m = addMonths(cur, -i);
    const interval =
      i === 0
        ? s.npCurrentMin * 60000
        : i === 1
          ? s.npPreviousHours * 3600000
          : s.npOlderDays * 86400000;
    const r = by.get(m);
    const base = r
      ? r.status === "ok" && r.fetchedAt
        ? r.fetchedAt
        : r.attemptedAt
      : null;
    if (!base || Date.parse(base) + interval <= now.getTime()) out.push(m);
  }
  return out;
}

export async function fetchNewPatients(
  client: OdClient,
  month: string,
  today: string,
  maxPages: number,
) {
  const { first, last } = monthBounds(month);
  const end = last < today ? last : today;
  const rows = await shortQueryAll(
    client,
    S4_SQL.newPatients(first, addDays(end, 1)),
    maxPages,
  );
  const days: Record<string, number> = {};
  rows.forEach((r, i) => {
    const c = `new-patient row ${i}`;
    const d = reqDate(r, "d", c);
    if (monthOf(d) !== month)
      throw new OdError("malformed", `${c}: ${d} outside ${month}`);
    days[d] = (days[d] ?? 0) + reqId(r, "n", c);
  });
  return days;
}

export async function refreshNewPatients(
  db: Db,
  client: OdClient,
  office: string,
  months: string[],
  today: string,
  rs: ReportSettings,
  clock: () => Date = () => new Date(),
) {
  const out = { refreshed: [] as string[], failed: [] as string[] };
  for (const m of months) {
    const startedAt = clock();
    try {
      const days = await fetchNewPatients(client, m, today, rs.ledgerMaxPages);
      const del = db.execute(
        sql`DELETE FROM od_np_days WHERE office = ${office} AND month = ${m}`,
      );
      const ins = Object.entries(days).map(([d, n]) =>
        db.execute(
          sql`INSERT INTO od_np_days (office, month, day, count) VALUES (${office}, ${m}, ${d}, ${n})`,
        ),
      );
      const total = Object.values(days).reduce((s, n) => s + n, 0);
      await storeOk(db, office, "np", m, { total, through: today }, startedAt, [
        del,
        ...ins,
      ]);
      out.refreshed.push(m);
    } catch (e) {
      if (mustStop(e)) throw e;
      await storeFailure(db, office, "np", m, e, startedAt);
      out.failed.push(m);
      if (e instanceof OdError && e.kind === "refused") break;
    }
  }
  return out;
}

export async function readNewPatientDays(
  db: Db,
  office: string,
  month: string,
): Promise<Record<string, number>> {
  const r = await db.execute(
    sql`SELECT day, count FROM od_np_days WHERE office = ${office} AND month = ${month}`,
  );
  return Object.fromEntries(
    rowsOf<{ day: string; count: number }>(r).map((x) => [
      x.day,
      Number(x.count),
    ]),
  );
}

// ---------- Prior-year production ----------

export const PRIOR_YEAR_MONTHS = 14;

/**
 * Prior-year comparison months kept fresh, as in the original project:
 * shiftMonths(currentPracticeMonth, 1 - i - 12) for i = 0..13, i.e. the 14
 * months from 11 to 24 months before the current practice month.
 */
export function priorMonthsNeeded(today: string): string[] {
  const cur = monthOf(today);
  return Array.from({ length: PRIOR_YEAR_MONTHS }, (_, i) =>
    addMonths(cur, 1 - i - 12),
  );
}

export function duePriorMonths(
  rows: CacheRow[],
  today: string,
  now: Date,
  s: Stage4Settings,
): string[] {
  const by = new Map(rows.map((r) => [r.month, r]));
  return priorMonthsNeeded(today).filter((m) => {
    const r = by.get(m);
    const base = r
      ? r.status === "ok" && r.fetchedAt
        ? r.fetchedAt
        : r.attemptedAt
      : null;
    const interval =
      r?.status === "ok"
        ? s.priorYearCacheDays * 86400000
        : s.priorYearCheckHours * 3600000;
    return !base || Date.parse(base) + interval <= now.getTime();
  });
}

export async function fetchPriorYear(
  client: OdClient,
  month: string,
  maxPages: number,
) {
  const { first, last } = monthBounds(month);
  const days: Record<string, number> = {};
  const add = (rows: Record<string, unknown>[], sign: 1 | -1, what: string) =>
    rows.forEach((r, i) => {
      const c = `prior-year ${what} row ${i}`;
      const d = reqDate(r, "d", c);
      if (monthOf(d) !== month)
        throw new OdError("malformed", `${c}: outside ${month}`);
      days[d] =
        Math.round(((days[d] ?? 0) + sign * amount(r, "v", c, true)) * 100) /
        100;
    });
  add(
    await shortQueryAll(client, S4_SQL.priorFees(first, last), maxPages),
    1,
    "fee",
  );
  add(
    await shortQueryAll(client, S4_SQL.priorAdjustments(first, last), maxPages),
    1,
    "adjustment",
  );
  add(
    await shortQueryAll(client, S4_SQL.priorWriteoffs(first, last), maxPages),
    -1,
    "write-off",
  );
  return days;
}

export async function refreshPriorYear(
  db: Db,
  client: OdClient,
  office: string,
  months: string[],
  rs: ReportSettings,
  clock: () => Date = () => new Date(),
) {
  const out = { refreshed: [] as string[], failed: [] as string[] };
  for (const m of months) {
    const startedAt = clock();
    try {
      const days = await fetchPriorYear(client, m, rs.ledgerMaxPages);
      const total =
        Math.round(Object.values(days).reduce((s, v) => s + v, 0) * 100) / 100;
      await storeOk(db, office, "prior", m, { days, total }, startedAt);
      out.refreshed.push(m);
    } catch (e) {
      if (mustStop(e)) throw e;
      await storeFailure(db, office, "prior", m, e, startedAt);
      out.failed.push(m);
    }
  }
  return out;
}

// ---------- Scheduled production ----------

export type ScheduledData = {
  procedures: number;
  gross: number;
  discounts: number;
  capWriteoff: number;
  ppoWriteoff: number;
  subtractPpo: boolean;
  net: number;
};

export const prefOn = (v: unknown) =>
  typeof v === "string" ? /^(1|true)$/i.test(v.trim()) : v === 1 || v === true;

export async function readPreference(
  client: OdClient,
  name: string,
): Promise<boolean> {
  const rows = await shortQueryAll(client, S4_SQL.preference(name), 2);
  return rows.length ? prefOn(rows[0].v) : false;
}

/** Fee × (UnitQty + BaseUnits) − Discount − DiscountPlanAmt − cap estimates − PPO estimates (preference). */
export function scheduledNet(x: Omit<ScheduledData, "net">): number {
  return (
    Math.round(
      (x.gross -
        x.discounts -
        x.capWriteoff -
        (x.subtractPpo ? x.ppoWriteoff : 0)) *
        100,
    ) / 100
  );
}

export async function fetchScheduled(
  client: OdClient,
  month: string,
  maxPages: number,
): Promise<ScheduledData> {
  const { first, last } = monthBounds(month);
  const to = addDays(last, 1);
  const [fees] = await shortQueryAll(client, S4_SQL.schedFees(first, to), 2);
  const wos = await shortQueryAll(
    client,
    S4_SQL.schedWriteoffs(first, to),
    maxPages,
  );
  const subtractPpo = await readPreference(
    client,
    "ReportPandIschedProdSubtractsWO",
  );
  const c = "scheduled-production row";
  const base = {
    procedures: fees ? Number(fees.n ?? 0) : 0,
    gross: fees ? amount(fees, "gross", c, true) : 0,
    discounts: fees ? amount(fees, "disc", c, true) : 0,
    capWriteoff: 0,
    ppoWriteoff: 0,
    subtractPpo,
  };
  wos.forEach((r, i) => {
    const s = reqId(r, "s", `${c} ${i}`);
    const v = amount(r, "wo", `${c} ${i}`, true);
    if (s === 8) base.capWriteoff += v;
    else if (s === 6) base.ppoWriteoff += v;
  });
  return { ...base, net: scheduledNet(base) };
}

export function dueScheduled(
  row: CacheRow | null,
  now: Date,
  s: Stage4Settings,
) {
  if (!row) return true;
  const base =
    row.status === "ok" && row.fetchedAt ? row.fetchedAt : row.attemptedAt;
  return Date.parse(base) + s.schedProdMin * 60000 <= now.getTime();
}

export async function refreshScheduled(
  db: Db,
  client: OdClient,
  office: string,
  month: string,
  rs: ReportSettings,
  clock: () => Date = () => new Date(),
) {
  const startedAt = clock();
  try {
    const data = await fetchScheduled(client, month, rs.ledgerMaxPages);
    await storeOk(db, office, "sched", month, data, startedAt);
    return { ok: true as const, data };
  } catch (e) {
    if (mustStop(e)) throw e;
    await storeFailure(db, office, "sched", month, e, startedAt);
    return { ok: false as const, error: (e as Error).message };
  }
}
