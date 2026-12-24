/**
 * Microsoft 365 connections: delegated approval links, browser-bound OAuth
 * flows, personal (delegated) mailboxes, token rotation and mailbox
 * visibility. Every mailbox is connected by its owner and visible only to
 * that owner. The organization feature (application permissions, shared
 * mailboxes, directory) was removed in Update 1; see retire.ts.
 */
import { sql } from "drizzle-orm";
import { isEmailAdmin, normalizeTenantId } from "@/lib/msSettings";
import {
  decryptToken,
  encryptToken,
  keyRingOf,
  randomToken,
  sha256,
} from "@/server/ms/crypto";
import {
  graphGet,
  MsError,
  type MsDeps,
  nowOf,
  customerAdminConsentUrl,
  personalAuthorizeUrl,
  redeemCode,
  refreshDelegated,
  verifyIdToken,
} from "@/server/ms/identity";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];
const iso = (d: Date) => d.toISOString();

export const INVITE_DAYS = 7;
export const FLOW_MINUTES = 15;
export const FLOW_COOKIE = (id: number) => `tm_msf_${id}`;

export type FlowKind = "personal" | "org_consent" | "delegated_approval";
export type InvitePurpose = "org_consent" | "delegated_approval";

/** A signed-in platform user's identifier (lowercased email); null in open-access mode. */
export type Who = {
  id: string | null;
  name?: string | null;
  /** Server-resolved platform email (access log). */
  email?: string | null;
  /** Server-resolved client IP via the shared resolver (access log). */
  ip?: string | null;
};

export async function logActivity(
  d: MsDeps,
  event: string,
  p: { actor?: string | null; mailboxId?: number | null; detail?: string },
) {
  await d.db.execute(sql`INSERT INTO ms_activity (created_at, actor, event, mailbox_id, detail)
    VALUES (${iso(nowOf(d))}, ${p.actor ?? null}, ${event}, ${p.mailboxId ?? null}, ${(p.detail ?? "").slice(0, 500) || null})`);
}

const requireConfigured = (d: MsDeps) => {
  if (!d.settings.configured)
    throw new MsError(
      "not_configured",
      d.settings.reason ?? "Microsoft 365 is not configured.",
    );
};
export const featureRemoved = () =>
  new MsError(
    "removed",
    "Organization mailbox access has been removed. Each person connects their own mailbox.",
  );
const requireSignedIn = (who: Who) => {
  if (!who.id)
    throw new MsError("forbidden", "Sign in to the app to connect a mailbox.");
};

// ---------- invitations ----------

export async function createInvitation(
  d: MsDeps,
  who: Who,
  purpose: InvitePurpose,
): Promise<{ url: string; expiresAt: string }> {
  if (purpose !== "delegated_approval") throw featureRemoved();
  requireConfigured(d);
  requireSignedIn(who);
  requireApprovalLinks(d);
  const token = randomToken();
  const now = iso(nowOf(d));
  const expires = new Date(nowOf(d).getTime() + INVITE_DAYS * 86400000);
  // One transaction: the previous unused link is revoked as the new one is stored.
  await d.db.batch([
    d.db.execute(sql`UPDATE ms_invitations SET revoked_at = ${now}
      WHERE purpose = 'delegated_approval' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${now}`),
    d.db.execute(sql`INSERT INTO ms_invitations (token_hash, purpose, created_by, created_at, expires_at)
      VALUES (${sha256(token)}, ${purpose}, ${who.id}, ${now}, ${iso(expires)})`),
  ] as never);
  await logActivity(d, `invitation_created:${purpose}`, { actor: who.id });
  return {
    url: `${d.settings.publicUrl}/microsoft/connect/${token}`,
    expiresAt: iso(expires),
  };
}

type InviteRow = {
  id: number;
  purpose: InvitePurpose;
  created_by: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
};

/** Approval links need MS_CUSTOMER_TENANT_ID; never a generic organizations/common destination. */
const requireApprovalLinks = (d: MsDeps) => {
  if (!d.settings.customerTenantId)
    throw new MsError(
      "not_configured",
      d.settings.approvalLinkReason ?? "Mailbox approval links are disabled.",
    );
};

export type InviteState =
  | { ok: true; invite: InviteRow }
  | {
      ok: false;
      reason:
        | "unknown"
        | "expired"
        | "used"
        | "removed"
        | "replaced"
        | "disabled";
    };

