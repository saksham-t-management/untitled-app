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
      console.error("[audit] write failed", (e as Error).message);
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
    }
  | { ok: false; status: 401 | 403 | 503; error: string };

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
    return {
      ok: true,
      email: access.user.email,
      name: access.user.name,
      openAccess: false,
      canEditApp: access.user.canEditApp,
    };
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
    console.error("[db] status query failed:", (e as Error).message);
    dbError =
      "The database is unavailable; stored snapshots cannot be read right now.";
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
