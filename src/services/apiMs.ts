/**
 * Stage 5B HTTP API: Microsoft 365 connections. Every /api handler applies
 * the shared viewer/domain/config checks and platform read access; email
 * administrator rights are enforced again inside the service.
 */
import { createServerOnlyFn } from "@tanstack/react-start";

const json = (status: number, body: unknown, headers: HeadersInit = {}) => {
  const h = new Headers(headers);
  h.set("content-type", "application/json");
  h.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: h });
};

const errorResponse = createServerOnlyFn(async (e: unknown) => {
  const { MsError } = await import("@/server/ms/identity");
  const { AccessLogUnavailable } = await import("@/server/ms/accessLog");
  // Sensitive results are withheld when their access entry could not be written.
  if (e instanceof AccessLogUnavailable)
    return json(503, { error: e.message, code: "audit_unavailable" });
  if (e instanceof MsError) {
    const status =
      e.code === "removed"
        ? 410
        : e.code === "forbidden"
          ? 403
          : e.code === "not_configured"
            ? 409
            : e.code === "bad_request"
              ? 400
              : 502;
    return json(status, { error: e.message, code: e.code });
  }
  console.error("[ms]", (e as Error).message);
  return json(500, { error: "Microsoft 365 request failed." });
});

const guard = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok)
    return { res: json(v.status, { error: v.error, code: v.code }) } as const;
  try {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
  } catch (e) {
    return {
      res: json(403, { error: (e as Error).message || "Access denied." }),
    } as const;
  }
  const { getMsDeps } = await import("@/server/ms/runtime");
  const { requestClientIp } = await import("@/server/core");
  const id = v.email ? v.email.trim().toLowerCase() : null;
  return {
    // Identity and IP are resolved here from the platform session and the
    // shared IP resolver; never taken from the request body or the model.
    who: {
      id,
      name: v.name,
      email: id,
      ip: await requestClientIp(request.headers),
    },
    deps: await getMsDeps(),
    principalId: v.principalId,
  } as const;
});

