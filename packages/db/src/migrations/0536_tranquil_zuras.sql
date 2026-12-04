CREATE TABLE "person_verdicts" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"issue_key" text NOT NULL,
	"run_number" integer NOT NULL,
	"agent_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"value" text NOT NULL,
	"note" text,
	"decided_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"trace_id" text,
	"score_id" text,
	"trace_environment" text,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "person_verdicts_value_check" CHECK ("person_verdicts"."value" in ('accepted', 'sent_back')),
	CONSTRAINT "person_verdicts_attempts_check" CHECK ("person_verdicts"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "person_verdicts" ADD CONSTRAINT "person_verdicts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "person_verdicts_due_idx" ON "person_verdicts" USING btree ("company_id","next_attempt_at") WHERE "person_verdicts"."delivered_at" is null;