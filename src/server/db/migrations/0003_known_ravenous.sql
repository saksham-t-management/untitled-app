CREATE TABLE "od_ar_aging" (
	"office" text PRIMARY KEY NOT NULL,
	"totals" jsonb,
	"as_of" text,
	"fetched_at" timestamp with time zone,
	"patient_count" integer,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "od_ar_trend" (
	"office" text NOT NULL,
	"month" text NOT NULL,
	"as_of" text NOT NULL,
	"totals" jsonb NOT NULL,
	"patient_count" integer NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "od_ar_trend_office_month_pk" PRIMARY KEY("office","month")
);
--> statement-breakpoint
CREATE TABLE "od_ledger_checks" (
	"office" text NOT NULL,
	"month" text NOT NULL,
	"day" text NOT NULL,
	"amount" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "od_ledger_checks_office_day_pk" PRIMARY KEY("office","day")
);
--> statement-breakpoint
CREATE TABLE "od_ledger_daily" (
	"office" text NOT NULL,
	"month" text NOT NULL,
	"day" text NOT NULL,
	"prov_num" integer NOT NULL,
	"production" double precision DEFAULT 0 NOT NULL,
	"adjustments" double precision DEFAULT 0 NOT NULL,
	"writeoff" double precision DEFAULT 0 NOT NULL,
	"ins_income" double precision DEFAULT 0 NOT NULL,
	"pt_income" double precision DEFAULT 0 NOT NULL,
	"unearned" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "od_ledger_daily_office_day_prov_num_pk" PRIMARY KEY("office","day","prov_num")
);
--> statement-breakpoint
CREATE TABLE "od_ledger_months" (
	"office" text NOT NULL,
	"month" text NOT NULL,
	"status" text NOT NULL,
	"fetched_at" timestamp with time zone,
	"attempted_at" timestamp with time zone NOT NULL,
	"error" text,
	"rows" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "od_ledger_months_office_month_pk" PRIMARY KEY("office","month")
);
--> statement-breakpoint
ALTER TABLE "od_view_cache" ADD COLUMN "practice_day" text;--> statement-breakpoint
ALTER TABLE "od_view_cache" ADD COLUMN "last_used_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "od_view_cache" ADD COLUMN "error" text;--> statement-breakpoint
ALTER TABLE "od_view_cache" ADD COLUMN "error_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "od_ledger_daily_month_idx" ON "od_ledger_daily" USING btree ("office","month");