// Email / Microsoft 365 storage (Stage 5B). Separate tables from the dental
// snapshot side; nothing here references or is referenced by dental tables.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });
const created = () => ts("created_at").notNull().defaultNow();

/**
 * RETIRED (Update 1): former organization (application consent) connections.
 * Kept as archival evidence only; never read at runtime.
 */
export const msOrgConnections = pgTable(
  "ms_org_connections",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text("tenant_id").notNull(),
    displayName: text("display_name"),
    status: text("status")
      .$type<"connected" | "disconnected" | "error" | "retired">()
      .notNull(),
    connectedBy: text("connected_by").notNull(),
    connectedAt: ts("connected_at").notNull().defaultNow(),
    disconnectedAt: ts("disconnected_at"),
    disconnectedBy: text("disconnected_by"),
    lastError: text("last_error"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ms_org_connections_tenant_uq").on(t.tenantId),
    uniqueIndex("ms_org_connections_active_uq")
      .on(t.status)
      .where(sql`status = 'connected'`),
  ],
);

/** Seven-day, one-use approval links. Only a hash of the token is stored. */
export const msInvitations = pgTable(
  "ms_invitations",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    tokenHash: text("token_hash").notNull(),
    purpose: text("purpose")
      .$type<"org_consent" | "delegated_approval">()
      .notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    usedTenant: text("used_tenant"),
    /** Set when a newer mailbox approval link replaced this unused one (Update 2). */
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    uniqueIndex("ms_invitations_token_uq").on(t.tokenHash),
    index("ms_invitations_created_idx").on(t.createdAt),
  ],
);

/** Browser-bound, 15-minute, single-use OAuth flows. Server-side only. */
export const msOauthFlows = pgTable(
  "ms_oauth_flows",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    stateHash: text("state_hash").notNull(),
    browserHash: text("browser_hash").notNull(),
    kind: text("kind")
      .$type<"personal" | "org_consent" | "delegated_approval">()
      .notNull(),
    initiator: text("initiator"),
    invitationId: integer("invitation_id").references(() => msInvitations.id),
    codeVerifier: text("code_verifier"),
    nonce: text("nonce"),
    createdAt: created(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    outcome: text("outcome"),
  },
  (t) => [
    uniqueIndex("ms_oauth_flows_state_uq").on(t.stateHash),
    index("ms_oauth_flows_expires_idx").on(t.expiresAt),
  ],
);

/** RETIRED (Update 1): former directory copy. Archival only; never read or refreshed. */
export const msDirectoryPeople = pgTable(
  "ms_directory_people",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text("tenant_id").notNull(),
    objectId: text("object_id").notNull(),
    displayName: text("display_name"),
    mail: text("mail"),
    userPrincipalName: text("user_principal_name"),
    accountEnabled: boolean("account_enabled"),
    refreshedAt: ts("refreshed_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ms_directory_people_uq").on(t.tenantId, t.objectId),
    index("ms_directory_people_name_idx").on(t.tenantId, t.displayName),
  ],
);

/**
 * Mailboxes. Only kind 'personal' is live; legacy 'organization' rows are
 * retired archives that no runtime query can see. Identity is durable: a reconnect reuses the row for the same
 * owner + account; a personal mailbox never becomes an organization mailbox,
 * and private rows are never reassigned to another owner.
 */
export const msMailboxes = pgTable(
  "ms_mailboxes",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    kind: text("kind").$type<"personal" | "organization">().notNull(),
    tenantId: text("tenant_id").notNull(),
    objectId: text("object_id").notNull(),
    address: text("address"),
    displayName: text("display_name"),
    /** Platform identifier of the owner (personal mailboxes only). */
    owner: text("owner"),
    status: text("status")
      .$type<
        "active" | "reconnect_required" | "disconnected" | "removed" | "retired"
      >()
      .notNull(),
    addedBy: text("added_by").notNull(),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    connectedAt: ts("connected_at"),
    lastCheckAt: ts("last_check_at"),
    lastCheckOk: boolean("last_check_ok"),
    lastError: text("last_error"),
  },
  (t) => [
    uniqueIndex("ms_mailboxes_personal_uq")
      .on(t.tenantId, t.objectId, t.owner)
      .where(sql`kind = 'personal'`),
    uniqueIndex("ms_mailboxes_org_uq")
      .on(t.tenantId, t.objectId)
      .where(sql`kind = 'organization'`),
    index("ms_mailboxes_owner_idx").on(t.owner),
  ],
);

