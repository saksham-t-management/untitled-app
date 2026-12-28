// Dental records & reporting storage (stage 1).
// Email / chat storage will live in a separate schema module (later stage) and
// never shares tables with the dental side.
import { sql } from "drizzle-orm";
import type { SyncFinding } from "@/lib/syncTypes";
import {
  bigint,
  boolean,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const odGenerations = pgTable(
  "od_generations",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    office: text("office").notNull(),
    kind: text("kind").$type<"full" | "incremental">().notNull(),
    status: text("status")
      .$type<"building" | "published" | "failed" | "superseded">()
      .notNull()
      .default("building"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    complete: boolean("complete").notNull().default(false),
    counts: jsonb("counts")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    coverage: jsonb("coverage")
      .$type<Record<string, { from: string | null; to: string | null }>>()
      .notNull()
      .default({}),
    failures: jsonb("failures")
      .$type<Array<{ resource: string; error: string }>>()
      .notNull()
      .default([]),
    error: text("error"),
    parentGenerationId: integer("parent_generation_id"),
    findings: jsonb("findings").$type<SyncFinding[]>().notNull().default([]),
  },
  (t) => [
    index("od_generations_office_idx").on(t.office, t.startedAt),
    unique("od_generations_id_office_uq").on(t.id, t.office),
  ],
);

export type { SyncFinding };

/** One live pointer per office. */
export const odLive = pgTable(
  "od_live",
  {
    office: text("office").primaryKey(),
    generationId: integer("generation_id").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "od_live_gen_office_fk",
      columns: [t.generationId, t.office],
      foreignColumns: [odGenerations.id, odGenerations.office],
    }),
  ],
);

export const odRecords = pgTable(
  "od_records",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    generationId: integer("generation_id")
      .notNull()
      .references(() => odGenerations.id, { onDelete: "cascade" }),
    office: text("office").notNull(),
    resource: text("resource").notNull(),
    recordKey: text("record_key").notNull(),
    keyIsHash: boolean("key_is_hash").notNull().default(false),
    patNum: bigint("pat_num", { mode: "number" }),
    recordDate: text("record_date"),
    refKey: text("ref_key"),
    data: jsonb("data").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "od_records_gen_office_fk",
      columns: [t.generationId, t.office],
      foreignColumns: [odGenerations.id, odGenerations.office],
    }).onDelete("cascade"),
    uniqueIndex("od_records_dedupe_uq").on(
      t.generationId,
      t.resource,
      t.recordKey,
    ),
    index("od_records_patient_idx").on(t.generationId, t.patNum),
    index("od_records_date_idx").on(t.generationId, t.resource, t.recordDate),
    index("od_records_ref_idx").on(t.generationId, t.resource, t.refKey),
  ],
);

export const odPulls = pgTable(
  "od_pulls",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    generationId: integer("generation_id")
      .notNull()
      .references(() => odGenerations.id, { onDelete: "cascade" }),
    office: text("office").notNull(),
    resource: text("resource").notNull(),
    status: text("status")
      .$type<"running" | "ok" | "failed" | "partial">()
      .notNull(),
    rows: integer("rows").notNull().default(0),
    pages: integer("pages").notNull().default(0),
    rangeFrom: text("range_from"),
    rangeTo: text("range_to"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
  },
  (t) => [
    index("od_pulls_gen_idx").on(t.generationId, t.resource),
    foreignKey({
      name: "od_pulls_gen_office_fk",
      columns: [t.generationId, t.office],
      foreignColumns: [odGenerations.id, odGenerations.office],
    }).onDelete("cascade"),
  ],
);

