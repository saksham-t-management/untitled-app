/** Stage 4 environment settings: report delivery, cutoffs, upkeep cadences, checks. */
import type { EnvMap } from "@/lib/offices";

type IntSpec = {
  env: string;
  def: number;
  min: number;
  max: number;
  purpose: string;
  feature: string;
};

export const STAGE4_INT_SETTINGS = {
  prepHours: {
    env: "SNAPSHOT_PREP_HOURS",
    def: 3,
    min: 1,
    max: 12,
    purpose: "Daily SnapShot preparation starts this many hours before cutoff",
    feature: "Daily SnapShot",
  },
  prepRetryMin: {
    env: "SNAPSHOT_PREP_RETRY_MINUTES",
    def: 10,
    min: 1,
    max: 120,
    purpose: "Preparation retry interval (minutes)",
    feature: "Daily SnapShot",
  },
  prepMaxWaitMin: {
    env: "SNAPSHOT_PREP_MAX_WAIT_MINUTES",
    def: 180,
    min: 10,
    max: 720,
    purpose: "Maximum preparation wait (minutes)",
    feature: "Daily SnapShot",
  },
  cutoffRetryMin: {
    env: "SNAPSHOT_CUTOFF_RETRY_MINUTES",
    def: 2,
    min: 1,
    max: 30,
    purpose: "At cutoff, retry unavailable offices every N minutes",
    feature: "Daily SnapShot",
  },
  cutoffRetryWindowMin: {
    env: "SNAPSHOT_CUTOFF_RETRY_WINDOW_MINUTES",
    def: 10,
    min: 0,
    max: 120,
    purpose: "…for up to this many minutes after cutoff",
    feature: "Daily SnapShot",
  },
  fallbackReadMin: {
    env: "SNAPSHOT_FALLBACK_READ_MINUTES",
    def: 60,
    min: 5,
    max: 720,
    purpose:
      "If the cutoff refresh fails, prefer a regular financial read from this many minutes before cutoff",
    feature: "Daily SnapShot",
  },
  npCurrentMin: {
    env: "NEW_PATIENTS_CURRENT_MONTH_MINUTES",
    def: 30,
    min: 5,
    max: 1440,
    purpose: "New-patient count refresh for the current month (minutes)",
    feature: "Daily SnapShot",
  },
  npPreviousHours: {
    env: "NEW_PATIENTS_PREVIOUS_MONTH_HOURS",
    def: 6,
    min: 1,
    max: 168,
    purpose: "New-patient count refresh for the previous month (hours)",
    feature: "Daily SnapShot",
  },
  npOlderDays: {
    env: "NEW_PATIENTS_OLDER_MONTH_DAYS",
    def: 7,
    min: 1,
    max: 60,
    purpose: "New-patient count refresh for the ten earlier months (days)",
    feature: "Daily SnapShot",
  },
  priorYearCacheDays: {
    env: "PRIOR_YEAR_CACHE_DAYS",
    def: 7,
    min: 1,
    max: 90,
    purpose: "Prior-year production cache age before refresh (days)",
    feature: "Daily SnapShot",
  },
  priorYearCheckHours: {
    env: "PRIOR_YEAR_CHECK_HOURS",
    def: 6,
    min: 1,
    max: 168,
    purpose: "Prior-year cache upkeep check interval (hours)",
    feature: "Daily SnapShot",
  },
  schedProdMin: {
    env: "SCHEDULED_PRODUCTION_MINUTES",
    def: 15,
    min: 5,
    max: 1440,
    purpose: "Scheduled-production (projected column) refresh (minutes)",
    feature: "Daily SnapShot",
  },
  freezePrepMin: {
    env: "PAYROLL_FREEZE_PREP_MINUTES",
    def: 90,
    min: 10,
    max: 720,
    purpose: "Queue ledger updates this many minutes before a payroll freeze",
    feature: "Payroll",
  },
  freezeMaxWaitMin: {
    env: "PAYROLL_FREEZE_MAX_WAIT_MINUTES",
    def: 180,
    min: 0,
    max: 1440,
    purpose: "Wait up to this long after freeze time for a post-period refresh",
    feature: "Payroll",
  },
  freezeLateDays: {
    env: "PAYROLL_FREEZE_MISSED_DAYS",
    def: 7,
    min: 1,
    max: 60,
    purpose:
      "A freeze missed by more than this many days is not captured automatically",
    feature: "Payroll",
  },
  morningRetrySec: {
    env: "MORNING_SCHEDULE_RETRY_SECONDS",
    def: 60,
    min: 0,
    max: 600,
    purpose: "Morning schedule: retry an unavailable office once after (s)",
    feature: "Playbooks",
  },
  sendMaxAttempts: {
    env: "PLAYBOOK_SEND_MAX_ATTEMPTS",
    def: 3,
    min: 1,
    max: 10,
    purpose: "Delivery attempts per scheduled report period",
    feature: "Playbooks",
  },
  sendRetryMin: {
    env: "PLAYBOOK_SEND_RETRY_MINUTES",
    def: 10,
    min: 1,
    max: 240,
    purpose: "Minutes between delivery attempts",
    feature: "Playbooks",
  },
  copyCheckDays: {
    env: "COPY_CHECK_DAYS",
    def: 31,
    min: 1,
    max: 366,
    purpose:
      "Copy check compares at most this many recent days of each coverage window",
    feature: "Data checks",
  },
} satisfies Record<string, IntSpec>;

