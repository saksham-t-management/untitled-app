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
  },
  (t) => [
    index("report_artifacts_kind_idx").on(t.kind, t.office, t.periodFrom),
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
    status: text("status")
      .$type<"ok" | "failed" | "truncated">()
      .notNull(),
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
