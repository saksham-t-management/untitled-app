/**
 * AR aging from GET reports/Aging (DateAsOf, Limit=1000). Some offices send only
 * 100 rows per page, so the offset follows the rows actually received.
 * Every page must succeed; a failed or suspicious refresh keeps the last
 * complete report and records the failure.
 */
import { sql } from "drizzle-orm";
import { round2 } from "@/lib/reports/normalize";
import { validateAgingRow } from "@/server/reports/validate";
import { mustStop } from "@/server/db/problem";
import { odArAging, odArTrend } from "@/server/db/schema";
import { mayHaveMore, type OdClient } from "@/server/od/client";
import type { Db } from "@/server/sync/store";

export const AR_PAGE = 1000;
export const AR_MAX_PAGES = 500;
/** Open Dental computes the whole report for each page; about 30 s at some offices. */
export const AR_TIMEOUT_MS = 120_000;

export type ArTotals = {
  bal0_30: number;
  bal31_60: number;
  bal61_90: number;
  balOver90: number;
  insWoEst: number;
  insPayEst: number;
  balTotal: number;
  patientPortion: number;
};

export function sumAging(rows: Record<string, unknown>[]): ArTotals {
  const t = {
    bal0_30: 0,
    bal31_60: 0,
    bal61_90: 0,
    balOver90: 0,
    insWoEst: 0,
    insPayEst: 0,
    balTotal: 0,
  };
  rows.forEach((raw, i) => {
    const r = validateAgingRow(raw, i);
    t.bal0_30 += r.Bal_0_30;
    t.bal31_60 += r.Bal_31_60;
    t.bal61_90 += r.Bal_61_90;
    t.balOver90 += r.BalOver90;
    t.insWoEst += r.InsWoEst;
    t.insPayEst += r.InsPayEst;
    t.balTotal += r.BalTotal;
  });
  const out = Object.fromEntries(
    Object.entries(t).map(([k, v]) => [k, round2(v)]),
  ) as Omit<ArTotals, "patientPortion">;
  // Patient portion is the sum of the four age buckets, never the API's own field.
  return {
    ...out,
    patientPortion: round2(t.bal0_30 + t.bal31_60 + t.bal61_90 + t.balOver90),
  };
}

export async function fetchAging(client: OdClient, asOf: string) {
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < AR_MAX_PAGES; page++) {
    const batch = await client.list("/reports/Aging", {
      DateAsOf: asOf,
      Limit: AR_PAGE,
      Offset: rows.length,
    });
    rows.push(...batch);
    if (!mayHaveMore(batch.length)) return rows;
  }
  throw new Error(
    `AR aging exceeded ${AR_MAX_PAGES} pages; refresh treated as incomplete`,
  );
}

export type ArState = {
  totals: ArTotals | null;
  asOf: string | null;
  fetchedAt: string | null;
  patientCount: number | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  trend: Array<{
    month: string;
    asOf: string;
    totals: ArTotals;
    patientCount: number;
  }>;
};

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function readAr(db: Db, office: string): Promise<ArState> {
  const [a, t] = await Promise.all([
    db.execute(sql`SELECT * FROM od_ar_aging WHERE office = ${office}`),
    db.execute(sql`SELECT month, as_of, totals, patient_count FROM od_ar_trend
      WHERE office = ${office} ORDER BY month`),
  ]);
  const r = rowsOf<Record<string, unknown>>(a)[0];
  return {
    totals: (r?.totals as ArTotals) ?? null,
    asOf: (r?.as_of as string) ?? null,
    fetchedAt: iso(r?.fetched_at),
    patientCount: r?.patient_count == null ? null : Number(r.patient_count),
    lastAttemptAt: iso(r?.last_attempt_at),
    lastError: (r?.last_error as string) ?? null,
    lastErrorAt: iso(r?.last_error_at),
    trend: rowsOf<Record<string, unknown>>(t).map((x) => ({
      month: String(x.month),
      asOf: String(x.as_of),
      totals: x.totals as ArTotals,
      patientCount: Number(x.patient_count),
    })),
  };
}

export function arIsStale(s: ArState, now: Date, refreshHours: number) {
  return (
    !s.fetchedAt ||
    now.getTime() - Date.parse(s.fetchedAt) > refreshHours * 3600000
  );
}

export async function refreshAr(
  db: Db,
  client: OdClient,
  office: string,
  today: string,
  now: Date,
  opts: { force?: boolean; refreshHours: number },
): Promise<{ status: "fresh" | "refreshed" | "failed"; error?: string }> {
  const prev = await readAr(db, office);
  if (!opts.force && !arIsStale(prev, now, opts.refreshHours))
    return { status: "fresh" };
  try {
    const rows = await fetchAging(client, today);
    if (rows.length === 0 && (prev.patientCount ?? 0) > 0)
      throw new Error(
        `AR aging returned no rows although the previous report had ${prev.patientCount} patients; treated as an error.`,
      );
    const totals = sumAging(rows);
    const vals = {
      totals,
      asOf: today,
      fetchedAt: now,
      patientCount: rows.length,
      lastAttemptAt: now,
      lastError: null,
      lastErrorAt: null,
    };
    await db.batch([
      db
        .insert(odArAging)
        .values({ office, ...vals })
        .onConflictDoUpdate({ target: odArAging.office, set: vals }),
      db
        .insert(odArTrend)
        .values({
          office,
          month: today.slice(0, 7),
          asOf: today,
          totals,
          patientCount: rows.length,
          fetchedAt: now,
        })
        .onConflictDoUpdate({
          target: [odArTrend.office, odArTrend.month],
          set: {
            asOf: today,
            totals,
            patientCount: rows.length,
            fetchedAt: now,
          },
        }),
    ] as never);
    return { status: "refreshed" };
  } catch (e) {
    if (mustStop(e)) throw e;
    const msg = (e as Error).message.slice(0, 500);
    await db
      .insert(odArAging)
      .values({ office, lastAttemptAt: now, lastError: msg, lastErrorAt: now })
      .onConflictDoUpdate({
        target: odArAging.office,
        set: { lastAttemptAt: now, lastError: msg, lastErrorAt: now },
      });
    return { status: "failed", error: msg };
  }
}
