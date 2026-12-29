/**
 * Cached report views per office, range and report-format version.
 * Presets are precomputed in the background; custom ranges are computed on
 * first request from stored rows, then kept current while recently used.
 * Previous views stay readable while replacements build, and a view always
 * carries the generation it was actually built from.
 */
import { sql } from "drizzle-orm";
import {
  buildOfficeReport,
  type OfficeReport,
  REPORT_FORMAT_VERSION,
} from "@/lib/reports/build";
import {
  PRECOMPUTED,
  presetRange,
  type Range,
  type RangeRequest,
} from "@/lib/reports/ranges";
import {
  type LiveGeneration,
  loadGeneration,
  loadReportInput,
} from "@/server/reports/load";
import { logMessage, safeMessage } from "@/server/db/problem";
import type { TaskQueue } from "@/server/reports/tasks";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const CUSTOM_UPKEEP_DAYS = 3;

export type ViewKey = { view: string; rangeFrom: string; rangeTo: string };

export function viewKey(req: RangeRequest): ViewKey {
  return req.kind === "preset"
    ? { view: req.preset, rangeFrom: "", rangeTo: "" }
    : {
        view: "custom",
        rangeFrom: req.range.from ?? "",
        rangeTo: req.range.to ?? "",
      };
}

type CachedRow = {
  generation_id: number;
  data: OfficeReport;
  built_at: string;
  practice_day: string | null;
  error: string | null;
  error_at: string | null;
};

export async function readView(
  db: Db,
  office: string,
  k: ViewKey,
): Promise<CachedRow | null> {
  const r = await db.execute(sql`
    SELECT generation_id, data, built_at, practice_day, error, error_at FROM od_view_cache
    WHERE office = ${office} AND view = ${k.view} AND range_from = ${k.rangeFrom}
      AND range_to = ${k.rangeTo} AND format_version = ${REPORT_FORMAT_VERSION}`);
  return rowsOf<CachedRow>(r)[0] ?? null;
}

/**
 * Store a built view. Never replaces a view built from a newer generation.
 * Returns false when the generation stopped being live meanwhile.
 */
export async function storeView(
  db: Db,
  office: string,
  k: ViewKey,
  genId: number,
  data: OfficeReport,
  practiceDay: string,
): Promise<boolean> {
  try {
    const r = await db.execute(sql`
      INSERT INTO od_view_cache (office, view, range_from, range_to, format_version, generation_id,
        data, built_at, practice_day, last_used_at, error, error_at)
      VALUES (${office}, ${k.view}, ${k.rangeFrom}, ${k.rangeTo}, ${REPORT_FORMAT_VERSION}, ${genId},
        ${JSON.stringify(data)}::jsonb, now(), ${practiceDay}, now(), NULL, NULL)
      ON CONFLICT (office, view, range_from, range_to, format_version) DO UPDATE SET
        generation_id = EXCLUDED.generation_id, data = EXCLUDED.data, built_at = now(),
        practice_day = EXCLUDED.practice_day, error = NULL, error_at = NULL
      WHERE od_view_cache.generation_id <= EXCLUDED.generation_id
      RETURNING generation_id`);
    return rowsOf(r).length > 0;
  } catch (e) {
    if (/published generation|older generation/.test((e as Error).message))
      return false;
    throw e;
  }
}

async function markError(db: Db, office: string, k: ViewKey, msg: string) {
  await db.execute(sql`
    UPDATE od_view_cache SET error = ${msg.slice(0, 500)}, error_at = now()
    WHERE office = ${office} AND view = ${k.view} AND range_from = ${k.rangeFrom}
      AND range_to = ${k.rangeTo} AND format_version = ${REPORT_FORMAT_VERSION}`);
}

async function touch(db: Db, office: string, k: ViewKey) {
  await db.execute(sql`
    UPDATE od_view_cache SET last_used_at = now()
    WHERE office = ${office} AND view = ${k.view} AND range_from = ${k.rangeFrom}
      AND range_to = ${k.rangeTo} AND format_version = ${REPORT_FORMAT_VERSION}`);
}

export async function computeView(
  db: Db,
  g: LiveGeneration,
  range: Range,
  today: string,
): Promise<OfficeReport> {
  const input = await loadReportInput(db, g, range, today);
  return buildOfficeReport(input);
}

export type ViewState = "fresh" | "stale" | "building" | "error";

export type ServedView = {
  report: OfficeReport;
  generationId: number;
  live: LiveGeneration;
  builtAt: string;
  state: ViewState;
  error: string | null;
  range: Range;
};

const isFresh = (
  row: CachedRow,
  live: LiveGeneration,
  req: RangeRequest,
  today: string,
) =>
  row.generation_id === live.id &&
  (req.kind === "custom" || row.practice_day === today);

/**
 * Serve a view for a page request: cached when possible, otherwise built
 * once from stored rows. Never calls Open Dental. Stale views are returned
 * immediately and a background rebuild is queued.
 */
