/**
 * Read-only Microsoft Graph mail gateway and background Inbox synchronization.
 *
 * Every mail request goes through `openMailbox` + `mailRead`: the mailbox is
 * resolved from Postgres (enabled, allowed), the path is built server-side
 * (/me for personal delegated authorization, /users/<stored directory id> for
 * organization authorization), continuation links are validated against the
 * trusted Graph origin and the mailbox's own Inbox, only GET is ever issued,
 * and each request is recorded in ms_read_audit. Token exchanges live in
 * identity.ts and are not mail operations.
 */
import { sql } from "drizzle-orm";
import { createTaskQueue, type TaskKind } from "@/server/reports/tasks";
import { appToken, MsError, type MsDeps, nowOf } from "@/server/ms/identity";
import { normalizeGraphMessage } from "@/server/ms/normalize";
import { isEmailAdmin } from "@/lib/msSettings";
import {
  delegatedAccessToken,
  logActivity,
  refreshDirectory,
  type Who,
} from "@/server/ms/service";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];
const iso = (d: Date) => d.toISOString();

export const MAIL_KINDS: TaskKind[] = ["mail", "msdir"];
export const MAX_PAGES_PER_ROUND = 100;
export const PAGE_SIZE = 50;
const SELECT = [
  "id",
  "conversationId",
  "internetMessageId",
  "receivedDateTime",
  "from",
  "toRecipients",
  "ccRecipients",
  "subject",
  "body",
  "categories",
  "hasAttachments",
  "webLink",
  "isDraft",
].join(",");

export class MailboxUnavailable extends Error {
  constructor(msg = "Mailbox is not enabled.") {
    super(msg);
    this.name = "MailboxUnavailable";
  }
}
export class MailThrottled extends Error {
  constructor(public retryAfterSec: number) {
    super(`Microsoft asked to slow down (retry in ${retryAfterSec}s).`);
    this.name = "MailThrottled";
  }
}
export class DeltaGone extends Error {
  constructor() {
    super("Microsoft reset the change-tracking position.");
    this.name = "DeltaGone";
  }
}

export type MailCtx = {
  mailboxId: number;
  kind: "personal" | "organization";
  objectId: string;
  /** Absolute Graph URL for this mailbox's root (…/me or …/users/<id>). */
  base: string;
  token: string;
  actor: string;
};

type MbRow = {
  id: number;
  kind: "personal" | "organization";
  tenant_id: string;
  object_id: string;
  owner: string | null;
  status: string;
  org_ok: boolean;
};

async function readMailbox(d: MsDeps, id: number) {
  return rowsOf<MbRow>(
    await d.db.execute(sql`SELECT m.id, m.kind, m.tenant_id, m.object_id, m.owner, m.status,
      EXISTS (SELECT 1 FROM ms_org_connections o WHERE o.status = 'connected' AND o.tenant_id = m.tenant_id) AS org_ok
      FROM ms_mailboxes m WHERE m.id = ${id}`),
  )[0];
}
const enabled = (m: MbRow | undefined) =>
  !!m &&
  m.status === "active" &&
  (m.kind === "personal" ? !!m.owner : m.org_ok);

/** Resolve an enabled, allowed mailbox and its own authorization. Refuses before any request. */
export async function openMailbox(
  d: MsDeps,
  id: number,
  actor = "system:sync",
): Promise<MailCtx> {
  const m = await readMailbox(d, id);
  if (!enabled(m) || !m) throw new MailboxUnavailable();
  const g = d.settings.graphUrl;
  if (m.kind === "personal") {
    const token = await delegatedAccessToken(d, m.id);
    return {
      mailboxId: m.id,
      kind: m.kind,
      objectId: m.object_id,
      base: `${g}/me`,
      token,
      actor,
    };
  }
  if (d.settings.tenantId && m.tenant_id !== d.settings.tenantId)
    throw new MailboxUnavailable(
      "Mailbox belongs to a different tenant than MS_TENANT_ID.",
    );
  const token = await appToken(d, m.tenant_id);
  return {
    mailboxId: m.id,
    kind: m.kind,
    objectId: m.object_id,
    base: `${g}/users/${encodeURIComponent(m.object_id)}`,
    token,
    actor,
  };
}

