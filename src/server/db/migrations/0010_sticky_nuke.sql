CREATE TABLE "ms_access_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_access_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" text NOT NULL,
	"actor_email" text,
	"action" text NOT NULL,
	"message_id" bigint,
	"mailbox_id" integer,
	"mailbox_address" text,
	"query" text,
	"result_count" integer,
	"result_ids" jsonb,
	"patient_ref" text,
	"chat_session_id" integer,
	"correlation_id" text,
	"ip" text
);
--> statement-breakpoint
CREATE INDEX "ms_access_log_actor_idx" ON "ms_access_log" USING btree ("actor_id","id");--> statement-breakpoint
CREATE INDEX "ms_access_log_search_idx" ON "ms_access_log" USING btree ("actor_id","action","mailbox_id");