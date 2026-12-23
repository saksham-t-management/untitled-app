/** Read-only guards for Open Dental requests. */
import { createHash } from "node:crypto";

/**
 * Immutable trusted report assets, by SHA-256 of their exact bytes. Only these
 * may bypass the single-SELECT guard, and only through the trusted-report path.
 */
export const TRUSTED_REPORTS = {
  QR62314: "cd2fca3159834afb6b4499505f4b04425a2c2e8545b1b0620b314f85e521c3bf",
} as const;
export type TrustedReportId = keyof typeof TRUSTED_REPORTS;
export const sha256Hex = (s: string) =>
  createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

const WRITE_WORDS =
  /\b(insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|rename|lock|unlock|call|do|handler|load|set|merge|upsert|execute|exec|prepare|deallocate|commit|rollback|savepoint|begin|start|kill|shutdown|flush|reset|purge|optimize|repair|analyze|install|uninstall|outfile|dumpfile|into)\b/i;

/** Remove quoted literals ('..', "..", `..`) honouring doubled-quote and backslash escapes. */
export function stripLiterals(sql: string): {
  text: string;
  unterminated: boolean;
} {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`") {
      const q = c;
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "\\" && q !== "`") {
          i += 2;
          continue;
        }
        if (sql[i] === q) {
          if (sql[i + 1] === q) {
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return { text: out, unterminated: true };
      out += " ? ";
      continue;
    }
    out += c;
    i++;
  }
  return { text: out, unterminated: false };
}

export function validateShortQuery(
  sql: string,
): { ok: true } | { ok: false; reason: string } {
  if (typeof sql !== "string" || !sql.trim())
    return { ok: false, reason: "empty query" };
  const { text, unterminated } = stripLiterals(sql);
  if (unterminated) return { ok: false, reason: "unterminated string literal" };
  if (/--|\/\*|\*\/|#/.test(text))
    return { ok: false, reason: "comments are not allowed" };
  if (text.includes(";"))
    return { ok: false, reason: "statement separators are not allowed" };
  if (!/^\s*select\b/i.test(text))
    return { ok: false, reason: "only a single SELECT is allowed" };
  const w = WRITE_WORDS.exec(text);
  if (w) return { ok: false, reason: `"${w[1].toUpperCase()}" is not allowed` };
  return { ok: true };
}

export const SHORT_QUERY_PATH = "/queries/ShortQuery";

export function assertReadOnlyRequest(
  method: string,
  path: string,
  body?: unknown,
  trusted?: TrustedReportId,
): void {
  const m = method.toUpperCase();
  if (m === "GET" && !trusted) return;
  if (m === "PUT" && path === SHORT_QUERY_PATH) {
    const sqlText = (body as { SqlCommand?: unknown } | undefined)?.SqlCommand;
    if (trusted) {
      // Trusted path: the exact immutable asset only, never caller SQL.
      if (
        typeof sqlText !== "string" ||
        !Object.hasOwn(TRUSTED_REPORTS, trusted) ||
        sha256Hex(sqlText) !== TRUSTED_REPORTS[trusted]
      )
        throw new Error(
          `Read-only violation: ${String(trusted)} does not match its verified report asset`,
        );
      return;
    }
    const v = validateShortQuery(typeof sqlText === "string" ? sqlText : "");
    if (!v.ok) throw new Error(`Read-only violation: ${v.reason}`);
    return;
  }
  throw new Error(`Read-only violation: ${m} ${path} is not permitted`);
}
