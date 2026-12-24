// Application access (Update 4): authorization records bound to verified AIS
// platform principals. These are NOT authentication accounts: no passwords,
// hashes, codes or tokens are stored. AIS owns sign-in.
import {
  bigint,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const appAccess = pgTable(
  "app_access",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    /** AIS platform user id from the verified session. */
    principalId: text("principal_id").notNull(),
    /** Verified platform email, lowercased (display and admin mapping). */
    email: text("email").notNull(),
    name: text("name"),
    status: text("status")
      .$type<"pending" | "active" | "disabled" | "declined">()
      .notNull(),
    requestedAt: ts("requested_at").notNull().defaultNow(),
    /** From the shared trusted-IP resolver (null when not trustworthy). */
    requestIp: text("request_ip"),
    decidedBy: text("decided_by"),
    decidedAt: ts("decided_at"),
    /** Delivery outcome of the administrator notice for the request. */
    requestNotice: text("request_notice"),
    /** Delivery outcome of the approval notice to the person. */
    approvalNotice: text("approval_notice"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_access_principal_uq").on(t.principalId),
    index("app_access_status_idx").on(t.status),
  ],
);

/** Append-only decision history. */
export const appAccessEvents = pgTable(
  "app_access_events",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    accessId: integer("access_id").notNull(),
    at: ts("at").notNull().defaultNow(),
    action: text("action")
      .$type<
        | "requested"
        | "bootstrap"
        | "approved"
        | "declined"
        | "disabled"
        | "enabled"
        | "notice_sent"
        | "notice_failed"
        | "notice_skipped"
      >()
      .notNull(),
    /** Platform email of the deciding administrator, or a config source. */
    actor: text("actor"),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    note: text("note"),
    ip: text("ip"),
  },
  (t) => [index("app_access_events_access_idx").on(t.accessId, t.id)],
);