export async function readInvitation(
  d: MsDeps,
  token: string,
): Promise<InviteState> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token))
    return { ok: false, reason: "unknown" };
  const r = rowsOf<InviteRow>(
    await d.db.execute(
      sql`SELECT id, purpose, created_by, expires_at, used_at, revoked_at FROM ms_invitations WHERE token_hash = ${sha256(token)}`,
    ),
  )[0];
  if (!r) return { ok: false, reason: "unknown" };
  if (r.purpose !== "delegated_approval")
    return { ok: false, reason: "removed" };
  if (r.used_at) return { ok: false, reason: "used" };
  if (r.revoked_at) return { ok: false, reason: "replaced" };
  if (!d.settings.customerTenantId) return { ok: false, reason: "disabled" };
  if (Date.parse(r.expires_at) <= nowOf(d).getTime())
    return { ok: false, reason: "expired" };
  return { ok: true, invite: r };
}

// ---------- flows ----------

export type StartedFlow = {
  url: string;
  cookie: { name: string; value: string; maxAge: number };
};

async function createFlow(
  d: MsDeps,
  kind: FlowKind,
  p: { initiator?: string | null; invitationId?: number | null },
): Promise<{
  id: number;
  state: string;
  browser: string;
  nonce: string;
  verifier: string;
}> {
  const state = randomToken();
  const browser = randomToken();
  const nonce = randomToken(16);
  const verifier = randomToken(48);
  const now = nowOf(d);
  const expires = new Date(now.getTime() + FLOW_MINUTES * 60000);
  const r = rowsOf<{ id: number }>(
    await d.db.execute(sql`INSERT INTO ms_oauth_flows (state_hash, browser_hash, kind, initiator, invitation_id, code_verifier, nonce, created_at, expires_at)
      VALUES (${sha256(state)}, ${sha256(browser)}, ${kind}, ${p.initiator ?? null}, ${p.invitationId ?? null},
        ${kind === "personal" ? encryptToken(verifier, keyRingOf(d.settings), "verifier") : null}, ${kind === "personal" ? nonce : null},
        ${iso(now)}, ${iso(expires)}) RETURNING id`),
  )[0];
  return { id: Number(r.id), state, browser, nonce, verifier };
}

const cookieFor = (id: number, browser: string) => ({
  name: FLOW_COOKIE(id),
  value: browser,
  maxAge: FLOW_MINUTES * 60,
});

/** "Connect my mailbox": any signed-in platform user. */
export async function startPersonal(d: MsDeps, who: Who): Promise<StartedFlow> {
  requireConfigured(d);
  requireSignedIn(who);
  const f = await createFlow(d, "personal", { initiator: who.id });
  await logActivity(d, "personal_connect_started", { actor: who.id });
  return {
    url: personalAuthorizeUrl(d.settings, {
      state: f.state,
      nonce: f.nonce,
      verifier: f.verifier,
    }),
    cookie: cookieFor(f.id, f.browser),
  };
}

/** Explicit start from the public approval page (/microsoft/connect/<token>). */
export async function startFromInvitation(
  d: MsDeps,
  token: string,
): Promise<StartedFlow | InviteState> {
  requireConfigured(d);
  const inv = await readInvitation(d, token);
  if (!inv.ok) return inv;
  const kind: FlowKind = "delegated_approval";
  const f = await createFlow(d, kind, {
    initiator: null,
    invitationId: inv.invite.id,
  });
  await logActivity(d, `invitation_opened:${kind}`, {
    detail: `link created by ${inv.invite.created_by}`,
  });
  return {
    url: customerAdminConsentUrl(d.settings, f.state),
    cookie: cookieFor(f.id, f.browser),
  };
}

// ---------- callback ----------

export type CallbackOutcome = {
  ok: boolean;
  code:
    | "personal_connected"
    | "feature_removed"
    | "delegated_approved"
    | "missing_state"
    | "unknown_flow"
    | "wrong_browser"
    | "expired"
    | "replayed"
    | "denied"
    | "wrong_tenant"
    | "wrong_user"
    | "invitation_invalid"
    | "consent_required"
    | "sign_in_failed"
    | "not_configured";
  title: string;
  message: string;
  /** Cookie to clear (the flow's browser binding). */
  clearCookie?: string;
  kind?: FlowKind;
};

type FlowRow = {
  id: number;
  kind: FlowKind;
  initiator: string | null;
  invitation_id: number | null;
  code_verifier: string | null;
  nonce: string | null;
  browser_hash: string;
  expires_at: string;
  consumed_at: string | null;
};

