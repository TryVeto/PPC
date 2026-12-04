CREATE TABLE "recipe_cases" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"issue_key" text NOT NULL,
	"run_number" integer NOT NULL,
	"agent_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"recipe_id" text NOT NULL,
	"recipe_version" integer NOT NULL,
	"dataset_name" text NOT NULL,
	"input" jsonb NOT NULL,
	"output_ref" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "recipe_cases_run_number_check" CHECK ("recipe_cases"."run_number" > 0),
	CONSTRAINT "recipe_cases_recipe_version_check" CHECK ("recipe_cases"."recipe_version" > 0),
	CONSTRAINT "recipe_cases_attempts_check" CHECK ("recipe_cases"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "recipe_cases" ADD CONSTRAINT "recipe_cases_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "recipe_cases_company_run_uq" ON "recipe_cases" USING btree ("company_id","run_id");--> statement-breakpoint
CREATE INDEX "recipe_cases_pending_idx" ON "recipe_cases" USING btree ("company_id","next_attempt_at") WHERE "recipe_cases"."delivered_at" is null;