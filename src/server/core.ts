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
        ip: p.headers ? clientIp(p.headers) : null,
        detail,
      });
    } catch (e) {
      console.error("[audit] write failed", (e as Error).message);
    }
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

export const locationsPayload = createServerOnlyFn(async () => {
  const { report, offices } = getConfig();
  let live: Awaited<
    ReturnType<typeof import("@/server/dental/store").liveSummaries>
  > = [];
  try {
    const { liveSummaries } = await import("@/server/dental/store");
    live = await liveSummaries();
  } catch {
    live = [];
  }
  return {
    offices: offices.offices.map((o) => ({
      ...publicOffice(o),
      snapshot: live.find((l) => l.office === o.slug) ?? null,
    })),
    configErrors: offices.errors,
    legacy: offices.legacy,
    featureExtendedTabs: report.featureExtendedTabs,
    timezone: report.timezone,
  };
});
