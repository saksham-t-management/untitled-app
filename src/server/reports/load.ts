/** Read report inputs from stored rows of one published generation (no Open Dental calls). */
import { sql } from "drizzle-orm";
import { DATED_RESOURCES, type ReportInput } from "@/lib/reports/build";
import type { Range } from "@/lib/reports/ranges";
import type { Row } from "@/lib/reports/normalize";
import type { SyncFinding } from "@/lib/syncTypes";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export type LiveGeneration = {
  id: number;
  office: string;
  kind: string;
  startedAt: string;
  publishedAt: string | null;
  complete: boolean;
  counts: Record<string, number>;
  coverage: Record<string, { from: string | null; to: string | null }>;
  failures: Array<{ resource: string; error: string }>;
  findings: SyncFinding[];
};

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function loadGeneration(
  db: Db,
  office: string,
  id?: number,
): Promise<LiveGeneration | null> {
  const r = await db.execute(
    id === undefined
      ? sql`SELECT g.* FROM od_live l JOIN od_generations g ON g.id = l.generation_id AND g.office = l.office
            WHERE l.office = ${office}`
      : sql`SELECT g.* FROM od_generations g WHERE g.id = ${id} AND g.office = ${office}`,
  );
  const g = rowsOf<Record<string, unknown>>(r)[0];
  if (!g) return null;
  return {
    id: Number(g.id),
    office,
    kind: String(g.kind),
    startedAt: iso(g.started_at) as string,
    publishedAt: iso(g.published_at),
    complete: !!g.complete,
    counts: (g.counts as Record<string, number>) ?? {},
    coverage: (g.coverage as LiveGeneration["coverage"]) ?? {},
    failures: (g.failures as LiveGeneration["failures"]) ?? [],
    findings: (g.findings as SyncFinding[]) ?? [],
  };
}

/** Resources usable for reporting: retrieved (possibly empty) and not failed. */
export function availability(g: LiveGeneration): Record<string, boolean> {
  const failed = new Set([
    ...g.failures.map((f) => f.resource),
    ...g.findings
      .filter((f) => f.code === "resource_failed" && f.resource)
      .map((f) => f.resource as string),
  ]);
  const out: Record<string, boolean> = {};
  for (const r of Object.keys(g.counts)) out[r] = !failed.has(r);
  for (const r of failed) out[r] = false;
  return out;
}

const list = (xs: Iterable<string | number>) =>
  [...new Set([...xs].map(String))].join(",");

export async function loadReportInput(
  db: Db,
  g: LiveGeneration,
  range: Range,
  asOf: string,
): Promise<ReportInput> {
  const dated = Object.keys(DATED_RESOURCES);
  const bounded = !!(range.from || range.to);
  const r = await db.execute(sql`
    SELECT resource, data FROM od_records
    WHERE generation_id = ${g.id} AND office = ${g.office}
      AND (
        NOT (resource = ANY(string_to_array(${dated.join(",")}, ',')))
        OR ${!bounded}::boolean
        OR (record_date IS NOT NULL
          AND record_date >= ${range.from ?? "0000-01-01"}
          AND record_date <= ${range.to ?? "9999-12-31"})
      )`);
  const rows: Record<string, Row[]> = {};
  for (const x of rowsOf<{ resource: string; data: Row }>(r)) {
    rows[x.resource] ??= [];
    rows[x.resource].push(x.data);
  }

  const splits = rows.paysplits ?? [];
  const payInRange = rows.payments ?? [];
  const splitPays = splits
    .map((s) => s.PayNum)
    .filter((v) => v != null) as Array<string | number>;
  const procNums = splits
    .map((s) => s.ProcNum)
    .filter((v) => v != null && Number(v) > 0) as Array<string | number>;
  const rangePays = payInRange
    .map((p) => p.PayNum)
    .filter((v) => v != null) as Array<string | number>;

  const [payRef, withSplits, joinCps] = await Promise.all([
    splitPays.length
      ? db.execute(sql`SELECT data FROM od_records WHERE generation_id = ${g.id}
          AND resource = 'payments' AND record_key = ANY(string_to_array(${list(splitPays)}, ','))`)
      : null,
    rangePays.length
      ? db.execute(sql`SELECT DISTINCT ref_key FROM od_records WHERE generation_id = ${g.id}
          AND resource = 'paysplits' AND ref_key = ANY(string_to_array(${list(rangePays)}, ','))`)
      : null,
    procNums.length
      ? db.execute(sql`SELECT data FROM od_records WHERE generation_id = ${g.id}
          AND resource = 'claimprocs' AND ref_key = ANY(string_to_array(${list(procNums)}, ','))`)
      : null,
  ]);
  const failedSplit = new Set<number>(
    g.findings
      .filter((f) => f.code === "paysplits_missing")
      .flatMap((f) => f.targets ?? f.sample ?? []),
  );
  const docSample = g.findings.find((f) => f.code === "document_sample");
  return {
    office: g.office,
    range,
    asOf,
    rows,
    available: availability(g),
    finance: {
      payments: [
        ...payInRange,
        ...(payRef ? rowsOf<{ data: Row }>(payRef).map((x) => x.data) : []),
      ],
      payNumsWithSplits: new Set(
        withSplits
          ? rowsOf<{ ref_key: string }>(withSplits).map((x) =>
              Number(x.ref_key),
            )
          : [],
      ),
      failedSplitLookups: failedSplit,
      joinClaimprocs: joinCps
        ? rowsOf<{ data: Row }>(joinCps).map((x) => x.data)
        : [],
    },
    documentSampling: docSample
      ? `${docSample.detail}${docSample.inheritedFrom ? ` (from generation ${docSample.inheritedFrom})` : ""}`
      : null,
  };
}
