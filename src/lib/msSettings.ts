/** Stage 5B: Microsoft 365 configuration (server-only values; status is redacted). */
import type { EnvMap } from "@/lib/offices";

export const MS_DEFAULT_LOGIN = "https://login.microsoftonline.com";
export const MS_DEFAULT_GRAPH = "https://graph.microsoft.com/v1.0";
export const MS_DELEGATED_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "User.Read",
  "Mail.Read",
] as const;
export const MS_APP_PERMISSIONS = ["User.ReadBasic.All", "Mail.Read"] as const;

export type MsSettings = {
  configured: boolean;
  /** Plain-language reason when not configured. */
  reason: string | null;
  publicUrl: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  tenantId: string | null;
  linkAuthority: "organizations" | "common";
  emailAdmins: string[];
  pollSec: number;
  backfillDays: number;
  directoryRefreshHours: number;
  loginUrl: string;
  graphUrl: string;
  overridden: boolean;
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MS_INT_SETTINGS = {
  pollSec: {
    env: "MAIL_POLL_SECONDS",
    def: 60,
    min: 15,
    max: 3600,
    purpose: "Mailbox poll interval in seconds (used by inbox synchronization)",
  },
  backfillDays: {
    env: "MAIL_BACKFILL_DAYS",
    def: 30,
    min: 1,
    max: 365,
    purpose: "Days of mail read on first synchronization",
  },
  directoryRefreshHours: {
    env: "DIRECTORY_REFRESH_HOURS",
    def: 6,
    min: 1,
    max: 168,
    purpose: "Organization directory refresh interval (hours)",
  },
} as const;

const trimUrl = (s: string) => s.trim().replace(/\/+$/, "");
const isHttpUrl = (s: string) => {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

export function parseMsSettings(env: EnvMap): {
  settings: MsSettings;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const production = env.NODE_ENV === "production";
  const publicUrl = trimUrl(env.PUBLIC_URL ?? "");
  const clientId = (env.MS_CLIENT_ID ?? "").trim();
  const clientSecret = (env.MS_CLIENT_SECRET ?? "").trim();
  const tenantRaw = (env.MS_TENANT_ID ?? "").trim();
  let tenantId: string | null = null;
  if (tenantRaw) {
    if (GUID.test(tenantRaw)) tenantId = tenantRaw.toLowerCase();
    else errors.push("MS_TENANT_ID must be a directory (tenant) GUID.");
  }
  const authRaw = (env.MS_LINK_AUTHORITY ?? "").trim().toLowerCase();
  let linkAuthority: MsSettings["linkAuthority"] = "organizations";
  if (authRaw === "common") linkAuthority = "common";
  else if (authRaw && authRaw !== "organizations")
    errors.push('MS_LINK_AUTHORITY must be "organizations" or "common".');
  const emailAdmins = [
    ...new Set(
      (env.EMAIL_ADMINS ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const ints = {} as Record<keyof typeof MS_INT_SETTINGS, number>;
  for (const [k, spec] of Object.entries(MS_INT_SETTINGS) as Array<
    [
      keyof typeof MS_INT_SETTINGS,
      (typeof MS_INT_SETTINGS)[keyof typeof MS_INT_SETTINGS],
    ]
  >) {
    const raw = (env[spec.env] ?? "").trim();
    if (!raw) {
      ints[k] = spec.def;
      continue;
    }
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < spec.min || n > spec.max) {
      errors.push(
        `${spec.env} must be a whole number ${spec.min}–${spec.max}.`,
      );
      ints[k] = spec.def;
    } else ints[k] = n;
  }
  // Login/Graph URLs: controlled test overrides only, never in production.
  let loginUrl = MS_DEFAULT_LOGIN;
  let graphUrl = MS_DEFAULT_GRAPH;
  let overridden = false;
  for (const [name, set] of [
    ["MS_LOGIN_URL", (v: string) => (loginUrl = v)],
    ["MS_GRAPH_URL", (v: string) => (graphUrl = v)],
  ] as const) {
    const v = trimUrl(env[name] ?? "");
    if (!v) continue;
    if (production) {
      warnings.push(`${name} is a test override and is ignored in production.`);
      continue;
    }
    if (!isHttpUrl(v)) {
      errors.push(`${name} must be an absolute http(s) URL.`);
      continue;
    }
    set(v);
    overridden = true;
  }
  if (production && publicUrl && !publicUrl.startsWith("https://"))
    errors.push(
      "PUBLIC_URL must use https in production (Microsoft redirect).",
    );
  const missing = [
    !publicUrl && "PUBLIC_URL",
    !clientId && "MS_CLIENT_ID",
    !clientSecret && "MS_CLIENT_SECRET",
  ].filter(Boolean) as string[];
  const configured = missing.length === 0 && isHttpUrl(publicUrl);
  const reason = configured
    ? null
    : missing.length
      ? `Not configured: set ${missing.join(", ")}.`
      : "Not configured: PUBLIC_URL is not a valid URL.";
  if ((clientId || clientSecret) && !configured && reason)
    warnings.push(`Microsoft 365: ${reason}`);
  return {
    settings: {
      configured,
      reason,
      publicUrl,
      redirectUri: `${publicUrl}/microsoft/approved`,
      clientId,
      clientSecret,
      tenantId,
      linkAuthority,
      emailAdmins,
      pollSec: ints.pollSec,
      backfillDays: ints.backfillDays,
      directoryRefreshHours: ints.directoryRefreshHours,
      loginUrl,
      graphUrl,
      overridden,
    },
    errors,
    warnings,
  };
}

/** Is this platform identifier an email administrator? */
export function isEmailAdmin(s: MsSettings, who: string | null): boolean {
  return !!who && s.emailAdmins.includes(who.trim().toLowerCase());
}
