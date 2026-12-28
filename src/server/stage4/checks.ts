/**
 * Data checks.
 * - Report reconciliation: application figures vs the original Open Dental
 *   QR62314 report, run byte-for-byte from its checksum-verified asset.
 * - Copy check: stored record counts/amounts by resource and day vs direct
 *   queries, inside the windows each pull advertised, with record drill-down.
 */
import { sql } from "drizzle-orm";
import {
  addDays,
  monthOf,
  practiceClock,
  zonedInstant,
} from "@/lib/stage4/time";
import type { OdClient } from "@/server/od/client";
import { QR_CODES, type QrResult, runQr62314 } from "@/server/reports/qr62314";
import {
  ledgerCoverage,
  readLedger,
  shortQueryAll,
} from "@/server/reports/ledger";
import { loadGeneration } from "@/server/reports/load";
import { clientFor } from "@/server/reports/worker";
import { readCache, readNewPatientDays } from "@/server/stage4/caches";
import { nowOf, type OpsDeps } from "@/server/stage4/deps";
import { sendAlert } from "@/server/stage4/playbooks";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];
const lit = (d: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`bad date ${d}`);
  return `'${d}'`;
};
const r2 = (n: number) => Math.round(n * 100) / 100;

export const BASELINE_CODES = QR_CODES;
export const BASELINE_LABEL =
  "Practice Production and Collections: the original Open Dental QR62314 report, run unchanged (checksum-verified) and compared with the application's stored figures.";

/** Non-hidden provider directory used to match QR62314 provider labels to provider numbers. */
export const QR_PROVIDER_SQL =
  "SELECT pv.ProvNum AS p, pv.Abbr AS a FROM provider pv WHERE pv.IsHidden = 0 AND pv.IsHiddenReport = 0 ORDER BY pv.ProvNum";

/**
 * Baseline cell parser: numbers, numeric strings, formatted amounts
 * ("$1,234.50", "(12.00)" negative) and base64-encoded printable text.
 */
export function baselineValue(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  const parsed = parseFormatted(s);
  if (parsed !== null) return parsed;
  const decoded = decodePrintableBase64(s);
  return decoded === null ? null : parseFormatted(decoded.trim());
}
function parseFormatted(s: string): number | null {
  const m =
    /^(\()?\s*(-)?\s*\$?\s*(-)?([0-9]{1,3}(,[0-9]{3})+|[0-9]+)(\.[0-9]+)?\s*(\))?$/.exec(
      s,
    );
  if (!m) return null;
  const neg = (!!m[1] && !!m[7]) || !!m[2] || !!m[3];
  if (!!m[1] !== !!m[7]) return null;
  const n = Number(`${m[4].replace(/,/g, "")}${m[6] ?? ""}`);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
export function decodePrintableBase64(s: string): string | null {
  if (s.length < 4 || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s))
    return null;
  const t = Buffer.from(s, "base64").toString("utf8");
  return /^[\x20-\x7e]+$/.test(t) ? t : null;
}
export const baselineText = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return decodePrintableBase64(s) ?? s;
};

type Window = "current" | "mtd" | "ytd";
const MEASURES = [
  "gross",
  "adjustments",
  "writeoffs",
  "net",
  "collections",
  "newPatients",
] as const;
type Measure = (typeof MEASURES)[number];
type Figures = Record<Measure, number | null>;
export type ReportFinding = {
  office: string;
  window: Window;
  measure: string;
  provider?: string;
  app: number | null;
  baseline: number | null;
  difference: number | null;
  note?: string;
};

const windowsFor = (
  date: string,
): Record<Window, { from: string; to: string }> => ({
  current: { from: date, to: date },
  mtd: { from: `${monthOf(date)}-01`, to: date },
  ytd: { from: `${date.slice(0, 4)}-01-01`, to: date },
});

