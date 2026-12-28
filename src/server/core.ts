import { createServerOnlyFn } from "@tanstack/react-start";
import { clientIp, emailAllowed, sanitize, validateConfig } from "@/lib/config";
import { parseOffices, publicOffice } from "@/lib/offices";

export const getConfig = createServerOnlyFn(() => {
  const report = validateConfig(process.env);
  const offices = parseOffices(process.env);
  return { report, offices };
});

let loggedStartup = false;
/** Log production validation once per process (never logs secret values). */
export const logStartupValidation = createServerOnlyFn(() => {
  if (loggedStartup) return;
  loggedStartup = true;
  const { report } = getConfig();
  for (const e of report.errors) console.error(`[config] ${e}`);
  for (const w of report.warnings) console.warn(`[config] ${w}`);
});

export const audit = createServerOnlyFn(
  async (
    event: string,
    p: {
      email?: string | null;
      headers?: Headers;
      detail?: Record<string, unknown>;
    },
  ) => {
    try {
      const { getDb } = await import("@/lib/db");
      const { auditLog } = await import("@/server/db/schema");
      const db = await getDb();
      const detail: Record<string, string> = {};
      for (const [k, v] of Object.entries(p.detail ?? {}))
        detail[sanitize(k, 40)] = sanitize(v);
      await db.insert(auditLog).values({
        event: sanitize(event, 60),
        userEmail: p.email ? sanitize(p.email, 254) : null,
        ip: p.headers ? await requestClientIp(p.headers) : null,
        detail,
      });
    } catch (e) {
      const { logMessage } = await import("@/server/db/problem");
      console.error("[audit] write failed", logMessage(e));
    }
  },
);

/** Trusted client IP for the current request (shared by every log and rate limit). */
export const requestClientIp = createServerOnlyFn(
  async (headers: Headers): Promise<string | null> => {
    let peer: string | null = null;
    try {
      const { getRequestIP } = await import("@tanstack/react-start/server");
      peer = getRequestIP() ?? null;
    } catch {
      peer = null; // outside a request context
    }
    return clientIp(headers, peer);
  },
);

export type Viewer =
  | {
      ok: true;
      email: string | null;
      name: string | null;
      openAccess: boolean;
      canEditApp: boolean;
      /** Verified AIS principal id (null only in development open access). */
      principalId: string | null;
      isAccountAdmin: boolean;
    }
  | {
      ok: false;
      status: 401 | 403 | 503;
      error: string;
      /** Application-access state when the platform session itself is valid. */
      code?: "access_pending" | "access_declined" | "access_disabled";
      email?: string | null;
      requestedAt?: string | null;
    };

/** Resolve the caller from the platform session + ALLOWED_EMAIL_DOMAINS. */
export const resolveViewer = createServerOnlyFn(
  async (headers: Headers): Promise<Viewer> => {
    logStartupValidation();
    const { report } = getConfig();
    if (report.production && report.errors.length)
      return {
        ok: false,
        status: 503,
        error: "Server configuration is invalid.",
      };
    const { getCookie } = await import("@tanstack/react-start/server");
    const { APP_AUTH_COOKIE_NAME } = await import("@/server/authCookie");
    const { assertAppAccess } = await import("@/server/appAccess");
    const access = await assertAppAccess(getCookie(APP_AUTH_COOKIE_NAME));
    if (
      !access.authEnabled &&
      (report.production || process.env.NODE_ENV === "production")
    )
      return {
        ok: false,
        status: 503,
        error: "Production requires sign-in; open access is refused.",
      };
    if (!access.authEnabled) {
      return {
        ok: true,
        email: null,
        name: "Open access (development)",
        openAccess: true,
        canEditApp: false,
        principalId: null,
        isAccountAdmin: false,
      };
    }
    if (!access.allowed || !access.user)
      return { ok: false, status: 401, error: "Sign in required." };
    if (!emailAllowed(access.user.email, report.allowedDomains)) {
      await audit("access_denied_domain", {
        email: access.user.email,
        headers,
      });
      return {
        ok: false,
        status: 403,
        error: "Your email domain is not permitted.",
      };
    }
    // Update 4: application approval. Read on every request (no cache) so
    // disabling refuses the next request even with a live AIS session.
    const gate = await applicationAccess(
      { id: access.user.id, email: access.user.email, name: access.user.name },
      headers,
    );
    if (!gate.ok) return gate.viewer;
    return {
      ok: true,
      email: access.user.email,
      name: access.user.name,
      openAccess: false,
      canEditApp: access.user.canEditApp,
      principalId: access.user.id,
      isAccountAdmin: gate.isAccountAdmin,
    };
  },
);

