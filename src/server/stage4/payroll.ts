/** Payroll reporting: current vs frozen reports, periods, and the freeze workflow. */
import { sql } from "drizzle-orm";
import type { Office } from "@/lib/offices";
import type { ReportSettings } from "@/lib/reportSettings";
import {
  customPeriod,
  DEFAULT_PAYROLL_SETTINGS,
  freezeWallTime,
  isConfiguredPayPeriod,
  monthPeriod,
  type PayrollOffice,
  type PayrollPeriod,
  type PayrollReport,
  type PayrollSettings,
  payPeriodsBetween,
  validatePayrollSettings,
} from "@/lib/stage4/payroll";
import {
  addDays,
  addMonths,
  daysBetween,
  DEFAULT_TZ,
  monthOf,
  practiceClock,
  zonedInstant,
} from "@/lib/stage4/time";
import { ledgerMonths, monthsBetween } from "@/server/reports/ledger";
import { loadGeneration } from "@/server/reports/load";
import { independentReport, providerReportFor } from "@/server/reports/serve";
import { serveView } from "@/server/reports/views";
import { nowOf, type OpsDeps } from "@/server/stage4/deps";
import {
  insertFrozen,
  readFrozen,
  readSetting,
  sheetOffices,
  writeSetting,
} from "@/server/stage4/snapshot";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const PAYROLL_KIND = "payroll";

export async function readPayrollSettings(db: Db): Promise<PayrollSettings> {
  const v = await readSetting<unknown>(db, "payroll.settings");
  if (!v) return DEFAULT_PAYROLL_SETTINGS;
  try {
    return validatePayrollSettings(v);
  } catch {
    return DEFAULT_PAYROLL_SETTINGS;
  }
}

/** Current report from stored data (ledger when complete, raw fallback otherwise). */
export async function buildPayrollReport(opts: {
  db: Db;
  offices: Office[];
  period: PayrollPeriod;
  today: string;
  rs: ReportSettings;
  tz?: string;
  now?: Date;
}): Promise<PayrollReport> {
  const range = { from: opts.period.from, to: opts.period.to };
  const out: PayrollOffice[] = [];
  for (const o of sheetOffices(opts.offices)) {
    if (!o.office) continue;
    const base: PayrollOffice = {
      slug: o.slug,
      code: o.code,
      name: o.name,
      available: false,
      reason: null,
      source: "none",
      sourceAt: null,
      warnings: [],
      rows: [],
      totals: null,
      daily: null,
    };
    if (o.office.status !== "configured") {
      out.push({
        ...base,
        reason:
          o.office.status === "pending"
            ? "Awaiting Open Dental keys."
            : `Configuration error: ${o.office.error}`,
      });
      continue;
    }
    const live = await loadGeneration(opts.db, o.slug);
    if (!live) {
      const { providerReport: r, ledgerReason } = await independentReport(
        opts.db,
        {
          office: o.slug,
          range,
          today: opts.today,
          settings: opts.rs,
          tz: opts.tz ?? DEFAULT_TZ,
        },
      );
      out.push(
        r
          ? {
              ...base,
              available: true,
              source: r.source,
              sourceAt: r.sourceAt,
              warnings: r.warnings,
              rows: r.rows,
              totals: r.totals,
              daily: r.daily as PayrollOffice["daily"],
            }
          : {
              ...base,
              reason: "No stored snapshot yet.",
              warnings: ledgerReason ? [ledgerReason] : [],
            },
      );
      continue;
    }
    const view = await serveView(opts.db, {
      office: o.slug,
      req: { kind: "custom", range },
      today: opts.today,
    });
    if (!view) {
      out.push({ ...base, reason: "No stored snapshot yet." });
      continue;
    }
    const pr = await providerReportFor(
      opts.db,
      o.slug,
      view,
      live.findings,
      opts.today,
      opts.rs,
      opts.tz,
    );
    out.push({
      ...base,
      available: true,
      source: pr.source,
      sourceAt: pr.source === "ledger" ? pr.sourceAt : live.startedAt,
      warnings: pr.warnings,
      rows: pr.rows,
      totals: pr.totals,
      daily: pr.daily as PayrollOffice["daily"],
    });
  }
  return {
    version: 1,
    period: opts.period,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    source: "current",
    frozen: null,
    offices: out,
    dailyAllowed: daysBetween(range.from, range.to) <= 92,
  };
}