/** Report figures for one office: the original QR62314 plus the provider directory. */
export async function baselineFigures(
  client: OdClient,
  maxPages: number,
  sleep?: (ms: number) => Promise<void>,
) {
  const qr = await runQr62314(client, { maxPages, sleep });
  const dir = (await shortQueryAll(client, QR_PROVIDER_SQL, maxPages)).map(
    (r) => ({ provNum: baselineValue(r.p) ?? -1, label: baselineText(r.a) }),
  );
  return toBaseline(qr, dir);
}

/** Shape a parsed QR62314 result for comparison. Absent windows are unavailable. */
export function toBaseline(
  qr: QrResult,
  directory: Array<{ provNum: number; label: string }>,
) {
  const empty = qr.rows === 0; // no transactions this year: the report's totals are zero
  const figures = {} as Record<Window, Figures>;
  for (const k of ["current", "mtd", "ytd"] as Window[]) {
    const t = qr.totals[k];
    const z = empty ? 0 : null;
    figures[k] = {
      gross: t ? t.gross : z,
      adjustments: t ? t.adjustments : z,
      writeoffs: t ? t.writeoffs : z,
      net: t ? t.net : z,
      collections: t ? t.collections : z,
      newPatients: t ? t.newPatients : z,
    };
  }
  const codeCounts = Object.fromEntries(
    qr.providers.map((p) => [p.label, p.counts]),
  );
  return {
    figures,
    ratios: Object.fromEntries(
      (["current", "mtd", "ytd"] as Window[]).map((k) => [
        k,
        qr.totals[k]?.ratio ?? null,
      ]),
    ) as Record<Window, number | null>,
    providers: qr.providers,
    directory,
    codeCounts,
    rows: qr.rows,
  };
}

/** Application figures from stored data (ledger cache + new-patient counts). */
export async function applicationFigures(
  db: Db,
  office: string,
  date: string,
  today: string,
  deps: OpsDeps,
) {
  const w = windowsFor(date);
  const out = {} as Record<Window, Figures>;
  const providerNet: Record<Window, Record<number, number> | null> = {
    current: null,
    mtd: null,
    ytd: null,
  };
  const notes: string[] = [];
  const npMonths: Record<string, Record<string, number> | null> = {};
  for (
    let m = w.ytd.from.slice(0, 7);
    m <= date.slice(0, 7);
    m = addMonthStr(m)
  ) {
    const c = await readCache(db, "np", office, m);
    // A count read before the compared date is missing, not a difference.
    const last = m === date.slice(0, 7) ? date : `${m}-31`;
    const read = c?.fetchedAt
      ? practiceClock(new Date(c.fetchedAt), deps.tz).date
      : null;
    npMonths[m] =
      read && (read >= last || read.slice(0, 7) > m)
        ? await readNewPatientDays(db, office, m)
        : null;
  }
  for (const k of ["current", "mtd", "ytd"] as Window[]) {
    const cov = await ledgerCoverage(
      db,
      office,
      w[k],
      today,
      deps.report,
      deps.tz,
    );
    let np: number | null = 0;
    for (const [m, days] of Object.entries(npMonths)) {
      if (m < w[k].from.slice(0, 7)) continue;
      if (!days) {
        np = null;
        break;
      }
      np += Object.entries(days)
        .filter(([d]) => d >= w[k].from && d <= w[k].to)
        .reduce((s, [, n]) => s + n, 0);
    }
    const why = !cov.covered
      ? cov.reason
      : cov.freshness.state === "current"
        ? null
        : cov.freshness.reason;
    if (!cov.covered || why) {
      notes.push(`${k}: ledger not available (${why})`);
      out[k] = {
        gross: null,
        adjustments: null,
        writeoffs: null,
        net: null,
        collections: null,
        newPatients: np,
      };
      continue;
    }
    const { days, checks } = await readLedger(db, office, cov.range);
    const f = { gross: 0, adjustments: 0, writeoffs: 0, collections: 0 };
    const pn: Record<number, number> = {};
    for (const d of days) {
      f.gross += d.production;
      f.adjustments += d.adjustments;
      f.writeoffs += -d.writeoff;
      f.collections += d.ptIncome + d.unearned;
      pn[d.prov] =
        (pn[d.prov] ?? 0) + d.production + d.adjustments + d.writeoff;
    }
    f.collections += checks.reduce((s, c) => s + c.amount, 0);
    out[k] = {
      gross: r2(f.gross),
      adjustments: r2(f.adjustments),
      writeoffs: r2(f.writeoffs),
      net: r2(f.gross + f.adjustments - f.writeoffs),
      collections: r2(f.collections),
      newPatients: np,
    };
    providerNet[k] = Object.fromEntries(
      Object.entries(pn).map(([p, v]) => [p, r2(v)]),
    );
  }
  return { figures: out, providerNet, notes };
}
const addMonthStr = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
};

