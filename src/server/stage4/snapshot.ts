/**
 * Daily SnapShot from stored data (ledger cache, monthly caches, published
 * snapshots) and saved cutoff sheets. Never calls Open Dental.
 */
import { sql } from "drizzle-orm";
import { practiceToday } from "@/lib/dates";
import { REPORTING_OFFICES, type Office } from "@/lib/offices";
import type { ReportSettings } from "@/lib/reportSettings";
import {
  assembleSheet,
  DEFAULT_SNAPSHOT_SETTINGS,
  PREPARING,
  priorYearFigures,
  ratio,
  round2,
  type SnapshotOffice,
  type SnapshotSettings,
  type SnapshotSheet,
  validateSnapshotSettings,
} from "@/lib/stage4/snapshot";
import {
  monthBounds,
  monthOf,
  practiceClock,
  priorYearDate,
} from "@/lib/stage4/time";
import {
  type Freshness,
  ledgerCoverage,
  readLedger,
  sourceFreshness,
} from "@/server/reports/ledger";
import { loadGeneration } from "@/server/reports/load";
import { providerReportFor } from "@/server/reports/serve";
import {
  prepareView,
  readView,
  serveView,
  viewKey,
} from "@/server/reports/views";
import { readCache, readNewPatientDays } from "@/server/stage4/caches";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const SNAPSHOT_KIND = "daily-snapshot";

// ---------- settings (app_settings) ----------

export async function readSetting<T>(db: Db, key: string): Promise<T | null> {
  const r = await db.execute(
    sql`SELECT value FROM app_settings WHERE key = ${key}`,
  );
  const row = rowsOf<{ value: T }>(r)[0];
  return row ? row.value : null;
}

export async function writeSetting(
  db: Db,
  key: string,
  value: unknown,
  by: string | null,
) {
  await db.execute(sql`
    INSERT INTO app_settings (key, value, updated_at, updated_by)
    VALUES (${key}, ${JSON.stringify(value)}::jsonb, now(), ${by})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`);
}

export async function readSnapshotSettings(db: Db): Promise<SnapshotSettings> {
  const v = await readSetting<unknown>(db, "snapshot.settings");
  if (!v) return DEFAULT_SNAPSHOT_SETTINGS;
  try {
    return validateSnapshotSettings(v);
  } catch {
    return DEFAULT_SNAPSHOT_SETTINGS;
  }
}

// ---------- office list ----------

export type SheetOffice = {
  slug: string;
  code: string;
  name: string;
  office: Office | null;
};

const initials = (name: string) =>
  name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase())
    .join("")
    .slice(0, 5);

/** Reference mapping first, plus any configured office outside it. */
export function sheetOffices(offices: Office[]): SheetOffice[] {
  const out: SheetOffice[] = REPORTING_OFFICES.map((r) => ({
    slug: r.slug,
    code: r.code,
    name: offices.find((o) => o.slug === r.slug)?.name ?? r.name,
    office: offices.find((o) => o.slug === r.slug) ?? null,
  }));
  for (const o of offices)
    if (!out.some((x) => x.slug === o.slug))
      out.push({
        slug: o.slug,
        code: initials(o.name) || o.slug,
        name: o.name,
        office: o,
      });
  return out;
}

// ---------- financial figures ----------

export type Financials = {
  production: number | null;
  collections: number | null;
  source: "ledger" | "raw" | "none";
  sourceAt: string | null;
  notices: string[];
  /** How recent the source is for the range; null when there is no source. */
  freshness: Freshness | null;
  /** Set while the figures are being built in the background. */
  preparing?: string;
};

/**
 * Completed production across the whole month (including later-dated completed
 * entries), as the original Projected column uses. Ledger months are fetched
 * whole; without the ledger the month-to-date figure is the best available.
 */
