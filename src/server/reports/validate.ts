/**
 * Strict validation of ledger (ShortQuery) and AR aging rows before any cache
 * update. A malformed row throws OdError("malformed"); callers then keep the
 * previous successful cache.
 */
import { OdError } from "@/server/od/client";

type Row = Record<string, unknown>;

const bad = (ctx: string, msg: string) =>
  new OdError("malformed", `${ctx}: ${msg}`);

function present(r: Row, key: string, ctx: string) {
  if (!Object.hasOwn(r, key)) throw bad(ctx, `missing field "${key}"`);
  return r[key];
}

/** Required calendar date (YYYY-MM-DD, optionally with a midnight time). */
export function reqDate(r: Row, key: string, ctx: string): string {
  const v = present(r, key, ctx);
  const m =
    typeof v === "string"
      ? /^(\d{4}-\d{2}-\d{2})(?:[ T]00:00:00(?:\.0+)?Z?)?$/.exec(v.trim())
      : null;
  if (!m) throw bad(ctx, `invalid date in "${key}": ${JSON.stringify(v)}`);
  const d = new Date(`${m[1]}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== m[1])
    throw bad(ctx, `invalid date in "${key}": ${m[1]}`);
  return m[1];
}

/** Required non-negative integer identifier. */
export function reqId(r: Row, key: string, ctx: string): number {
  const v = present(r, key, ctx);
  const n =
    typeof v === "number"
      ? v
      : typeof v === "string" && /^\d+$/.test(v.trim())
        ? Number(v)
        : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0)
    throw bad(ctx, `invalid identifier in "${key}": ${JSON.stringify(v)}`);
  return n;
}

/**
 * Amount: the field must exist and parse to a finite number. `nullable`
 * fields (documented as possibly NULL) map an explicit null to 0.
 */
export function amount(
  r: Row,
  key: string,
  ctx: string,
  nullable = false,
): number {
  const v = present(r, key, ctx);
  if (v === null) {
    if (nullable) return 0;
    throw bad(ctx, `null amount in "${key}"`);
  }
  const n =
    typeof v === "number"
      ? v
      : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())
        ? Number(v)
        : Number.NaN;
  if (!Number.isFinite(n))
    throw bad(ctx, `invalid amount in "${key}": ${JSON.stringify(v)}`);
  return n;
}

/** 0/1 flag (MySQL boolean expression result). */
export function flag(r: Row, key: string, ctx: string): boolean {
  const v = present(r, key, ctx);
  if (v === 0 || v === "0" || v === false) return false;
  if (v === 1 || v === "1" || v === true) return true;
  throw bad(ctx, `invalid flag in "${key}": ${JSON.stringify(v)}`);
}

/**
 * MySQL SUM() returns NULL only when every input in the group is NULL; the
 * ledger treats that documented case as 0. All other fields are required.
 */
export const LEDGER_NULLABLE_SUMS = true;

/** Aging columns documented as possibly NULL (no insurance estimate). */
export const AR_NULLABLE = new Set(["InsWoEst", "InsPayEst"]);
export const AR_REQUIRED = [
  "Bal_0_30",
  "Bal_31_60",
  "Bal_61_90",
  "BalOver90",
  "InsWoEst",
  "InsPayEst",
  "BalTotal",
] as const;

export function validateAgingRow(r: Row, i: number) {
  if (!r || typeof r !== "object") throw bad(`aging row ${i}`, "not an object");
  const ctx = `aging row ${i}`;
  reqId(r, "PatNum", ctx);
  const out: Record<string, number> = {};
  for (const k of AR_REQUIRED) out[k] = amount(r, k, ctx, AR_NULLABLE.has(k));
  return out as Record<(typeof AR_REQUIRED)[number], number>;
}
