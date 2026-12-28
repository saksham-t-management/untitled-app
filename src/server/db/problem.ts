/**
 * Database errors by cause. Drizzle's own message is the whole statement with
 * its parameters, so only the driver's reason is ever stored, logged or shown.
 */
import { createHash } from "node:crypto";

export type DbCause =
  | "missing_table"
  | "missing_column"
  | "missing_constraint"
  | "missing_function"
  | "permission"
  | "connection"
  | "timeout"
  | "transaction"
  | "too_large"
  | "sql"
  | "unknown";

const BY_STATE: Record<string, DbCause> = {
  "42P01": "missing_table",
  "42703": "missing_column",
  "42P10": "missing_constraint",
  "42883": "missing_function",
  "42501": "permission",
  "28P01": "permission",
  "28000": "permission",
  "57014": "timeout",
};
const PLAIN: Record<DbCause, string> = {
  missing_table: "a required database update has not been applied",
  missing_column: "a required database update has not been applied",
  missing_constraint: "a required database update has not been applied",
  missing_function: "a required database update has not been applied",
  permission: "the app's database user lacks a permission it needs",
  connection: "the database cannot be reached",
  timeout: "the database took too long to answer",
  transaction: "the database could not complete a transaction",
  too_large: "a stored result is too large to read in one request",
  sql: "the database refused a request",
  unknown: "the database reported an unexpected error",
};
/** Problems of the database itself, the same for every office. */
const SHARED = new Set<DbCause>([
  "missing_table",
  "missing_column",
  "missing_constraint",
  "missing_function",
  "permission",
  "connection",
]);

/** Driver text without URLs or data values; double-quoted names stay. */
const clean = (m: string) =>
  m
    .split("\n")[0]
    .replace(/\b[a-z]+:\/\/\S+/gi, "[url]")
    .replace(/'[^']*'/g, "'…'")
    .replace(/(invalid input[^:]*|out of range[^:]*): .*/i, "$1")
    .replace(/\s+/g, " ")
    .slice(0, 200);

export class DatabaseProblem extends Error {
  readonly kind = "database";
  readonly reason: DbCause;
  readonly sqlstate: string | null;
  /** Sanitized driver message, for server logs only. */
  readonly detail: string;
  /** Same cause, same reference: ties a screen message to its log line. */
  readonly ref: string;
  constructor(reason: DbCause, sqlstate: string | null, detail: string) {
    const ref = `DB-${createHash("sha256")
      .update(`${reason}|${sqlstate}|${detail}`)
      .digest("hex")
      .slice(0, 6)
      .toUpperCase()}`;
    super(`Database problem: ${PLAIN[reason]}. Reference ${ref}.`);
    this.name = "DatabaseProblem";
    this.reason = reason;
    this.sqlstate = sqlstate;
    this.detail = detail;
    this.ref = ref;
  }
  get shared() {
    return SHARED.has(this.reason);
  }
  get logLine() {
    return `ref=${this.ref} cause=${this.reason} sqlstate=${this.sqlstate ?? "none"} detail="${this.detail}"`;
  }
}

type Link = {
  name?: string;
  code?: unknown;
  message?: string;
  cause?: unknown;
  sourceError?: unknown;
};

/** The database problem behind an error, or null when it is something else. */
export function databaseProblem(e: unknown): DatabaseProblem | null {
  let wrapped = false;
  const texts: string[] = [];
  let x = e as Link | undefined;
  for (let depth = 0; x && typeof x === "object" && depth < 6; depth++) {
    if (x instanceof DatabaseProblem) return x;
    const drizzle = /^Failed query:/.test(x.message ?? "");
    if (drizzle || x.name === "NeonDbError") wrapped = true;
    if (!drizzle) texts.push(x.message ?? "");
    if (
      wrapped &&
      typeof x.code === "string" &&
      /^[0-9A-Z]{5}$/.test(x.code) &&
      /\d/.test(x.code)
    ) {
      const c = x.code;
      const reason =
        BY_STATE[c] ??
        (/^(08|57P|53)/.test(c)
          ? "connection"
          : /^(40|25|55)/.test(c)
            ? "transaction"
            : "sql");
      return new DatabaseProblem(reason, c, clean(x.message ?? ""));
    }
    x = (x.cause ?? x.sourceError) as Link | undefined;
  }
  if (!wrapped) return null;
  const m = texts.join(" ");
  const reason: DbCause = /too large/i.test(m)
    ? "too_large"
    : /time[d]? ?out/i.test(m)
      ? "timeout"
      : /password authentication|permission denied/i.test(m)
        ? "permission"
        : /connect|fetch failed|network|socket|ECONN|ENOTFOUND|HTTP status 5/i.test(
              m,
            )
          ? "connection"
          : "unknown";
  return new DatabaseProblem(
    reason,
    null,
    clean(
      m.replace(/^(.*?HTTP status \d+).*?"message":"([^"]*)".*$/s, "$1: $2"),
    ),
  );
}

/** Message safe to store, log and show: never SQL text or parameters. */
export const safeMessage = (e: unknown): string =>
  databaseProblem(e)?.message ?? (e as Error)?.message ?? String(e);

/** For server logs: the safe message, or the sanitized cause with its SQLSTATE. */
export const logMessage = (e: unknown): string =>
  databaseProblem(e)?.logLine ?? (e as Error)?.message ?? String(e);

/** Neither a cancellation nor a database failure is a missing Open Dental record. */
export const mustStop = (e: unknown): boolean =>
  (e as { kind?: string })?.kind === "cancelled" || databaseProblem(e) !== null;