export async function serveView(
  db: Db,
  opts: {
    office: string;
    req: RangeRequest;
    today: string;
    tasks?: TaskQueue;
  },
): Promise<ServedView | null> {
  const live = await loadGeneration(db, opts.office);
  if (!live) return null;
  const k = viewKey(opts.req);
  const cached = await readView(db, opts.office, k);
  if (cached && isFresh(cached, live, opts.req, opts.today)) {
    await touch(db, opts.office, k);
    return {
      report: cached.data,
      generationId: cached.generation_id,
      live,
      builtAt: new Date(cached.built_at).toISOString(),
      state: cached.error ? "error" : "fresh",
      error: cached.error,
      range: cached.data.range,
    };
  }
  if (cached) {
    await touch(db, opts.office, k);
    let state: ViewState = cached.error ? "error" : "stale";
    if (opts.tasks) {
      await opts.tasks.enqueue("views", opts.office, { reason: "stale view" });
      if (!cached.error) state = "building";
    }
    return {
      report: cached.data,
      generationId: cached.generation_id,
      live,
      builtAt: new Date(cached.built_at).toISOString(),
      state,
      error: cached.error,
      range: cached.data.range,
    };
  }
  const report = await computeView(db, live, opts.req.range, opts.today);
  await storeView(db, opts.office, k, live.id, report, opts.today);
  return {
    report,
    generationId: live.id,
    live,
    builtAt: new Date().toISOString(),
    state: "fresh",
    error: null,
    range: report.range,
  };
}

const preparing = new Set<string>();
const prepareErrors = new Map<string, string>();
let prepareChain: Promise<void> = Promise.resolve();

/**
 * Build an uncached custom view without making the caller wait. Builds read a
 * whole snapshot, so they run one at a time. Returns the last failure, if any.
 */
export function prepareView(
  db: Db,
  office: string,
  range: Range,
  today: string,
): string | null {
  const key = `${office}|${range.from ?? ""}|${range.to ?? ""}`;
  if (!preparing.has(key)) {
    preparing.add(key);
    prepareChain = prepareChain.then(async () => {
      try {
        await serveView(db, { office, req: { kind: "custom", range }, today });
        prepareErrors.delete(key);
      } catch (e) {
        prepareErrors.set(key, safeMessage(e));
        console.error(`[reports] view build failed: ${logMessage(e)}`);
      } finally {
        preparing.delete(key);
      }
    });
  }
  return prepareErrors.get(key) ?? null;
}

/** Background upkeep: presets, recently used custom ranges, and pruning. */
export async function viewUpkeep(
  db: Db,
  office: string,
  today: string,
): Promise<{ built: string[]; failed: string[]; purged: number }> {
  const built: string[] = [];
  const failed: string[] = [];
  const live = await loadGeneration(db, office);
  if (!live) return { built, failed, purged: 0 };
  const jobs: Array<{ k: ViewKey; req: RangeRequest }> = PRECOMPUTED.map(
    (p) => ({
      k: { view: p, rangeFrom: "", rangeTo: "" },
      req: { kind: "preset" as const, preset: p, range: presetRange(p, today) },
    }),
  );
  const customs = await db.execute(sql`
    SELECT range_from, range_to FROM od_view_cache
    WHERE office = ${office} AND view = 'custom' AND format_version = ${REPORT_FORMAT_VERSION}
      AND generation_id <> ${live.id}
      AND last_used_at > now() - make_interval(days => ${CUSTOM_UPKEEP_DAYS})`);
  for (const c of rowsOf<{ range_from: string; range_to: string }>(customs)) {
    const range = { from: c.range_from || null, to: c.range_to || null };
    jobs.push({
      k: { view: "custom", rangeFrom: c.range_from, rangeTo: c.range_to },
      req: { kind: "custom", range },
    });
  }
  for (const j of jobs) {
    const row = await readView(db, office, j.k);
    if (row && isFresh(row, live, j.req, today) && !row.error) continue;
    try {
      const report = await computeView(db, live, j.req.range, today);
      if (await storeView(db, office, j.k, live.id, report, today))
        built.push(`${j.k.view}:${j.k.rangeFrom}:${j.k.rangeTo}`);
    } catch (e) {
      failed.push(j.k.view);
      await markError(db, office, j.k, safeMessage(e)).catch(() => undefined);
    }
  }
  const purged = await db.execute(sql`
    DELETE FROM od_view_cache WHERE office = ${office} AND (
      format_version <> ${REPORT_FORMAT_VERSION}
      OR (view = 'custom' AND generation_id <> ${live.id}
        AND last_used_at <= now() - make_interval(days => ${CUSTOM_UPKEEP_DAYS})))
    RETURNING view`);
  return { built, failed, purged: rowsOf(purged).length };
}

/** Whether background upkeep is needed (new generation or practice-day rollover). */
export async function viewsNeedUpkeep(db: Db, office: string, today: string) {
  const live = await loadGeneration(db, office);
  if (!live) return false;
  const r = await db.execute(sql`
    SELECT count(*)::int AS n FROM od_view_cache
    WHERE office = ${office} AND format_version = ${REPORT_FORMAT_VERSION}
      AND view <> 'custom' AND generation_id = ${live.id} AND practice_day = ${today}
      AND error IS NULL`);
  if ((rowsOf<{ n: number }>(r)[0]?.n ?? 0) < PRECOMPUTED.length) return true;
  const c = await db.execute(sql`
    SELECT 1 FROM od_view_cache WHERE office = ${office} AND view = 'custom'
      AND generation_id <> ${live.id}
      AND last_used_at > now() - make_interval(days => ${CUSTOM_UPKEEP_DAYS}) LIMIT 1`);
  return rowsOf(c).length > 0;
}
