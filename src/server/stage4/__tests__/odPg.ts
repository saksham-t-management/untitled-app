/**
 * Isolated synthetic Open Dental for Stage 4 tests: each office is a throw-away
 * Postgres schema holding synthetic Open Dental tables. ShortQuery requests
 * are validated with the production read-only guard, then executed there with
 * 100-row Offset paging, so the real SQL text is exercised. Values are shaped
 * like Open Dental's MySQL output (0/1 flags, "YYYY-MM-DD HH:MM:SS" times).
 */
import { neon } from "@neondatabase/serverless";
import { config } from "dotenv";
import type { FetchLike } from "@/server/od/client";
import {
  sha256Hex,
  TRUSTED_REPORTS,
  validateShortQuery,
} from "@/server/od/readonly";
import { emulateQr62314 } from "@/server/stage4/__tests__/qrEmulator";

config({ path: ".env.local", quiet: true });

const DDL = `
CREATE TABLE patient (PatNum bigint PRIMARY KEY, FName text, LName text, PatStatus int DEFAULT 0, DateFirstVisit date);
CREATE TABLE provider (ProvNum bigint PRIMARY KEY, Abbr text, FName text, LName text, IsSecondary int DEFAULT 0, ProvColor bigint DEFAULT 0, IsHidden int DEFAULT 0, IsHiddenReport int DEFAULT 0, ItemOrder int DEFAULT 0);
CREATE TABLE operatory (OperatoryNum bigint PRIMARY KEY, OpName text, Abbrev text, ItemOrder int, IsHidden int DEFAULT 0, IsHygiene int DEFAULT 0, ProvDentist bigint DEFAULT 0, ProvHygienist bigint DEFAULT 0);
CREATE TABLE appointment (AptNum bigint PRIMARY KEY, PatNum bigint, AptStatus int, AptDateTime timestamp, Pattern text DEFAULT 'XXXX', Op bigint DEFAULT 0, ProvNum bigint DEFAULT 0, ProvHyg bigint DEFAULT 0, IsHygiene int DEFAULT 0, ColorOverride bigint DEFAULT 0, ProcDescript text DEFAULT '', IsNewPatient int DEFAULT 0, DateTStamp timestamp DEFAULT '2026-01-01');
CREATE TABLE procedurecode (CodeNum bigint PRIMARY KEY, ProcCode text, AbbrDesc text, Descript text);
CREATE TABLE procedurelog (ProcNum bigint PRIMARY KEY, PatNum bigint, AptNum bigint DEFAULT 0, ProvNum bigint DEFAULT 0, ProcDate date, ProcStatus int, ProcFee numeric(12,2) DEFAULT 0, UnitQty int DEFAULT 1, BaseUnits int DEFAULT 0, Discount numeric(12,2) DEFAULT 0, DiscountPlanAmt numeric(12,2) DEFAULT 0, CodeNum bigint DEFAULT 0, DateTStamp timestamp DEFAULT '2026-01-01');
CREATE TABLE claimproc (ClaimProcNum bigint PRIMARY KEY, ProcNum bigint DEFAULT 0, ClaimNum bigint DEFAULT 0, PatNum bigint DEFAULT 0, ProvNum bigint DEFAULT 0, Status int, DateCP date, WriteOff numeric(12,2) DEFAULT 0, InsPayAmt numeric(12,2) DEFAULT 0, WriteOffEst numeric(12,2) DEFAULT -1, WriteOffEstOverride numeric(12,2) DEFAULT -1, SecDateTEdit timestamp DEFAULT '2026-01-01');
CREATE TABLE adjustment (AdjNum bigint PRIMARY KEY, PatNum bigint DEFAULT 0, ProvNum bigint DEFAULT 0, ProcNum bigint DEFAULT 0, AdjDate date, AdjAmt numeric(12,2), SecDateTEdit timestamp DEFAULT '2026-01-01');
CREATE TABLE payment (PayNum bigint PRIMARY KEY, PatNum bigint DEFAULT 0, PayDate date, PayAmt numeric(12,2), DateEntry date, SecDateTEdit timestamp DEFAULT '2026-01-01');
CREATE TABLE paysplit (SplitNum bigint PRIMARY KEY, PayNum bigint DEFAULT 0, PatNum bigint DEFAULT 0, ProvNum bigint DEFAULT 0, DatePay date, SplitAmt numeric(12,2), UnearnedType int DEFAULT 0, SecDateTEdit timestamp DEFAULT '2026-01-01');
CREATE TABLE claimpayment (ClaimPaymentNum bigint PRIMARY KEY, CheckDate date, CheckAmt numeric(12,2), IsPartial int DEFAULT 0, SecDateTEdit timestamp DEFAULT '2026-01-01');
CREATE TABLE schedule (ScheduleNum bigint PRIMARY KEY, SchedDate date, StartTime time, StopTime time, SchedType int, BlockoutType bigint DEFAULT 0, Note text DEFAULT '', ProvNum bigint DEFAULT 0);
CREATE TABLE scheduleop (ScheduleOpNum bigint PRIMARY KEY, ScheduleNum bigint, OperatoryNum bigint);
CREATE TABLE definition (DefNum bigint PRIMARY KEY, Category int, ItemName text, ItemColor bigint DEFAULT 0);
CREATE TABLE preference (PrefName text PRIMARY KEY, ValueString text);
`;