export const odViewCache = pgTable(
  "od_view_cache",
  {
    office: text("office").notNull(),
    view: text("view").notNull(),
    rangeFrom: text("range_from").notNull().default(""),
    rangeTo: text("range_to").notNull().default(""),
    formatVersion: integer("format_version").notNull(),
    generationId: integer("generation_id")
      .notNull()
      .references(() => odGenerations.id, { onDelete: "cascade" }),
    data: jsonb("data").notNull(),
    builtAt: timestamp("built_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Practice calendar day the view's relative range was resolved on. */
    practiceDay: text("practice_day"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    error: text("error"),
    errorAt: timestamp("error_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({
      columns: [t.office, t.view, t.rangeFrom, t.rangeTo, t.formatVersion],
    }),
    foreignKey({
      name: "od_view_cache_gen_office_fk",
      columns: [t.generationId, t.office],
      foreignColumns: [odGenerations.id, odGenerations.office],
    }).onDelete("cascade"),
  ],
);

export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedBy: text("updated_by"),
});

export const jobs = pgTable(
  "jobs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    kind: text("kind").notNull(),
    office: text("office"),
    dedupeKey: text("dedupe_key"),
    status: text("status")
      .$type<"queued" | "running" | "done" | "failed">()
      .notNull()
      .default("queued"),
    payload: jsonb("payload").notNull().default({}),
    attempts: integer("attempts").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    priority: integer("priority").notNull().default(100),
    maxAttempts: integer("max_attempts").notNull().default(3),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    workerId: text("worker_id"),
    result: jsonb("result"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("jobs_active_dedupe_uq")
      .on(t.dedupeKey)
      .where(sql`status in ('queued','running')`),
    index("jobs_queue_idx").on(t.status, t.runAfter),
  ],
);

export const reportArtifacts = pgTable(
  "report_artifacts",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    kind: text("kind").notNull(),
    office: text("office"),
    periodFrom: text("period_from"),
    periodTo: text("period_to"),
    format: text("format").$type<"json" | "csv" | "pdf">().notNull(),
    content: text("content"),
    storageKey: text("storage_key"),
    meta: jsonb("meta").notNull().default({}),
    frozen: boolean("frozen").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdBy: text("created_by"),
    /** Stable identity of the reporting period (e.g. 2026-12-23, month:2026-11). */
    periodKey: text("period_key"),
    /** Responsible background job / playbook, when not a person. */
    jobRef: text("job_ref"),
    cutoffAt: timestamp("cutoff_at", { withTimezone: true }),
    capturedAt: timestamp("captured_at", { withTimezone: true }),
    sourceTimes: jsonb("source_times")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    officeCoverage: jsonb("office_coverage")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    financialSource: text("financial_source"),
    completeness: jsonb("completeness")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    complete: boolean("complete").notNull().default(false),
    late: boolean("late").notNull().default(false),
  },
  (t) => [
    index("report_artifacts_kind_idx").on(t.kind, t.office, t.periodFrom),
    uniqueIndex("report_artifacts_frozen_uq")
      .on(t.kind, t.format, t.periodKey)
      .where(sql`frozen`),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
    event: text("event").notNull(),
    userEmail: text("user_email"),
    ip: text("ip"),
    detail: jsonb("detail").notNull().default({}),
  },
  (t) => [index("audit_log_ts_idx").on(t.ts)],
);

