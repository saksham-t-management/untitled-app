/**
 * Email page reads: stored data only (never Microsoft). Every list, count,
 * detail and state path applies the single visibility rule.
 */
import { sql } from "drizzle-orm";
import type { MsDeps } from "@/server/ms/identity";
import { nowOf } from "@/server/ms/identity";
import { safeWebLink } from "@/server/ms/normalize";
import { recordAccess, recordSearch } from "@/server/ms/accessLog";
import { visibleMailboxSql, type Who } from "@/server/ms/service";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const LIST_LIMIT = 200;

export type EmailMailboxState = {
  id: number;
  kind: "personal";
  name: string;
  address: string | null;
  status: string;
  importState: string;
  initialComplete: boolean;
  pagesImported: number;
  messagesStored: number;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  problem: string | null;
};

/** Plain-language problem text (never raw upstream details beyond our own messages). */
function problemOf(r: {
  status: string;
  state: string | null;
  last_error: string | null;
  initial_complete: boolean | null;
}) {
  if (r.status === "reconnect_required")
    return "Reconnect required: Microsoft no longer accepts this mailbox's authorization.";
  if (r.state === "reconnect") return "Reconnect required.";
  if (r.state === "error") return r.last_error ?? "The last check failed.";
  if (r.state === "incomplete" && !r.initial_complete)
    return r.last_error ?? "First import is incomplete; it will continue.";
  return null;
}

export async function emailState(d: MsDeps, who: Who) {
  if (!who.id)
    return {
      configured: d.settings.configured,
      mailboxes: [],
      total: 0,
      now: nowOf(d).toISOString(),
    };
  const rows = rowsOf<{
    id: number;
    kind: "personal";
    display_name: string | null;
    address: string | null;
    status: string;
    state: string | null;
    initial_complete: boolean | null;
    pages_imported: number | null;
    last_ok_at: string | null;
    last_attempt_at: string | null;
    last_error: string | null;
    n: number | string;
  }>(
    await d.db.execute(sql`SELECT m.id, m.kind, m.display_name, m.address, m.status, s.state, s.initial_complete, s.pages_imported,
        s.last_ok_at, s.last_attempt_at, s.last_error,
        (SELECT COUNT(*) FROM ms_messages x WHERE x.mailbox_id = m.id) AS n
      FROM ms_mailboxes m LEFT JOIN ms_mailbox_sync s ON s.mailbox_id = m.id
      WHERE ${visibleMailboxSql(who)} AND m.status IN ('active', 'reconnect_required')
      ORDER BY m.kind DESC, m.display_name NULLS LAST, m.id`),
  );
  const mailboxes: EmailMailboxState[] = rows.map((r) => ({
    id: Number(r.id),
    kind: r.kind,
    name: r.display_name ?? r.address ?? `Mailbox ${r.id}`,
    address: r.address,
    status: r.status,
    importState: r.state ?? "new",
    initialComplete: !!r.initial_complete,
    pagesImported: Number(r.pages_imported ?? 0),
    messagesStored: Number(r.n),
    lastOkAt: r.last_ok_at ? new Date(r.last_ok_at).toISOString() : null,
    lastAttemptAt: r.last_attempt_at
      ? new Date(r.last_attempt_at).toISOString()
      : null,
    problem: problemOf(r),
  }));
  return {
    configured: d.settings.configured,
    mailboxes,
    total: mailboxes.reduce((s, m) => s + m.messagesStored, 0),
    now: nowOf(d).toISOString(),
  };
}

/** Escape LIKE wildcards. */
const likeOf = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export type EmailListRow = {
  id: number;
  mailboxId: number;
  fromName: string | null;
  fromAddress: string | null;
  subject: string | null;
  receivedAt: string | null;
  hasAttachments: boolean;
  preview: string | null;
};

/**
 * Newest first, ≤200 rows plus the total. `mailboxId` must be a visible
 * mailbox (otherwise null → 404). Every query word must match subject,
 * body or sender.
 */