/**
 * Private refresh-token storage. Ciphertext is versioned and carries its key
 * ID (`v2.<keyId>.…`, MS_TOKEN_ENCRYPTION_KEY); legacy `v1.…` rows are
 * upgraded in place by tokenUpgrade.ts. Never selected outside the token module.
 */
export const msTokens = pgTable("ms_tokens", {
  mailboxId: integer("mailbox_id")
    .primaryKey()
    .references(() => msMailboxes.id, { onDelete: "cascade" }),
  ciphertext: text("ciphertext").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Stored messages (filled by inbox synchronization in a later stage). */
export const msMessages = pgTable(
  "ms_messages",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    mailboxId: integer("mailbox_id")
      .notNull()
      .references(() => msMailboxes.id),
    graphId: text("graph_id").notNull(),
    internetMessageId: text("internet_message_id"),
    conversationId: text("conversation_id"),
    subject: text("subject"),
    fromAddress: text("from_address"),
    fromName: text("from_name"),
    toAddresses: jsonb("to_addresses")
      .$type<Array<{ name: string | null; address: string | null }>>()
      .notNull()
      .default([]),
    ccAddresses: jsonb("cc_addresses")
      .$type<Array<{ name: string | null; address: string | null }>>()
      .notNull()
      .default([]),
    categories: jsonb("categories").$type<string[]>().notNull().default([]),
    webLink: text("web_link"),
    /** Newest message text (quoted history separated). */
    bodyNewest: text("body_newest"),
    bodyQuoted: text("body_quoted"),
    bodyWasHtml: boolean("body_was_html").notNull().default(false),
    receivedAt: ts("received_at"),
    bodyPreview: text("body_preview"),
    bodyText: text("body_text"),
    hasAttachments: boolean("has_attachments").notNull().default(false),
    storedAt: created(),
  },
  (t) => [
    uniqueIndex("ms_messages_graph_uq").on(t.mailboxId, t.graphId),
    index("ms_messages_received_idx").on(t.mailboxId, t.receivedAt),
  ],
);

/** Assistant chat sessions (used by the chat stage). */
export const msChatSessions = pgTable(
  "ms_chat_sessions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    owner: text("owner").notNull(),
    title: text("title"),
    messages: jsonb("messages").$type<unknown[]>().notNull().default([]),
    createdAt: created(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** One turn at a time: a short lease held while a turn runs. */
    busyUntil: ts("busy_until"),
    turns: integer("turns").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" })
      .notNull()
      .default(0),
    outputTokens: bigint("output_tokens", { mode: "number" })
      .notNull()
      .default(0),
    contextTokens: integer("context_tokens").notNull().default(0),
  },
  (t) => [index("ms_chat_sessions_owner_idx").on(t.owner, t.updatedAt)],
);

/** Who read which mailbox/message, and when. */
export const msReadAudit = pgTable(
  "ms_read_audit",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    actor: text("actor").notNull(),
    mailboxId: integer("mailbox_id").references(() => msMailboxes.id),
    messageId: bigint("message_id", { mode: "number" }).references(
      () => msMessages.id,
    ),
    action: text("action").notNull(),
    status: text("status"),
    itemCount: integer("item_count"),
    createdAt: created(),
  },
  (t) => [index("ms_read_audit_at_idx").on(t.createdAt)],
);

/** Background job status (directory refresh, mailbox checks). */
export const msJobs = pgTable("ms_jobs", {
  key: text("key").primaryKey(),
  status: text("status")
    .$type<"idle" | "running" | "ok" | "failed">()
    .notNull(),
  lastRunAt: ts("last_run_at"),
  lastOkAt: ts("last_ok_at"),
  nextRunAt: ts("next_run_at"),
  lastError: text("last_error"),
  detail: jsonb("detail")
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
});

