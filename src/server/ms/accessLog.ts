/**
 * Email access log (Update 3). Records what signed-in people and their
 * assistant read. Every identity, ownership, session and IP value comes from
 * the server (the resolved viewer and the server-owned chat), never from the
 * browser or the model. No email subjects/bodies, attachment data, patient
 * record contents, tool results, credentials or tokens are stored.
 *
 * Writes are append-only, except the controlled search-coalescing update in
 * `recordSearch`. There is no edit or delete API. If a required entry cannot
 * be written, callers must not return the read's results (AccessLogUnavailable).
 */
import { sql } from "drizzle-orm";
import { type MsDeps, nowOf } from "@/server/ms/identity";
import type { Who } from "@/server/ms/service";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const ACCESS_ACTIONS = [
  "open",
  "search",
  "ask",
  "agent_open",
  "agent_search",
  "agent_stats",
  "agent_patient_search",
  "agent_patient_record",
] as const;
export type AccessAction = (typeof ACCESS_ACTIONS)[number];

export const QUESTION_LIMIT = 300;
export const QUERY_LIMIT = 200;
export const MAX_RESULT_IDS = 50;
export const SEARCH_REPEAT_MINUTES = 10;
export const SEARCH_REFINE_SECONDS = 30;

export class AccessLogUnavailable extends Error {
  constructor() {
    super("Access could not be recorded, so the result is not available.");
    this.name = "AccessLogUnavailable";
  }
}

/** Collapse whitespace, drop control characters, clip. */
export function clipText(v: unknown, max: number): string | null {
  const s = String(v ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, max) : null;
}

/** Server-owned chat correlation for ask/agent_* entries. */
export type ChatAudit = { sessionId: number; correlationId: string };

export type AccessEntry = {
  action: AccessAction;
  messageId?: number | null;
  mailboxId?: number | null;
  mailboxAddress?: string | null;
  query?: string | null;
  resultCount?: number | null;
  resultIds?: number[] | null;
  patientRef?: { office: string; patNum: number } | null;
  chat?: ChatAudit | null;
};

const actorOf = (who: Who) => {
  if (!who.id) throw new AccessLogUnavailable();
  return { id: who.id, email: who.email ?? who.id };
};

/** Append one entry. Throws AccessLogUnavailable when it cannot be written. */
export async function recordAccess(
  d: MsDeps,
  who: Who,
  e: AccessEntry,
): Promise<number> {
  const a = actorOf(who);
  const limit = e.action === "ask" ? QUESTION_LIMIT : QUERY_LIMIT;
  const ids = e.resultIds
    ? [...new Set(e.resultIds.filter((n) => Number.isSafeInteger(n)))].slice(
        0,
        MAX_RESULT_IDS,
      )
    : null;
  const ref = e.patientRef
    ? `${clipText(e.patientRef.office, 40)}:${Math.trunc(e.patientRef.patNum)}`
    : null;
  try {
    const now = nowOf(d).toISOString();
    const r = rowsOf<{ id: number }>(
      await d.db.execute(sql`INSERT INTO ms_access_log (at, created_at, actor_id, actor_email, action, message_id, mailbox_id,
          mailbox_address, query, result_count, result_ids, patient_ref, chat_session_id, correlation_id, ip)
        VALUES (${now}, ${now}, ${a.id}, ${a.email}, ${e.action}, ${e.messageId ?? null}, ${e.mailboxId ?? null},
          ${clipText(e.mailboxAddress, 320)}, ${clipText(e.query, limit)}, ${e.resultCount ?? null},
          ${ids ? JSON.stringify(ids) : null}::jsonb, ${ref}, ${e.chat?.sessionId ?? null},
          ${clipText(e.chat?.correlationId, 80)}, ${who.ip ?? null})
        RETURNING id`),
    );
    return Number(r[0].id);
  } catch {
    throw new AccessLogUnavailable();
  }
}