export async function readFrozenPayroll(
  db: Db,
  key: string,
): Promise<PayrollReport | null> {
  const a = await readFrozen(db, PAYROLL_KIND, key);
  if (!a) return null;
  const r = JSON.parse(a.content as string) as PayrollReport;
  return {
    ...r,
    source: "frozen",
    frozen: {
      artifactId: a.id,
      capturedAt: new Date(a.captured_at as string).toISOString(),
      late: a.late,
      manual: (a.meta as { manual?: boolean }).manual === true,
      staleOffices: ((a.completeness as { staleOffices?: string[] })
        .staleOffices ?? []) as string[],
    },
  };
}

export type Eligibility =
  | { ok: true; late: boolean; freezeAt: Date }
  | { ok: false; reason: string };

/** Manual "Freeze now": ended, configured, not yet frozen. */
export async function freezeEligibility(
  db: Db,
  p: PayrollPeriod,
  s: PayrollSettings,
  now: Date,
  tz: string,
): Promise<Eligibility> {
  if (p.kind === "custom")
    return {
      ok: false,
      reason:
        "Custom ranges cannot be frozen; choose a month or a configured pay period.",
    };
  if (p.kind === "payperiod" && !isConfiguredPayPeriod(s, p.from, p.to))
    return { ok: false, reason: "This is not a configured pay period." };
  const today = practiceClock(now, tz).date;
  if (p.to >= today)
    return { ok: false, reason: "The period has not ended yet." };
  if (await readFrozen(db, PAYROLL_KIND, p.key))
    return { ok: false, reason: "This period is already frozen." };
  const w = freezeWallTime(p, s);
  const freezeAt = zonedInstant(w.date, w.time, tz);
  return { ok: true, late: now.getTime() > freezeAt.getTime(), freezeAt };
}

/** Ledger freshness: every office month in the period fetched after the period ended. */
export async function staleOffices(
  db: Db,
  offices: Office[],
  p: PayrollPeriod,
  tz: string,
  rs: ReportSettings,
) {
  const endedAt = zonedInstant(addDays(p.to, 1), "00:00", tz).getTime();
  const out: string[] = [];
  for (const o of offices) {
    if (o.status !== "configured") {
      out.push(o.slug);
      continue;
    }
    if (rs.ledgerEnabled) {
      const rows = new Map(
        (await ledgerMonths(db, o.slug)).map((m) => [m.month, m]),
      );
      const fresh = monthsBetween(monthOf(p.from), monthOf(p.to)).every((m) => {
        const f = rows.get(m)?.fetched_at;
        return !!f && Date.parse(f) >= endedAt;
      });
      if (!fresh) out.push(o.slug);
    } else {
      const g = await loadGeneration(db, o.slug);
      if (!g || Date.parse(g.startedAt) < endedAt) out.push(o.slug);
    }
  }
  return out;
}

/** Create the frozen artifact exactly once; never overwrite. */
export async function freezePeriod(opts: {
  db: Db;
  offices: Office[];
  period: PayrollPeriod;
  today: string;
  rs: ReportSettings;
  tz: string;
  manual: boolean;
  late: boolean;
  by: string | null;
  jobRef: string | null;
  stale: string[];
  now?: Date;
}) {
  const existing = await readFrozen(opts.db, PAYROLL_KIND, opts.period.key);
  if (existing) return { inserted: false, id: existing.id };
  const report = await buildPayrollReport(opts);
  for (const o of report.offices) o.stale = opts.stale.includes(o.slug);
  const capturedAt = opts.now ?? new Date();
  const w = freezeWallTime(opts.period, await readPayrollSettings(opts.db));
  const res = await insertFrozen(opts.db, {
    kind: PAYROLL_KIND,
    format: "json",
    periodKey: opts.period.key,
    periodFrom: opts.period.from,
    periodTo: opts.period.to,
    content: JSON.stringify(report),
    meta: {
      reportType: "Provider Production & Income (payroll input)",
      period: opts.period,
      manual: opts.manual,
      label:
        opts.manual && opts.late
          ? "Manual late capture"
          : opts.manual
            ? "Manual capture"
            : "Scheduled freeze",
    },
    createdBy: opts.by,
    jobRef: opts.jobRef,
    cutoffAt: zonedInstant(w.date, w.time, opts.tz),
    capturedAt,
    sourceTimes: Object.fromEntries(
      report.offices.map((o) => [o.slug, o.sourceAt]),
    ),
    officeCoverage: Object.fromEntries(
      report.offices.map((o) => [
        o.slug,
        { available: o.available, reason: o.reason, source: o.source },
      ]),
    ),
    financialSource:
      [
        ...new Set(
          report.offices.filter((o) => o.available).map((o) => o.source),
        ),
      ].join("+") || "none",
    completeness: {
      staleOffices: opts.stale,
      unavailable: report.offices
        .filter((o) => !o.available)
        .map((o) => o.slug),
    },
    complete:
      opts.stale.length === 0 && report.offices.every((o) => o.available),
    late: opts.late,
  });
  return res;
}