const out = (
  ok: boolean,
  code: CallbackOutcome["code"],
  title: string,
  message: string,
  extra: Partial<CallbackOutcome> = {},
): CallbackOutcome => ({ ok, code, title, message, ...extra });

/**
 * /microsoft/approved. Accepts only a matching, unexpired, single-use flow
 * from the browser that started it, and consumes it before acting.
 */
export async function completeCallback(
  d: MsDeps,
  q: URLSearchParams,
  cookies: Record<string, string>,
  viewer: Who,
): Promise<CallbackOutcome> {
  if (!d.settings.configured)
    return out(
      false,
      "not_configured",
      "Microsoft 365 is not set up",
      "This app is not configured for Microsoft 365.",
    );
  const state = q.get("state");
  if (!state)
    return out(
      false,
      "missing_state",
      "Approval not recognized",
      "This page was opened without a valid approval request. Start again from T Management.",
    );
  const flow = rowsOf<FlowRow>(
    await d.db.execute(sql`SELECT id, kind, initiator, invitation_id, code_verifier, nonce, browser_hash, expires_at, consumed_at
      FROM ms_oauth_flows WHERE state_hash = ${sha256(state)}`),
  )[0];
  if (!flow)
    return out(
      false,
      "unknown_flow",
      "Approval not recognized",
      "This approval request is unknown. Start again from T Management.",
    );
  const clearCookie = FLOW_COOKIE(flow.id);
  // Former organization consent: no token request, no state change.
  if (flow.kind !== "personal" && flow.kind !== "delegated_approval")
    return out(
      false,
      "feature_removed",
      "Feature removed",
      "Organization mailbox access has been removed from T Management. Nothing was connected.",
      { clearCookie },
    );
  const browser = cookies[clearCookie];
  if (!browser || sha256(browser) !== flow.browser_hash)
    return out(
      false,
      "wrong_browser",
      "Different browser",
      "This approval was started in a different browser (or its cookie was cleared). Please finish it in the browser where you started, or start again.",
      { kind: flow.kind },
    );
  if (flow.consumed_at)
    return out(
      false,
      "replayed",
      "Already used",
      "This approval response was already used. Start again if you need to reconnect.",
      { clearCookie, kind: flow.kind },
    );
  if (Date.parse(flow.expires_at) <= nowOf(d).getTime()) {
    await d.db.execute(
      sql`UPDATE ms_oauth_flows SET consumed_at = ${iso(nowOf(d))}, outcome = 'expired' WHERE id = ${flow.id} AND consumed_at IS NULL`,
    );
    return out(
      false,
      "expired",
      "Approval expired",
      `Approvals must be finished within ${FLOW_MINUTES} minutes. Please start again.`,
      { clearCookie, kind: flow.kind },
    );
  }
  // Consume transactionally: exactly one request wins.
  const won = rowsOf<{ id: number }>(
    await d.db.execute(sql`UPDATE ms_oauth_flows SET consumed_at = ${iso(nowOf(d))}, outcome = 'processing'
      WHERE id = ${flow.id} AND consumed_at IS NULL AND expires_at > ${iso(nowOf(d))} RETURNING id`),
  );
  if (!won.length)
    return out(
      false,
      "replayed",
      "Already used",
      "This approval response was already used.",
      { clearCookie, kind: flow.kind },
    );
  const finish = async (o: CallbackOutcome) => {
    await d.db.execute(
      sql`UPDATE ms_oauth_flows SET outcome = ${o.code} WHERE id = ${flow.id}`,
    );
    await logActivity(d, `callback:${flow.kind}:${o.code}`, {
      actor: flow.initiator ?? viewer.id ?? "approval link",
    });
    return { ...o, clearCookie, kind: flow.kind };
  };
  const err = q.get("error");
  if (err) {
    const denied = /access_denied|consent_required|user_cancel/i.test(err);
    return finish(
      denied
        ? out(
            false,
            "denied",
            "Approval declined",
            "The approval was declined or cancelled in Microsoft. Nothing was connected.",
          )
        : out(
            false,
            "sign_in_failed",
            "Microsoft sign-in failed",
            `Microsoft reported an error (${err.replace(/[^a-z_0-9]/gi, "").slice(0, 40)}). Nothing was connected.`,
          ),
    );
  }
  let inviteId: number | null = null;
  if (flow.invitation_id !== null) {
    const inv = rowsOf<InviteRow>(
      await d.db.execute(
        sql`SELECT id, purpose, created_by, expires_at, used_at, revoked_at FROM ms_invitations WHERE id = ${flow.invitation_id}`,
      ),
    )[0];
    if (
      !inv ||
      inv.used_at ||
      inv.revoked_at ||
      Date.parse(inv.expires_at) <= nowOf(d).getTime()
    )
      return finish(
        out(
          false,
          "invitation_invalid",
          "Approval link no longer valid",
          "This approval link has expired, was replaced by a newer link, or was already used. Ask for a new link.",
        ),
      );
    inviteId = inv.id;
  }
  try {
    if (flow.kind === "personal") {
      if (!viewer.id || viewer.id !== flow.initiator)
        return finish(
          out(
            false,
            "wrong_user",
            "Different app user",
            "You are signed in to T Management as a different person than the one who started this connection. Nothing was connected.",
          ),
        );
      return finish(await finishPersonal(d, flow, q.get("code")));
    }
    return finish(await finishDelegatedApproval(d, q, inviteId));
  } catch (e) {
    const m = e instanceof MsError ? e : null;
    if (m?.code === "wrong_tenant")
      return finish(
        out(false, "wrong_tenant", "Wrong organization", m.message),
      );
    if (m?.code === "consent_required")
      return finish(
        out(
          false,
          "consent_required",
          "Approval needed",
          "Your organization requires an administrator to approve this app first. In T Management, create a delegated approval link and send it to your IT administrator.",
        ),
      );
    return finish(
      out(
        false,
        "sign_in_failed",
        "Microsoft sign-in failed",
        m?.message ??
          "The connection could not be completed. Nothing was connected.",
      ),
    );
  }
}

