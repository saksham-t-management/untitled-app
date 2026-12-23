CREATE TABLE "ms_activity" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_activity_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text,
	"event" text NOT NULL,
	"mailbox_id" integer,
	"detail" text
);
--> statement-breakpoint
CREATE TABLE "ms_chat_sessions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_chat_sessions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"owner" text NOT NULL,
	"title" text,
	"messages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_directory_people" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_directory_people_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"tenant_id" text NOT NULL,
	"object_id" text NOT NULL,
	"display_name" text,
	"mail" text,
	"user_principal_name" text,
	"account_enabled" boolean,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_invitations" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_invitations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"token_hash" text NOT NULL,
	"purpose" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_tenant" text
);
--> statement-breakpoint
CREATE TABLE "ms_jobs" (
	"key" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"last_error" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_mailboxes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_mailboxes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"tenant_id" text NOT NULL,
	"object_id" text NOT NULL,
	"address" text,
	"display_name" text,
	"owner" text,
	"status" text NOT NULL,
	"added_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"connected_at" timestamp with time zone,
	"last_check_at" timestamp with time zone,
	"last_check_ok" boolean,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "ms_messages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"mailbox_id" integer NOT NULL,
	"graph_id" text NOT NULL,
	"internet_message_id" text,
	"conversation_id" text,
	"subject" text,
	"from_address" text,
	"from_name" text,
	"to_addresses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"received_at" timestamp with time zone,
	"body_preview" text,
	"body_text" text,
	"has_attachments" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_oauth_flows" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_oauth_flows_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"state_hash" text NOT NULL,
	"browser_hash" text NOT NULL,
	"kind" text NOT NULL,
	"initiator" text,
	"invitation_id" integer,
	"code_verifier" text,
	"nonce" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"outcome" text
);
--> statement-breakpoint
CREATE TABLE "ms_org_connections" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_org_connections_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"tenant_id" text NOT NULL,
	"display_name" text,
	"status" text NOT NULL,
	"connected_by" text NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone,
	"disconnected_by" text,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_patient_index" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_patient_index_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"message_id" bigint NOT NULL,
	"office" text NOT NULL,
	"pat_num" bigint NOT NULL,
	"matched_on" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_read_audit" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ms_read_audit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor" text NOT NULL,
	"mailbox_id" integer,
	"message_id" bigint,
	"action" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ms_tokens" (
	"mailbox_id" integer PRIMARY KEY NOT NULL,
	"ciphertext" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ms_messages" ADD CONSTRAINT "ms_messages_mailbox_id_ms_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."ms_mailboxes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ms_oauth_flows" ADD CONSTRAINT "ms_oauth_flows_invitation_id_ms_invitations_id_fk" FOREIGN KEY ("invitation_id") REFERENCES "public"."ms_invitations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ms_patient_index" ADD CONSTRAINT "ms_patient_index_message_id_ms_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."ms_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ms_read_audit" ADD CONSTRAINT "ms_read_audit_mailbox_id_ms_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."ms_mailboxes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ms_read_audit" ADD CONSTRAINT "ms_read_audit_message_id_ms_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."ms_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ms_tokens" ADD CONSTRAINT "ms_tokens_mailbox_id_ms_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."ms_mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ms_activity_at_idx" ON "ms_activity" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ms_chat_sessions_owner_idx" ON "ms_chat_sessions" USING btree ("owner","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_directory_people_uq" ON "ms_directory_people" USING btree ("tenant_id","object_id");--> statement-breakpoint
CREATE INDEX "ms_directory_people_name_idx" ON "ms_directory_people" USING btree ("tenant_id","display_name");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_invitations_token_uq" ON "ms_invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "ms_invitations_created_idx" ON "ms_invitations" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_mailboxes_personal_uq" ON "ms_mailboxes" USING btree ("tenant_id","object_id","owner") WHERE kind = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "ms_mailboxes_org_uq" ON "ms_mailboxes" USING btree ("tenant_id","object_id") WHERE kind = 'organization';--> statement-breakpoint
CREATE INDEX "ms_mailboxes_owner_idx" ON "ms_mailboxes" USING btree ("owner");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_messages_graph_uq" ON "ms_messages" USING btree ("mailbox_id","graph_id");--> statement-breakpoint
CREATE INDEX "ms_messages_received_idx" ON "ms_messages" USING btree ("mailbox_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_oauth_flows_state_uq" ON "ms_oauth_flows" USING btree ("state_hash");--> statement-breakpoint
CREATE INDEX "ms_oauth_flows_expires_idx" ON "ms_oauth_flows" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_org_connections_tenant_uq" ON "ms_org_connections" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ms_org_connections_active_uq" ON "ms_org_connections" USING btree ("status") WHERE status = 'connected';--> statement-breakpoint
CREATE UNIQUE INDEX "ms_patient_index_uq" ON "ms_patient_index" USING btree ("message_id","office","pat_num");--> statement-breakpoint
CREATE INDEX "ms_patient_index_patient_idx" ON "ms_patient_index" USING btree ("office","pat_num");--> statement-breakpoint
CREATE INDEX "ms_read_audit_at_idx" ON "ms_read_audit" USING btree ("created_at");