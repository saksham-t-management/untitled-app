/**
 * Update 4: application access (authorization only). Every record is bound
 * to a verified AIS principal; AIS keeps authentication. No position here is
 * cached: each request reads the current status, so disabling takes effect
 * on the next request.
 */
import { sql } from "drizzle-orm";
import {
  type AccessSettings,
  type AccessStatus,
  isAccountAdmin,
} from "@/lib/accessSettings";
import type { Mailer } from "@/server/stage4/mail";
import type { Db } from "@/server/sync/store";

export type AccessDeps = {
  db: Db;
  settings: AccessSettings;
  mailer: Mailer;
  publicUrl?: string | null;
};

export type Principal = { id: string; email: string; name: string | null };

export type AccessRecord = {
  id: number;
  principalId: string;
  email: string;
  name: string | null;
  status: AccessStatus;
  requestedAt: string;
  requestIp: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  requestNotice: string | null;
  approvalNotice: string | null;
};

export class AccessError extends Error {
  code: "forbidden" | "conflict" | "not_found" | "bad_request";
  constructor(code: AccessError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "AccessError";
  }
}

const rowsOf = <T>(r: unknown): T[] =>
  (Array.isArray(r) ? r : ((r as { rows?: T[] }).rows ?? [])) as T[];

const iso = (v: unknown) =>
  v == null ? null : new Date(v as string).toISOString();

const COLS = sql`id, principal_id, email, name, status, requested_at, request_ip, decided_by, decided_at, request_notice, approval_notice`;

function toRecord(r: Record<string, unknown>): AccessRecord {
  return {
    id: Number(r.id),
    principalId: String(r.principal_id),
    email: String(r.email),
    name: (r.name as string | null) ?? null,
    status: r.status as AccessStatus,
    requestedAt: iso(r.requested_at) as string,
    requestIp: (r.request_ip as string | null) ?? null,
    decidedBy: (r.decided_by as string | null) ?? null,
    decidedAt: iso(r.decided_at),
    requestNotice: (r.request_notice as string | null) ?? null,
    approvalNotice: (r.approval_notice as string | null) ?? null,
  };
}

const short = (s: string, n = 200) => s.replace(/[\r\n\t]+/g, " ").slice(0, n);

/** Current status for a principal (no insert, no cache). */
export async function accessStatusOf(
  d: Pick<AccessDeps, "db">,
  principalId: string,
): Promise<AccessStatus | null> {
  const r = rowsOf<{ status: AccessStatus }>(
    await d.db.execute(
      sql`SELECT status FROM app_access WHERE principal_id = ${principalId}`,
    ),
  )[0];
  return r?.status ?? null;
}

export async function getAccessRecord(
  d: Pick<AccessDeps, "db">,
  id: number,
): Promise<AccessRecord | null> {
  const r = rowsOf<Record<string, unknown>>(
    await d.db.execute(sql`SELECT ${COLS} FROM app_access WHERE id = ${id}`),
  )[0];
  return r ? toRecord(r) : null;
}

async function addEvent(
  d: Pick<AccessDeps, "db">,
  e: {
    accessId: number;
    action: string;
    actor?: string | null;
    from?: string | null;
    to?: string | null;
    note?: string | null;
    ip?: string | null;
  },
) {
  await d.db.execute(sql`INSERT INTO app_access_events (access_id, action, actor, from_status, to_status, note, ip)
    VALUES (${e.accessId}, ${e.action}, ${e.actor ?? null}, ${e.from ?? null}, ${e.to ?? null}, ${e.note ?? null}, ${e.ip ?? null})`);
}

/**
 * Find or create the caller's record. A new principal becomes `pending`
 * (its email domain grants nothing) unless it appears in the explicit,
 * reviewed bootstrap mapping (ACCOUNT_ADMINS or ACCESS_BOOTSTRAP_MEMBERS),
 * which only ever applies when no record exists yet: it never re-enables a
 * disabled or declined record. Exactly one concurrent caller creates the
 * record and sends the administrator notice.
 */
