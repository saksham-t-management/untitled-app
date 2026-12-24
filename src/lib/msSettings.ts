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
/** Settings kept only so old deployments get an explanation (Update 1). */
export const MS_DEPRECATED_SETTINGS = {
  MS_TENANT_ID:
    "Deprecated (obsolete for the removed organization feature): no longer activates an organization connection or application authorization. If set, it only restricts personal sign-in to that tenant.",
  DIRECTORY_REFRESH_HOURS:
    "Obsolete: organization directory refresh was removed; this value is ignored and schedules nothing.",
} as const;

export type MsSettings = {
  configured: boolean;
  /** Plain-language reason when not configured. */
  reason: string | null;
  publicUrl: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  tenantId: string | null;
  /** Customer tenant for the mailbox admin-approval link (Update 2); null = links disabled. */
  customerTenantId: string | null;
  /** Plain-language reason approval links are disabled, or null. */
  approvalLinkReason: string | null;
  /** Raw storage-key material (server-only; never returned by any API). */
  tokenKey: string;
  tokenKeysPrevious: string[];
  /** Former MS_CLIENT_SECRET values that may still open legacy (v1) ciphertext. */
  legacyClientSecrets: string[];
  linkAuthority: "organizations" | "common";
  emailAdmins: string[];
  pollSec: number;
  backfillDays: number;
  /** Deprecated/obsolete variables that are set in this environment. */
  deprecated: Array<keyof typeof MS_DEPRECATED_SETTINGS>;
  loginUrl: string;
  graphUrl: string;
  overridden: boolean;
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tenant GUID normalized to lowercase without braces/whitespace, or null. */
export function normalizeTenantId(
  raw: string | null | undefined,
): string | null {
  const v = (raw ?? "")
    .trim()
    .replace(/^\{(.*)\}$/, "$1")
    .toLowerCase();
  return GUID.test(v) ? v : null;
}

/** 32-byte key as base64/base64url (43–44 chars) or 64 hex chars. Format check only. */
export const STORAGE_KEY_FORMAT = /^(?:[0-9a-fA-F]{64}|[A-Za-z0-9+/_-]{43}=?)$/;
const listOf = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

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
  const customerRaw = (env.MS_CUSTOMER_TENANT_ID ?? "").trim();
  const customerTenantId = normalizeTenantId(customerRaw);
  const approvalLinkReason = customerTenantId
    ? null
    : customerRaw
      ? "Mailbox approval links are disabled: MS_CUSTOMER_TENANT_ID is not a valid tenant (directory) GUID."
      : "Mailbox approval links are disabled: set MS_CUSTOMER_TENANT_ID to your organization's Microsoft tenant ID.";
  if (customerRaw && !customerTenantId)
    warnings.push(
      "MS_CUSTOMER_TENANT_ID must be a tenant GUID; approval links are disabled.",
    );
  const tokenKey = (env.MS_TOKEN_ENCRYPTION_KEY ?? "").trim();
  const tokenKeyValid = STORAGE_KEY_FORMAT.test(tokenKey);
  if (tokenKey && !tokenKeyValid)
    errors.push(
      "MS_TOKEN_ENCRYPTION_KEY must be 32 random bytes as base64 (e.g. `openssl rand -base64 32`) or 64 hex characters.",
    );
  const tokenKeysPrevious = listOf(env.MS_TOKEN_ENCRYPTION_KEYS_PREVIOUS);
  if (tokenKeysPrevious.some((k) => !STORAGE_KEY_FORMAT.test(k)))
    errors.push(
      "MS_TOKEN_ENCRYPTION_KEYS_PREVIOUS must list keys in the same format as MS_TOKEN_ENCRYPTION_KEY.",
    );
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
    !tokenKey && "MS_TOKEN_ENCRYPTION_KEY",
  ].filter(Boolean) as string[];
  const configured =
    missing.length === 0 && isHttpUrl(publicUrl) && tokenKeyValid;
  const reason = configured
    ? null
    : missing.length
      ? `Not configured: set ${missing.join(", ")}.`
      : !tokenKeyValid
        ? "Not configured: MS_TOKEN_ENCRYPTION_KEY is not a valid 32-byte key."
        : "Not configured: PUBLIC_URL is not a valid URL.";
  const deprecated = (
    Object.keys(MS_DEPRECATED_SETTINGS) as Array<
      keyof typeof MS_DEPRECATED_SETTINGS
    >
  ).filter((k) => (env[k] ?? "").trim() !== "");
  for (const k of deprecated)
    warnings.push(`${k}: ${MS_DEPRECATED_SETTINGS[k]}`);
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
      customerTenantId,
      approvalLinkReason,
      tokenKey: tokenKeyValid ? tokenKey : "",
      tokenKeysPrevious: tokenKeysPrevious.filter((k) =>
        STORAGE_KEY_FORMAT.test(k),
      ),
      // The current client secret may still open v1 rows written before Update 2.
      legacyClientSecrets: [
        ...new Set(
          [clientSecret, ...listOf(env.MS_TOKEN_LEGACY_CLIENT_SECRETS)].filter(
            Boolean,
          ),
        ),
      ],
      linkAuthority,
      emailAdmins,
      pollSec: ints.pollSec,
      backfillDays: ints.backfillDays,
      deprecated,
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
