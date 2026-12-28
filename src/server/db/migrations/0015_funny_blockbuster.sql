CREATE TABLE "od_progress" (
	"generation_id" integer NOT NULL,
	"step" text NOT NULL,
	"key" bigint DEFAULT 0 NOT NULL,
	"data" jsonb,
	CONSTRAINT "od_progress_generation_id_step_key_pk" PRIMARY KEY("generation_id","step","key")
);
--> statement-breakpoint
ALTER TABLE "od_progress" ADD CONSTRAINT "od_progress_generation_id_od_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."od_generations"("id") ON DELETE cascade ON UPDATE no action;