CREATE TABLE "data_check_runs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "data_check_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"trigger" text NOT NULL,
	"period_key" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"offices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "od_month_cache" (
	"office" text NOT NULL,
	"kind" text NOT NULL,
	"month" text NOT NULL,
	"status" text NOT NULL,
	"fetched_at" timestamp with time zone,
	"attempted_at" timestamp with time zone NOT NULL,
	"error" text,
	"data" jsonb,
	CONSTRAINT "od_month_cache_office_kind_month_pk" PRIMARY KEY("office","kind","month")
);
--> statement-breakpoint
CREATE TABLE "od_np_days" (
	"office" text NOT NULL,
	"month" text NOT NULL,
	"day" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "od_np_days_office_day_pk" PRIMARY KEY("office","day")
);
--> statement-breakpoint
CREATE TABLE "playbook_sends" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "playbook_sends_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"playbook_id" integer NOT NULL,
	"period_key" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"artifact_id" integer,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"subject" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text,
	CONSTRAINT "playbook_sends_period_uq" UNIQUE("playbook_id","period_key")
);
--> statement-breakpoint
CREATE TABLE "playbooks" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "playbooks_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"metric" text NOT NULL,
	"cadence" text NOT NULL,
	"send_time" text NOT NULL,
	"weekday" integer,
	"month_day" integer,
	"figures_as_of" text,
	"offices" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"creator_email" text NOT NULL,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_due_at" timestamp with time zone,
	"prep_state" text,
	"cutoff_at" timestamp with time zone,
	"sending_state" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_result" jsonb,
	"last_error" text,
	"last_run_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	"last_period_key" text,
	"last_artifact_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshot_cutoffs" (
	"report_date" text PRIMARY KEY NOT NULL,
	"cutoff_at" timestamp with time zone NOT NULL,
	"prep_start_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"prep_rounds" integer DEFAULT 0 NOT NULL,
	"last_prep_at" timestamp with time zone,
	"capture_started_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"artifact_id" integer,
	"notes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "period_key" text;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "job_ref" text;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "cutoff_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "captured_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "source_times" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "office_coverage" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "financial_source" text;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "completeness" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "complete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "report_artifacts" ADD COLUMN "late" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "playbook_sends" ADD CONSTRAINT "playbook_sends_playbook_id_playbooks_id_fk" FOREIGN KEY ("playbook_id") REFERENCES "public"."playbooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot_cutoffs" ADD CONSTRAINT "snapshot_cutoffs_artifact_id_report_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."report_artifacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "data_check_runs_running_uq" ON "data_check_runs" USING btree ("kind") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "data_check_runs_kind_idx" ON "data_check_runs" USING btree ("kind","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "report_artifacts_frozen_uq" ON "report_artifacts" USING btree ("kind","format","period_key") WHERE frozen;