const verifierOf = (d: MsDeps, f: FlowRow) =>
  f.code_verifier
    ? decryptToken(f.code_verifier, keyRingOf(d.settings), "verifier")
    : null;

async function finishPersonal(
  d: MsDeps,
  flow: FlowRow,
  code: string | null,
): Promise<CallbackOutcome> {
  const verifier = verifierOf(d, flow);
  if (!code || !verifier || !flow.nonce)
    throw new MsError(
      "bad_request",
      "Microsoft returned no authorization code.",
    );
  const t = await redeemCode(d, code, verifier);
  const acct = await verifyIdToken(d, t.id_token, flow.nonce);
  if (!t.access_token || !t.refresh_token)
    throw new MsError(
      "invalid_token",
      "Microsoft did not grant offline mailbox access.",
    );
  // Confirm the mailbox is the verified account itself (/me), never another.
  const me = await graphGet<{
    id?: string;
    mail?: string | null;
    userPrincipalName?: string;
    displayName?: string;
  }>(d, t.access_token, "/me?$select=id,mail,userPrincipalName,displayName");
  if (String(me.id ?? "").toLowerCase() !== acct.objectId)
    throw new MsError(
      "account_mismatch",
      "The mailbox did not match the signed-in Microsoft account.",
    );
  const address = me.mail || me.userPrincipalName || acct.username;
  const ct = encryptToken(t.refresh_token, keyRingOf(d.settings));
  const now = iso(nowOf(d));
  // Mailbox upsert + token store in one statement (durable identity per owner + account).
  const r = rowsOf<{ mailbox_id: number }>(
    await d.db.execute(sql`WITH m AS (
        INSERT INTO ms_mailboxes (kind, tenant_id, object_id, address, display_name, owner, status, added_by, created_at, updated_at, connected_at, last_error)
        VALUES ('personal', ${acct.tenantId}, ${acct.objectId}, ${address}, ${me.displayName ?? acct.name}, ${flow.initiator}, 'active', ${flow.initiator}, ${now}, ${now}, ${now}, NULL)
        ON CONFLICT (tenant_id, object_id, owner) WHERE kind = 'personal'
        DO UPDATE SET status = 'active', address = EXCLUDED.address, display_name = EXCLUDED.display_name,
          updated_at = EXCLUDED.updated_at, connected_at = EXCLUDED.connected_at, last_error = NULL
        RETURNING id)
      INSERT INTO ms_tokens (mailbox_id, ciphertext, version, updated_at)
      SELECT id, ${ct}, 1, ${now} FROM m
      ON CONFLICT (mailbox_id) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, version = ms_tokens.version + 1, updated_at = EXCLUDED.updated_at
      RETURNING mailbox_id`),
  );
  await logActivity(d, "personal_connected", {
    actor: flow.initiator,
    mailboxId: Number(r[0]?.mailbox_id),
    detail: address ?? undefined,
  });
  return out(
    true,
    "personal_connected",
    "Mailbox connected",
    `${address ?? "Your mailbox"} is connected. Only you can see its messages in T Management.`,
  );
}