/** Find/create the caller's access record and refuse anything but active. */
export const applicationAccess = createServerOnlyFn(
  async (
    p: { id: string; email: string; name: string | null },
    headers: Headers,
  ): Promise<
    | { ok: true; isAccountAdmin: boolean }
    | { ok: false; viewer: Extract<Viewer, { ok: false }> }
  > => {
    const { ACCESS_MESSAGES, isAccountAdmin } = await import(
      "@/lib/accessSettings"
    );
    let rec: Awaited<
      ReturnType<typeof import("@/server/access/accounts").ensureAccess>
    >;
    let admin = false;
    try {
      const { getAccessDeps } = await import("@/server/access/runtime");
      const { ensureAccess } = await import("@/server/access/accounts");
      const d = await getAccessDeps();
      rec = await ensureAccess(d, p, await requestClientIp(headers));
      admin = isAccountAdmin(d.settings, rec.email);
    } catch (e) {
      console.error("[access] check failed:", (e as Error).name);
      return {
        ok: false,
        viewer: {
          ok: false,
          status: 503,
          error: "Access could not be verified right now.",
        },
      };
    }
    if (rec.status === "active") return { ok: true, isAccountAdmin: admin };
    if (rec.status === "disabled")
      await audit("access_denied_disabled", { email: rec.email, headers });
    return {
      ok: false,
      viewer: {
        ok: false,
        status: 403,
        error: ACCESS_MESSAGES[rec.status],
        code: `access_${rec.status}`,
        email: rec.email,
        requestedAt: rec.requestedAt,
      },
    };
  },
);

/** Live recheck used during long-running work (chat, tool dispatch). */
export const stillActive = createServerOnlyFn(
  async (principalId: string | null): Promise<boolean> => {
    if (principalId === null) {
      const { report } = getConfig();
      return report.openAccess && !report.production;
    }
    try {
      const { getAccessDeps } = await import("@/server/access/runtime");
      const { accessStatusOf } = await import("@/server/access/accounts");
      return (
        (await accessStatusOf(await getAccessDeps(), principalId)) === "active"
      );
    } catch {
      return false;
    }
  },
);

/** For createServerFn handlers: same viewer/domain/config checks as the HTTP API. */
export const requireViewer = createServerOnlyFn(async () => {
  const { getRequestHeaders } = await import("@tanstack/react-start/server");
  const headers = new Headers(getRequestHeaders() as unknown as HeadersInit);
  const v = await resolveViewer(headers);
  if (!v.ok) throw new Error(v.error);
  return { viewer: v, headers };
});

export const locationsPayload = createServerOnlyFn(async () => {
  const { report, offices } = getConfig();
  const { collectStatuses } = await import("@/server/sync/status");
  let statuses: Awaited<ReturnType<typeof collectStatuses>> | null = null;
  let dbError: string | null = null;
  try {
    statuses = await collectStatuses();
  } catch (e) {
    const { databaseProblem, logMessage } = await import("@/server/db/problem");
    console.error("[db] status query failed:", logMessage(e));
    const ref = databaseProblem(e)?.ref;
    dbError = `The database is unavailable; stored snapshots cannot be read right now.${ref ? ` Reference ${ref}.` : ""}`;
  }
  return {
    offices: offices.offices.map((o) => ({
      ...publicOffice(o),
      sync: statuses?.find((s) => s.slug === o.slug) ?? null,
    })),
    dbError,
    configErrors: offices.errors,
    legacy: offices.legacy,
    featureExtendedTabs: report.featureExtendedTabs,
    timezone: report.timezone,
  };
});
