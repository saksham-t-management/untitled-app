CREATE TABLE "od_patient_index" (
	"office" text NOT NULL,
	"pat_num" bigint NOT NULL,
	"generation_id" integer NOT NULL,
	"full_name" text NOT NULL,
	"preferred_name" text,
	"name_search" text NOT NULL,
	"email_lower" text,
	"phone_mobile" text,
	"phone_home" text,
	"phone_work" text,
	"birth_date" text,
	"status" text,
	CONSTRAINT "od_patient_index_office_pat_num_pk" PRIMARY KEY("office","pat_num")
);
--> statement-breakpoint
CREATE TABLE "od_patient_index_state" (
	"office" text PRIMARY KEY NOT NULL,
	"generation_id" integer NOT NULL,
	"rows" integer DEFAULT 0 NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ms_chat_sessions" ADD COLUMN "busy_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ms_chat_sessions" ADD COLUMN "turns" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ms_chat_sessions" ADD COLUMN "input_tokens" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ms_chat_sessions" ADD COLUMN "output_tokens" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ms_chat_sessions" ADD COLUMN "context_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "od_patient_index_email_idx" ON "od_patient_index" USING btree ("email_lower");--> statement-breakpoint
CREATE INDEX "od_patient_index_mobile_idx" ON "od_patient_index" USING btree ("phone_mobile");--> statement-breakpoint
CREATE INDEX "od_patient_index_home_idx" ON "od_patient_index" USING btree ("phone_home");--> statement-breakpoint
CREATE INDEX "od_patient_index_work_idx" ON "od_patient_index" USING btree ("phone_work");