/**
 * Customer admin-consent return. Informational only: it records that the
 * customer's administrator approved the named delegated permissions. It never
 * connects a mailbox, requests a token or grants any access; each person
 * still connects their own mailbox through the personal flow.
 */
async function finishDelegatedApproval(
  d: MsDeps,
  q: URLSearchParams,
  inviteId: number | null,
): Promise<CallbackOutcome> {
  const expected = d.settings.customerTenantId;
  if (!expected)
    return out(
      false,
      "not_configured",
      "Approval links are disabled",
      d.settings.approvalLinkReason ?? "Mailbox approval links are disabled.",
    );
  if (!/^true$/i.test(q.get("admin_consent") ?? ""))
    return out(
      false,
      "denied",
      "Approval not granted",
      "Microsoft did not report an approval. Nothing was changed.",
    );
  const raw = q.get("tenant");
  const tenant = normalizeTenantId(raw);
  if (tenant !== expected) {
    // Sanitized: only the category, and the tenant ID when it is a well-formed GUID.
    const why = !raw
      ? "missing tenant"
      : !tenant
        ? "malformed tenant"
        : `different tenant ${tenant}`;
    await logActivity(d, "approval_tenant_mismatch", { detail: why });
    return out(
      false,
      "wrong_tenant",
      "Wrong organization",
      "This approval came from a different Microsoft organization than the one T Management is set up for. Nothing was recorded.",
    );
  }
  if (inviteId === null)
    return out(
      false,
      "invitation_invalid",
      "Approval link no longer valid",
      "This approval was not started from a valid approval link.",
    );
  // Consume the invitation and record the approval in one statement.
  const now = iso(nowOf(d));
  const used = rowsOf<{ id: number }>(
    await d.db.execute(sql`WITH u AS (
        UPDATE ms_invitations SET used_at = ${now}, used_tenant = ${tenant}
        WHERE id = ${inviteId} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${now}
        RETURNING id, created_by)
      INSERT INTO ms_activity (created_at, actor, event, detail)
      SELECT ${now}, 'IT administrator', 'delegated_approved', ${`tenant ${tenant}; link created by `} || created_by FROM u
      RETURNING id`),
  );
  if (!used.length)
    return out(
      false,
      "invitation_invalid",
      "Approval link already used",
      "This approval link was already used or replaced.",
    );
  return out(
    true,
    "delegated_approved",
    "Approval recorded",
    "Thank you. People in your organization can now connect their own mailboxes from T Management. This approval connected no mailbox and gave T Management no access by itself.",
  );
}

// ---------- tokens ----------

/** Fresh delegated access token; persists the rotated refresh token atomically. */
export async function delegatedAccessToken(
  d: MsDeps,
  mailboxId: number,
): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = rowsOf<{
      ciphertext: string;
      version: number;
      tenant_id: string;
      status: string;
    }>(
      await d.db.execute(sql`SELECT t.ciphertext, t.version, m.tenant_id, m.status FROM ms_tokens t
        JOIN ms_mailboxes m ON m.id = t.mailbox_id WHERE t.mailbox_id = ${mailboxId} AND m.kind = 'personal'`),
    )[0];
    if (!row || row.status !== "active")
      throw new MsError("invalid_grant", "This mailbox must be reconnected.");
    const refresh = decryptToken(row.ciphertext, keyRingOf(d.settings));
    if (!refresh) {
      await markReconnect(
        d,
        mailboxId,
        "Stored authorization can no longer be read: the token encryption key that protected it is not available.",
      );
      throw new MsError("invalid_grant", "This mailbox must be reconnected.");
    }
    let t: Awaited<ReturnType<typeof refreshDelegated>>;
    try {
      t = await refreshDelegated(d, row.tenant_id, refresh);
    } catch (e) {
      if (
        e instanceof MsError &&
        (e.code === "invalid_grant" || e.code === "consent_required")
      )
        await markReconnect(d, mailboxId, e.message);
      throw e;
    }
    if (!t.access_token)
      throw new MsError("invalid_token", "Microsoft returned no access token.");
    if (!t.refresh_token || t.refresh_token === refresh) return t.access_token;
    const saved = rowsOf<{ version: number }>(
      await d.db.execute(sql`UPDATE ms_tokens SET ciphertext = ${encryptToken(t.refresh_token, keyRingOf(d.settings))},
        version = version + 1, updated_at = ${iso(nowOf(d))}
        WHERE mailbox_id = ${mailboxId} AND version = ${row.version} RETURNING version`),
    );
    if (saved.length) return t.access_token;
    // Another worker rotated concurrently; use the stored newer token.
  }
  throw new MsError(
    "invalid_token",
    "Could not store the rotated authorization.",
  );
}

