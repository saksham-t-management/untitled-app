/** Assemble API responses from cached views, ledger rows and AR — no Open Dental calls. */
import { sql } from "drizzle-orm";
import type { ReportSettings } from "@/lib/reportSettings";
import { filterSections, type OfficeReport } from "@/lib/reports/build";
import type { Row } from "@/lib/reports/normalize";
import {
  buildProviderReport,
  unavailableReport,
  type ProviderReport,
} from "@/lib/reports/provider";
import type { RangeRequest } from "@/lib/reports/ranges";
import type { ReportMeta } from "@/lib/reports/types";
import { readAr, type ArState } from "@/server/reports/ar";
import {
  type LedgerCoverage,
  ledgerCoverage,
  readLedger,
  sourceFreshness,
} from "@/server/reports/ledger";
import { availability, loadGeneration } from "@/server/reports/load";
import { safeMessage } from "@/server/db/problem";
import type { TaskQueue } from "@/server/reports/tasks";
import { serveView } from "@/server/reports/views";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

const RAW_NOTE =
  "Raw-data fallback: production is gross ProcFee from synced procedures; patient income covers only payments synced within the payment window.";

async function providersOf(db: Db, genId: number): Promise<Row[]> {
  const r = await db.execute(sql`
    SELECT data FROM od_records WHERE generation_id = ${genId} AND resource = 'providers'
    ORDER BY record_key::bigint`);
  return rowsOf<{ data: Row }>(r).map((x) => x.data);
}

/** Provider report from ledger months; needs no snapshot except for provider names. */
async function ledgerReport(
  db: Db,
  office: string,
  cov: Extract<LedgerCoverage, { covered: true }>,
  generationId: number | null,
): Promise<ProviderReport> {
  const { days, checks } = await readLedger(db, office, cov.range);
  const r = buildProviderReport({
    days,
    checks,
    providers: generationId ? await providersOf(db, generationId) : [],
    range: cov.range,
    source: "ledger",
    sourceAt: cov.sourceAt,
    warnings: [
      ...cov.warnings,
      ...(generationId
        ? []
        : [
            "Provider names appear after this office's first snapshot; provider numbers are shown until then.",
          ]),
    ],
  });
  const f = cov.freshness;
  if (f.state === "stale") return unavailableReport(r, f.reason as string);
  return f.reason ? { ...r, warnings: [f.reason, ...r.warnings] } : r;
}

export type IndependentReport = {
  providerReport: ProviderReport | null;
  /** Why there is no provider report. */
  ledgerReason: string | null;
  arAging: ArState;
};

/** What an office can show before its first snapshot: the ledger and AR aging. */
export async function independentReport(
  db: Db,
  opts: {
    office: string;
    range: { from: string | null; to: string | null };
    today: string;
    settings: ReportSettings;
    tz: string;
  },
): Promise<IndependentReport> {
  const [cov, arAging] = await Promise.all([
    ledgerCoverage(
      db,
      opts.office,
      opts.range,
      opts.today,
      opts.settings,
      opts.tz,
    ),
    readAr(db, opts.office),
  ]);
  return {
    providerReport: cov.covered
      ? await ledgerReport(db, opts.office, cov, null)
      : null,
    ledgerReason: cov.covered ? null : cov.reason,
    arAging,
  };
}

export async function providerReportFor(
  db: Db,
  office: string,
  view: { report: OfficeReport; generationId: number },
  findings: ReportMeta["findings"],
  today: string,
  s: ReportSettings,
  tz?: string,
): Promise<ProviderReport> {
  const range = view.report.range;
  const cov = await ledgerCoverage(db, office, range, today, s, tz);
  if (cov.covered) return ledgerReport(db, office, cov, view.generationId);
  const adjWarnings = findings
    .filter((f) =>
      ["inactive_adjustments_skipped", "adjustment_scan_dropped"].includes(
        f.code,
      ),
    )
    .map((f) => `Adjustment coverage: ${f.detail}`);
  const raw = {
    ...view.report.providerReport,
    warnings: [
      `Ledger not used: ${cov.reason}`,
      RAW_NOTE,
      ...adjWarnings,
      ...view.report.providerReport.warnings,
    ],
  };
  const to = !range.to || range.to > today ? today : range.to;
  const g = await loadGeneration(db, office, view.generationId);
  if (!g || !tz || (range.from && range.from > to)) return raw;
  const from = range.from ?? "0001-01-01";
  const f = sourceFreshness(
    [{ at: g.startedAt, first: from, last: to }],
    { from, to },
    today,
    tz,
    "the stored snapshot",
  );
  if (f.state === "stale") return unavailableReport(raw, f.reason as string);
  return f.reason ? { ...raw, warnings: [f.reason, ...raw.warnings] } : raw;
}

export type OfficeReportResponse = Partial<OfficeReport> & {
  meta: ReportMeta;
  finance?: OfficeReport["finance"] & { arAging: ArState };
};

