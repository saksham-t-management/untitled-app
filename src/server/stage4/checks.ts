/**
 * Data checks.
 * - Report reconciliation: application figures vs an independently written,
 *   read-only Practice Production & Collections baseline EQUIVALENT to QR62314
 *   (the original SQL text is not available; this is not a reproduction).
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

export const BASELINE_CODES = [
  "D0120",
  "D0140",
  "D0150",
  "ZCA031",
  "ZCA032",
  "ZCA033",
  "ZCA034",
] as const;
export const BASELINE_LABEL =
  "Practice Production and Collections baseline — an independently implemented equivalent of QR62314 (original SQL bytes unavailable; not an exact-text reproduction).";

/** Independent baseline SQL (does not reuse the application's ledger queries). */
export const BASELINE_SQL = {
  gross: (a: string, b: string) =>
    `SELECT DATE(pl.ProcDate) AS d, pl.ProvNum AS p, SUM(pl.ProcFee * (pl.UnitQty + pl.BaseUnits)) AS v FROM procedurelog pl WHERE pl.ProcStatus = 2 AND pl.ProcDate >= ${lit(a)} AND pl.ProcDate <= ${lit(b)} GROUP BY DATE(pl.ProcDate), pl.ProvNum ORDER BY d, p`,
  adjustments: (a: string, b: string) =>
    `SELECT DATE(adj.AdjDate) AS d, adj.ProvNum AS p, SUM(adj.AdjAmt) AS v FROM adjustment adj WHERE adj.AdjDate >= ${lit(a)} AND adj.AdjDate <= ${lit(b)} GROUP BY DATE(adj.AdjDate), adj.ProvNum ORDER BY d, p`,
  writeoffs: (a: string, b: string) =>
    `SELECT DATE(cp.DateCP) AS d, cp.ProvNum AS p, SUM(cp.WriteOff) AS v FROM claimproc cp WHERE cp.Status IN (1, 4) AND cp.DateCP >= ${lit(a)} AND cp.DateCP <= ${lit(b)} GROUP BY DATE(cp.DateCP), cp.ProvNum ORDER BY d, p`,
  patientPayments: (a: string, b: string) =>
    `SELECT DATE(pm.PayDate) AS d, SUM(pm.PayAmt) AS v FROM payment pm WHERE pm.PayDate >= ${lit(a)} AND pm.PayDate <= ${lit(b)} GROUP BY DATE(pm.PayDate) ORDER BY d`,
  insuranceChecks: (a: string, b: string) =>
    `SELECT DATE(cpay.CheckDate) AS d, SUM(cpay.CheckAmt) AS v FROM claimpayment cpay WHERE cpay.IsPartial = 0 AND cpay.CheckDate >= ${lit(a)} AND cpay.CheckDate <= ${lit(b)} GROUP BY DATE(cpay.CheckDate) ORDER BY d`,
  newPatients: (a: string, b: string) =>
    `SELECT DATE(fp.FirstProc) AS d, COUNT(*) AS n FROM (SELECT pl.PatNum, MIN(pl.ProcDate) AS FirstProc FROM procedurelog pl INNER JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum WHERE pl.ProcStatus = 2 AND pc.ProcCode NOT IN ('D9986', 'D9987') GROUP BY pl.PatNum) fp WHERE fp.FirstProc >= ${lit(a)} AND fp.FirstProc <= ${lit(b)} GROUP BY DATE(fp.FirstProc) ORDER BY d`,
  codeCounts: (a: string, b: string) =>
    `SELECT DATE(pl.ProcDate) AS d, pc.ProcCode AS c, COUNT(*) AS n FROM procedurelog pl INNER JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum WHERE pl.ProcStatus = 2 AND pc.ProcCode IN (${BASELINE_CODES.map((c) => `'${c}'`).join(", ")}) AND pl.ProcDate >= ${lit(a)} AND pl.ProcDate <= ${lit(b)} GROUP BY DATE(pl.ProcDate), pc.ProcCode ORDER BY d, c`,
  providers: () =>
    `SELECT pv.ProvNum AS p, pv.Abbr AS a FROM provider pv WHERE pv.IsHidden = 0 AND pv.IsHiddenReport = 0 ORDER BY pv.ProvNum`,
} as const;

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

