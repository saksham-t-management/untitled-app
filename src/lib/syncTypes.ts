export type SyncFinding = {
  code: string;
  severity: "info" | "gap" | "fatal";
  resource?: string;
  count?: number;
  detail: string;
  sample?: number[];
  /** Full list of records to retry (patients, payments) on the next pull. */
  targets?: number[];
  /** Resources the targets still need. */
  resources?: string[];
  /** Generation the finding was first raised in, when carried forward. */
  inheritedFrom?: number;
};

export type OfficeSyncStatus = {
  slug: string;
  name: string;
  code: string | null;
  keys: "pending" | "error" | "configured";
  label: "pending" | "config-error" | "keys-configured" | "verified";
  configError: string | null;
  activity: "queued" | "running" | "idle";
  queuePosition: number | null;
  jobMode: string | null;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  /** The error is from an earlier attempt; a newer one is queued, running or was interrupted. */
  lastErrorPrevious: boolean;
  lastFullAt: string | null;
  nextDue: string | null;
  health: "none" | "ok" | "stale" | "incomplete" | "failed";
  snapshot: {
    generationId: number;
    kind: string;
    publishedAt: string;
    startedAt: string;
    complete: boolean;
    counts: Record<string, number>;
    findings: SyncFinding[];
  } | null;
};