/**
 * Continuation links must stay on the trusted Graph origin, under the
 * configured Graph path, and address this mailbox's Inbox delta.
 */
export function validContinuation(
  d: MsDeps,
  ctx: MailCtx,
  link: string,
): boolean {
  let u: URL;
  let g: URL;
  try {
    u = new URL(link);
    g = new URL(d.settings.graphUrl);
  } catch {
    return false;
  }
  if (u.origin !== g.origin || u.username || u.password) return false;
  const root = g.pathname.replace(/\/+$/, "");
  if (!u.pathname.startsWith(`${root}/`)) return false;
  const rest = decodeURIComponent(u.pathname.slice(root.length));
  const m =
    /^\/(me|users\/([^/]+))\/mailFolders(?:\/([^/]+)|\('([^']+)'\))\/messages\/delta$/i.exec(
      rest,
    );
  if (!m) return false;
  const who = m[2]?.toLowerCase();
  if (ctx.kind === "personal") {
    if (who && who !== ctx.objectId) return false;
  } else if (who !== ctx.objectId) return false;
  const folder = (m[3] ?? m[4] ?? "").toLowerCase();
  // "inbox" well-known name, or the opaque folder ID Graph substitutes for it.
  return (
    folder === "inbox" || /^[A-Za-z0-9_=+\-.]{16,}$/.test(m[3] ?? m[4] ?? "")
  );
}

const retryAfterSec = (res: Response, attempt: number) => {
  const h = res.headers.get("retry-after");
  if (h && /^\d+$/.test(h.trim())) return Math.max(1, Number(h));
  if (h && !Number.isNaN(Date.parse(h)))
    return Math.max(1, Math.ceil((Date.parse(h) - Date.now()) / 1000));
  return Math.min(60, 2 ** attempt * 2);
};

async function audit(
  d: MsDeps,
  ctx: { mailboxId: number; actor: string },
  op: string,
  status: string,
  count: number | null,
) {
  await d.db.execute(sql`INSERT INTO ms_read_audit (actor, mailbox_id, action, status, item_count, created_at)
    VALUES (${ctx.actor}, ${ctx.mailboxId}, ${op}, ${status}, ${count}, ${iso(nowOf(d))})`);
}

/**
 * The single read path to Graph mail. GET only. Throttling/transient errors
 * are retried a bounded number of times honoring Retry-After; longer waits
 * surface as MailThrottled so the job is deferred, not hammered.
 */
