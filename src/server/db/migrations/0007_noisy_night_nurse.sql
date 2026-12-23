CREATE TABLE "ms_mailbox_sync" (
	"mailbox_id" integer PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"initial_complete" boolean DEFAULT false NOT NULL,
	"backfill_from" timestamp with time zone,
	"next_link" text,
	"delta_link" text,
	"pages_imported" integer DEFAULT 0 NOT NULL,
	"messages_imported" integer DEFAULT 0 NOT NULL,
	"resets" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"retry_after" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ms_messages" ADD COLUMN "cc_addresses" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ms_messages" ADD COLUMN "categories" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ms_messages" ADD COLUMN "web_link" text;--> statement-breakpoint
ALTER TABLE "ms_messages" ADD COLUMN "body_newest" text;--> statement-breakpoint
ALTER TABLE "ms_messages" ADD COLUMN "body_quoted" text;--> statement-breakpoint
ALTER TABLE "ms_messages" ADD COLUMN "body_was_html" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ms_read_audit" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "ms_read_audit" ADD COLUMN "item_count" integer;--> statement-breakpoint
ALTER TABLE "ms_mailbox_sync" ADD CONSTRAINT "ms_mailbox_sync_mailbox_id_ms_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."ms_mailboxes"("id") ON DELETE cascade ON UPDATE no action;