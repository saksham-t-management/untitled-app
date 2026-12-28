CREATE TABLE "od_filter_rejections" (
	"office" text NOT NULL,
	"resource" text NOT NULL,
	"filter" text NOT NULL,
	"mode" text,
	"rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "od_filter_rejections_office_resource_pk" PRIMARY KEY("office","resource")
);
--> statement-breakpoint
CREATE TABLE "od_request_pace" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"cooldown_until" timestamp with time zone
);
