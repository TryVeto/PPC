ALTER TABLE "issues" ADD COLUMN "score" double precision;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "score_as_of" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "score_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "score_sync_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "sent_back_count" integer DEFAULT 0 NOT NULL;