export async function ensureAccess(
  d: AccessDeps,
  p: Principal,
  ip: string | null,
): Promise<AccessRecord> {
  const existing = rowsOf<Record<string, unknown>>(
    await d.db.execute(
      sql`SELECT ${COLS} FROM app_access WHERE principal_id = ${p.id}`,
    ),
  )[0];
  if (existing) return toRecord(existing);
  const email = p.email.trim().toLowerCase();
  const source = isAccountAdmin(d.settings, email)
    ? `config:${d.settings.adminsSource}`
    : d.settings.bootstrapMembers.includes(email)
      ? "config:ACCESS_BOOTSTRAP_MEMBERS"
      : null;
  const status: AccessStatus = source ? "active" : "pending";
  const inserted = rowsOf<Record<string, unknown>>(
    await d.db.execute(sql`INSERT INTO app_access (principal_id, email, name, status, request_ip, decided_by, decided_at)
      VALUES (${p.id}, ${email}, ${p.name ? short(p.name, 120) : null}, ${status}, ${ip}, ${source}, ${source ? sql`now()` : null})
      ON CONFLICT (principal_id) DO NOTHING RETURNING ${COLS}`),
  )[0];
  if (!inserted) {
    const again = rowsOf<Record<string, unknown>>(
      await d.db.execute(
        sql`SELECT ${COLS} FROM app_access WHERE principal_id = ${p.id}`,
      ),
    )[0];
    return toRecord(again);
  }
  const rec = toRecord(inserted);
  await addEvent(d, {
    accessId: rec.id,
    action: source ? "bootstrap" : "requested",
    actor: source ?? email,
    to: status,
    ip,
  });
  if (!source) await notifyAdminsOfRequest(d, rec);
  return (await getAccessRecord(d, rec.id)) ?? rec;
}

async function deliver(
  d: AccessDeps,
  rec: AccessRecord,
  column: "request_notice" | "approval_notice",
  to: string[],
  subject: string,
  text: string,
): Promise<string> {
  let outcome: string;
  let action: "notice_sent" | "notice_failed" | "notice_skipped";
  if (!to.length) {
    outcome = "skipped: no recipients";
    action = "notice_skipped";
  } else if (!d.mailer.configured) {
    outcome = `skipped: ${d.mailer.reason ?? "mail is not configured"}`;
    action = "notice_skipped";
  } else {
    try {
      await d.mailer.send({ to, subject, text });
      outcome = "sent";
      action = "notice_sent";
    } catch (e) {
      outcome = `failed: ${short((e as Error).message ?? "error", 160)}`;
      action = "notice_failed";
      console.error(`[access] ${column} delivery failed`);
    }
  }
  await d.db.execute(
    column === "request_notice"
      ? sql`UPDATE app_access SET request_notice = ${outcome} WHERE id = ${rec.id}`
      : sql`UPDATE app_access SET approval_notice = ${outcome} WHERE id = ${rec.id}`,
  );
  await addEvent(d, {
    accessId: rec.id,
    action,
    actor: "system",
    note: `${column === "request_notice" ? "request notice" : "approval notice"}: ${outcome}`,
  });
  return outcome;
}

const link = (d: AccessDeps, path: string) =>
  d.publicUrl ? `${d.publicUrl.replace(/\/+$/, "")}${path}` : null;

/** Notice to account administrators. Contains no client data. */
export async function notifyAdminsOfRequest(d: AccessDeps, rec: AccessRecord) {
  const url = link(d, "/settings");
  return deliver(
    d,
    rec,
    "request_notice",
    d.settings.accountAdmins,
    "T Management: new access request",
    [
      `${rec.name ? `${short(rec.name, 120)} ` : ""}<${rec.email}> has signed in and is requesting access to T Management.`,
      "",
      `Review it in Settings → Accounts${url ? `: ${url}` : "."}`,
      "",
      "No access has been granted. The request stays pending until an account administrator approves it.",
    ].join("\n"),
  );
}

async function notifyApproved(d: AccessDeps, rec: AccessRecord) {
  const url = link(d, "/");
  return deliver(
    d,
    rec,
    "approval_notice",
    [rec.email],
    "T Management: your access was approved",
    `Your access to T Management has been approved. Sign in with your usual account${url ? `: ${url}` : "."}`,
  );
}

export type Decision = "approve" | "decline" | "disable" | "enable";
const TRANSITIONS: Record<
  Decision,
  { from: AccessStatus; to: AccessStatus; event: string }
> = {
  approve: { from: "pending", to: "active", event: "approved" },
  decline: { from: "pending", to: "declined", event: "declined" },
  disable: { from: "active", to: "disabled", event: "disabled" },
  enable: { from: "disabled", to: "active", event: "enabled" },
};

export type Actor = { principalId: string; email: string; ip: string | null };

/** The actor must be a configured account administrator with active access right now. */
export async function assertAccountAdmin(d: AccessDeps, actor: Actor) {
  if (!isAccountAdmin(d.settings, actor.email))
    throw new AccessError(
      "forbidden",
      "Only account administrators can manage access.",
    );
  if ((await accessStatusOf(d, actor.principalId)) !== "active")
    throw new AccessError(
      "forbidden",
      "Only account administrators can manage access.",
    );
}

/**
 * Apply an administrator's decision. Server-side rules:
 * - only an active, configured account administrator may decide;
 * - nobody decides on their own record (no self-approval, no self-disable);
 * - the transition must match the current status (compare-and-set);
 * - disabling an administrator is refused if no other usable administrator
 *   would remain (checked under a transaction-scoped advisory lock).
 */