/** Baseline figures for one office (read-only, independent queries). */
export async function baselineFigures(
  client: OdClient,
  date: string,
  maxPages: number,
) {
  const w = windowsFor(date);
  const q = (s: string) => shortQueryAll(client, s, maxPages);
  const [gross, adj, wo, pay, ins, np, codes, provs] = [
    await q(BASELINE_SQL.gross(w.ytd.from, date)),
    await q(BASELINE_SQL.adjustments(w.ytd.from, date)),
    await q(BASELINE_SQL.writeoffs(w.ytd.from, date)),
    await q(BASELINE_SQL.patientPayments(w.ytd.from, date)),
    await q(BASELINE_SQL.insuranceChecks(w.ytd.from, date)),
    await q(BASELINE_SQL.newPatients(w.ytd.from, date)),
    await q(BASELINE_SQL.codeCounts(w.mtd.from, date)),
    await q(BASELINE_SQL.providers()),
  ];
  const day = (r: Record<string, unknown>) => baselineText(r.d).slice(0, 10);
  const sumIn = (
    rows: Record<string, unknown>[],
    k: Window,
    key = "v",
    prov?: number,
  ) =>
    r2(
      rows
        .filter(
          (r) =>
            day(r) >= w[k].from &&
            day(r) <= w[k].to &&
            (prov === undefined || baselineValue(r.p) === prov),
        )
        .reduce((s, r) => s + (baselineValue(r[key]) ?? 0), 0),
    );
  const out = {} as Record<Window, Figures>;
  for (const k of ["current", "mtd", "ytd"] as Window[]) {
    const g = sumIn(gross, k);
    const a = sumIn(adj, k);
    const x = sumIn(wo, k);
    out[k] = {
      gross: g,
      adjustments: a,
      writeoffs: x,
      net: r2(g + a - x),
      collections: r2(sumIn(pay, k) + sumIn(ins, k)),
      newPatients: sumIn(np, k, "n"),
    };
  }
  const providers = provs.map((p) => ({
    provNum: baselineValue(p.p) ?? -1,
    label: baselineText(p.a),
  }));
  const providerNet: Record<Window, Record<number, number>> = {
    current: {},
    mtd: {},
    ytd: {},
  };
  for (const k of ["current", "mtd", "ytd"] as Window[])
    for (const p of providers)
      providerNet[k][p.provNum] = r2(
        sumIn(gross, k, "v", p.provNum) +
          sumIn(adj, k, "v", p.provNum) -
          sumIn(wo, k, "v", p.provNum),
      );
  const codeCounts: Record<string, { day: number; mtd: number }> = {};
  for (const c of BASELINE_CODES) codeCounts[c] = { day: 0, mtd: 0 };
  for (const r of codes) {
    const c = baselineText(r.c);
    if (!codeCounts[c]) continue;
    const n = baselineValue(r.n) ?? 0;
    codeCounts[c].mtd += n;
    if (day(r) === date) codeCounts[c].day += n;
  }
  return { figures: out, providers, providerNet, codeCounts };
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
    npMonths[m] = c?.fetchedAt ? await readNewPatientDays(db, office, m) : null;
  }
  for (const k of ["current", "mtd", "ytd"] as Window[]) {
    const cov = await ledgerCoverage(db, office, w[k], today, deps.report);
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
    if (!cov.covered) {
      notes.push(`${k}: ledger not available (${cov.reason})`);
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

/** Monetary difference > 0.005 or any count difference is a finding. Discrepancies are preserved, not redefined. */
export function compareFigures(
  office: string,
  app: Awaited<ReturnType<typeof applicationFigures>>,
  base: Awaited<ReturnType<typeof baselineFigures>>,
): ReportFinding[] {
  const out: ReportFinding[] = [];
  for (const k of ["current", "mtd", "ytd"] as Window[]) {
    for (const m of MEASURES) {
      const a = app.figures[k][m];
      const b = base.figures[k][m];
      const isCount = m === "newPatients";
      if (a === null || b === null) {
        out.push({
          office,
          window: k,
          measure: m,
          app: a,
          baseline: b,
          difference: null,
          note: "unavailable on one side",
        });
        continue;
      }
      const d = r2(a - b);
      if (isCount ? a !== b : Math.abs(a - b) > 0.005)
        out.push({
          office,
          window: k,
          measure: m,
          app: a,
          baseline: b,
          difference: d,
          note:
            m === "newPatients"
              ? "Definitions differ: application = first completed appointment; baseline = first completed procedure excluding D9986/D9987."
              : m === "collections"
                ? "Application = paysplits + insurance checks by CheckDate; baseline = patient payments by PayDate + finalized checks."
                : undefined,
        });
    }
    const pn = app.providerNet[k];
    for (const p of base.providers) {
      const b = base.providerNet[k][p.provNum] ?? 0;
      const a = pn ? (pn[p.provNum] ?? 0) : null;
      if (a === null) continue;
      if (Math.abs(a - b) > 0.005)
        out.push({
          office,
          window: k,
          measure: "providerNet",
          provider: p.label || `#${p.provNum}`,
          app: a,
          baseline: b,
          difference: r2(a - b),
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
          const base = await baselineFigures(client, today, 300);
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
            application: app.figures,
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
      Object.values(offices).some(
        (o) => (o as { status: string }).status === "unreachable",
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