const NOTE: Partial<Record<Measure, string>> = {
  newPatients:
    "Definitions differ: application = first completed appointment; QR62314 = first completed procedure (excluding D9986/D9987 broken-appointment codes).",
};

/**
 * Financial difference > 0.005 or any patient-count difference is a finding.
 * A figure missing on either side is reported as unavailable, never a match.
 * Provider code counts are preserved in the run but have no application
 * equivalent, so they are not compared.
 */
export function compareFigures(
  office: string,
  app: Awaited<ReturnType<typeof applicationFigures>>,
  base: ReturnType<typeof toBaseline>,
): ReportFinding[] {
  const out: ReportFinding[] = [];
  const byLabel = new Map<string, number[]>();
  for (const d of base.directory)
    byLabel.set(d.label, [...(byLabel.get(d.label) ?? []), d.provNum]);
  for (const k of ["current", "mtd", "ytd"] as Window[]) {
    for (const m of MEASURES) {
      const a = app.figures[k][m];
      const b = base.figures[k][m];
      if (a === null || b === null) {
        out.push({
          office,
          window: k,
          measure: m,
          app: a,
          baseline: b,
          difference: null,
          note: `unavailable on ${a === null && b === null ? "both sides" : a === null ? "the application side" : "the report side"}`,
        });
        continue;
      }
      if (m === "newPatients" ? a !== b : Math.abs(a - b) > 0.005)
        out.push({
          office,
          window: k,
          measure: m,
          app: a,
          baseline: b,
          difference: r2(a - b),
          note: NOTE[m],
        });
    }
    const pn = app.providerNet[k];
    const seen = new Set<number>();
    for (const p of base.providers) {
      const b = p.production[k];
      const nums = byLabel.get(p.label) ?? [];
      for (const n of nums) seen.add(n);
      const a =
        pn && nums.length
          ? r2(nums.reduce((s, n) => s + (pn[n] ?? 0), 0))
          : null;
      if (a === null || b === null) {
        out.push({
          office,
          window: k,
          measure: "providerNet",
          provider: p.label,
          app: a,
          baseline: b,
          difference: null,
          note: !nums.length
            ? "provider label not found in the provider directory"
            : "unavailable on one side",
        });
        continue;
      }
      if (Math.abs(a - b) > 0.005)
        out.push({
          office,
          window: k,
          measure: "providerNet",
          provider: p.label,
          app: a,
          baseline: b,
          difference: r2(a - b),
        });
    }
    // Listed providers absent from the report had no transactions: report value 0.
    if (pn)
      for (const d of base.directory) {
        if (seen.has(d.provNum)) continue;
        const a = r2(pn[d.provNum] ?? 0);
        if (Math.abs(a) > 0.005)
          out.push({
            office,
            window: k,
            measure: "providerNet",
            provider: d.label || `#${d.provNum}`,
            app: a,
            baseline: 0,
            difference: a,
          });
      }
  }
  return out;
}

// ---------- copy check ----------