export async function markReconnect(d: MsDeps, mailboxId: number, why: string) {
  await d.db.execute(sql`UPDATE ms_mailboxes SET status = 'reconnect_required', last_error = ${why.slice(0, 300)}, updated_at = ${iso(nowOf(d))}
    WHERE id = ${mailboxId} AND status = 'active'`);
  await logActivity(d, "reconnect_required", { mailboxId, detail: why });
}

// ---------- mailboxes ----------

export type MailboxRow = {
  id: number;
  kind: "personal";
  tenant_id: string;
  object_id: string;
  address: string | null;
  display_name: string | null;
  owner: string | null;
  status: string;
  connected_at: string | null;
  last_check_at: string | null;
  last_check_ok: boolean | null;
  last_error: string | null;
};
const MB_COLS = sql`m.id, m.kind, m.tenant_id, m.object_id, m.address, m.display_name, m.owner, m.status, m.connected_at, m.last_check_at, m.last_check_ok, m.last_error`;

/**
 * Visibility rule (the only one): a personal mailbox, visible to its owner.
 * Former organization rows never match, whether or not they were retired yet.
 * Administrators get no exception.
 */
export const visibleMailboxSql = (who: Who) =>
  sql`(m.kind = 'personal' AND m.status <> 'retired' AND ${who.id ?? null}::text IS NOT NULL AND m.owner = ${who.id ?? null})`;

export async function visibleMailboxes(d: MsDeps, who: Who) {
  if (!who.id) return [] as MailboxRow[];
  return rowsOf<MailboxRow>(
    await d.db.execute(
      sql`SELECT ${MB_COLS} FROM ms_mailboxes m WHERE ${visibleMailboxSql(who)} ORDER BY m.kind, m.display_name, m.id`,
    ),
  );
}

export type MessageRow = {
  id: number;
  mailbox_id: number;
  subject: string | null;
  from_address: string | null;
  received_at: string | null;
  body_preview: string | null;
};

