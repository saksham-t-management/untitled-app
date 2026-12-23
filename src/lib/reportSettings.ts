import type { EnvMap } from "@/lib/offices";

type IntSpec = {
  env: string;
  def: number;
  min: number;
  max: number;
  purpose: string;
};

export const REPORT_INT_SETTINGS = {
  ledgerCurrentMin: {
    env: "LEDGER_CURRENT_MONTH_MINUTES",
    def: 15,
    min: 5,
    max: 1440,
    purpose: "Ledger refresh interval for the current month (minutes)",
  },
  ledgerPreviousMin: {
    env: "LEDGER_PREVIOUS_MONTH_MINUTES",
    def: 120,
    min: 5,
    max: 10080,
    purpose: "Ledger refresh interval for the previous month (minutes)",
  },
  ledgerOlderHours: {
    env: "LEDGER_OLDER_MONTH_HOURS",
    def: 24,
    min: 1,
    max: 720,
    purpose: "Ledger refresh interval for older retained months (hours)",
  },
  ledgerRetainYears: {
    env: "LEDGER_RETAIN_YEARS",
    def: 1,
    min: 0,
    max: 10,
    purpose: "Retain ledger months from January of this many years back",
  },
  ledgerMaxPages: {
    env: "LEDGER_MAX_PAGES",
    def: 60,
    min: 1,
    max: 1000,
    purpose:
      "ShortQuery pages (100 rows each) per ledger query before it is treated as truncated",
  },
  arRefreshHours: {
    env: "AR_REFRESH_HOURS",
    def: 20,
    min: 1,
    max: 720,
    purpose:
      "Refresh AR aging when the stored report is older than this (hours)",
  },
  arCheckHours: {
    env: "AR_CHECK_HOURS",
    def: 6,
    min: 1,
    max: 168,
    purpose: "How often AR freshness is checked (hours)",
  },
} satisfies Record<string, IntSpec>;

export type ReportSettings = {
  [K in keyof typeof REPORT_INT_SETTINGS]: number;
} & { ledgerEnabled: boolean };

export function parseReportSettings(env: EnvMap): {
  settings: ReportSettings;
  errors: string[];
} {
  const errors: string[] = [];
  const out: Record<string, number> = {};
  for (const [k, spec] of Object.entries(REPORT_INT_SETTINGS)) {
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
  const v = env.LEDGER_ENABLED?.trim();
  return {
    settings: {
      ...(out as { [K in keyof typeof REPORT_INT_SETTINGS]: number }),
      ledgerEnabled: !v || /^(1|true|yes|on)$/i.test(v),
    },
    errors,
  };
}
