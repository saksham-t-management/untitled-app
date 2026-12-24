CREATE TABLE "app_access" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "app_access_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"principal_id" text NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"status" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_ip" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"request_notice" text,
	"approval_notice" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_access_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "app_access_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"access_id" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text NOT NULL,
	"actor" text,
	"from_status" text,
	"to_status" text,
	"note" text,
	"ip" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "app_access_principal_uq" ON "app_access" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "app_access_status_idx" ON "app_access" USING btree ("status");--> statement-breakpoint
CREATE INDEX "app_access_events_access_idx" ON "app_access_events" USING btree ("access_id","id");