/** Candidate periods for automatic freezing: recent months and pay periods. */
export function candidatePeriods(
  s: PayrollSettings,
  today: string,
): PayrollPeriod[] {
  const months = [
    addMonths(monthOf(today), -1),
    addMonths(monthOf(today), -2),
  ].map(monthPeriod);
  return [
    ...months,
    ...payPeriodsBetween(s, addDays(today, -45), addDays(today, -1)).filter(
      (p) => p.to < today,
    ),
  ];
}

export async function listPeriods(
  db: Db,
  s: PayrollSettings,
  now: Date,
  tz: string,
  lateDays: number,
) {
  const today = practiceClock(now, tz).date;
  const months: PayrollPeriod[] = [];
  for (let i = 0; i < 13; i++)
    months.push(monthPeriod(addMonths(monthOf(today), -i)));
  const pps = payPeriodsBetween(
    s,
    addDays(today, -186),
    addDays(today, 31),
  ).reverse();
  const fr = await db.execute(sql`
    SELECT id, period_key, period_from, period_to, captured_at, late, meta FROM report_artifacts
    WHERE kind = ${PAYROLL_KIND} AND format = 'json' AND frozen ORDER BY period_from DESC`);
  const frozen = rowsOf<{
    id: number;
    period_key: string;
    period_from: string;
    period_to: string;
    captured_at: string;
    late: boolean;
    meta: Record<string, unknown>;
  }>(fr);
  const byKey = new Map(frozen.map((f) => [f.period_key, f]));
  const describe = (p: PayrollPeriod) => {
    const f = byKey.get(p.key);
    const w = freezeWallTime(p, s);
    const freezeAt = zonedInstant(w.date, w.time, tz);
    const status = f
      ? "frozen"
      : p.to >= today
        ? "open"
        : now.getTime() < freezeAt.getTime()
          ? "awaiting freeze"
          : now.getTime() - freezeAt.getTime() > lateDays * 86400000
            ? "missed (manual freeze available)"
            : "freezing";
    return {
      ...p,
      freezeAt: freezeAt.toISOString(),
      status,
      frozen: f
        ? {
            artifactId: Number(f.id),
            capturedAt: new Date(f.captured_at).toISOString(),
            late: f.late,
            label: f.meta?.label ?? null,
          }
        : null,
    };
  };
  const listed = new Set([...months, ...pps].map((p) => p.key));
  // Freezes from earlier calendar settings are preserved and still listed.
  const orphans = frozen
    .filter((f) => !listed.has(f.period_key))
    .map((f) => {
      const [kind] = f.period_key.split(":");
      return {
        kind: kind as PayrollPeriod["kind"],
        key: f.period_key,
        from: f.period_from,
        to: f.period_to,
        label: `${f.period_from} – ${f.period_to} (earlier calendar)`,
        freezeAt: null,
        status: "frozen",
        frozen: {
          artifactId: Number(f.id),
          capturedAt: new Date(f.captured_at).toISOString(),
          late: f.late,
          label: f.meta?.label ?? null,
        },
      };
    });
  return {
    months: months.map(describe),
    payPeriods: pps.map(describe),
    earlier: orphans,
    settings: s,
  };
}