export async function listEmails(
  d: MsDeps,
  who: Who,
  p: { mailboxId?: number | null; q?: string },
): Promise<{ rows: EmailListRow[]; total: number } | null> {
  if (!who.id) return { rows: [], total: 0 };
  let mailboxAddress: string | null = null;
  if (p.mailboxId != null) {
    const ok = rowsOf<{ address: string | null }>(
      await d.db.execute(
        sql`SELECT m.id, m.address FROM ms_mailboxes m WHERE m.id = ${p.mailboxId} AND ${visibleMailboxSql(who)}`,
      ),
    );
    if (!ok.length) return null;
    mailboxAddress = ok[0].address;
  }
  const words = (p.q ?? "")
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean)
    .slice(0, 12);
  const conds = [visibleMailboxSql(who)];
  if (p.mailboxId != null) conds.push(sql`x.mailbox_id = ${p.mailboxId}`);
  for (const w of words) {
    const l = likeOf(w);
    conds.push(
      sql`(x.subject ILIKE ${l} OR x.body_text ILIKE ${l} OR x.from_address ILIKE ${l} OR x.from_name ILIKE ${l})`,
    );
  }
  const where = sql.join(conds, sql` AND `);
  const [rows, total] = await Promise.all([
    d.db.execute(sql`SELECT x.id, x.mailbox_id, x.from_name, x.from_address, x.subject, x.received_at, x.has_attachments, x.body_preview
      FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id WHERE ${where}
      ORDER BY x.received_at DESC NULLS LAST, x.id DESC LIMIT ${LIST_LIMIT}`),
    d.db.execute(
      sql`SELECT COUNT(*) AS n FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id WHERE ${where}`,
    ),
  ]);
  const totalN = Number(rowsOf<{ n: number | string }>(total)[0]?.n ?? 0);
  // A nonempty search is an audited access (coalesced); plain polling is not.
  // If it cannot be recorded, the results are not returned (throws).
  if (words.length)
    await recordSearch(d, who, {
      mailboxId: p.mailboxId ?? null,
      mailboxAddress,
      query: p.q ?? "",
      resultCount: totalN,
    });
  return {
    rows: rowsOf<Record<string, unknown>>(rows).map((r) => ({
      id: Number(r.id),
      mailboxId: Number(r.mailbox_id),
      fromName: (r.from_name as string) ?? null,
      fromAddress: (r.from_address as string) ?? null,
      subject: (r.subject as string) ?? null,
      receivedAt: r.received_at
        ? new Date(String(r.received_at)).toISOString()
        : null,
      hasAttachments: !!r.has_attachments,
      preview: (r.body_preview as string) ?? null,
    })),
    total: totalN,
  };
}

/**
 * One message if visible (null otherwise, with no metadata); the read is
 * audited. `accessLog: "open"` (the Email page) records an access-log entry;
 * the assistant passes `false` and records its own agent_open instead, so one
 * read never yields two open entries.
 */
export async function getEmail(
  d: MsDeps,
  who: Who,
  id: number,
  opts: { accessLog: "open" | false } = { accessLog: "open" },
) {
  if (!who.id || !Number.isSafeInteger(id) || id <= 0) return null;
  const r = rowsOf<Record<string, unknown>>(
    await d.db.execute(sql`SELECT x.id, x.mailbox_id, x.subject, x.from_name, x.from_address, x.to_addresses, x.cc_addresses, x.categories,
        x.received_at, x.has_attachments, x.web_link, x.body_newest, x.body_quoted, x.body_text, x.internet_message_id, x.conversation_id,
        m.display_name AS mailbox_name, m.address AS mailbox_address, m.kind AS mailbox_kind
      FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id
      WHERE x.id = ${id} AND ${visibleMailboxSql(who)}`),
  )[0];
  if (!r) return null;
  await d.db.execute(sql`INSERT INTO ms_read_audit (actor, mailbox_id, message_id, action, status, item_count, created_at)
    VALUES (${who.id}, ${Number(r.mailbox_id)}, ${Number(r.id)}, 'read_message', 'ok', 1, ${nowOf(d).toISOString()})`);
  if (opts.accessLog === "open")
    await recordAccess(d, who, {
      action: "open",
      messageId: Number(r.id),
      mailboxId: Number(r.mailbox_id),
      mailboxAddress: (r.mailbox_address as string) ?? null,
      resultCount: 1,
    });
  const newest = (r.body_newest as string) ?? "";
  return {
    id: Number(r.id),
    mailbox: {
      id: Number(r.mailbox_id),
      name: (r.mailbox_name as string) ?? (r.mailbox_address as string) ?? "",
      address: (r.mailbox_address as string) ?? null,
      kind: r.mailbox_kind as string,
    },
    subject: (r.subject as string) ?? null,
    from: {
      name: (r.from_name as string) ?? null,
      address: (r.from_address as string) ?? null,
    },
    to:
      (r.to_addresses as Array<{
        name: string | null;
        address: string | null;
      }>) ?? [],
    cc:
      (r.cc_addresses as Array<{
        name: string | null;
        address: string | null;
      }>) ?? [],
    categories: (r.categories as string[]) ?? [],
    receivedAt: r.received_at
      ? new Date(String(r.received_at)).toISOString()
      : null,
    hasAttachments: !!r.has_attachments,
    webLink: safeWebLink(r.web_link),
    newest:
      newest ||
      ((r.body_quoted as string) ? "" : ((r.body_text as string) ?? "")),
    quoted: (r.body_quoted as string) ?? "",
    internetMessageId: (r.internet_message_id as string) ?? null,
    conversationId: (r.conversation_id as string) ?? null,
  };
}