async function wholeMonthProduction(
  db: Db,
  office: string,
  month: string,
  mtd: Financials,
  rs: ReportSettings,
): Promise<number | null> {
  if (mtd.production === null) return null;
  if (mtd.source !== "ledger" || !rs.ledgerEnabled) return mtd.production;
  const { first, last } = monthBounds(month);
  const { days } = await readLedger(db, office, { from: first, to: last });
  return round2(
    days.reduce((s, d) => s + d.production + d.adjustments + d.writeoff, 0),
  );
}

/**
 * Production = provider-report Tot Prod; collections = patient splits + insurance
 * checks by CheckDate. A source read before the range began gives no figures; one
 * read during it keeps its figures with a notice. A page request never waits for
 * a raw-data build: it reports the figures as being prepared instead.
 */
export async function officeFinancials(
  db: Db,
  office: string,
  range: { from: string; to: string },
  today: string,
  rs: ReportSettings,
  tz: string,
  page = false,
): Promise<Financials> {
  const cov = await ledgerCoverage(db, office, range, today, rs, tz);
  if (cov.covered && cov.freshness.state === "stale")
    return {
      production: null,
      collections: null,
      source: "ledger",
      sourceAt: cov.sourceAt,
      notices: [cov.freshness.reason as string, ...cov.warnings],
      freshness: cov.freshness,
    };
  if (cov.covered) {
    const { days, checks } = await readLedger(db, office, cov.range);
    let prod = 0;
    let pt = 0;
    for (const d of days) {
      prod += d.production + d.adjustments + d.writeoff;
      pt += d.ptIncome + d.unearned;
    }
    const chk = checks.reduce((s, c) => s + c.amount, 0);
    return {
      production: round2(prod),
      collections: round2(pt + chk),
      source: "ledger",
      sourceAt: cov.sourceAt,
      notices: [
        ...(cov.freshness.reason ? [cov.freshness.reason] : []),
        ...cov.warnings,
      ],
      freshness: cov.freshness,
    };
  }
  const live = await loadGeneration(db, office);
  if (!live)
    return {
      production: null,
      collections: null,
      source: "none",
      sourceAt: null,
      notices: [`No ledger (${cov.reason}) and no stored snapshot.`],
      freshness: null,
    };
  const req = { kind: "custom" as const, range };
  if (page && !(await readView(db, office, viewKey(req)))) {
    const failed = prepareView(db, office, range, today);
    return {
      production: null,
      collections: null,
      source: "none",
      sourceAt: null,
      notices: [`Raw-data fallback (ledger: ${cov.reason})`],
      freshness: null,
      preparing: `${PREPARING} from stored records${failed ? ` (last attempt failed: ${failed})` : ""}.`,
    };
  }
  const view = await serveView(db, {
    office,
    req,
    today,
  });
  if (!view)
    return {
      production: null,
      collections: null,
      source: "none",
      sourceAt: null,
      notices: ["No stored snapshot."],
      freshness: null,
    };
  const pr = await providerReportFor(
    db,
    office,
    view,
    live.findings,
    today,
    rs,
    tz,
  );
  // A stale view may still come from an older generation than the live one.
  const startedAt =
    view.generationId === live.id
      ? live.startedAt
      : ((await loadGeneration(db, office, view.generationId))?.startedAt ??
        live.startedAt);
  const freshness = sourceFreshness(
    [{ at: startedAt, first: range.from, last: range.to }],
    range,
    today,
    tz,
    "the stored snapshot",
  );
  return {
    production: pr.totals.totProd,
    collections: pr.practiceCollections,
    source: pr.source,
    sourceAt: pr.source === "ledger" ? pr.sourceAt : startedAt,
    freshness,
    notices: [
      ...(freshness.reason ? [freshness.reason] : []),
      `Raw-data fallback (ledger: ${cov.reason})`,
      ...(pr.practiceCollections === null && freshness.state !== "stale"
        ? [
            "Practice collections unavailable: insurance checks by CheckDate are only in the ledger.",
          ]
        : []),
    ],
  };
}

