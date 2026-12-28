/**
 * Whole-practice daily totals for the group overview, from read-only
 * ShortQuery sums. Unlike a snapshot they do not depend on which patients were
 * recently active, and an office has them before its first snapshot. Filled by
 * background jobs only; a failed refresh keeps the previous totals.
 */
import { sql } from "drizzle-orm";
import type { Range } from "@/lib/reports/ranges";
import { mustStop } from "@/server/db/problem";
import { type OdClient, OdError } from "@/server/od/client";
import { shortQueryAll } from "@/server/reports/ledger";
import type { OverviewOffice } from "@/server/reports/serve";
import { amount, reqDate, reqId } from "@/server/reports/validate";
import { type CacheRow, storeFailure, storeOk } from "@/server/stage4/caches";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

/** One row per office; the days inside cover its complete history. */
export const TOTALS_KEY = "all";
export const TOTALS_REFRESH_MIN = 60;
const RETRY_MIN = 15;
const STALE_MIN = 180;
/** Some offices answer 100 rows per page and have decades of days. */
const MAX_PAGES = 400;

/** Same definitions as the office report: fee minus discount, estimated minus paid. */
export const TOTALS_SQL = {
  patients: "SELECT COUNT(*) AS n FROM patient WHERE PatStatus <> 4",
  procedures:
    "SELECT DATE(ProcDate) AS d, SUM(CASE WHEN ProcStatus = 2 THEN ProcFee - Discount ELSE 0 END) AS c, SUM(CASE WHEN ProcStatus = 1 THEN ProcFee - Discount ELSE 0 END) AS p FROM procedurelog WHERE ProcStatus IN (1, 2) GROUP BY DATE(ProcDate) ORDER BY d",
  appointments:
    "SELECT DATE(AptDateTime) AS d, COUNT(*) AS n FROM appointment WHERE AptStatus NOT IN (3, 6, 7, 8) GROUP BY DATE(AptDateTime) ORDER BY d",
  claims:
    "SELECT DATE(DateService) AS d, COUNT(*) AS n, SUM(InsPayEst - InsPayAmt) AS v FROM claim GROUP BY DATE(DateService) ORDER BY d",
};

type Day = {
  booked: number;
  completed: number;
  planned: number;
  claims: number;
  outstanding: number;
};

export async function fetchTotals(client: OdClient) {
  const days: Record<string, Day> = {};
  const read = async (
    what: keyof typeof TOTALS_SQL,
    add: (day: Day, row: Record<string, unknown>, ctx: string) => void,
  ) => {
    const seen = new Set<string>();
    const rows = await shortQueryAll(client, TOTALS_SQL[what], MAX_PAGES);
    rows.forEach((r, i) => {
      const ctx = `overview ${what} row ${i}`;
      const d = reqDate(r, "d", ctx);
      // A day read twice means the pages shifted while they were read.
      if (seen.has(d)) throw new OdError("malformed", `${ctx}: ${d} repeated`);
      seen.add(d);
      days[d] ??= {
        booked: 0,
        completed: 0,
        planned: 0,
        claims: 0,
        outstanding: 0,
      };
      add(days[d], r, ctx);
    });
  };
  const [count] = await shortQueryAll(client, TOTALS_SQL.patients, 1);
  if (!count) throw new OdError("malformed", "overview patients: no row");
  const patients = reqId(count, "n", "overview patients");
  await read("procedures", (x, r, c) => {
    x.completed = amount(r, "c", c, true);
    x.planned = amount(r, "p", c, true);
  });
  await read("appointments", (x, r, c) => {
    x.booked = reqId(r, "n", c);
  });
  await read("claims", (x, r, c) => {
    x.claims = reqId(r, "n", c);
    x.outstanding = amount(r, "v", c, true);
  });
  return { patients, days };
}

export function totalsDue(row: CacheRow | null, now: Date) {
  if (!row) return true;
  const min = row.status === "ok" ? TOTALS_REFRESH_MIN : RETRY_MIN;
  return Date.parse(row.attemptedAt) + min * 60000 <= now.getTime();
}

export async function refreshTotals(
  db: Db,
  client: OdClient,
  office: string,
  clock: () => Date = () => new Date(),
) {
  const startedAt = clock();
  try {
    const data = await fetchTotals(client);
    await storeOk(db, office, "totals", TOTALS_KEY, data, startedAt);
    return { ok: true as const, days: Object.keys(data.days).length };
  } catch (e) {
    if (mustStop(e)) throw e;
    await storeFailure(db, office, "totals", TOTALS_KEY, e, startedAt);
    return { ok: false as const, error: (e as Error).message };
  }
}

export type OfficeTotals = {
  fetchedAt: string;
  patients: number;
  booked: number;
  completed: number;
  planned: number;
  claims: number;
  outstanding: number;
};

/** Stored totals of every office for a range. Undated records count only for all time. */
export async function readTotals(
  db: Db,
  range: Range,
): Promise<Map<string, OfficeTotals>> {
  const bounded = range.from !== null || range.to !== null;
  const r = await db.execute(sql`
    SELECT c.office, c.fetched_at, (c.data->>'patients')::int AS patients,
      COALESCE(SUM((d.value->>'booked')::numeric), 0)::float8 AS booked,
      COALESCE(ROUND(SUM((d.value->>'completed')::numeric), 2), 0)::float8 AS completed,
      COALESCE(ROUND(SUM((d.value->>'planned')::numeric), 2), 0)::float8 AS planned,
      COALESCE(SUM((d.value->>'claims')::numeric), 0)::float8 AS claims,
      COALESCE(ROUND(SUM((d.value->>'outstanding')::numeric), 2), 0)::float8 AS outstanding
    FROM od_month_cache c LEFT JOIN LATERAL jsonb_each(c.data->'days') d
      ON (NOT ${bounded}::boolean OR (d.key >= ${range.from ?? "1900-01-01"} AND d.key <= ${range.to ?? "9999-12-31"}))
    WHERE c.kind = 'totals' AND c.month = ${TOTALS_KEY} AND c.data IS NOT NULL
    GROUP BY c.office, c.kind, c.month`);
  return new Map(
    rowsOf<Record<string, unknown>>(r).map((x) => [
      String(x.office),
      {
        fetchedAt: new Date(x.fetched_at as string).toISOString(),
        patients: Number(x.patients),
        booked: Number(x.booked),
        completed: Number(x.completed),
        planned: Number(x.planned),
        claims: Number(x.claims),
        outstanding: Number(x.outstanding),
      },
    ]),
  );
}

/** Put whole-practice totals in place of the snapshot's recent-patient figures. */
export function withTotals(
  o: OverviewOffice,
  t: OfficeTotals | undefined,
  now: Date,
): OverviewOffice {
  if (!t) return o;
  const sum = t.completed + t.planned;
  return {
    ...o,
    reporting: true,
    source: "totals",
    figuresAt: t.fetchedAt,
    figuresStale: now.getTime() - Date.parse(t.fetchedAt) > STALE_MIN * 60000,
    patients: t.patients,
    booked: t.booked,
    completedProduction: t.completed,
    plannedValue: t.planned,
    claims: t.claims,
    outstandingEstimate: t.outstanding,
    acceptancePct: sum ? (t.completed / sum) * 100 : null,
  };
}
