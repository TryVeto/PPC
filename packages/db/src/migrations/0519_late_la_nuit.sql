-- paperclip:migration-compat online_compatible: adds a new table, two nullable/constant-default columns and a NOT VALID self-reference on labels, which holds only a few dozen rows per company, so the parent index builds in milliseconds; the previous release never reads the new columns or table.
CREATE TABLE "issue_auto_labels" (
	"issue_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"status" text NOT NULL,
	"label_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"decision_invocation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "labels" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "labels" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "labels" ADD COLUMN "auto_apply" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_auto_labels" ADD CONSTRAINT "issue_auto_labels_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_auto_labels" ADD CONSTRAINT "issue_auto_labels_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_auto_labels_company_idx" ON "issue_auto_labels" USING btree ("company_id","created_at");--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_parent_id_labels_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."labels"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE INDEX "labels_parent_idx" ON "labels" USING btree ("parent_id");