export type Stage4Settings = {
  [K in keyof typeof STAGE4_INT_SETTINGS]: number;
} & {
  dataChecks: boolean;
  reportCheckTime: string;
  copyCheckTime: string;
  alertEmails: string[];
  smtp: {
    server: string | null;
    port: number;
    username: string | null;
    passwordSet: boolean;
  };
};

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const isHhmm = (s: unknown): s is string =>
  typeof s === "string" && HHMM.test(s);

const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
export const isEmail = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 254 && EMAIL.test(s);

export function parseEmails(v: string | undefined): {
  emails: string[];
  invalid: string[];
} {
  const parts = (v ?? "")
    .split(/[,;\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  return {
    emails: [...new Set(parts.filter(isEmail))],
    invalid: parts.filter((p) => !isEmail(p)),
  };
}

export function parseStage4Settings(env: EnvMap): {
  settings: Stage4Settings;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const out: Record<string, number> = {};
  for (const [k, spec] of Object.entries(STAGE4_INT_SETTINGS)) {
    const raw = env[spec.env]?.trim();
    const n = Number(raw);
    if (!raw) out[k] = spec.def;
    else if (!/^\d+$/.test(raw) || n < spec.min || n > spec.max) {
      errors.push(
        `${spec.env} must be a whole number between ${spec.min} and ${spec.max}.`,
      );
      out[k] = spec.def;
    } else out[k] = n;
  }
  const time = (name: string, def: string) => {
    const raw = env[name]?.trim();
    if (!raw) return def;
    if (!isHhmm(raw)) {
      errors.push(`${name} must be a 24-hour time HH:MM.`);
      return def;
    }
    return raw;
  };
  const dc = env.DATA_CHECKS?.trim();
  const alerts = parseEmails(env.DATA_ALERT_EMAILS);
  if (alerts.invalid.length)
    errors.push(
      `DATA_ALERT_EMAILS contains invalid addresses (${alerts.invalid.length}).`,
    );
  const portRaw = env.SMTP_PORT?.trim();
  const port = portRaw ? Number(portRaw) : 587;
  if (portRaw && (!/^\d+$/.test(portRaw) || port < 1 || port > 65535))
    errors.push("SMTP_PORT must be a port number.");
  const server = env.SMTP_SERVER?.trim() || null;
  const username = env.SMTP_USERNAME?.trim() || null;
  const passwordSet = !!env.SMTP_PASSWORD?.trim();
  if (server && (!username || !passwordSet))
    warnings.push(
      "SMTP_SERVER is set but SMTP_USERNAME / SMTP_PASSWORD are missing: report emails cannot be sent.",
    );
  return {
    settings: {
      ...(out as { [K in keyof typeof STAGE4_INT_SETTINGS]: number }),
      dataChecks: !dc || /^(1|true|yes|on)$/i.test(dc),
      reportCheckTime: time("REPORT_CHECK_TIME", "23:45"),
      copyCheckTime: time("COPY_CHECK_TIME", "03:30"),
      alertEmails: alerts.emails,
      smtp: {
        server,
        port: Number.isFinite(port) ? port : 587,
        username,
        passwordSet,
      },
    },
    errors,
    warnings,
  };
}