export async function mailRead(
  d: MsDeps,
  ctx: MailCtx,
  op: string,
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  value?: Record<string, unknown>[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
}> {
  if (!validContinuation(d, ctx, url)) {
    await audit(d, ctx, op, "refused", null);
    throw new MsError(
      "graph",
      "Refusing a mail link outside this mailbox's Inbox.",
    );
  }
  const sleep =
    d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await d.fetch(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${ctx.token}`,
          accept: "application/json",
          ...headers,
        },
      });
    } catch {
      if (attempt < 3) {
        await sleep(1000 * attempt);
        continue;
      }
      await audit(d, ctx, op, "network_error", null);
      throw new MsError("network", "Could not reach Microsoft Graph.");
    }
    if (res.status === 429 || res.status === 503 || res.status === 504) {
      const wait = retryAfterSec(res, attempt);
      await audit(d, ctx, op, `http_${res.status}`, null);
      if (attempt < 3 && wait <= 10) {
        await sleep(wait * 1000);
        continue;
      }
      throw new MailThrottled(wait);
    }
    if (res.status === 410) {
      await audit(d, ctx, op, "http_410", null);
      throw new DeltaGone();
    }
    if (res.status === 401 || res.status === 403) {
      await audit(d, ctx, op, `http_${res.status}`, null);
      throw new MsError(
        "forbidden",
        "Microsoft Graph refused access to this mailbox (permission missing or revoked).",
        res.status,
      );
    }
    if (!res.ok) {
      await audit(d, ctx, op, `http_${res.status}`, null);
      if (res.status >= 500 && attempt < 3) {
        await sleep(1000 * attempt);
        continue;
      }
      throw new MsError(
        "graph",
        `Microsoft Graph error (HTTP ${res.status}).`,
        res.status,
      );
    }
    const body = (await res.json()) as Awaited<ReturnType<typeof mailRead>>;
    await audit(d, ctx, op, "ok", body.value?.length ?? 0);
    return body;
  }
}

export function initialDeltaUrl(ctx: MailCtx, since: Date): string {
  const q = new URLSearchParams({
    $select: SELECT,
    $filter: `receivedDateTime ge ${since.toISOString()}`,
  });
  return `${ctx.base}/mailFolders/inbox/messages/delta?${q.toString().replace(/\+/g, "%20")}`;
}
const PREFER = {
  prefer: `odata.maxpagesize=${PAGE_SIZE}, outlook.body-content-type="text", IdType="ImmutableId"`,
};

type SyncRow = {
  mailbox_id: number;
  state: string;
  initial_complete: boolean;
  backfill_from: string | null;
  next_link: string | null;
  delta_link: string | null;
};

async function syncRow(d: MsDeps, id: number): Promise<SyncRow> {
  const backfill = new Date(
    nowOf(d).getTime() - d.settings.backfillDays * 86400000,
  );
  const r = rowsOf<SyncRow>(
    await d.db.execute(sql`INSERT INTO ms_mailbox_sync (mailbox_id, state, backfill_from, updated_at)
      VALUES (${id}, 'new', ${iso(backfill)}, ${iso(nowOf(d))})
      ON CONFLICT (mailbox_id) DO UPDATE SET updated_at = ms_mailbox_sync.updated_at
      RETURNING mailbox_id, state, initial_complete, backfill_from, next_link, delta_link`),
  );
  return r[0];
}

async function setSync(d: MsDeps, id: number, p: Record<string, unknown>) {
  const sets = Object.entries(p).map(
    ([k, v]) =>
      sql`${sql.raw(k)} = ${v instanceof Date ? iso(v) : (v as never)}`,
  );
  sets.push(sql`updated_at = ${iso(nowOf(d))}`);
  await d.db.execute(
    sql`UPDATE ms_mailbox_sync SET ${sql.join(sets, sql`, `)} WHERE mailbox_id = ${id}`,
  );
}

export type SyncResult = {
  state:
    | "complete"
    | "incomplete"
    | "reset"
    | "throttled"
    | "reconnect"
    | "unavailable"
    | "error";
  pages: number;
  stored: number;
  retryAfterSec?: number;
  error?: string;
};

/**
 * One bounded sync round for one mailbox. Each page's messages and the next
 * continuation are written in one transaction (checkpoint per page).
 */
export async function syncMailbox(
  d: MsDeps,
  mailboxId: number,
  opts: { maxPages?: number; onPage?: () => Promise<void> } = {},
): Promise<SyncResult> {
  const maxPages = opts.maxPages ?? MAX_PAGES_PER_ROUND;
  let ctx: MailCtx;
  try {
    ctx = await openMailbox(d, mailboxId);
  } catch (e) {
    if (e instanceof MailboxUnavailable)
      return { state: "unavailable", pages: 0, stored: 0 };
    if (
      e instanceof MsError &&
      (e.code === "invalid_grant" || e.code === "consent_required")
    ) {
      await syncRow(d, mailboxId);
      await setSync(d, mailboxId, {
        state: "reconnect",
        last_attempt_at: nowOf(d),
        last_error:
          "Reconnect required: Microsoft no longer accepts this mailbox's authorization.",
      });
      return { state: "reconnect", pages: 0, stored: 0 };
    }
    const msg =
      e instanceof MsError ? e.message : "Could not open the mailbox.";
    await syncRow(d, mailboxId);
    await setSync(d, mailboxId, {
      state: "error",
      last_attempt_at: nowOf(d),
      last_error: msg,
    });
    return { state: "error", pages: 0, stored: 0, error: msg };
  }
  const s = await syncRow(d, mailboxId);
  await setSync(d, mailboxId, {
    last_attempt_at: nowOf(d),
    state:
      s.initial_complete && s.state === "complete" ? "complete" : "importing",
  });
  let url =
    s.next_link ??
    s.delta_link ??
    initialDeltaUrl(
      ctx,
      s.backfill_from
        ? new Date(s.backfill_from)
        : new Date(nowOf(d).getTime() - d.settings.backfillDays * 86400000),
    );
  let pages = 0;
  let stored = 0;
  try {
    while (pages < maxPages) {
      const page = await mailRead(d, ctx, "inbox_delta", url, PREFER);
      // Mailbox removed/disabled mid-job: stop without writing this page.
      if (!enabled(await readMailbox(d, mailboxId)))
        return { state: "unavailable", pages, stored };
      const next = page["@odata.nextLink"] ?? null;
      const delta = page["@odata.deltaLink"] ?? null;
      for (const l of [next, delta])
        if (l && !validContinuation(d, ctx, l))
          throw new MsError(
            "graph",
            "Microsoft returned a continuation link outside this mailbox.",
          );
      const msgs = (page.value ?? [])
        .map(normalizeGraphMessage)
        .filter((m): m is NonNullable<typeof m> => m !== null);
      const now = iso(nowOf(d));
      const stmts: unknown[] = [];
      if (msgs.length)
        stmts.push(
          d.db.execute(sql`INSERT INTO ms_messages (mailbox_id, graph_id, internet_message_id, conversation_id, subject, from_address, from_name,
              to_addresses, cc_addresses, categories, received_at, body_preview, body_text, body_newest, body_quoted, body_was_html, has_attachments, web_link, created_at)
            VALUES ${sql.join(
              msgs.map(
                (
                  m,
                ) => sql`(${mailboxId}, ${m.graphId}, ${m.internetMessageId}, ${m.conversationId}, ${m.subject}, ${m.fromAddress}, ${m.fromName},
                  ${JSON.stringify(m.to)}::jsonb, ${JSON.stringify(m.cc)}::jsonb, ${JSON.stringify(m.categories)}::jsonb, ${m.receivedAt}, ${m.preview},
                  ${m.bodyText}, ${m.bodyNewest}, ${m.bodyQuoted}, ${m.bodyWasHtml}, ${m.hasAttachments}, ${m.webLink}, ${now})`,
              ),
              sql`, `,
            )}
            ON CONFLICT (mailbox_id, graph_id) DO NOTHING
            RETURNING id`),
        );
      stmts.push(
        d.db.execute(sql`UPDATE ms_mailbox_sync SET next_link = ${next}, delta_link = COALESCE(${delta}, delta_link),
          pages_imported = pages_imported + 1, updated_at = ${now}, retry_after = NULL
          WHERE mailbox_id = ${mailboxId}`),
      );
      const res = (await d.db.batch(stmts as never)) as unknown[];
      if (msgs.length) stored += rowsOf(res[0]).length;
      pages++;
      await opts.onPage?.();
      if (delta && !next) {
        await d.db.execute(sql`UPDATE ms_mailbox_sync SET state = 'complete', initial_complete = TRUE, next_link = NULL,
          messages_imported = messages_imported + ${stored}, last_ok_at = ${iso(nowOf(d))}, last_error = NULL, updated_at = ${iso(nowOf(d))}
          WHERE mailbox_id = ${mailboxId}`);
        return { state: "complete", pages, stored };
      }
      if (!next)
        throw new MsError(
          "graph",
          "Microsoft returned neither a next page nor a delta link.",
        );
      url = next;
    }
    await d.db.execute(sql`UPDATE ms_mailbox_sync SET state = 'incomplete', messages_imported = messages_imported + ${stored},
      last_error = ${`Import continues: ${maxPages}-page limit for one round reached.`}, updated_at = ${iso(nowOf(d))}
      WHERE mailbox_id = ${mailboxId}`);
    return { state: "incomplete", pages, stored };
  } catch (e) {
    const bump = sql`messages_imported = messages_imported + ${stored}`;
    if (e instanceof DeltaGone) {
      const backfill = new Date(
        nowOf(d).getTime() - d.settings.backfillDays * 86400000,
      );
      await d.db.execute(sql`UPDATE ms_mailbox_sync SET state = 'importing', initial_complete = FALSE, next_link = NULL, delta_link = NULL,
        backfill_from = ${iso(backfill)}, resets = resets + 1, ${bump}, last_error = 'Microsoft reset change tracking; re-importing (stored mail is kept and deduplicated).',
        updated_at = ${iso(nowOf(d))} WHERE mailbox_id = ${mailboxId}`);
      await logActivity(d, "mail_delta_reset", { mailboxId });
      return { state: "reset", pages, stored };
    }
    if (e instanceof MailThrottled) {
      const until = new Date(nowOf(d).getTime() + e.retryAfterSec * 1000);
      await d.db.execute(sql`UPDATE ms_mailbox_sync SET retry_after = ${iso(until)}, ${bump}, last_error = ${e.message}, updated_at = ${iso(nowOf(d))}
        WHERE mailbox_id = ${mailboxId}`);
      return {
        state: "throttled",
        pages,
        stored,
        retryAfterSec: e.retryAfterSec,
      };
    }
    const msg =
      e instanceof MsError ? e.message : "Mailbox synchronization failed.";
    await d.db.execute(sql`UPDATE ms_mailbox_sync SET state = CASE WHEN initial_complete THEN 'error' ELSE 'incomplete' END, ${bump},
      last_error = ${msg}, updated_at = ${iso(nowOf(d))} WHERE mailbox_id = ${mailboxId}`);
    return { state: "error", pages, stored, error: msg };
  }
}

// ---------- scheduling ----------

/** Enabled mailboxes due for a poll (or with an unfinished import), not throttled. */
export async function dueMailboxes(d: MsDeps): Promise<number[]> {
  const before = iso(new Date(nowOf(d).getTime() - d.settings.pollSec * 1000));
  const now = iso(nowOf(d));
  return rowsOf<{ id: number }>(
    await d.db.execute(sql`SELECT m.id FROM ms_mailboxes m LEFT JOIN ms_mailbox_sync s ON s.mailbox_id = m.id
      WHERE m.status = 'active' AND (
        (m.kind = 'personal' AND m.owner IS NOT NULL) OR
        (m.kind = 'organization' AND EXISTS (SELECT 1 FROM ms_org_connections o WHERE o.status = 'connected' AND o.tenant_id = m.tenant_id)))
        AND (s.mailbox_id IS NULL OR s.retry_after IS NULL OR s.retry_after <= ${now})
        AND (s.mailbox_id IS NULL OR s.state IN ('new', 'importing', 'incomplete') OR s.last_attempt_at IS NULL OR s.last_attempt_at <= ${before})
      ORDER BY m.id`),
  ).map((r) => Number(r.id));
}

/** Check now: queue (coalesced) background work; never calls Microsoft in the request. */
export async function queueMailboxCheck(
  d: MsDeps,
  mailboxId: number,
  by: string,
) {
  const q = createTaskQueue(d.db, MAIL_KINDS);
  return q.enqueue("mail", String(mailboxId), { reason: "check now", by }, 5);
}

/** "Check now" with the same permissions as before: owner (or admin) for personal, admins for shared. */
export async function requestMailboxCheck(d: MsDeps, who: Who, id: number) {
  if (!who.id) throw new MsError("forbidden", "Sign in to check a mailbox.");
  if (!d.settings.configured)
    throw new MsError(
      "not_configured",
      d.settings.reason ?? "Microsoft 365 is not configured.",
    );
  const m = await readMailbox(d, id);
  if (!m) throw new MsError("bad_request", "Mailbox not found.");
  const admin = isEmailAdmin(d.settings, who.id);
  if (m.kind === "personal" && m.owner !== who.id && !admin)
    throw new MsError("forbidden", "You can only check your own mailbox.");
  if (m.kind === "organization" && !admin)
    throw new MsError(
      "forbidden",
      "Only email administrators can manage the organization connection.",
    );
  if (!enabled(m))
    throw new MsError(
      "bad_request",
      m.status === "reconnect_required"
        ? "This mailbox must be reconnected first."
        : "This mailbox is not enabled.",
    );
  const r = await queueMailboxCheck(d, id, who.id);
  await logActivity(d, "mailbox_check_queued", {
    actor: who.id,
    mailboxId: id,
  });
  return { queued: true, coalesced: !r.inserted };
}

/**
 * Background lane: schedule the directory and due mailboxes, then drain
 * mail jobs. Each mailbox is its own job; one failure never stops the others.
 */
export async function mailTick(
  d: MsDeps,
  opts: { workerId: string; leaseSec?: number; maxJobs?: number },
) {
  if (!d.settings.configured) return { skipped: "not configured" };
  const q = createTaskQueue(d.db, MAIL_KINDS);
  const lease = opts.leaseSec ?? 300;
  await q.recover();
  const queued: string[] = [];
  const org = rowsOf<{ tenant_id: string }>(
    await d.db.execute(
      sql`SELECT tenant_id FROM ms_org_connections WHERE status = 'connected'`,
    ),
  )[0];
  if (org) {
    const j = rowsOf<{ next_run_at: string | null }>(
      await d.db.execute(
        sql`SELECT next_run_at FROM ms_jobs WHERE key = 'directory'`,
      ),
    )[0];
    if (!j?.next_run_at || Date.parse(j.next_run_at) <= nowOf(d).getTime()) {
      await q.enqueue("msdir", "org", { reason: "schedule" }, 20);
      queued.push("msdir");
    }
  }
  for (const id of await dueMailboxes(d)) {
    await q.enqueue("mail", String(id), { reason: "poll" }, 50);
    queued.push(`mail:${id}`);
  }
  const results: Array<{ kind: string; office: string; result: unknown }> = [];
  for (let n = 0; n < (opts.maxJobs ?? 50); n++) {
    const t = await q.claim(opts.workerId, lease);
    if (!t) break;
    try {
      if (t.kind === "msdir") {
        const r = await refreshDirectory(d);
        await q.complete(t.id, opts.workerId, r);
        results.push({ kind: t.kind, office: t.office, result: r });
        continue;
      }
      const r = await syncMailbox(d, Number(t.office), {
        onPage: async () => {
          await q.heartbeat(t.id, opts.workerId, lease);
        },
      });
      results.push({ kind: t.kind, office: t.office, result: r });
      if (r.state === "incomplete" || r.state === "reset")
        await q.defer(t.id, opts.workerId, 5, r);
      else if (r.state === "throttled")
        await q.defer(t.id, opts.workerId, r.retryAfterSec ?? 60, r);
      else if (r.state === "error")
        await q.fail(t.id, opts.workerId, r.error ?? "sync failed", 300);
      else await q.complete(t.id, opts.workerId, r);
    } catch (e) {
      // Never let one mailbox stop the lane; message only, no bodies/tokens.
      await q.fail(
        t.id,
        opts.workerId,
        e instanceof Error ? e.message.slice(0, 300) : "failed",
        300,
      );
      results.push({ kind: t.kind, office: t.office, result: { error: true } });
    }
  }
  return { queued, results };
}
