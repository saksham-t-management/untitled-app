import type { EnvMap } from "@/lib/offices";

type IntSpec = {
  env: string;
  def: number;
  min: number;
  max: number;
  /** Fractions make no sense for this setting. */
  whole?: boolean;
};

export const SYNC_INT_SETTINGS = {
  odTimeoutMs: { env: "OD_TIMEOUT_MS", def: 30000, min: 1000, max: 300000 },
  odRetries: { env: "OD_RETRIES", def: 3, min: 0, max: 10 },
  odPageLimit: {
    env: "OD_PAGE_LIMIT",
    def: 1000,
    min: 100,
    max: 1000,
    whole: true,
  },
  odConcurrency: { env: "OD_CONCURRENCY", def: 4, min: 1, max: 4 },
  odIntervalSec: {
    env: "OD_REQUEST_INTERVAL_SECONDS",
    def: 1,
    min: 0,
    max: 120,
  },
  officeConcurrency: {
    env: "SYNC_OFFICE_CONCURRENCY",
    def: 4,
    min: 1,
    max: 16,
    whole: true,
  },
  /** Places for quick updates, on top of the ones full pulls use. */
  updateConcurrency: {
    env: "SYNC_UPDATE_CONCURRENCY",
    def: 4,
    min: 1,
    max: 16,
    whole: true,
  },
  bootDelaySec: { env: "SYNC_BOOT_DELAY_SECONDS", def: 20, min: 0, max: 3600 },
  tickSec: { env: "SYNC_TICK_SECONDS", def: 60, min: 10, max: 3600 },
  resumeHours: { env: "SYNC_RESUME_HOURS", def: 48, min: 1, max: 720 },
  overlapMin: { env: "SYNC_OVERLAP_MINUTES", def: 60, min: 0, max: 1440 },
  patientCap: { env: "SYNC_PATIENT_CAP", def: 100000, min: 1, max: 1000000 },
  paymentWindowDays: {
    env: "SYNC_PAYMENT_WINDOW_DAYS",
    def: 60,
    min: 1,
    max: 3650,
  },
  paymentCap: { env: "SYNC_PAYMENT_CAP", def: 6000, min: 1, max: 1000000 },
  rosterLookbackDays: {
    env: "SYNC_ROSTER_LOOKBACK_DAYS",
    def: 180,
    min: 1,
    max: 3650,
  },
  rosterCap: { env: "SYNC_ROSTER_CAP", def: 20000, min: 1, max: 1000000 },
  recoveryCap: {
    env: "SYNC_RECOVERY_CAP",
    def: 100000,
    min: 1,
    max: 1000000,
  },
  filterRetryHours: {
    env: "SYNC_FILTER_RETRY_HOURS",
    def: 24,
    min: 1,
    max: 720,
  },
  resourceCap: { env: "SYNC_RESOURCE_CAP", def: 3000, min: 1, max: 1000000 },
  samplePatients: { env: "SYNC_SAMPLE_PATIENTS", def: 50, min: 0, max: 10000 },
  retryDelaySec: {
    env: "SYNC_RETRY_DELAY_SECONDS",
    def: 120,
    min: 0,
    max: 3600,
  },
  fallbackPageSize: {
    env: "SYNC_FALLBACK_PAGE_SIZE",
    def: 1,
    min: 1,
    max: 100,
  },
  repairMax: { env: "SYNC_REPAIR_MAX", def: 500, min: 0, max: 100000 },
  dropMin: { env: "SYNC_DROP_MIN", def: 10, min: 0, max: 1000000 },
  dropPct: { env: "SYNC_DROP_PCT", def: 2, min: 0, max: 100 },
  leaseSec: { env: "SYNC_LEASE_SECONDS", def: 300, min: 30, max: 7200 },
  jobMaxAttempts: { env: "SYNC_JOB_MAX_ATTEMPTS", def: 3, min: 1, max: 20 },
  staleMin: { env: "SYNC_STALE_MINUTES", def: 1800, min: 10, max: 100000 },
  keepGenerations: { env: "SYNC_KEEP_GENERATIONS", def: 2, min: 1, max: 50 },
} satisfies Record<string, IntSpec>;

