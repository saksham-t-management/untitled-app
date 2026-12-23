CREATE TABLE "od_sync_state" (
	"office" text PRIMARY KEY NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_attempt_mode" text,
	"last_success_at" timestamp with time zone,
	"last_full_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "od_live" DROP CONSTRAINT "od_live_generation_id_od_generations_id_fk";
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "priority" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "max_attempts" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "worker_id" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "result" jsonb;--> statement-breakpoint
ALTER TABLE "od_generations" ADD COLUMN "parent_generation_id" integer;--> statement-breakpoint
ALTER TABLE "od_generations" ADD COLUMN "findings" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "od_generations" ADD CONSTRAINT "od_generations_id_office_uq" UNIQUE("id","office");--> statement-breakpoint
ALTER TABLE "od_live" ADD CONSTRAINT "od_live_gen_office_fk" FOREIGN KEY ("generation_id","office") REFERENCES "public"."od_generations"("id","office") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "od_pulls" ADD CONSTRAINT "od_pulls_gen_office_fk" FOREIGN KEY ("generation_id","office") REFERENCES "public"."od_generations"("id","office") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "od_records" ADD CONSTRAINT "od_records_gen_office_fk" FOREIGN KEY ("generation_id","office") REFERENCES "public"."od_generations"("id","office") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "od_view_cache" ADD CONSTRAINT "od_view_cache_gen_office_fk" FOREIGN KEY ("generation_id","office") REFERENCES "public"."od_generations"("id","office") ON DELETE cascade ON UPDATE no action;