const readBody = async (r: Request): Promise<Record<string, unknown>> => {
  try {
    const t = await r.text();
    return t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export const flowCookie = (
  c: { name: string; value: string; maxAge: number },
  secure: boolean,
) =>
  `${c.name}=${c.value}; Path=/microsoft/approved; Max-Age=${c.maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
const isSecure = (publicUrl: string) =>
  process.env.NODE_ENV === "production" || publicUrl.startsWith("https://");

export const handleMsStatus = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request);
  if ("res" in g) return g.res;
  try {
    const { msStatus } = await import("@/server/ms/service");
    return json(200, await msStatus(g.deps, g.who));
  } catch (e) {
    return errorResponse(e);
  }
});

/** Actions of the removed organization feature (Update 1). */
export const REMOVED_ACTIONS = new Set([
  "org-start",
  "org-disconnect",
  "mailbox-add",
  "mailbox-remove",
  "directory",
]);
/** Intentional "feature removed": no Graph/token request, no state change. */
export const featureRemovedResponse = () =>
  json(410, {
    error:
      "Organization mailbox access has been removed. Each person connects their own mailbox.",
    code: "removed",
  });

/** POST actions: personal-start, personal-disconnect, invite (delegated approval), check. */
export const handleMsAction = createServerOnlyFn(
  async (request: Request, action: string) => {
    if (REMOVED_ACTIONS.has(action)) return featureRemovedResponse();
    const g = await guard(request);
    if ("res" in g) return g.res;
    const b = await readBody(request);
    const id = Number(b.mailboxId);
    try {
      const svc = await import("@/server/ms/service");
      const { audit } = await import("@/server/core");
      const secure = isSecure(g.deps.settings.publicUrl);
      switch (action) {
        case "personal-start": {
          const f = await svc.startPersonal(g.deps, g.who);
          return json(
            200,
            { url: f.url },
            { "set-cookie": flowCookie(f.cookie, secure) },
          );
        }
        case "personal-disconnect":
          if (!Number.isInteger(id))
            return json(400, { error: "mailboxId required" });
          await svc.disconnectPersonal(g.deps, g.who, id);
          await audit("ms_personal_disconnect", {
            email: g.who.id,
            headers: request.headers,
            detail: { mailboxId: id },
          });
          return json(200, { ok: true });
        case "invite": {
          const purpose = b.purpose ?? "delegated_approval";
          if (purpose === "org_consent") return featureRemovedResponse();
          if (purpose !== "delegated_approval")
            return json(400, { error: "purpose must be delegated_approval" });
          const r = await svc.createInvitation(g.deps, g.who, purpose);
          await audit("ms_invitation_created", {
            email: g.who.id,
            headers: request.headers,
            detail: { purpose },
          });
          return json(200, r);
        }
        case "check":
          if (!Number.isInteger(id))
            return json(400, { error: "mailboxId required" });
          {
            // Queues background work (coalesced); no Microsoft request here.
            const { requestMailboxCheck } = await import("@/server/ms/mail");
            const r = await requestMailboxCheck(g.deps, g.who, id);
            const { kickMail } = await import("@/server/sync/runtime");
            kickMail();
            return json(202, r);
          }
        default:
          return json(404, { error: "Unknown action." });
      }
    } catch (e) {
      return errorResponse(e);
    }
  },
);

/** Former directory search: removed. */
export const handleMsDirectory = createServerOnlyFn(async (_request: Request) =>
  featureRemovedResponse(),
);

const cookiesOf = (request: Request) =>
  Object.fromEntries(
    (request.headers.get("cookie") ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .filter((p) => p.length >= 2 && p[0])
      .map(([k, ...v]) => [k, v.join("=")]),
  ) as Record<string, string>;

/** Public landing: explains the approval; POST explicitly starts the browser-bound flow. */
export const handleMsConnectPage = createServerOnlyFn(
  async (request: Request, token: string) => {
    const { getMsDeps } = await import("@/server/ms/runtime");
    const { htmlPage, INVITE_TEXT, esc } = await import("@/server/ms/pages");
    const { readInvitation, startFromInvitation } = await import(
      "@/server/ms/service"
    );
    const d = await getMsDeps();
    if (!d.settings.configured)
      return htmlPage(
        "Microsoft 365 is not set up",
        "<p>This T Management app is not configured for Microsoft 365 yet, so this link cannot be used.</p>",
        409,
      );
    const invalid = (reason: string) =>
      htmlPage(
        reason === "removed"
          ? "This approval is no longer offered"
          : reason === "disabled"
            ? "Approval links are disabled"
            : reason === "replaced"
              ? "This approval link was replaced"
              : reason === "expired"
                ? "This approval link has expired"
                : reason === "used"
                  ? "This approval link was already used"
                  : "Approval link not recognized",
        `<p>${reason === "removed" ? "Organization-wide mailbox access was removed from T Management; nothing needs to be approved." : reason === "disabled" ? esc(d.settings.approvalLinkReason ?? "Mailbox approval links are disabled.") : reason === "replaced" ? "A newer approval link was created after this one, so this one no longer works." : reason === "expired" ? "Approval links are valid for seven days." : reason === "used" ? "Each approval link can be used once." : "Check that the whole link was copied."} Ask the person who sent it for a new link.</p>`,
        410,
      );
    try {
      if (request.method === "POST") {
        const r = await startFromInvitation(d, token);
        if ("ok" in r) return invalid(r.ok ? "unknown" : r.reason);
        return new Response(null, {
          status: 303,
          headers: {
            location: r.url,
            "set-cookie": flowCookie(r.cookie, isSecure(d.settings.publicUrl)),
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        });
      }
      const inv = await readInvitation(d, token);
      if (!inv.ok) return invalid(inv.reason);
      const t = INVITE_TEXT.delegated_approval;
      const pinned = `<p class="muted">This link only works for one Microsoft organization (tenant ${esc(d.settings.customerTenantId ?? "")}). Sign in as an administrator of that organization.</p>`;
      return htmlPage(
        t.title,
        `${t.what.map((x) => (x.startsWith("<ul>") ? x : `<p>${x}</p>`)).join("")}
<p class="muted">Requested by ${esc(inv.invite.created_by)} · link expires ${esc(new Date(inv.invite.expires_at).toUTCString())} · usable once.</p>${pinned}
<form method="post"><button type="submit">Continue to Microsoft</button></form>
<p class="muted">You will sign in with Microsoft and must finish within 15 minutes in this same browser.</p>`,
      );
    } catch (e) {
      console.error("[ms] connect page", (e as Error).message);
      return htmlPage(
        "Something went wrong",
        "<p>The approval could not be started. Please try again later.</p>",
        500,
      );
    }
  },
);

/** /microsoft/approved: single-use, browser-bound completion. */
export const handleMsApproved = createServerOnlyFn(async (request: Request) => {
  const { getMsDeps } = await import("@/server/ms/runtime");
  const { htmlPage, esc } = await import("@/server/ms/pages");
  const { completeCallback } = await import("@/server/ms/service");
  const d = await getMsDeps();
  let viewerId: string | null = null;
  try {
    const { resolveViewer } = await import("@/server/core");
    const v = await resolveViewer(request.headers);
    if (v.ok && v.email) viewerId = v.email.trim().toLowerCase();
  } catch {
    viewerId = null;
  }
  try {
    const o = await completeCallback(
      d,
      new URL(request.url).searchParams,
      cookiesOf(request),
      { id: viewerId },
    );
    const headers = new Headers();
    if (o.clearCookie)
      headers.append(
        "set-cookie",
        `${o.clearCookie}=; Path=/microsoft/approved; Max-Age=0; HttpOnly; SameSite=Lax${isSecure(d.settings.publicUrl) ? "; Secure" : ""}`,
      );
    const back =
      o.kind === "personal"
        ? `<p><a class="btn" href="/settings">Return to T Management settings</a></p>`
        : `<p class="muted">You can close this window.</p>`;
    return htmlPage(
      o.title,
      `<p>${esc(o.message)}</p>${back}`,
      o.code === "feature_removed" ? 410 : o.ok ? 200 : 400,
      headers,
    );
  } catch (e) {
    console.error("[ms] approved", (e as Error).message);
    return htmlPage(
      "Something went wrong",
      "<p>The approval could not be completed. Nothing was connected.</p>",
      500,
    );
  }
});

// ---------- Email page (stored data only; never calls Microsoft) ----------

export const handleEmailState = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request);
  if ("res" in g) return g.res;
  try {
    const { emailState } = await import("@/server/ms/email");
    return json(200, await emailState(g.deps, g.who));
  } catch (e) {
    return errorResponse(e);
  }
});

export const handleEmailList = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request);
  if ("res" in g) return g.res;
  const u = new URL(request.url);
  const mb = u.searchParams.get("mailbox");
  if (mb && mb !== "all" && !/^\d{1,9}$/.test(mb))
    return json(400, { error: "mailbox must be a mailbox id or all" });
  try {
    const { listEmails } = await import("@/server/ms/email");
    const r = await listEmails(g.deps, g.who, {
      mailboxId: mb && mb !== "all" ? Number(mb) : null,
      q: (u.searchParams.get("q") ?? "").slice(0, 300),
    });
    if (!r) return json(404, { error: "Not found." });
    return json(200, r);
  } catch (e) {
    return errorResponse(e);
  }
});

export const handleEmailDetail = createServerOnlyFn(
  async (request: Request, id: string) => {
    const g = await guard(request);
    if ("res" in g) return g.res;
    if (!/^\d{1,15}$/.test(id)) return json(404, { error: "Not found." });
    try {
      const { getEmail } = await import("@/server/ms/email");
      const r = await getEmail(g.deps, g.who, Number(id));
      // Missing and not-visible are indistinguishable.
      if (!r) return json(404, { error: "Not found." });
      return json(200, r);
    } catch (e) {
      return errorResponse(e);
    }
  },
);

// ---------- Email assistant ----------

const chatGuard = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request);
  if ("res" in g) return { res: g.res } as const;
  const { getChatDeps } = await import("@/server/ms/runtime");
  const { stillActive } = await import("@/server/core");
  const principalId = g.principalId;
  return {
    who: g.who,
    // Application access is re-read (never cached) at every model step and
    // tool dispatch, and on a timer while a reply streams.
    chat: {
      ...(await getChatDeps()),
      checkAccess: () => stillActive(principalId),
    },
  } as const;
});

/** Assistant availability (no model call beyond the cached availability check). */
export const handleChatStatus = createServerOnlyFn(async (request: Request) => {
  const g = await chatGuard(request);
  if ("res" in g) return g.res;
  try {
    const a = await g.chat.model();
    return json(
      200,
      a.ok ? { available: true } : { available: false, reason: a.reason },
    );
  } catch {
    return json(200, {
      available: false,
      reason: "The email assistant is unavailable right now.",
    });
  }
});

const ACCESS_RECHECK_MS = 2000;
const ACCESS_REVOKED_MESSAGE =
  "Your access to T Management has been disabled; the reply was stopped.";

/** POST /api/email/chat — Server-Sent Events: session, status, text, notice, done, error. */
export const handleChat = createServerOnlyFn(async (request: Request) => {
  const g = await chatGuard(request);
  if ("res" in g) return g.res;
  const b = await readBody(request);
  const { runChatTurn } = await import("@/server/assistant/chat");
  const enc = new TextEncoder();
  const ctrl = new AbortController();
  request.signal?.addEventListener("abort", () => ctrl.abort(), { once: true });
  let revoked = false;
  const watch = setInterval(() => {
    void g.chat.checkAccess().then((ok) => {
      if (!ok && !ctrl.signal.aborted) {
        revoked = true;
        ctrl.abort();
      }
    });
  }, ACCESS_RECHECK_MS);
  const stream = new ReadableStream<Uint8Array>({
    async start(c) {
      const send = (e: { type: string } & Record<string, unknown>) => {
        try {
          c.enqueue(
            enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`),
          );
        } catch {
          ctrl.abort();
        }
      };
      try {
        await runChatTurn(
          g.chat,
          g.who,
          { message: b.message, sessionId: b.session_id, emailId: b.email_id },
          send,
          ctrl.signal,
        );
      } catch (e) {
        console.error(`[assistant] stream failed: ${(e as Error).name}`);
        send({
          type: "error",
          message: "The assistant could not complete this answer.",
        });
      } finally {
        clearInterval(watch);
        if (revoked) send({ type: "error", message: ACCESS_REVOKED_MESSAGE });
        try {
          c.close();
        } catch {
          // already closed by a disconnect
        }
      }
    },
    cancel() {
      clearInterval(watch);
      ctrl.abort();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
});