// ---------- sheet ----------

export type SheetInputs = {
  db: Db;
  date: string;
  today: string;
  tz: string;
  offices: Office[];
  rs: ReportSettings;
  settings?: SnapshotSettings;
  now?: Date;
  /** Per-office capture notes (remedies attempted, fallbacks). */
  capture?: Record<
    string,
    { reasons: string[]; remedies: string[]; notices: string[] }
  >;
  mode?: SnapshotSheet["mode"];
  /** A person is waiting: read offices together and leave slow builds to the background. */
  page?: boolean;
};

/** Offices read at once for a page request. */
const PAGE_LANES = 8;

const LATE_MIN = 60;

/** Today's source is only as good as its age: this many minutes, or two refresh intervals. */
const lateToday = (
  at: string | null,
  i: SheetInputs,
  intervalMin: number,
): boolean => {
  const now = i.now ?? new Date();
  return (
    !!at &&
    i.date === i.today &&
    practiceToday(now, i.tz) === i.today &&
    now.getTime() - Date.parse(at) > Math.max(LATE_MIN, 2 * intervalMin) * 60000
  );
};

export async function officeRow(
  i: SheetInputs,
  o: SheetOffice,
  settings: SnapshotSettings,
): Promise<SnapshotOffice> {
  const base: SnapshotOffice = {
    slug: o.slug,
    code: o.code,
    name: o.name,
    state: "unavailable",
    reasons: [],
    remedies: [...(i.capture?.[o.slug]?.remedies ?? [])],
    notices: [...(i.capture?.[o.slug]?.notices ?? [])],
    mtdProduction: null,
    mtdCollections: null,
    mtdPct: null,
    mtdNewPatients: null,
    dayProduction: null,
    dayCollections: null,
    dayPct: null,
    projected: null,
    financialSource: "none",
    sourceTimes: {
      financial: null,
      newPatients: null,
      scheduled: null,
      priorYear: null,
    },
    priorYear: null,
  };
  if (!o.office)
    return {
      ...base,
      state: "unconfigured",
      reasons: ["Not configured (not in OD_LOCATIONS)."],
    };
  if (o.office.status === "pending")
    return {
      ...base,
      state: "pending",
      reasons: ["Awaiting Open Dental keys."],
    };
  if (o.office.status === "error")
    return {
      ...base,
      reasons: [`Configuration error: ${o.office.error ?? "invalid keys"}`],
    };
  const month = monthOf(i.date);
  const figures = (from: string) =>
    officeFinancials(
      i.db,
      o.slug,
      { from, to: i.date },
      i.today,
      i.rs,
      i.tz,
      i.page,
    );
  const first = monthBounds(month).first;
  // Raw-data builds are large, so outside page requests they run in turn.
  const [mtd, day] = i.page
    ? await Promise.all([figures(first), figures(i.date)])
    : [await figures(first), await figures(i.date)];
  const pyMonth = monthOf(priorYearDate(i.date));
  const [np, sc, py] = await Promise.all([
    readCache(i.db, "np", o.slug, month),
    i.date === i.today ? readCache(i.db, "sched", o.slug, month) : null,
    readCache(i.db, "prior", o.slug, pyMonth),
  ]);
  const at = (iso: string) => {
    const c = practiceClock(new Date(iso), i.tz);
    return `${c.date} ${c.hhmm}`;
  };
  const reasons = [...(i.capture?.[o.slug]?.reasons ?? [])];
  const notices = [
    ...base.notices,
    ...new Set([...mtd.notices, ...day.notices]),
  ];
  const row: SnapshotOffice = {
    ...base,
    notices,
    mtdProduction: mtd.production,
    mtdCollections: mtd.collections,
    mtdPct: ratio(mtd.collections, mtd.production),
    dayProduction: day.production,
    dayCollections: day.collections,
    dayPct: ratio(day.collections, day.production),
    financialSource: mtd.source,
    sourceTimes: { ...base.sourceTimes, financial: mtd.sourceAt },
  };
  const preparing = mtd.preparing ?? day.preparing;
  if (preparing) reasons.push(preparing);
  if (day.freshness?.state === "stale")
    reasons.push(
      `Figures for ${i.date} are unavailable. ${day.freshness.reason}`,
    );
  if (mtd.freshness?.reason && mtd.production !== null)
    reasons.push(`Month-to-date is partial. ${mtd.freshness.reason}`);
  else if (
    mtd.source === "ledger" &&
    mtd.sourceAt &&
    lateToday(mtd.sourceAt, i, i.rs.ledgerCurrentMin)
  )
    reasons.push(
      `Financial figures were last read ${at(mtd.sourceAt)} practice time; later activity today is not included.`,
    );
  if (mtd.source === "raw")
    reasons.push(
      "Financial figures use raw synced data, not the complete ledger.",
    );
  if (mtd.production === null)
    reasons.push("Month-to-date production is unavailable.");
  if (mtd.collections === null && mtd.production !== null)
    reasons.push("Collections are unavailable.");

  if (np?.fetchedAt) {
    const days = await readNewPatientDays(i.db, o.slug, month);
    row.sourceTimes.newPatients = np.fetchedAt;
    // The count stops at the day it was queried through, whenever it was stored.
    const read = practiceToday(new Date(np.fetchedAt), i.tz);
    const through = String(
      (np.data as { through?: string } | null)?.through ?? read,
    );
    const upTo = through < read ? through : read;
    if (upTo < monthBounds(month).first)
      reasons.push(
        `New-patient count is unavailable: last read ${at(np.fetchedAt)} practice time, before the month began.`,
      );
    else {
      row.mtdNewPatients = Object.entries(days)
        .filter(([d]) => d <= i.date)
        .reduce((s, [, n]) => s + n, 0);
      if (upTo < i.date)
        reasons.push(
          `New patients are counted through ${upTo} only (last read ${at(np.fetchedAt)} practice time).`,
        );
      else if (upTo === i.date && i.date < i.today)
        reasons.push(
          `New patients were last read ${at(np.fetchedAt)} practice time, before ${i.date} ended.`,
        );
      else if (lateToday(np.fetchedAt, i, LATE_MIN))
        reasons.push(
          `New patients were last read ${at(np.fetchedAt)} practice time.`,
        );
    }
    if (np.status !== "ok")
      notices.push(
        `Latest new-patient refresh failed (${np.error}); showing the last successful count.`,
      );
  } else
    reasons.push(
      `New-patient count not yet retrieved${np?.error ? ` (${np.error})` : ""}.`,
    );

  const isToday = i.date === i.today;
  if (isToday) {
    const net = sc?.fetchedAt
      ? Number((sc.data as { net?: number })?.net)
      : null;
    const whole = await wholeMonthProduction(i.db, o.slug, month, mtd, i.rs);
    row.sourceTimes.scheduled = sc?.fetchedAt ?? null;
    if (
      net !== null &&
      Number.isFinite(net) &&
      whole !== null &&
      sc?.fetchedAt &&
      mtd.freshness
    ) {
      // Work moves from scheduled to completed: both parts must be from one day.
      const scheduledDay = practiceToday(new Date(sc.fetchedAt), i.tz);
      if (scheduledDay !== mtd.freshness.sourceDay)
        reasons.push(
          `Projected production is unavailable: completed work was read ${mtd.freshness.sourceDay} but scheduled work ${scheduledDay}.`,
        );
      else {
        row.projected = round2(whole + net);
        if (scheduledDay < i.date)
          reasons.push(
            `Projected production is the last known figure, from ${at(sc.fetchedAt)} practice time.`,
          );
        else if (lateToday(sc.fetchedAt, i, LATE_MIN))
          reasons.push(
            `Scheduled production was last read ${at(sc.fetchedAt)} practice time.`,
          );
      }
    } else
      reasons.push(
        `Projected production unavailable${sc?.error ? ` (${sc.error})` : ""}.`,
      );
  }

  const pyDays = py?.fetchedAt
    ? ((py.data as { days?: Record<string, number> })?.days ?? null)
    : null;
  row.priorYear = priorYearFigures({
    office: o.slug,
    date: i.date,
    settings,
    cache: pyDays ? { days: pyDays, fetchedAt: py?.fetchedAt ?? null } : null,
  });
  row.sourceTimes.priorYear = py?.fetchedAt ?? null;

  row.reasons = [...new Set(reasons)];
  row.state =
    mtd.production === null && day.production === null
      ? "unavailable"
      : row.reasons.length
        ? "partial"
        : "ok";
  return row;
}