export type SyncSettings = { [K in keyof typeof SYNC_INT_SETTINGS]: number } & {
  baseUrl: string;
  readOnly: boolean;
  adjIncludeInactive: boolean;
  enabled: boolean;
  /** Practice time (HH:MM) of the daily update; on Saturdays it is a full pull. */
  dailyTime: string;
  /** Permissions beyond ApiReadAll; on by default because every office key was verified to have them. */
  extraPermissions: boolean;
};

/** Documented Open Dental throttle for the remote API (seconds between requests). */
export const REMOTE_INTERVAL_SEC = { readAllOnly: 5, extraPermissions: 1 };

export const DEFAULT_DAILY_TIME = "02:00";

export const DEFAULT_OD_BASE_URL = "https://api.opendental.com/api/v1";

const bool = (v: string | undefined, d: boolean) =>
  v == null || v.trim() === "" ? d : /^(1|true|yes|on)$/i.test(v.trim());

export function parseSyncSettings(env: EnvMap): {
  settings: SyncSettings;
  errors: string[];
} {
  const errors: string[] = [];
  const out: Record<string, number> = {};
  for (const [k, spec] of Object.entries(SYNC_INT_SETTINGS) as Array<
    [string, IntSpec]
  >) {
    const raw = env[spec.env]?.trim();
    if (!raw) {
      out[k] = spec.def;
      continue;
    }
    const n = Number(raw);
    if (
      !/^\d+(\.\d+)?$/.test(raw) ||
      n < spec.min ||
      n > spec.max ||
      (spec.whole && !Number.isInteger(n))
    ) {
      errors.push(
        `${spec.env} must be a ${spec.whole ? "whole " : ""}number between ${spec.min} and ${spec.max}.`,
      );
      out[k] = spec.def;
    } else out[k] = n;
  }
  const baseUrl = (env.OD_BASE_URL?.trim() || DEFAULT_OD_BASE_URL).replace(
    /\/+$/,
    "",
  );
  if (
    !/^https:\/\/[^\s]+$/.test(baseUrl) &&
    !/^http:\/\/(localhost|127\.0\.0\.1)/.test(baseUrl)
  )
    errors.push("OD_BASE_URL must be an https URL.");
  const extraPermissions = bool(env.OD_EXTRA_PERMISSIONS_CONFIRMED, true);
  // The Local API on this machine is not throttled; every other host is treated as remote.
  if (/^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(baseUrl)) {
    if (!env.OD_REQUEST_INTERVAL_SECONDS?.trim()) out.odIntervalSec = 0;
  } else {
    const floor = extraPermissions
      ? REMOTE_INTERVAL_SEC.extraPermissions
      : REMOTE_INTERVAL_SEC.readAllOnly;
    if (!env.OD_REQUEST_INTERVAL_SECONDS?.trim()) out.odIntervalSec = floor;
    if (out.odIntervalSec < floor) {
      errors.push(
        extraPermissions
          ? `OD_REQUEST_INTERVAL_SECONDS cannot be below ${floor} for the remote Open Dental API.`
          : `OD_REQUEST_INTERVAL_SECONDS below ${floor} needs OD_EXTRA_PERMISSIONS_CONFIRMED to be true (Open Dental permissions beyond ApiReadAll).`,
      );
      out.odIntervalSec = floor;
    }
  }
  let dailyTime = env.SYNC_DAILY_TIME?.trim() || DEFAULT_DAILY_TIME;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) {
    errors.push("SYNC_DAILY_TIME must be a time between 00:00 and 23:59.");
    dailyTime = DEFAULT_DAILY_TIME;
  }
  const readOnly = bool(env.OD_READ_ONLY, true);
  if (!readOnly)
    errors.push(
      "OD_READ_ONLY=false is not supported: this application never writes to Open Dental.",
    );
  return {
    settings: {
      ...(out as { [K in keyof typeof SYNC_INT_SETTINGS]: number }),
      baseUrl,
      readOnly: true,
      adjIncludeInactive: bool(env.SYNC_ADJ_INCLUDE_INACTIVE, true),
      enabled: bool(env.SYNC_ENABLED, true),
      extraPermissions,
      dailyTime,
    },
    errors,
  };
}
