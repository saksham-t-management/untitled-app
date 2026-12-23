CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"event" text NOT NULL,
	"user_email" text,
	"ip" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "jobs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"office" text,
	"dedupe_key" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "od_generations" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "od_generations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"office" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'building' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"complete" boolean DEFAULT false NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"coverage" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"failures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "od_live" (
	"office" text PRIMARY KEY NOT NULL,
	"generation_id" integer NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "od_pulls" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "od_pulls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"generation_id" integer NOT NULL,
	"office" text NOT NULL,
	"resource" text NOT NULL,
	"status" text NOT NULL,
	"rows" integer DEFAULT 0 NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"range_from" text,
	"range_to" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "od_records" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "od_records_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"generation_id" integer NOT NULL,
	"office" text NOT NULL,
	"resource" text NOT NULL,
	"record_key" text NOT NULL,
	"key_is_hash" boolean DEFAULT false NOT NULL,
	"pat_num" bigint,
	"record_date" text,
	"ref_key" text,
	"data" jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "od_view_cache" (
	"office" text NOT NULL,
	"view" text NOT NULL,
	"range_from" text DEFAULT '' NOT NULL,
	"range_to" text DEFAULT '' NOT NULL,
	"format_version" integer NOT NULL,
	"generation_id" integer NOT NULL,
	"data" jsonb NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "od_view_cache_office_view_range_from_range_to_format_version_pk" PRIMARY KEY("office","view","range_from","range_to","format_version")
);
--> statement-breakpoint
CREATE TABLE "report_artifacts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "report_artifacts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"office" text,
	"period_from" text,
	"period_to" text,
	"format" text NOT NULL,
	"content" text,
	"storage_key" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"frozen" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text
);
--> statement-breakpoint
ALTER TABLE "od_live" ADD CONSTRAINT "od_live_generation_id_od_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."od_generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "od_pulls" ADD CONSTRAINT "od_pulls_generation_id_od_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."od_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "od_records" ADD CONSTRAINT "od_records_generation_id_od_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."od_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "od_view_cache" ADD CONSTRAINT "od_view_cache_generation_id_od_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."od_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_ts_idx" ON "audit_log" USING btree ("ts");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_active_dedupe_uq" ON "jobs" USING btree ("dedupe_key") WHERE status in ('queued','running');--> statement-breakpoint
CREATE INDEX "jobs_queue_idx" ON "jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "od_generations_office_idx" ON "od_generations" USING btree ("office","started_at");--> statement-breakpoint
CREATE INDEX "od_pulls_gen_idx" ON "od_pulls" USING btree ("generation_id","resource");--> statement-breakpoint
CREATE UNIQUE INDEX "od_records_dedupe_uq" ON "od_records" USING btree ("generation_id","resource","record_key");--> statement-breakpoint
CREATE INDEX "od_records_patient_idx" ON "od_records" USING btree ("generation_id","pat_num");--> statement-breakpoint
CREATE INDEX "od_records_date_idx" ON "od_records" USING btree ("generation_id","resource","record_date");--> statement-breakpoint
CREATE INDEX "od_records_ref_idx" ON "od_records" USING btree ("generation_id","resource","ref_key");--> statement-breakpoint
CREATE INDEX "report_artifacts_kind_idx" ON "report_artifacts" USING btree ("kind","office","period_from");