/** Per-office operational sync state. */
export const odSyncState = pgTable("od_sync_state", {
  office: text("office").primaryKey(),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastAttemptMode: text("last_attempt_mode"),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFullAt: timestamp("last_full_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** Request spacing and cooldown per Open Dental customer key (one-way hash only). */
export const odRequestPace = pgTable("od_request_pace", {
  keyHash: text("key_hash").primaryKey(),
  nextAt: timestamp("next_at", { withTimezone: true }).notNull(),
  cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
});

/**
 * What an unfinished full pull has completed, so a restart continues it. A
 * finished step has key 0 and its result; per-patient (or per-payment) work
 * has one row per number, written with that patient's records.
 */
export const odProgress = pgTable(
  "od_progress",
  {
    generationId: integer("generation_id")
      .notNull()
      .references(() => odGenerations.id, { onDelete: "cascade" }),
    step: text("step").notNull(),
    key: bigint("key", { mode: "number" }).notNull().default(0),
    data: jsonb("data"),
  },
  (t) => [primaryKey({ columns: [t.generationId, t.step, t.key] })],
);

/** Change filters an office's Open Dental rejected; not sent again until retried. */
export const odFilterRejections = pgTable(
  "od_filter_rejections",
  {
    office: text("office").notNull(),
    resource: text("resource").notNull(),
    filter: text("filter").notNull(),
    /** What works instead: every row paged, or one request per patient. */
    mode: text("mode").$type<"unfiltered" | "patient">(),
    rejectedAt: timestamp("rejected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.office, t.resource] })],
);

/** Authoritative daily/provider ledger from read-only ShortQuery (by office, day, provider). */
export const odLedgerDaily = pgTable(
  "od_ledger_daily",
  {
    office: text("office").notNull(),
    month: text("month").notNull(),
    day: text("day").notNull(),
    provNum: integer("prov_num").notNull(),
    production: doublePrecision("production").notNull().default(0),
    adjustments: doublePrecision("adjustments").notNull().default(0),
    writeoff: doublePrecision("writeoff").notNull().default(0),
    insIncome: doublePrecision("ins_income").notNull().default(0),
    ptIncome: doublePrecision("pt_income").notNull().default(0),
    unearned: doublePrecision("unearned").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.office, t.day, t.provNum] }),
    index("od_ledger_daily_month_idx").on(t.office, t.month),
  ],
);

/** Insurance checks (claimpayment.CheckAmt) by CheckDate. */
export const odLedgerChecks = pgTable(
  "od_ledger_checks",
  {
    office: text("office").notNull(),
    month: text("month").notNull(),
    day: text("day").notNull(),
    amount: doublePrecision("amount").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.office, t.day] })],
);

/** One row per office and calendar month: refresh status of the ledger cache. */
export const odLedgerMonths = pgTable(
  "od_ledger_months",
  {
    office: text("office").notNull(),
    month: text("month").notNull(),
    status: text("status").$type<"ok" | "failed" | "truncated">().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    error: text("error"),
    rows: integer("rows").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.office, t.month] })],
);

/** Last complete AR aging report per office. */
export const odArAging = pgTable("od_ar_aging", {
  office: text("office").primaryKey(),
  totals: jsonb("totals"),
  asOf: text("as_of"),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  patientCount: integer("patient_count"),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
});

/** One upserted AR trend entry per office and calendar month. */
export const odArTrend = pgTable(
  "od_ar_trend",
  {
    office: text("office").notNull(),
    month: text("month").notNull(),
    asOf: text("as_of").notNull(),
    totals: jsonb("totals").notNull(),
    patientCount: integer("patient_count").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.office, t.month] })],
);

/** First-completed-appointment new-patient counts (read-only aggregate), per office/day. */
export const odNewPatientDays = pgTable(
  "od_np_days",
  {
    office: text("office").notNull(),
    month: text("month").notNull(),
    day: text("day").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.office, t.day] })],
);

/** Shared refresh status for per-office monthly caches (new patients, prior year, scheduled). */
export const odMonthCache = pgTable(
  "od_month_cache",
  {
    office: text("office").notNull(),
    kind: text("kind").$type<"np" | "prior" | "sched" | "totals">().notNull(),
    month: text("month").notNull(),
    status: text("status").$type<"ok" | "failed" | "truncated">().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    error: text("error"),
    data: jsonb("data"),
  },
  (t) => [primaryKey({ columns: [t.office, t.kind, t.month] })],
);