type CopySpec = {
  resource: string;
  table: string;
  id: string;
  dateCol: string;
  amountCol: string | null;
  tsCol: string;
  /** Extra direct-query filter that reproduces the pull's advertised selection. */
  filter: (pullFrom: string) => string;
  join?: string;
};
export const COPY_SPECS: CopySpec[] = [
  {
    resource: "appointments",
    table: "appointment t",
    id: "t.AptNum",
    dateCol: "t.AptDateTime",
    amountCol: null,
    tsCol: "t.DateTStamp",
    filter: () => "1 = 1",
  },
  {
    resource: "payments",
    table: "payment t",
    id: "t.PayNum",
    dateCol: "t.PayDate",
    amountCol: "t.PayAmt",
    tsCol: "t.SecDateTEdit",
    filter: (f) => `t.DateEntry >= ${lit(f)}`,
  },
  {
    resource: "paysplits",
    table: "paysplit t",
    join: "INNER JOIN payment pm ON pm.PayNum = t.PayNum",
    id: "t.SplitNum",
    dateCol: "t.DatePay",
    amountCol: "t.SplitAmt",
    tsCol: "t.SecDateTEdit",
    filter: (f) => `pm.DateEntry >= ${lit(f)}`,
  },
  {
    resource: "adjustments",
    table: "adjustment t",
    id: "t.AdjNum",
    dateCol: "t.AdjDate",
    amountCol: "t.AdjAmt",
    tsCol: "t.SecDateTEdit",
    filter: () => "1 = 1",
  },
];
const STORED_FIELDS: Record<string, { amount: string | null; ts: string }> = {
  appointments: { amount: null, ts: "DateTStamp" },
  payments: { amount: "PayAmt", ts: "SecDateTEdit" },
  paysplits: { amount: "SplitAmt", ts: "SecDateTEdit" },
  adjustments: { amount: "AdjAmt", ts: "SecDateTEdit" },
};
export const COPY_NOT_COVERED = [
  "Paysplits whose payment was deleted upstream are unreachable by PayNum and are not claimed.",
  "Procedure and claim-procedure histories are roster-scoped (no date window) and are not claimed by this check.",
  "Documents, patient notes and sheets are not part of the financial copy check.",
];

export const copySql = {
  daily: (s: CopySpec, pullFrom: string, a: string, b: string) =>
    `SELECT DATE(${s.dateCol}) AS d, COUNT(*) AS n, ${s.amountCol ? `SUM(${s.amountCol})` : "0"} AS v FROM ${s.table} ${s.join ?? ""} WHERE ${s.filter(pullFrom)} AND ${s.dateCol} >= ${lit(a)} AND ${s.dateCol} < ${lit(addDays(b, 1))} GROUP BY DATE(${s.dateCol}) ORDER BY d`.replace(
      /\s+/g,
      " ",
    ),
  records: (s: CopySpec, pullFrom: string, d: string) =>
    `SELECT ${s.id} AS id, ${s.amountCol ?? "0"} AS v, ${s.tsCol} AS ts FROM ${s.table} ${s.join ?? ""} WHERE ${s.filter(pullFrom)} AND ${s.dateCol} >= ${lit(d)} AND ${s.dateCol} < ${lit(addDays(d, 1))} ORDER BY id`.replace(
      /\s+/g,
      " ",
    ),
};

export type CopyFinding = {
  office: string;
  resource: string;
  day: string;
  kind: "missing" | "outdated" | "removed";
  id: string;
  upstream?: number | null;
  stored?: number | null;
  changedAt?: string | null;
};

async function storedDaily(
  db: Db,
  gen: number,
  resource: string,
  a: string,
  b: string,
) {
  const f = STORED_FIELDS[resource];
  const amt = f.amount
    ? sql`SUM(CASE WHEN data->>${f.amount} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (data->>${f.amount})::numeric ELSE 0 END)`
    : sql`0`;
  const r =
    await db.execute(sql`SELECT record_date AS d, COUNT(*) AS n, ${amt} AS v FROM od_records
    WHERE generation_id = ${gen} AND resource = ${resource} AND record_date >= ${a} AND record_date <= ${b} GROUP BY record_date`);
  return new Map(
    rowsOf<{ d: string; n: string | number; v: string | number }>(r).map(
      (x) => [x.d, { n: Number(x.n), v: r2(Number(x.v)) }],
    ),
  );
}
async function storedRecords(db: Db, gen: number, resource: string, d: string) {
  const r = await db.execute(
    sql`SELECT record_key, data FROM od_records WHERE generation_id = ${gen} AND resource = ${resource} AND record_date = ${d}`,
  );
  const f = STORED_FIELDS[resource];
  return new Map(
    rowsOf<{ record_key: string; data: Record<string, unknown> }>(r).map(
      (x) => [
        x.record_key,
        {
          v: f.amount ? r2(Number(x.data[f.amount] ?? 0)) : 0,
          ts: String(x.data[f.ts] ?? ""),
        },
      ],
    ),
  );
}