/** Recent connection activity shown in Settings (no secrets). */
export const msActivity = pgTable(
  "ms_activity",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    createdAt: created(),
    actor: text("actor"),
    event: text("event").notNull(),
    mailboxId: integer("mailbox_id"),
    detail: text("detail"),
  },
  (t) => [index("ms_activity_at_idx").on(t.createdAt)],
);

/** Message ↔ patient index (filled by later stages). */
export const msPatientIndex = pgTable(
  "ms_patient_index",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    messageId: bigint("message_id", { mode: "number" })
      .notNull()
      .references(() => msMessages.id, { onDelete: "cascade" }),
    office: text("office").notNull(),
    patNum: bigint("pat_num", { mode: "number" }).notNull(),
    matchedOn: text("matched_on").notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("ms_patient_index_uq").on(t.messageId, t.office, t.patNum),
    index("ms_patient_index_patient_idx").on(t.office, t.patNum),
  ],
);

/**
 * Per-mailbox Inbox delta position (server-side only). Continuation links are
 * checkpointed after every page; an import is complete only when a delta link
 * was reached.
 */
export const msMailboxSync = pgTable("ms_mailbox_sync", {
  mailboxId: integer("mailbox_id")
    .primaryKey()
    .references(() => msMailboxes.id, { onDelete: "cascade" }),
  state: text("state")
    .$type<
      | "new"
      | "importing"
      | "incomplete"
      | "complete"
      | "error"
      | "reconnect"
      | "retired"
    >()
    .notNull(),
  initialComplete: boolean("initial_complete").notNull().default(false),
  backfillFrom: ts("backfill_from"),
  nextLink: text("next_link"),
  deltaLink: text("delta_link"),
  pagesImported: integer("pages_imported").notNull().default(0),
  messagesImported: integer("messages_imported").notNull().default(0),
  resets: integer("resets").notNull().default(0),
  lastAttemptAt: ts("last_attempt_at"),
  lastOkAt: ts("last_ok_at"),
  retryAfter: ts("retry_after"),
  lastError: text("last_error"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * Email access log (Update 3): what signed-in people and their assistant read.
 * Separate from the operational Graph-read audit (ms_read_audit) and from
 * connection activity (ms_activity). Append-only except the controlled search
 * coalescing update; never pruned; no foreign keys so message/mailbox cleanup
 * cannot remove entries. Query/question text and IP are sensitive metadata,
 * readable only by EMAIL_ADMINS.
 */
export const msAccessLog = pgTable(
  "ms_access_log",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    /** Event time (a coalesced search refinement moves it forward). */
    at: ts("at").notNull().defaultNow(),
    /** Search coalescing only: last time this search (or a suppressed repeat) was run. */
    lastSeenAt: ts("last_seen_at"),
    createdAt: created(),
    /** Server-resolved platform identifier and email of the person. */
    actorId: text("actor_id").notNull(),
    actorEmail: text("actor_email"),
    action: text("action")
      .$type<
        | "open"
        | "search"
        | "ask"
        | "agent_open"
        | "agent_search"
        | "agent_stats"
        | "agent_patient_search"
        | "agent_patient_record"
      >()
      .notNull(),
    messageId: bigint("message_id", { mode: "number" }),
    mailboxId: integer("mailbox_id"),
    mailboxAddress: text("mailbox_address"),
    /** Search text, question (≤300) or query description (≤200). */
    query: text("query"),
    resultCount: integer("result_count"),
    /** Email IDs returned by an assistant search (≤50). */
    resultIds: jsonb("result_ids").$type<number[]>(),
    /** office slug + ":" + patient number. */
    patientRef: text("patient_ref"),
    chatSessionId: integer("chat_session_id"),
    correlationId: text("correlation_id"),
    ip: text("ip"),
  },
  (t) => [
    index("ms_access_log_actor_idx").on(t.actorId, t.id),
    index("ms_access_log_search_idx").on(t.actorId, t.action, t.mailboxId),
  ],
);
