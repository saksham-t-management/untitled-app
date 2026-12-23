/** Assemble API responses from cached views, ledger rows and AR — no Open Dental calls. */
import { sql } from "drizzle-orm";
import type { ReportSettings } from "@/lib/reportSettings";
import { filterSections, type OfficeReport } from "@/lib/reports/build";
import type { Row } from "@/lib/reports/normalize";
import {
  buildProviderReport,
  type ProviderReport,
} from "@/lib/reports/provider";
import type { RangeRequest } from "@/lib/reports/ranges";
import type { ReportMeta } from "@/lib/reports/types";
import { readAr, type ArState } from "@/server/reports/ar";
import { ledgerCoverage, readLedger } from "@/server/reports/ledger";
import { availability, loadGeneration } from "@/server/reports/load";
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

export async function providerReportFor(
  db: Db,
  office: string,
  view: { report: OfficeReport; generationId: number },
  findings: ReportMeta["findings"],
  today: string,
  s: ReportSettings,
): Promise<ProviderReport> {
  const range = view.report.range;
  const cov = await ledgerCoverage(db, office, range, today, s);
  if (cov.covered) {
    const { days, checks } = await readLedger(db, office, cov.range);
    return buildProviderReport({
      days,
      checks,
      providers: await providersOf(db, view.generationId),
      range: cov.range,
      source: "ledger",
      sourceAt: cov.sourceAt,
      warnings: cov.warnings,
    });
  }
  const adjWarnings = findings
    .filter((f) =>
      ["inactive_adjustments_skipped", "adjustment_scan_dropped"].includes(
        f.code,
      ),
    )
    .map((f) => `Adjustment coverage: ${f.detail}`);
  return {
    ...view.report.providerReport,
    warnings: [
      `Ledger not used: ${cov.reason}`,
      RAW_NOTE,
      ...adjWarnings,
      ...view.report.providerReport.warnings,
    ],
  };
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
  reporting: boolean;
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
        : Math.round((comp / denom) * 10000) / 100,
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
      generationId: null,
      publishedAt: null,
      builtAt: null,
      state: "error",
      complete: null,
      warnings: [],
      error: (e as Error).message,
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