export async function computeSheet(i: SheetInputs): Promise<SnapshotSheet> {
  const settings = i.settings ?? (await readSnapshotSettings(i.db));
  const list = sheetOffices(i.offices);
  const rows: SnapshotOffice[] = new Array(list.length);
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const n = next++;
      rows[n] = await officeRow(i, list[n], settings);
    }
  };
  await Promise.all(Array.from({ length: i.page ? PAGE_LANES : 1 }, lane));
  return assembleSheet({
    date: i.date,
    tz: i.tz,
    isToday: i.date === i.today,
    mode: i.mode ?? (i.date === i.today ? "live" : "computed"),
    offices: rows,
    settings,
    generatedAt: (i.now ?? new Date()).toISOString(),
  });
}

// ---------- saved sheets ----------

export type ArtifactRow = {
  id: number;
  kind: string;
  format: string;
  period_key: string | null;
  period_from: string | null;
  period_to: string | null;
  content: string | null;
  meta: Record<string, unknown>;
  frozen: boolean;
  complete: boolean;
  late: boolean;
  created_at: string;
  created_by: string | null;
  job_ref: string | null;
  cutoff_at: string | null;
  captured_at: string | null;
  financial_source: string | null;
  source_times: Record<string, unknown>;
  office_coverage: Record<string, unknown>;
  completeness: Record<string, unknown>;
};

