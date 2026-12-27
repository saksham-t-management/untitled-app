import { parseAccessSettings } from "@/lib/accessSettings";
import { parseAssistantSettings } from "@/lib/assistantSettings";
import { parseIpSettings, resolveClientIp } from "@/lib/clientIp";
import { parseMsSettings } from "@/lib/msSettings";
import { parseStage4Settings } from "@/lib/stage4Settings";
import { type EnvMap, parseOffices } from "@/lib/offices";
import { parseSyncSettings } from "@/lib/syncSettings";

/** Open Dental's published public demo keys — never allowed in production. */
export const PUBLIC_DEMO_KEYS = new Set([
  "NFF6i0KrXrxDkZHt",
  "VzkmZEaUWOjnQX2z",
]);

const PLACEHOLDER =
  /^(changeme|change[-_ ]?me|todo|tbd|xxx+|placeholder|example|dummy|test|secret|none|null|your[-_ ].*|<.*>|\{\{.*\}\}|\$\{.*\}|\*+|replace.*|__.*__|.*replace[-_ ]?with.*|.*placeholder.*)$/i;

export const isPlaceholder = (v: string | undefined) =>
  !!v && PLACEHOLDER.test(v.trim());

export const flag = (v: string | undefined, dflt = false) =>
  v == null || v.trim() === "" ? dflt : /^(1|true|yes|on)$/i.test(v.trim());

export type ConfigReport = {
  production: boolean;
  errors: string[];
  warnings: string[];
  openAccess: boolean;
  featureExtendedTabs: boolean;
  timezone: string;
  allowedDomains: string[];
};

export function parseDomains(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function validateConfig(env: EnvMap): ConfigReport {
  const production = env.NODE_ENV === "production";
  const errors: string[] = [];
  const warnings: string[] = [];
  const offices = parseOffices(env);
  errors.push(...offices.errors);

  const authEnabled = flag(env.AIS_AUTH_ENABLED, true);
  const timezone = (env.PLAYBOOK_TZ ?? "").trim() || "America/New_York";
  if (!validTimezone(timezone))
    errors.push(`PLAYBOOK_TZ "${timezone}" is not a valid timezone.`);

  if (env.PORT && !/^\d+$/.test(env.PORT))
    errors.push("PORT must be a number.");
  if (
    env.LOG_LEVEL &&
    !/^(fatal|error|warn|info|debug|trace)$/.test(env.LOG_LEVEL)
  )
    errors.push("LOG_LEVEL must be one of fatal,error,warn,info,debug,trace.");
  if (env.PUBLIC_URL && !/^https?:\/\/[^\s]+$/.test(env.PUBLIC_URL))
    errors.push("PUBLIC_URL must be an absolute http(s) URL.");
  if (flag(env.USE_FIXTURE) && production)
    errors.push("USE_FIXTURE cannot be enabled in production.");

  for (const o of offices.offices) {
    if (!o.credentials) continue;
    for (const [label, v] of [
      ["developer", o.credentials.developerKey],
      ["customer", o.credentials.customerKey],
    ] as const) {
      if (isPlaceholder(v))
        errors.push(`${o.slug}: ${label} key is a placeholder value.`);
      if (production && PUBLIC_DEMO_KEYS.has(v))
        errors.push(
          `${o.slug}: ${label} key is the public Open Dental demo key.`,
        );
    }
  }

  const sync = parseSyncSettings(env);
  errors.push(...sync.errors);
  errors.push(...parseIpSettings(env).errors);
  if (isPlaceholder(env.SYNC_CRON_SECRET))
    errors.push("SYNC_CRON_SECRET is a placeholder value.");
  if (env.SYNC_CRON_SECRET && env.SYNC_CRON_SECRET.trim().length < 24)
    errors.push("SYNC_CRON_SECRET must be at least 24 characters.");

  errors.push(...parseAssistantSettings(env).errors);
  if (isPlaceholder(env.AIS_ANTHROPIC_API_KEY))
    errors.push("AIS_ANTHROPIC_API_KEY is a placeholder value.");
  const ms = parseMsSettings(env);
  errors.push(...ms.errors);
  warnings.push(...ms.warnings);
  if (isPlaceholder(env.MS_CLIENT_SECRET))
    errors.push("MS_CLIENT_SECRET is a placeholder value.");

  const acc = parseAccessSettings(env);
  errors.push(...acc.errors);
  warnings.push(...acc.warnings);

  const s4 = parseStage4Settings(env);
  errors.push(...s4.errors);
  warnings.push(...s4.warnings);
  if (isPlaceholder(env.SMTP_PASSWORD))
    errors.push("SMTP_PASSWORD is a placeholder value.");
  if (!s4.settings.smtp.server)
    warnings.push("SMTP_SERVER is not set: scheduled report emails are held.");

  if (production && !authEnabled)
    errors.push(
      "Production requires sign-in: AIS_AUTH_ENABLED must not be false.",
    );
  if (offices.offices.length === 0)
    warnings.push(
      "No offices configured (set OD_LOCATIONS and per-office keys).",
    );
  for (const o of offices.offices)
    if (o.status === "pending")
      warnings.push(`${o.slug}: awaiting Open Dental keys.`);

  return {
    production,
    errors,
    warnings,
    openAccess: !authEnabled,
    featureExtendedTabs: flag(env.FEATURE_EXTENDED_TABS),
    timezone,
    allowedDomains: parseDomains(env.ALLOWED_EMAIL_DOMAINS),
  };
}

export function emailAllowed(email: string, domains: string[]): boolean {
  if (domains.length === 0) return true;
  const d = email.toLowerCase().split("@")[1] ?? "";
  return domains.includes(d);
}

/** Strip control chars and cap length for audit fields. */
export function sanitize(v: unknown, max = 200): string {
  return (
    String(v ?? "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .slice(0, max)
  );
}

/**
 * Client IP through the shared resolver (`@/lib/clientIp`). Forwarding headers
 * are honoured only when CLIENT_IP_SOURCE declares a trusted proxy boundary;
 * otherwise the direct peer (or null when unknown).
 */
export function clientIp(
  headers: Headers,
  peer: string | null = null,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return resolveClientIp(headers, peer, parseIpSettings(env).settings);
}
