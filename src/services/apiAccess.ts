/**
 * Update 4 HTTP API: Settings → Accounts. Platform viewer guard (which also
 * requires the caller's own application access to be active), platform write
 * access for decisions, then account-administrator rights in the service.
 */
import { createServerOnlyFn } from "@tanstack/react-start";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const guard = createServerOnlyFn(async (request: Request, write: boolean) => {
  const { resolveViewer, requestClientIp } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok)
    return { res: json(v.status, { error: v.error, code: v.code }) } as const;
  try {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess(write ? "write" : "read");
  } catch (e) {
    return {
      res: json(403, { error: (e as Error).message || "Access denied." }),
    } as const;
  }
  if (!v.principalId || !v.email)
    return {
      res: json(403, {
        error: "Account management requires platform sign-in.",
      }),
    } as const;
  const { getAccessDeps } = await import("@/server/access/runtime");
  const d = await getAccessDeps();
  const { assertAccountAdmin, AccessError } = await import(
    "@/server/access/accounts"
  );
  const actor = {
    principalId: v.principalId,
    email: v.email.trim().toLowerCase(),
    ip: await requestClientIp(request.headers),
  };
  try {
    await assertAccountAdmin(d, actor);
  } catch (e) {
    if (e instanceof AccessError)
      return { res: json(403, { error: e.message }) } as const;
    throw e;
  }
  return { d, actor, headers: request.headers } as const;
});

/** GET /api/accounts — records (pending first), decision history, admin health. */
export const handleAccountsList = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, false);
    if ("res" in g) return g.res;
    const { listAccess, accessHistory, usableAdminCount } = await import(
      "@/server/access/accounts"
    );
    const [accounts, history, usableAdmins] = await Promise.all([
      listAccess(g.d),
      accessHistory(g.d, { limit: 200 }),
      usableAdminCount(g.d),
    ]);
    return json(200, {
      accounts: accounts.map((a) => ({
        ...a,
        isAccountAdmin: g.d.settings.accountAdmins.includes(a.email),
        isSelf: a.principalId === g.actor.principalId,
      })),
      history,
      admins: {
        source: g.d.settings.adminsSource,
        configured: g.d.settings.accountAdmins.length,
        usable: usableAdmins,
      },
      mail: g.d.mailer.configured
        ? { configured: true }
        : { configured: false, reason: g.d.mailer.reason ?? null },
    });
  },
);

/** POST /api/accounts — { id, decision: approve|decline|disable|enable } */
export const handleAccountsDecide = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, true);
    if ("res" in g) return g.res;
    let b: Record<string, unknown> = {};
    try {
      b = (await request.json()) as Record<string, unknown>;
    } catch {
      b = {};
    }
    const decision = String(b.decision ?? "");
    if (!["approve", "decline", "disable", "enable"].includes(decision))
      return json(400, { error: "Unknown decision." });
    const { decideAccess, AccessError } = await import(
      "@/server/access/accounts"
    );
    const { audit } = await import("@/server/core");
    try {
      const rec = await decideAccess(
        g.d,
        g.actor,
        Number(b.id),
        decision as "approve" | "decline" | "disable" | "enable",
      );
      await audit(`access_${decision}`, {
        email: g.actor.email,
        headers: g.headers,
        detail: { account: rec.email, status: rec.status },
      });
      return json(200, { account: rec });
    } catch (e) {
      if (e instanceof AccessError)
        return json(
          e.code === "forbidden"
            ? 403
            : e.code === "not_found"
              ? 404
              : e.code === "conflict"
                ? 409
                : 400,
          { error: e.message, code: e.code },
        );
      console.error("[access] decision failed:", (e as Error).name);
      return json(500, { error: "The decision could not be saved." });
    }
  },
);