export async function readFrozen(
  db: Db,
  kind: string,
  periodKey: string,
  format = "json",
): Promise<ArtifactRow | null> {
  const r = await db.execute(sql`
    SELECT * FROM report_artifacts WHERE kind = ${kind} AND format = ${format}
      AND period_key = ${periodKey} AND frozen LIMIT 1`);
  return rowsOf<ArtifactRow>(r)[0] ?? null;
}

export function sheetFromArtifact(a: ArtifactRow): SnapshotSheet {
  const sheet = JSON.parse(a.content as string) as SnapshotSheet;
  return {
    ...sheet,
    mode: "saved",
    saved: {
      artifactId: a.id,
      cutoffAt: a.cutoff_at ? new Date(a.cutoff_at).toISOString() : null,
      capturedAt: a.captured_at ? new Date(a.captured_at).toISOString() : null,
      frozen: a.frozen,
      late: a.late,
      jobRef: a.job_ref,
    },
  };
}

/** Saved cutoff sheet unless live=1; otherwise computed from stored data. */
export async function getSheet(
  i: SheetInputs & { live: boolean },
): Promise<SnapshotSheet> {
  if (!i.live) {
    const a = await readFrozen(i.db, SNAPSHOT_KIND, i.date);
    if (a) return sheetFromArtifact(a);
  }
  return computeSheet({
    ...i,
    mode: i.live || i.date === i.today ? "live" : "computed",
  });
}

/**
 * Persist a frozen artifact exactly once per (kind, format, period). Returns
 * the existing artifact when one is already frozen (never overwritten).
 */