export async function copyCheckOffice(
  db: Db,
  client: OdClient,
  office: string,
  deps: OpsDeps,
) {
  const g = await loadGeneration(db, office);
  if (!g)
    return {
      status: "skipped" as const,
      reason: "No published snapshot",
      findings: [] as CopyFinding[],
      newer: 0,
      resources: {} as Record<string, unknown>,
    };
  const pulls = rowsOf<{
    resource: string;
    status: string;
    range_from: string | null;
    range_to: string | null;
  }>(
    await db.execute(
      sql`SELECT resource, status, range_from, range_to FROM od_pulls WHERE generation_id = ${g.id}`,
    ),
  );
  const pullStart = practiceClock(new Date(g.startedAt), deps.tz).stamp;
  const genDay = pullStart.slice(0, 10);
  const findings: CopyFinding[] = [];
  let newer = 0;
  const resources: Record<string, unknown> = {};
  const payPull = pulls.find((p) => p.resource === "payments");
  for (const spec of COPY_SPECS) {
    const pull = pulls.find((p) => p.resource === spec.resource);
    const src = spec.resource === "paysplits" ? payPull : pull;
    if (
      !pull ||
      pull.status !== "ok" ||
      (spec.resource === "paysplits" && (!payPull || payPull.status !== "ok"))
    ) {
      resources[spec.resource] = {
        checked: false,
        reason: `pull ${pull?.status ?? "absent"}; coverage not claimed`,
      };
      continue;
    }
    if (
      spec.resource === "adjustments" &&
      g.findings.some(
        (f) =>
          f.code === "inactive_adjustments_skipped" ||
          f.code === "adjustment_scan_dropped",
      )
    ) {
      resources[spec.resource] = {
        checked: false,
        reason: "adjustment scan was partial; coverage not claimed",
      };
      continue;
    }
    const pullFrom = src?.range_from ?? "1900-01-01";
    let a =
      spec.resource === "adjustments"
        ? addDays(genDay, -deps.s4.copyCheckDays)
        : (pull.range_from ?? addDays(genDay, -deps.s4.copyCheckDays));
    if (a < addDays(genDay, -deps.s4.copyCheckDays))
      a = addDays(genDay, -deps.s4.copyCheckDays);
    const b = genDay;
    const upstream = new Map(
      (
        await shortQueryAll(
          client,
          copySql.daily(spec, pullFrom.slice(0, 10), a, b),
          200,
        )
      ).map((r) => [
        baselineText(r.d).slice(0, 10),
        { n: baselineValue(r.n) ?? 0, v: r2(baselineValue(r.v) ?? 0) },
      ]),
    );
    const stored = await storedDaily(db, g.id, spec.resource, a, b);
    const days = [...new Set([...upstream.keys(), ...stored.keys()])].sort();
    const differing = days.filter((d) => {
      const u = upstream.get(d) ?? { n: 0, v: 0 };
      const s = stored.get(d) ?? { n: 0, v: 0 };
      return u.n !== s.n || Math.abs(u.v - s.v) > 0.005;
    });
    let resFindings = 0;
    for (const d of differing.slice(0, 40)) {
      const up = await shortQueryAll(
        client,
        copySql.records(spec, pullFrom.slice(0, 10), d),
        200,
      );
      const st = await storedRecords(db, g.id, spec.resource, d);
      const seen = new Set<string>();
      for (const r of up) {
        const id = String(baselineValue(r.id) ?? baselineText(r.id));
        seen.add(id);
        const ts = baselineText(r.ts);
        const v = r2(baselineValue(r.v) ?? 0);
        const s = st.get(id);
        const changedAfter = !!ts && ts >= pullStart;
        if (!s) {
          if (changedAfter) newer++;
          else {
            findings.push({
              office,
              resource: spec.resource,
              day: d,
              kind: "missing",
              id,
              upstream: v,
              changedAt: ts || null,
            });
            resFindings++;
          }
        } else if (
          Math.abs(s.v - v) > 0.005 ||
          (ts && s.ts && ts !== s.ts && ts > s.ts)
        ) {
          if (changedAfter) newer++;
          else {
            findings.push({
              office,
              resource: spec.resource,
              day: d,
              kind: "outdated",
              id,
              upstream: v,
              stored: s.v,
              changedAt: ts || null,
            });
            resFindings++;
          }
        }
      }
      for (const [id, s] of st)
        if (!seen.has(id)) {
          findings.push({
            office,
            resource: spec.resource,
            day: d,
            kind: "removed",
            id,
            stored: s.v,
          });
          resFindings++;
        }
    }
    resources[spec.resource] = {
      checked: true,
      window: { from: a, to: b },
      days: days.length,
      differingDays: differing.length,
      findings: resFindings,
    };
  }
  return {
    status: findings.length ? ("findings" as const) : ("ok" as const),
    findings,
    newer,
    resources,
    pullStart,
  };
}