type Row = Record<string, unknown>;
const pad = (n: number) => String(n).padStart(2, "0");
function shape(v: unknown): unknown {
  if (v instanceof Date) {
    const d = `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
    const t = `${pad(v.getHours())}:${pad(v.getMinutes())}:${pad(v.getSeconds())}`;
    return t === "00:00:00" ? d : `${d} ${t}`;
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

export type OdTenant = Awaited<ReturnType<typeof createOdTenant>>;

export async function createOdTenant(label = "od") {
  const base = neon(process.env.DATABASE_URL as string);
  const name = `tm_od_${label}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await base.query(`CREATE SCHEMA "${name}"`);
  await base.transaction([
    base.query(`SET LOCAL search_path TO "${name}"`),
    ...DDL.split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => base.query(s)),
  ]);
  const run = async (q: string, params: unknown[] = []) => {
    const r = await base.transaction([
      base.query(`SET LOCAL search_path TO "${name}"`),
      base.query(q, params),
    ]);
    return (r[1] as Row[]).map((row) =>
      Object.fromEntries(Object.entries(row).map(([k, v]) => [k, shape(v)])),
    );
  };
  const log: Array<{ sql: string; offset: number; office: string }> = [];
  let failNext: ((sqlText: string) => Response | undefined) | null = null;
  let asOf = "2026-12-23"; // the Open Dental server's CURDATE() for QR62314
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/queries/ShortQuery") && init.method === "PUT") {
      const body = JSON.parse(String(init.body ?? "{}")) as {
        SqlCommand: string;
      };
      const offset = Number(u.searchParams.get("Offset") ?? 0);
      log.push({ sql: body.SqlCommand, offset, office: label });
      const injected = failNext?.(body.SqlCommand);
      if (injected) return injected;
      if (sha256Hex(body.SqlCommand) === TRUSTED_REPORTS.QR62314) {
        const rows = await emulateQr62314((q) => run(q), asOf);
        return Response.json(rows.slice(offset, offset + 100));
      }
      const v = validateShortQuery(body.SqlCommand);
      if (!v.ok) return new Response(v.reason, { status: 400 });
      try {
        const rows = await run(`${body.SqlCommand} LIMIT 100 OFFSET ${offset}`);
        return Response.json(rows);
      } catch (e) {
        return new Response(`SQL error: ${(e as Error).message}`, {
          status: 400,
        });
      }
    }
    return new Response("not found", { status: 404 });
  };
  /** Insert rows: table → array of objects (column names as in Open Dental). */
  const seed = async (tables: Record<string, Row[]>) => {
    const qs: Array<[string, unknown[]]> = [];
    for (const [t, rows] of Object.entries(tables))
      for (const r of rows) {
        const cols = Object.keys(r);
        qs.push([
          `INSERT INTO ${t} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
          cols.map((c) => r[c]),
        ]);
      }
    for (let i = 0; i < qs.length; i += 200)
      await base.transaction([
        base.query(`SET LOCAL search_path TO "${name}"`),
        ...qs.slice(i, i + 200).map(([q, p]) => base.query(q, p)),
      ]);
  };
  return {
    name,
    fetch,
    log,
    run,
    seed,
    setAsOf(date: string) {
      asOf = date;
    },
    setFail(f: ((sqlText: string) => Response | undefined) | null) {
      failNext = f;
    },
    drop: () => base.query(`DROP SCHEMA "${name}" CASCADE`),
  };
}

/** Route requests to per-office tenants by the ODFHIR auth header. */
export function multiTenant(
  byAuth: Record<string, { fetch: FetchLike }>,
): FetchLike {
  return async (url, init) => {
    const auth = String(
      (init.headers as Record<string, string>)?.Authorization ?? "",
    );
    const t = byAuth[auth];
    if (!t) return new Response("bad key", { status: 401 });
    return t.fetch(url, init);
  };
}
