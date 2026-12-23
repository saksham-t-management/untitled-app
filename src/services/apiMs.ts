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
  if (e instanceof MsError) {
    const status =
      e.code === "forbidden"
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
  if (!v.ok) return { res: json(v.status, { error: v.error }) } as const;
  try {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
  } catch (e) {
    return {
      res: json(403, { error: (e as Error).message || "Access denied." }),
    } as const;
  }
  const { getMsDeps } = await import("@/server/ms/runtime");
  return {
    who: { id: v.email ? v.email.trim().toLowerCase() : null, name: v.name },
    deps: await getMsDeps(),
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

/** POST actions: personal-start, personal-disconnect, org-start, org-disconnect, invite, mailbox-add, mailbox-remove, check. */
export const handleMsAction = createServerOnlyFn(
  async (request: Request, action: string) => {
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
        case "org-start": {
          const f = await svc.startOrgConsent(g.deps, g.who);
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
        case "org-disconnect":
          await svc.disconnectOrg(g.deps, g.who);
          await audit("ms_org_disconnect", {
            email: g.who.id,
            headers: request.headers,
          });
          return json(200, { ok: true });
        case "invite": {
          const purpose = b.purpose;
          if (purpose !== "org_consent" && purpose !== "delegated_approval")
            return json(400, {
              error: "purpose must be org_consent or delegated_approval",
            });
          const r = await svc.createInvitation(g.deps, g.who, purpose);
          await audit("ms_invitation_created", {
            email: g.who.id,
            headers: request.headers,
            detail: { purpose },
          });
          return json(200, r);
        }
        case "mailbox-add": {
          if (typeof b.objectId !== "string")
            return json(400, { error: "objectId required" });
          const mid = await svc.addOrgMailbox(g.deps, g.who, b.objectId);
          await audit("ms_org_mailbox_add", {
            email: g.who.id,
            headers: request.headers,
            detail: { mailboxId: mid },
          });
          return json(200, { ok: true, mailboxId: mid });
        }
        case "mailbox-remove":
          if (!Number.isInteger(id))
            return json(400, { error: "mailboxId required" });
          await svc.removeOrgMailbox(g.deps, g.who, id);
          await audit("ms_org_mailbox_remove", {
            email: g.who.id,
            headers: request.headers,
            detail: { mailboxId: id },
          });
          return json(200, { ok: true });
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

export const handleMsDirectory = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request);
    if ("res" in g) return g.res;
    try {
      const { searchDirectory } = await import("@/server/ms/service");
      const q = new URL(request.url).searchParams.get("q") ?? "";
      return json(200, {
        people: await searchDirectory(g.deps, g.who, q.slice(0, 100)),
      });
    } catch (e) {
      return errorResponse(e);
    }
  },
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
        reason === "expired"
          ? "This approval link has expired"
          : reason === "used"
            ? "This approval link was already used"
            : "Approval link not recognized",
        `<p>${reason === "expired" ? "Approval links are valid for seven days." : reason === "used" ? "Each approval link can be used once." : "Check that the whole link was copied."} Ask the person who sent it for a new link.</p>`,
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
      const t = INVITE_TEXT[inv.invite.purpose];
      const pinned = d.settings.tenantId
        ? `<p class="muted">This app only accepts approval for one specific organization (tenant ${esc(d.settings.tenantId)}).</p>`
        : "";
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
      o.kind === "personal" || (o.kind === "org_consent" && viewerId)
        ? `<p><a class="btn" href="/settings">Return to T Management settings</a></p>`
        : `<p class="muted">You can close this window.</p>`;
    return htmlPage(
      o.title,
      `<p>${esc(o.message)}</p>${back}`,
      o.ok ? 200 : 400,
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
  return { who: g.who, chat: await getChatDeps() } as const;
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

/** POST /api/email/chat — Server-Sent Events: session, status, text, notice, done, error. */
export const handleChat = createServerOnlyFn(async (request: Request) => {
  const g = await chatGuard(request);
  if ("res" in g) return g.res;
  const b = await readBody(request);
  const { runChatTurn } = await import("@/server/assistant/chat");
  const enc = new TextEncoder();
  const ctrl = new AbortController();
  request.signal?.addEventListener("abort", () => ctrl.abort(), { once: true });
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
        try {
          c.close();
        } catch {
          // already closed by a disconnect
        }
      }
    },
    cancel() {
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