export async function officeReport(
  db: Db,
  opts: {
    office: string;
    req: RangeRequest;
    today: string;
    extended: boolean;
    settings: ReportSettings;
    tasks?: TaskQueue;
    tz?: string;
  },
): Promise<OfficeReportResponse | null> {
  const view = await serveView(db, opts);
  if (!view) return null;
  const g =
    view.generationId === view.live.id
      ? view.live
      : ((await loadGeneration(db, opts.office, view.generationId)) ??
        view.live);
  const avail = availability(g);
  const used = [
    ...new Set(
      [
        view.report.patients,
        view.report.scheduling,
        view.report.clinical,
        view.report.financial,
        view.report.finance,
        view.report.insurance,
        view.report.comms,
        view.report.admin,
      ].flatMap((s) => s.missing),
    ),
  ];
  const tasks = opts.tasks ? await opts.tasks.active(opts.office) : [];
  const meta: ReportMeta = {
    office: opts.office,
    source: "stored snapshot",
    range: view.range,
    rangeKind: opts.req.kind,
    preset: opts.req.kind === "preset" ? opts.req.preset : null,
    generationId: view.generationId,
    liveGenerationId: view.live.id,
    generationKind: g.kind,
    lastFetchedAt: g.startedAt,
    publishedAt: g.publishedAt,
    builtAt: view.builtAt,
    state: view.state,
    building: tasks.some((t) => t.kind === "views"),
    error: view.error,
    complete: g.complete,
    coverage: g.coverage,
    findings: g.findings,
    inheritedFindings: g.findings.filter((f) => f.inheritedFrom),
    failedResources: Object.entries(avail)
      .filter(([, ok]) => !ok)
      .map(([r]) => r),
    missingResources: used,
    notices: [
      "Observed minimum/maximum record dates show what is stored, not proof of complete history. Sync bounds and gaps are listed in findings.",
    ],
    extendedTabs: opts.extended,
    formatVersion: view.report.formatVersion,
  };
  const providerReport = await providerReportFor(
    db,
    opts.office,
    view,
    g.findings,
    opts.today,
    opts.settings,
    opts.tz,
  );
  const ar = await readAr(db, opts.office);
  const full = {
    ...view.report,
    providerReport,
    finance: { ...view.report.finance, arAging: ar },
  };
  return { meta, ...filterSections(full, opts.extended) };
}

export type OverviewOffice = {
  slug: string;
  /** Has figures to show, from whole-practice totals or a snapshot. */
  reporting: boolean;
  /** Snapshot figures cover only patients with recent activity. */
  source: "totals" | "snapshot" | null;
  figuresAt: string | null;
  figuresStale: boolean;
  generationId: number | null;
  publishedAt: string | null;
  builtAt: string | null;
  state: string | null;
  complete: boolean | null;
  warnings: string[];
  error: string | null;
  patients: number | null;
  booked: number | null;
  completedProduction: number | null;
  plannedValue: number | null;
  claims: number | null;
  outstandingEstimate: number | null;
  acceptancePct: number | null;
};

/** Sum only additive measures; null stays null (missing is not zero). */
export function sumOverview(offices: OverviewOffice[]) {
  const add = (k: keyof OverviewOffice) => {
    const vals = offices
      .filter((o) => o.reporting)
      .map((o) => o[k] as number | null);
    if (!vals.length || vals.some((v) => v === null)) return null;
    return (
      Math.round((vals as number[]).reduce((s, v) => s + v, 0) * 100) / 100
    );
  };
  const comp = add("completedProduction");
  const plan = add("plannedValue");
  const denom = (comp ?? 0) + (plan ?? 0);
  return {
    patients: add("patients"),
    booked: add("booked"),
    completedProduction: comp,
    plannedValue: plan,
    claims: add("claims"),
    outstandingEstimate: add("outstandingEstimate"),
    acceptancePct:
      comp === null || plan === null || denom === 0
        ? null
        : (comp / denom) * 100,
    incompleteOffices: offices
      .filter((o) => o.reporting)
      .filter((o) =>
        [o.patients, o.completedProduction, o.plannedValue, o.claims].some(
          (v) => v === null,
        ),
      )
      .map((o) => o.slug),
  };
}

export async function overviewOffice(
  db: Db,
  slug: string,
  req: RangeRequest,
  today: string,
  tasks?: TaskQueue,
): Promise<OverviewOffice> {
  try {
    const v = await serveView(db, { office: slug, req, today, tasks });
    if (!v)
      return {
        slug,
        reporting: false,
        source: null,
        figuresAt: null,
        figuresStale: false,
        generationId: null,
        publishedAt: null,
        builtAt: null,
        state: null,
        complete: null,
        warnings: [],
        error: null,
        patients: null,
        booked: null,
        completedProduction: null,
        plannedValue: null,
        claims: null,
        outstandingEstimate: null,
        acceptancePct: null,
      };
    const r = v.report;
    return {
      slug,
      reporting: true,
      source: "snapshot",
      figuresAt: v.live.startedAt,
      figuresStale: false,
      generationId: v.generationId,
      publishedAt: v.live.publishedAt,
      builtAt: v.builtAt,
      state: v.state,
      complete: v.live.complete,
      warnings: v.live.findings
        .filter((f) => f.severity !== "info")
        .map((f) => f.detail)
        .slice(0, 5),
      error: v.error,
      patients: r.patients.count,
      booked: r.scheduling.count,
      completedProduction: r.financial.completedProduction,
      plannedValue: r.financial.plannedValue,
      claims: r.insurance.claims,
      outstandingEstimate: r.insurance.outstandingEstimate,
      acceptancePct: r.financial.acceptancePct,
    };
  } catch (e) {
    return {
      slug,
      reporting: false,
      source: null,
      figuresAt: null,
      figuresStale: false,
      generationId: null,
      publishedAt: null,
      builtAt: null,
      state: "error",
      complete: null,
      warnings: [],
      error: safeMessage(e),
      patients: null,
      booked: null,
      completedProduction: null,
      plannedValue: null,
      claims: null,
      outstandingEstimate: null,
      acceptancePct: null,
    };
  }
}