// ---------- runs ----------

export async function startRun(
  db: Db,
  kind: "report" | "copy",
  trigger: string,
  periodKey: string,
) {
  await db.execute(sql`UPDATE data_check_runs SET status = 'failed', finished_at = now(), error = 'abandoned: worker stopped'
    WHERE kind = ${kind} AND status = 'running' AND started_at < now() - interval '3 hours'`);
  try {
    const r = await db.execute(
      sql`INSERT INTO data_check_runs (kind, status, trigger, period_key) VALUES (${kind}, 'running', ${trigger}, ${periodKey}) RETURNING id`,
    );
    return Number(rowsOf<{ id: number }>(r)[0].id);
  } catch (e) {
    const err = e as Error & {
      code?: string;
      cause?: { code?: string; message?: string };
    };
    if (
      err.code === "23505" ||
      err.cause?.code === "23505" ||
      /duplicate key|unique/i.test(`${err.message} ${err.cause?.message ?? ""}`)
    )
      return null;
    throw e;
  }
}

async function finishRun(
  db: Db,
  id: number,
  status: "ok" | "findings" | "failed",
  body: {
    offices: unknown;
    findings: unknown[];
    summary: unknown;
    error?: string | null;
  },
) {
  await db.execute(sql`UPDATE data_check_runs SET status = ${status}, finished_at = now(), offices = ${JSON.stringify(body.offices)}::jsonb,
    findings = ${JSON.stringify(body.findings.slice(0, 2000))}::jsonb, summary = ${JSON.stringify(body.summary)}::jsonb, error = ${body.error ?? null} WHERE id = ${id}`);
}