/** Messages the viewer may read (own personal mailboxes only). */
export async function listMessages(d: MsDeps, who: Who, limit = 50) {
  if (!who.id) return [] as MessageRow[];
  return rowsOf<MessageRow>(
    await d.db.execute(sql`SELECT x.id, x.mailbox_id, x.subject, x.from_address, x.received_at, x.body_preview
      FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id
      WHERE ${visibleMailboxSql(who)} ORDER BY x.received_at DESC NULLS LAST, x.id DESC LIMIT ${limit}`),
  );
}
export async function countMessages(d: MsDeps, who: Who) {
  if (!who.id) return 0;
  const r = rowsOf<{ n: number | string }>(
    await d.db.execute(
      sql`SELECT COUNT(*) AS n FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id WHERE ${visibleMailboxSql(who)}`,
    ),
  );
  return Number(r[0]?.n ?? 0);
}
export async function searchMessages(
  d: MsDeps,
  who: Who,
  q: string,
  limit = 50,
) {
  if (!who.id || !q.trim()) return [] as MessageRow[];
  const like = `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return rowsOf<MessageRow>(
    await d.db.execute(sql`SELECT x.id, x.mailbox_id, x.subject, x.from_address, x.received_at, x.body_preview
      FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id
      WHERE ${visibleMailboxSql(who)} AND (x.subject ILIKE ${like} OR x.body_preview ILIKE ${like} OR x.from_address ILIKE ${like})
      ORDER BY x.received_at DESC NULLS LAST LIMIT ${limit}`),
  );
}
/** One message, only if visible; the read is audited. */
export async function getMessage(d: MsDeps, who: Who, id: number) {
  if (!who.id) return null;
  const r = rowsOf<MessageRow & { body_text: string | null }>(
    await d.db.execute(sql`SELECT x.id, x.mailbox_id, x.subject, x.from_address, x.received_at, x.body_preview, x.body_text
      FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id WHERE x.id = ${id} AND ${visibleMailboxSql(who)}`),
  )[0];
  if (!r) return null;
  await d.db.execute(
    sql`INSERT INTO ms_read_audit (actor, mailbox_id, message_id, action, created_at) VALUES (${who.id}, ${r.mailbox_id}, ${r.id}, 'read', ${iso(nowOf(d))})`,
  );
  return r;
}

/** Personal mailbox metadata (never messages); former organization rows are not found. */
async function mailbox(d: MsDeps, id: number) {
  return rowsOf<MailboxRow>(
    await d.db.execute(
      sql`SELECT ${MB_COLS} FROM ms_mailboxes m WHERE m.id = ${id} AND m.kind = 'personal'`,
    ),
  )[0];
}

/** Owner disconnects their own personal mailbox; an email administrator may disconnect any personal mailbox. */
export async function disconnectPersonal(d: MsDeps, who: Who, id: number) {
  requireSignedIn(who);
  const m = await mailbox(d, id);
  if (!m || m.kind !== "personal")
    throw new MsError("bad_request", "Mailbox not found.");
  if (m.owner !== who.id && !isEmailAdmin(d.settings, who.id))
    throw new MsError("forbidden", "You can only disconnect your own mailbox.");
  const now = iso(nowOf(d));
  await d.db.batch([
    d.db.execute(sql`DELETE FROM ms_tokens WHERE mailbox_id = ${id}`),
    d.db.execute(
      sql`UPDATE ms_mailboxes SET status = 'disconnected', updated_at = ${now} WHERE id = ${id}`,
    ),
  ] as never);
  await logActivity(
    d,
    m.owner === who.id
      ? "personal_disconnected"
      : "personal_disconnected_by_admin",
    {
      actor: who.id,
      mailboxId: id,
    },
  );
}

// ---------- background jobs ----------

async function claimJob(d: MsDeps, key: string) {
  const now = iso(nowOf(d));
  const r = rowsOf<{ key: string }>(
    await d.db.execute(sql`INSERT INTO ms_jobs (key, status, last_run_at) VALUES (${key}, 'running', ${now})
      ON CONFLICT (key) DO UPDATE SET status = 'running', last_run_at = EXCLUDED.last_run_at
      WHERE ms_jobs.status <> 'running' OR ms_jobs.last_run_at < ${iso(new Date(nowOf(d).getTime() - 30 * 60000))}
      RETURNING key`),
  );
  return r.length > 0;
}
async function endJob(
  d: MsDeps,
  key: string,
  ok: boolean,
  p: {
    error?: string;
    detail?: Record<string, unknown>;
    nextRunAt?: Date | null;
  },
) {
  const now = iso(nowOf(d));
  await d.db.execute(sql`UPDATE ms_jobs SET status = ${ok ? "ok" : "failed"}, last_ok_at = CASE WHEN ${ok} THEN ${now}::timestamptz ELSE last_ok_at END,
    last_error = ${ok ? null : (p.error ?? "failed").slice(0, 300)}, detail = ${JSON.stringify(p.detail ?? {})}::jsonb,
    next_run_at = ${p.nextRunAt ? iso(p.nextRunAt) : null} WHERE key = ${key}`);
}

/** "Check now": confirm the mailbox can still be reached with its own authorization. */
export async function checkMailbox(d: MsDeps, who: Who, id: number) {
  requireSignedIn(who);
  requireConfigured(d);
  const m = await mailbox(d, id);
  if (!m) throw new MsError("bad_request", "Mailbox not found.");
  if (m.owner !== who.id && !isEmailAdmin(d.settings, who.id))
    throw new MsError("forbidden", "You can only check your own mailbox.");
  const key = `mailbox:${id}`;
  await claimJob(d, key);
  let ok = false;
  let error: string | null = null;
  try {
    const t = await delegatedAccessToken(d, id);
    const me = await graphGet<{ id?: string }>(d, t, "/me?$select=id");
    if (String(me.id ?? "").toLowerCase() !== m.object_id)
      throw new MsError(
        "account_mismatch",
        "The authorization no longer belongs to this mailbox.",
      );
    ok = true;
  } catch (e) {
    error = e instanceof MsError ? e.message : "Check failed.";
  }
  await d.db.execute(
    sql`UPDATE ms_mailboxes SET last_check_at = ${iso(nowOf(d))}, last_check_ok = ${ok}, last_error = ${error} WHERE id = ${id}`,
  );
  await endJob(d, key, ok, { error: error ?? undefined });
  await logActivity(d, ok ? "mailbox_check_ok" : "mailbox_check_failed", {
    actor: who.id,
    mailboxId: id,
    detail: error ?? undefined,
  });
  return { ok, error };
}

// ---------- status (redacted) ----------

export async function msStatus(d: MsDeps, who: Who) {
  const s = d.settings;
  const admin = isEmailAdmin(s, who.id);
  const mine = who.id
    ? rowsOf<MailboxRow>(
        await d.db.execute(
          sql`SELECT ${MB_COLS} FROM ms_mailboxes m WHERE m.kind = 'personal' AND m.owner = ${who.id} ORDER BY m.updated_at DESC`,
        ),
      )
    : [];
  // Administrators see personal mailbox metadata only (never messages).
  const personalMeta = admin
    ? rowsOf<MailboxRow>(
        await d.db.execute(
          sql`SELECT ${MB_COLS} FROM ms_mailboxes m WHERE m.kind = 'personal' ORDER BY m.updated_at DESC LIMIT 200`,
        ),
      )
    : [];
  const jobs = rowsOf<Record<string, unknown>>(
    await d.db.execute(
      sql`SELECT key, status, last_run_at, last_ok_at, next_run_at, last_error, detail FROM ms_jobs WHERE key LIKE 'mailbox:%' ORDER BY key`,
    ),
  ).filter(
    (j) =>
      (admin && personalMeta.some((m) => j.key === `mailbox:${m.id}`)) ||
      mine.some((m) => j.key === `mailbox:${m.id}`),
  );
  const activity = rowsOf<Record<string, unknown>>(
    admin
      ? await d.db.execute(
          sql`SELECT id, created_at AS at, actor, event, mailbox_id, detail FROM ms_activity ORDER BY created_at DESC, id DESC LIMIT 25`,
        )
      : await d.db.execute(
          sql`SELECT id, created_at AS at, actor, event, mailbox_id, detail FROM ms_activity WHERE actor = ${who.id ?? ""} ORDER BY created_at DESC, id DESC LIMIT 25`,
        ),
  );
  const ring = keyRingOf(s);
  const pending =
    admin && ring.current
      ? Number(
          rowsOf<{ n: number | string }>(
            await d.db.execute(
              sql`SELECT COUNT(*) AS n FROM ms_tokens WHERE ciphertext NOT LIKE ${`v2.${ring.current.id}.%`}`,
            ),
          )[0]?.n ?? 0,
        )
      : 0;
  const strip = (m: MailboxRow) => ({
    id: m.id,
    kind: m.kind,
    address: m.address,
    displayName: m.display_name,
    owner: m.owner,
    status: m.status,
    connectedAt: m.connected_at,
    lastCheckAt: m.last_check_at,
    lastCheckOk: m.last_check_ok,
    lastError: m.last_error,
  });
  return {
    configured: s.configured,
    reason: s.reason,
    settings: {
      redirectUri: s.configured ? s.redirectUri : null,
      authority: s.tenantId ? "pinned tenant" : s.linkAuthority,
      tenantPinned: !!s.tenantId,
      pollSeconds: s.pollSec,
      backfillDays: s.backfillDays,
      testEndpoints: s.overridden,
      emailAdminsConfigured: s.emailAdmins.length > 0,
      deprecated: s.deprecated,
      // Redacted: presence and counts only, never values.
      customerTenantSet: !!s.customerTenantId,
      approvalLinkReason: s.approvalLinkReason,
      tokenKeySet: !!s.tokenKey,
      previousTokenKeys: s.tokenKeysPrevious.length,
      legacyClientSecrets: Math.max(
        0,
        s.legacyClientSecrets.length - (s.clientSecret ? 1 : 0),
      ),
      tokensPendingUpgrade: admin ? pending : null,
    },
    capability: {
      signedIn: !!who.id,
      canConnectPersonal: s.configured && !!who.id,
      canCreateDelegatedLink: s.configured && !!who.id && !!s.customerTenantId,
      isEmailAdmin: admin,
    },
    me: mine.map(strip),
    personalMailboxes: personalMeta.map(strip),
    jobs,
    activity,
  };
}