/** One cutoff (and at most one saved sheet) per reporting date. */
export const snapshotCutoffs = pgTable("snapshot_cutoffs", {
  reportDate: text("report_date").primaryKey(),
  cutoffAt: timestamp("cutoff_at", { withTimezone: true }).notNull(),
  prepStartAt: timestamp("prep_start_at", { withTimezone: true }).notNull(),
  state: text("state")
    .$type<"pending" | "preparing" | "capturing" | "captured">()
    .notNull()
    .default("pending"),
  prepRounds: integer("prep_rounds").notNull().default(0),
  lastPrepAt: timestamp("last_prep_at", { withTimezone: true }),
  captureStartedAt: timestamp("capture_started_at", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  artifactId: integer("artifact_id").references(() => reportArtifacts.id),
  notes: jsonb("notes").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const playbooks = pgTable("playbooks", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  name: text("name").notNull(),
  metric: text("metric").notNull(),
  cadence: text("cadence").$type<"daily" | "weekly" | "monthly">().notNull(),
  sendTime: text("send_time").notNull(),
  weekday: integer("weekday"),
  monthDay: integer("month_day"),
  figuresAsOf: text("figures_as_of"),
  offices: jsonb("offices").$type<string[]>().notNull().default([]),
  options: jsonb("options")
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
  creatorEmail: text("creator_email").notNull(),
  recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  nextDueAt: timestamp("next_due_at", { withTimezone: true }),
  prepState: text("prep_state"),
  cutoffAt: timestamp("cutoff_at", { withTimezone: true }),
  sendingState: text("sending_state"),
  attempts: integer("attempts").notNull().default(0),
  lastResult: jsonb("last_result"),
  lastError: text("last_error"),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  lastPeriodKey: text("last_period_key"),
  lastArtifactId: integer("last_artifact_id"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** One row per playbook and period: the duplicate-send guard. */
export const playbookSends = pgTable(
  "playbook_sends",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    playbookId: integer("playbook_id")
      .notNull()
      .references(() => playbooks.id, { onDelete: "cascade" }),
    periodKey: text("period_key").notNull(),
    status: text("status")
      .$type<"sending" | "sent" | "failed" | "skipped">()
      .notNull(),
    attempts: integer("attempts").notNull().default(0),
    manual: boolean("manual").notNull().default(false),
    artifactId: integer("artifact_id"),
    recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
    subject: text("subject"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
  },
  (t) => [unique("playbook_sends_period_uq").on(t.playbookId, t.periodKey)],
);

/** Report reconciliation / copy check runs; one running run per kind. */
export const dataCheckRuns = pgTable(
  "data_check_runs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    kind: text("kind").$type<"report" | "copy">().notNull(),
    status: text("status")
      .$type<"running" | "ok" | "findings" | "failed">()
      .notNull(),
    trigger: text("trigger").notNull(),
    periodKey: text("period_key"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    offices: jsonb("offices")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    findings: jsonb("findings").$type<unknown[]>().notNull().default([]),
    summary: jsonb("summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    error: text("error"),
  },
  (t) => [
    uniqueIndex("data_check_runs_running_uq")
      .on(t.kind)
      .where(sql`status = 'running'`),
    index("data_check_runs_kind_idx").on(t.kind, t.startedAt),
  ],
);

/**
 * Patient lookup built from each office's published snapshot (Stage 5D).
 * Keyed by office + PatNum so equal PatNums in different offices never mix.
 * Rebuilt atomically per office when the published generation changes.
 */
export const odPatientIndex = pgTable(
  "od_patient_index",
  {
    office: text("office").notNull(),
    patNum: bigint("pat_num", { mode: "number" }).notNull(),
    generationId: integer("generation_id").notNull(),
    fullName: text("full_name").notNull(),
    preferredName: text("preferred_name"),
    /** Lowercased "first preferred last" for word matching. */
    nameSearch: text("name_search").notNull(),
    emailLower: text("email_lower"),
    phoneMobile: text("phone_mobile"),
    phoneHome: text("phone_home"),
    phoneWork: text("phone_work"),
    birthDate: text("birth_date"),
    status: text("status"),
  },
  (t) => [
    primaryKey({ columns: [t.office, t.patNum] }),
    index("od_patient_index_email_idx").on(t.emailLower),
    index("od_patient_index_mobile_idx").on(t.phoneMobile),
    index("od_patient_index_home_idx").on(t.phoneHome),
    index("od_patient_index_work_idx").on(t.phoneWork),
  ],
);

export const odPatientIndexState = pgTable("od_patient_index_state", {
  office: text("office").primaryKey(),
  generationId: integer("generation_id").notNull(),
  rows: integer("rows").notNull().default(0),
  builtAt: timestamp("built_at", { withTimezone: true }).notNull().defaultNow(),
});