export const handleChatSessions = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request);
    if ("res" in g) return g.res;
    const { listSessions } = await import("@/server/assistant/chat");
    return json(200, { sessions: await listSessions(g.deps, g.who) });
  },
);

export const handleChatSession = createServerOnlyFn(
  async (request: Request, id: string) => {
    const g = await guard(request);
    if ("res" in g) return g.res;
    if (!/^\d{1,12}$/.test(id)) return json(404, { error: "Not found." });
    const { loadSession } = await import("@/server/assistant/chat");
    const s = await loadSession(g.deps, g.who, Number(id));
    return s ? json(200, s) : json(404, { error: "Not found." });
  },
);

// ---------- Email access log (EMAIL_ADMINS only) ----------

/** GET /api/email/access-log?user=&before=&limit=&format=csv */
export const handleAccessLog = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request);
  if ("res" in g) return g.res;
  const { isEmailAdmin } = await import("@/lib/msSettings");
  if (!isEmailAdmin(g.deps.settings, g.who.id))
    return json(403, {
      error: "Only email administrators can view the email access log.",
    });
  const u = new URL(request.url).searchParams;
  const user = (u.get("user") ?? "").trim().toLowerCase() || null;
  const beforeRaw = u.get("before");
  const limitRaw = u.get("limit");
  const format = u.get("format");
  if (user && (user.length > 320 || !/^[\x20-\x7e]+$/.test(user)))
    return json(400, { error: "user is not a valid person identifier." });
  if (beforeRaw !== null && !/^[1-9]\d{0,15}$/.test(beforeRaw))
    return json(400, { error: "before must be an entry id." });
  const {
    PAGE_DEFAULT,
    PAGE_MAX,
    listAccessLog,
    accessLogPeople,
    accessLogCsvStream,
  } = await import("@/server/ms/accessLog");
  let limit = PAGE_DEFAULT;
  if (limitRaw !== null) {
    if (
      !/^\d{1,4}$/.test(limitRaw) ||
      Number(limitRaw) < 1 ||
      Number(limitRaw) > PAGE_MAX
    )
      return json(400, { error: `limit must be 1–${PAGE_MAX}.` });
    limit = Number(limitRaw);
  }
  if (format !== null && format !== "csv" && format !== "json")
    return json(400, { error: "format must be csv." });
  const before = beforeRaw ? Number(beforeRaw) : null;
  try {
    const { audit } = await import("@/server/core");
    if (format === "csv") {
      await audit("email_access_log_export", {
        email: g.who.id,
        headers: request.headers,
        detail: { user: user ?? "all" },
      });
      const day = new Date().toISOString().slice(0, 10);
      return new Response(accessLogCsvStream(g.deps, { user, before }), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="email-access-log-${day}.csv"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    const [page, people] = await Promise.all([
      listAccessLog(g.deps, { user, before, limit }),
      before ? Promise.resolve(null) : accessLogPeople(g.deps),
    ]);
    return json(200, { ...page, people });
  } catch (e) {
    return errorResponse(e);
  }
});