export async function insertFrozen(
  db: Db,
  a: {
    kind: string;
    format: "json" | "csv" | "pdf";
    periodKey: string;
    periodFrom: string | null;
    periodTo: string | null;
    content: string;
    meta?: Record<string, unknown>;
    createdBy?: string | null;
    jobRef?: string | null;
    cutoffAt?: Date | null;
    capturedAt: Date;
    sourceTimes?: Record<string, unknown>;
    officeCoverage?: Record<string, unknown>;
    financialSource?: string | null;
    completeness?: Record<string, unknown>;
    complete: boolean;
    late?: boolean;
  },
): Promise<{ id: number; inserted: boolean }> {
  const r = await db.execute(sql`
    INSERT INTO report_artifacts (kind, format, period_key, period_from, period_to, content, meta, frozen,
      created_by, job_ref, cutoff_at, captured_at, source_times, office_coverage, financial_source,
      completeness, complete, late)
    VALUES (${a.kind}, ${a.format}, ${a.periodKey}, ${a.periodFrom}, ${a.periodTo}, ${a.content},
      ${JSON.stringify(a.meta ?? {})}::jsonb, true, ${a.createdBy ?? null}, ${a.jobRef ?? null},
      ${a.cutoffAt ? a.cutoffAt.toISOString() : null}, ${a.capturedAt.toISOString()},
      ${JSON.stringify(a.sourceTimes ?? {})}::jsonb, ${JSON.stringify(a.officeCoverage ?? {})}::jsonb,
      ${a.financialSource ?? null}, ${JSON.stringify(a.completeness ?? {})}::jsonb, ${a.complete}, ${a.late ?? false})
    ON CONFLICT (kind, format, period_key) WHERE frozen DO NOTHING
    RETURNING id`);
  const row = rowsOf<{ id: number }>(r)[0];
  if (row) return { id: Number(row.id), inserted: true };
  const existing = await readFrozen(db, a.kind, a.periodKey, a.format);
  return { id: Number(existing?.id), inserted: false };
}

/** Non-frozen artifact (e.g. a delivered PDF). */
export async function insertArtifact(
  db: Db,
  a: {
    kind: string;
    format: "json" | "csv" | "pdf";
    periodKey: string | null;
    periodFrom?: string | null;
    periodTo?: string | null;
    content: string;
    meta?: Record<string, unknown>;
    createdBy?: string | null;
    jobRef?: string | null;
    capturedAt?: Date | null;
    complete?: boolean;
  },
) {
  const r = await db.execute(sql`
    INSERT INTO report_artifacts (kind, format, period_key, period_from, period_to, content, meta, frozen,
      created_by, job_ref, captured_at, complete)
    VALUES (${a.kind}, ${a.format}, ${a.periodKey}, ${a.periodFrom ?? null}, ${a.periodTo ?? null}, ${a.content},
      ${JSON.stringify(a.meta ?? {})}::jsonb, false, ${a.createdBy ?? null}, ${a.jobRef ?? null},
      ${a.capturedAt ? a.capturedAt.toISOString() : null}, ${a.complete ?? false})
    RETURNING id`);
  return Number(rowsOf<{ id: number }>(r)[0].id);
}

/** Artifact metadata recorded for every saved sheet. */
export function sheetArtifactFields(sheet: SnapshotSheet) {
  const officeCoverage: Record<string, unknown> = {};
  const sourceTimes: Record<string, unknown> = {};
  for (const o of sheet.offices) {
    officeCoverage[o.slug] = {
      state: o.state,
      source: o.financialSource,
      reasons: o.reasons,
      remedies: o.remedies,
    };
    sourceTimes[o.slug] = o.sourceTimes;
  }
  const sources = [
    ...new Set(
      sheet.offices
        .filter((o) => o.financialSource !== "none")
        .map((o) => o.financialSource),
    ),
  ];
  return {
    officeCoverage,
    sourceTimes,
    financialSource: sources.join("+") || "none",
    completeness: { complete: sheet.complete, incomplete: sheet.incomplete },
  };
}