/**
 * Inbox search with coalescing (same person and mailbox only):
 * - the identical text again within 10 minutes of the logged entry is not
 *   logged again (it only refreshes the entry's last-seen time);
 * - a refinement within 30 seconds of the last time that search was run (one
 *   text extends the other) updates that entry's text, count and time.
 * Serialized per person+mailbox with a transaction-scoped advisory lock, so
 * concurrent requests cannot both insert.
 * Returns the entry id and whether it was inserted, updated or a repeat.
 */
export async function recordSearch(
  d: MsDeps,
  who: Who,
  p: {
    mailboxId: number | null;
    mailboxAddress?: string | null;
    query: string;
    resultCount: number;
  },
): Promise<{ id: number; outcome: "inserted" | "refined" | "repeat" }> {
  const a = actorOf(who);
  const q = clipText(p.query, QUERY_LIMIT);
  if (!q) throw new Error("search text required");
  const mb = p.mailboxId ?? 0;
  const now = nowOf(d);
  const at = now.toISOString();
  const repeatSince = new Date(
    now.getTime() - SEARCH_REPEAT_MINUTES * 60000,
  ).toISOString();
  const refineSince = new Date(
    now.getTime() - SEARCH_REFINE_SECONDS * 1000,
  ).toISOString();
  const same = sql`actor_id = ${a.id} AND action = 'search' AND COALESCE(mailbox_id, 0) = ${mb}`;
  try {
    const res = (await d.db.batch([
      d.db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`tm-access-search|${a.id}|${mb}`}))`,
      ),
      d.db.execute(sql`WITH dup AS (
          SELECT id FROM ms_access_log WHERE ${same} AND lower(query) = lower(${q}) AND at >= ${repeatSince}
          ORDER BY id DESC LIMIT 1),
        seen AS (
          UPDATE ms_access_log SET last_seen_at = ${at} WHERE id IN (SELECT id FROM dup) RETURNING id),
        ref AS (
          SELECT id FROM ms_access_log WHERE ${same} AND NOT EXISTS (SELECT 1 FROM dup) AND COALESCE(last_seen_at, at) >= ${refineSince}
            AND (starts_with(lower(${q}), lower(query)) OR starts_with(lower(query), lower(${q})))
          ORDER BY id DESC LIMIT 1),
        upd AS (
          UPDATE ms_access_log SET query = ${q}, result_count = ${p.resultCount}, at = ${at}, last_seen_at = ${at}, ip = ${who.ip ?? null}
          WHERE id IN (SELECT id FROM ref) RETURNING id),
        ins AS (
          INSERT INTO ms_access_log (at, last_seen_at, created_at, actor_id, actor_email, action, mailbox_id, mailbox_address, query, result_count, ip)
          SELECT ${at}, ${at}, ${at}, ${a.id}, ${a.email}, 'search', ${p.mailboxId}, ${clipText(p.mailboxAddress, 320)}, ${q}, ${p.resultCount}, ${who.ip ?? null}
          WHERE NOT EXISTS (SELECT 1 FROM dup) AND NOT EXISTS (SELECT 1 FROM ref)
          RETURNING id)
        SELECT id, 'repeat' AS outcome FROM seen
        UNION ALL SELECT id, 'refined' FROM upd
        UNION ALL SELECT id, 'inserted' FROM ins`),
    ] as never)) as unknown[];
    const row = rowsOf<{ id: number; outcome: string }>(res[1])[0];
    return {
      id: Number(row.id),
      outcome: row.outcome as "inserted" | "refined" | "repeat",
    };
  } catch {
    throw new AccessLogUnavailable();
  }
}

// ---------- reading the log (EMAIL_ADMINS only; enforced by the caller) ----------

export type AccessLogRow = {
  id: number;
  at: string;
  actorId: string;
  actorEmail: string | null;
  action: AccessAction;
  messageId: number | null;
  mailboxId: number | null;
  mailboxAddress: string | null;
  query: string | null;
  resultCount: number | null;
  resultIds: number[];
  patientRef: string | null;
  chatSessionId: number | null;
  correlationId: string | null;
  ip: string | null;
};

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;

/** Newest first; `before` is an exclusive id cursor. */
export async function listAccessLog(
  d: MsDeps,
  p: { user?: string | null; before?: number | null; limit: number },
): Promise<{ rows: AccessLogRow[]; nextBefore: number | null }> {
  const conds = [sql`TRUE`];
  if (p.user) conds.push(sql`actor_id = ${p.user}`);
  if (p.before) conds.push(sql`id < ${p.before}`);
  const rows = rowsOf<Record<string, unknown>>(
    await d.db.execute(sql`SELECT id, at, actor_id, actor_email, action, message_id, mailbox_id, mailbox_address, query,
        result_count, result_ids, patient_ref, chat_session_id, correlation_id, ip
      FROM ms_access_log WHERE ${sql.join(conds, sql` AND `)} ORDER BY id DESC LIMIT ${p.limit + 1}`),
  );
  const page = rows.slice(0, p.limit).map((r) => ({
    id: Number(r.id),
    at: new Date(String(r.at)).toISOString(),
    actorId: String(r.actor_id),
    actorEmail: (r.actor_email as string) ?? null,
    action: r.action as AccessAction,
    messageId: r.message_id == null ? null : Number(r.message_id),
    mailboxId: r.mailbox_id == null ? null : Number(r.mailbox_id),
    mailboxAddress: (r.mailbox_address as string) ?? null,
    query: (r.query as string) ?? null,
    resultCount: r.result_count == null ? null : Number(r.result_count),
    resultIds: (r.result_ids as number[]) ?? [],
    patientRef: (r.patient_ref as string) ?? null,
    chatSessionId: r.chat_session_id == null ? null : Number(r.chat_session_id),
    correlationId: (r.correlation_id as string) ?? null,
    ip: (r.ip as string) ?? null,
  }));
  return {
    rows: page,
    nextBefore: rows.length > p.limit ? page[page.length - 1].id : null,
  };
}

/** People who appear in the log (for the person filter). */
export async function accessLogPeople(d: MsDeps) {
  return rowsOf<{ actor_id: string; actor_email: string | null; n: string }>(
    await d.db.execute(sql`SELECT actor_id, MAX(actor_email) AS actor_email, COUNT(*) AS n
      FROM ms_access_log GROUP BY actor_id ORDER BY actor_id`),
  ).map((r) => ({
    id: r.actor_id,
    email: r.actor_email,
    entries: Number(r.n),
  }));
}

// ---------- CSV ----------

export const CSV_COLUMNS = [
  "id",
  "time_utc",
  "person",
  "email",
  "action",
  "mailbox_id",
  "mailbox",
  "email_id",
  "query",
  "result_count",
  "result_email_ids",
  "patient",
  "chat_session",
  "correlation",
  "ip",
] as const;

/**
 * RFC 4180 quoting plus spreadsheet formula protection: a cell starting with
 * = + - @ tab or carriage return is prefixed with an apostrophe.
 */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim()
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

export function csvLine(r: AccessLogRow): string {
  return [
    r.id,
    r.at,
    r.actorId,
    r.actorEmail,
    r.action,
    r.mailboxId,
    r.mailboxAddress,
    r.messageId,
    r.query,
    r.resultCount,
    r.resultIds.join(" "),
    r.patientRef,
    r.chatSessionId,
    r.correlationId,
    r.ip,
  ]
    .map(csvCell)
    .join(",");
}

/** Streams the whole filtered log, newest first, in cursor pages (no truncation). */
export function accessLogCsvStream(
  d: MsDeps,
  p: { user?: string | null; before?: number | null },
  pageSize = 1000,
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let before = p.before ?? null;
  let started = false;
  let done = false;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (!started) {
        started = true;
        c.enqueue(enc.encode(`${CSV_COLUMNS.join(",")}\r\n`));
        return;
      }
      if (done) {
        c.close();
        return;
      }
      try {
        const r = await listAccessLog(d, {
          user: p.user,
          before,
          limit: pageSize,
        });
        if (r.rows.length)
          c.enqueue(
            enc.encode(r.rows.map((x) => `${csvLine(x)}\r\n`).join("")),
          );
        before = r.nextBefore;
        if (!before) done = true;
      } catch (e) {
        // Fail loudly rather than end the file early (no silent truncation).
        c.error(e);
      }
    },
  });
}
