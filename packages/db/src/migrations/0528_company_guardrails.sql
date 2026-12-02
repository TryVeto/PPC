CREATE TABLE "company_guardrail_spend_ledger" (
	"invocation_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"month_utc" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"executed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "company_guardrail_spend_reservations" (
	"invocation_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"month_utc" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "guardrails" jsonb;--> statement-breakpoint
ALTER TABLE "company_guardrail_spend_ledger" ADD CONSTRAINT "company_guardrail_spend_ledger_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_guardrail_spend_reservations" ADD CONSTRAINT "company_guardrail_spend_reservations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "guardrail_spend_ledger_month_idx" ON "company_guardrail_spend_ledger" USING btree ("company_id","month_utc");--> statement-breakpoint
CREATE INDEX "guardrail_spend_reservation_month_idx" ON "company_guardrail_spend_reservations" USING btree ("company_id","month_utc");