export async function decideAccess(
  d: AccessDeps,
  actor: Actor,
  id: number,
  decision: Decision,
): Promise<AccessRecord> {
  const t = TRANSITIONS[decision];
  if (!t) throw new AccessError("bad_request", "Unknown decision.");
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new AccessError("bad_request", "Unknown account.");
  await assertAccountAdmin(d, actor);
  const target = await getAccessRecord(d, id);
  if (!target) throw new AccessError("not_found", "Unknown account.");
  if (target.principalId === actor.principalId)
    throw new AccessError(
      "forbidden",
      "You cannot change your own access. Ask another account administrator.",
    );
  const admins = d.settings.accountAdmins;
  const adminList = admins.length
    ? sql.join(
        admins.map((a) => sql`${a}`),
        sql`, `,
      )
    : sql`NULL`;
  const lastAdminGuard =
    decision === "disable"
      ? sql`AND (email NOT IN (${adminList}) OR EXISTS (
          SELECT 1 FROM app_access o WHERE o.id <> ${id} AND o.status = 'active' AND o.email IN (${adminList})))`
      : sql``;
  const res = (await d.db.batch([
    d.db.execute(sql`SELECT pg_advisory_xact_lock(hashtext('tm-app-access'))`),
    d.db.execute(sql`UPDATE app_access SET status = ${t.to}, decided_by = ${actor.email}, decided_at = now(), updated_at = now()
      WHERE id = ${id} AND status = ${t.from} AND principal_id <> ${actor.principalId}
        AND EXISTS (SELECT 1 FROM app_access s WHERE s.principal_id = ${actor.principalId} AND s.status = 'active')
        ${lastAdminGuard}
      RETURNING ${COLS}`),
  ] as never)) as unknown[];
  const row = rowsOf<Record<string, unknown>>(res[1])[0];
  if (!row) {
    const now = await getAccessRecord(d, id);
    if (
      decision === "disable" &&
      now?.status === "active" &&
      isAccountAdmin(d.settings, now.email)
    )
      throw new AccessError(
        "conflict",
        "This is the last usable account administrator; approve or re-enable another administrator first.",
      );
    throw new AccessError(
      "conflict",
      `This account is ${now?.status ?? "missing"}; it cannot be ${t.event} from here.`,
    );
  }
  const rec = toRecord(row);
  await addEvent(d, {
    accessId: id,
    action: t.event,
    actor: actor.email,
    from: t.from,
    to: t.to,
    ip: actor.ip,
  });
  if (decision === "approve") await notifyApproved(d, rec);
  return (await getAccessRecord(d, id)) ?? rec;
}

/** Settings → Accounts: pending first, then by most recent activity. */
export async function listAccess(d: Pick<AccessDeps, "db">) {
  return rowsOf<Record<string, unknown>>(
    await d.db.execute(sql`SELECT ${COLS} FROM app_access
      ORDER BY (status = 'pending') DESC, COALESCE(decided_at, requested_at) DESC, id DESC`),
  ).map(toRecord);
}

export type AccessEvent = {
  id: number;
  accessId: number;
  email: string | null;
  at: string;
  action: string;
  actor: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  note: string | null;
  ip: string | null;
};

export async function accessHistory(
  d: Pick<AccessDeps, "db">,
  opts: { accessId?: number; limit?: number } = {},
): Promise<AccessEvent[]> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const where = opts.accessId
    ? sql`WHERE e.access_id = ${opts.accessId}`
    : sql``;
  return rowsOf<Record<string, unknown>>(
    await d.db.execute(sql`SELECT e.id, e.access_id, a.email, e.at, e.action, e.actor, e.from_status, e.to_status, e.note, e.ip
      FROM app_access_events e LEFT JOIN app_access a ON a.id = e.access_id ${where}
      ORDER BY e.id DESC LIMIT ${limit}`),
  ).map((r) => ({
    id: Number(r.id),
    accessId: Number(r.access_id),
    email: (r.email as string | null) ?? null,
    at: iso(r.at) as string,
    action: String(r.action),
    actor: (r.actor as string | null) ?? null,
    fromStatus: (r.from_status as string | null) ?? null,
    toStatus: (r.to_status as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    ip: (r.ip as string | null) ?? null,
  }));
}

/** Count of administrators who could still act (configured + active). */
export async function usableAdminCount(d: AccessDeps): Promise<number> {
  if (!d.settings.accountAdmins.length) return 0;
  const list = sql.join(
    d.settings.accountAdmins.map((a) => sql`${a}`),
    sql`, `,
  );
  return Number(
    rowsOf<{ n: number }>(
      await d.db.execute(
        sql`SELECT count(*)::int AS n FROM app_access WHERE status = 'active' AND email IN (${list})`,
      ),
    )[0]?.n ?? 0,
  );
}