export async function runDataCheck(
  deps: OpsDeps,
  kind: "report" | "copy",
  trigger: string,
  periodKey: string,
) {
  const id = await startRun(deps.db, kind, trigger, periodKey);
  if (!id) return { skipped: "a run of this kind is already in progress" };
  const now = nowOf(deps);
  const today = practiceClock(now, deps.tz).date;
  const offices: Record<string, unknown> = {};
  const findings: unknown[] = [];
  try {
    for (const o of deps.offices.filter((x) => x.status === "configured")) {
      try {
        const client = clientFor(deps, o);
        if (kind === "report") {
          let base: ReturnType<typeof toBaseline>;
          try {
            base = await baselineFigures(client, 300, deps.sleep);
          } catch (e) {
            offices[o.slug] = {
              status: "could not run",
              error: `QR62314 could not run: ${(e as Error).message.slice(0, 300)}`,
              checkedAt: nowOf(deps).toISOString(),
            };
            continue;
          }
          const app = await applicationFigures(
            deps.db,
            o.slug,
            today,
            today,
            deps,
          );
          const f = compareFigures(o.slug, app, base);
          findings.push(...f);
          offices[o.slug] = {
            status: f.length ? "findings" : "ok",
            findings: f.length,
            baseline: base.figures,
            ratios: base.ratios,
            application: app.figures,
            providers: base.providers,
            codeCounts: base.codeCounts,
            notes: app.notes,
            checkedAt: nowOf(deps).toISOString(),
          };
        } else {
          const r = await copyCheckOffice(deps.db, client, o.slug, deps);
          findings.push(...r.findings.slice(0, 200));
          offices[o.slug] = {
            status: r.status,
            findings: r.findings.length,
            examples: r.findings.slice(0, 10),
            newerIgnored: r.newer,
            resources: r.resources,
            pullStart: "pullStart" in r ? r.pullStart : null,
            checkedAt: nowOf(deps).toISOString(),
          };
        }
      } catch (e) {
        offices[o.slug] = {
          status: "unreachable",
          error: (e as Error).message.slice(0, 300),
          checkedAt: nowOf(deps).toISOString(),
        };
      }
    }
    const status =
      findings.length ||
      Object.values(offices).some((o) =>
        ["unreachable", "could not run"].includes(
          (o as { status: string }).status,
        ),
      )
        ? "findings"
        : "ok";
    const summary = {
      label:
        kind === "report"
          ? BASELINE_LABEL
          : "Copy check: stored financial records vs direct queries inside advertised coverage windows.",
      date: today,
      notCovered: kind === "copy" ? COPY_NOT_COVERED : undefined,
      findings: findings.length,
    };
    await finishRun(deps.db, id, status, { offices, findings, summary });
    if (status !== "ok")
      await sendAlert(
        deps,
        `${kind === "report" ? "Report reconciliation" : "Copy check"} ${today}: ${findings.length} finding(s)`,
        [
          summary.label,
          "",
          ...Object.entries(offices).map(
            ([s, o]) => `${s}: ${JSON.stringify(o).slice(0, 600)}`,
          ),
          "",
          ...findings.slice(0, 50).map((f) => JSON.stringify(f)),
        ].join("\n"),
      );
    return { id, status, findings: findings.length };
  } catch (e) {
    await finishRun(deps.db, id, "failed", {
      offices,
      findings,
      summary: {},
      error: (e as Error).message,
    });
    throw e;
  }
}

/** Queue scheduled checks once per practice day at their configured times. */
export async function advanceChecks(deps: OpsDeps) {
  if (!deps.s4.dataChecks) return [];
  const now = nowOf(deps);
  const today = practiceClock(now, deps.tz).date;
  const out: string[] = [];
  for (const [kind, time] of [
    ["report", deps.s4.reportCheckTime],
    ["copy", deps.s4.copyCheckTime],
  ] as const) {
    if (now.getTime() < zonedInstant(today, time, deps.tz).getTime()) continue;
    const r = await deps.db.execute(
      sql`SELECT 1 FROM data_check_runs WHERE kind = ${kind} AND period_key = ${today} AND trigger = 'schedule' LIMIT 1`,
    );
    if (rowsOf(r).length) continue;
    await deps.ops.enqueue(
      "check",
      kind,
      { kind, periodKey: today, trigger: "schedule" },
      40,
    );
    out.push(`check:${kind}`);
  }
  return out;
}

export async function latestRuns(db: Db) {
  const r = await db.execute(sql`
    SELECT DISTINCT ON (kind) id, kind, status, trigger, period_key, started_at, finished_at, offices, findings, summary, error
    FROM data_check_runs ORDER BY kind, started_at DESC`);
  return rowsOf<Record<string, unknown>>(r);
}