/** Scheduler step: prepare, wait for a post-period refresh, then queue the freeze job. */
export async function advanceFreezes(deps: OpsDeps) {
  const now = nowOf(deps);
  const today = practiceClock(now, deps.tz).date;
  const s = await readPayrollSettings(deps.db);
  const actions: string[] = [];
  for (const p of candidatePeriods(s, today)) {
    if (await readFrozen(deps.db, PAYROLL_KIND, p.key)) continue;
    const w = freezeWallTime(p, s);
    const freezeAt = zonedInstant(w.date, w.time, deps.tz).getTime();
    const t = now.getTime();
    const stateKey = `payroll.freeze.${p.key}`;
    const st =
      (await readSetting<{ preparedAt?: string; lastRefreshAt?: string }>(
        deps.db,
        stateKey,
      )) ?? {};
    if (t < freezeAt - deps.s4.freezePrepMin * 60000) continue;
    if (t - freezeAt > deps.s4.freezeLateDays * 86400000) continue; // missed: manual only
    const months = monthsBetween(monthOf(p.from), monthOf(p.to));
    if (!st.preparedAt) {
      for (const o of deps.offices.filter((x) => x.status === "configured"))
        await deps.tasks.enqueue(
          "ledger",
          o.slug,
          { reason: `payroll freeze preparation ${p.key}`, months },
          25,
        );
      await writeSetting(
        deps.db,
        stateKey,
        { ...st, preparedAt: now.toISOString() },
        "scheduler",
      );
      actions.push(`prepare:${p.key}`);
    }
    if (t < freezeAt) continue;
    const stale = await staleOffices(
      deps.db,
      deps.offices,
      p,
      deps.tz,
      deps.report,
    );
    const waited = t - freezeAt;
    if (stale.length && waited < deps.s4.freezeMaxWaitMin * 60000) {
      const last = st.lastRefreshAt ? Date.parse(st.lastRefreshAt) : 0;
      if (t - last >= 15 * 60000) {
        for (const slug of stale)
          if (
            deps.offices.find((o) => o.slug === slug)?.status === "configured"
          )
            await deps.tasks.enqueue(
              "ledger",
              slug,
              {
                force: false,
                reason: `payroll freeze refresh ${p.key}`,
                months,
              },
              20,
            );
        await writeSetting(
          deps.db,
          stateKey,
          {
            ...st,
            preparedAt: st.preparedAt ?? now.toISOString(),
            lastRefreshAt: now.toISOString(),
          },
          "scheduler",
        );
        actions.push(`await-refresh:${p.key}`);
      }
      continue;
    }
    await deps.ops.enqueue("freeze", p.key, { period: p, stale }, 10);
    actions.push(`freeze:${p.key}`);
  }
  return actions;
}

export async function runFreezeJob(
  deps: OpsDeps,
  payload: { period: PayrollPeriod; stale: string[] },
  jobRef: string,
) {
  const now = nowOf(deps);
  return freezePeriod({
    db: deps.db,
    offices: deps.offices,
    period: payload.period,
    today: practiceClock(now, deps.tz).date,
    rs: deps.report,
    tz: deps.tz,
    manual: false,
    late: false,
    by: null,
    jobRef,
    stale: payload.stale ?? [],
    now,
  });
}

/** Parse report parameters: kind=month&key=YYYY-MM | kind=payperiod&from&to | from&to. */
export function parsePayrollPeriod(
  q: URLSearchParams,
): PayrollPeriod | { error: string } {
  const kind = q.get("kind") ?? (q.get("key") ? "month" : "custom");
  const date = (v: string | null) =>
    v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  if (kind === "month") {
    const key = q.get("key") ?? "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key))
      return { error: "key must be YYYY-MM" };
    return monthPeriod(key);
  }
  const from = date(q.get("from"));
  const to = date(q.get("to"));
  if (!from || !to) return { error: "from and to (YYYY-MM-DD) are required" };
  if (from > to) return { error: "from must not be after to" };
  if (daysBetween(from, to) > 3700) return { error: "range is too long" };
  if (kind === "payperiod")
    return {
      kind: "payperiod",
      key: `payperiod:${from}..${to}`,
      from,
      to,
      label: `${from} – ${to}`,
    };
  if (kind !== "custom")
    return { error: "kind must be month, payperiod or custom" };
  return customPeriod(from, to);
}
