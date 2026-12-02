-- paperclip:migration-compat online_compatible: old writers get constant defaults and satisfy both checks. The new checks start NOT VALID and are validated without blocking writes. The partial unique index is built concurrently and excludes every existing and old-writer row.
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "agent_type" text DEFAULT 'primary' NOT NULL;
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "is_default" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "agents_company_default_uq" ON "agents" USING btree ("company_id") WHERE "agents"."is_default";
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'agents'::regclass AND conname = 'agents_agent_type_check'
  ) THEN
    ALTER TABLE "agents" ADD CONSTRAINT "agents_agent_type_check" CHECK ("agent_type" IN ('primary', 'subagent')) NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'agents'::regclass AND conname = 'agents_default_primary_check'
  ) THEN
    ALTER TABLE "agents" ADD CONSTRAINT "agents_default_primary_check" CHECK (NOT "is_default" OR "agent_type" = 'primary') NOT VALID;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "agents" VALIDATE CONSTRAINT "agents_agent_type_check";
--> statement-breakpoint
ALTER TABLE "agents" VALIDATE CONSTRAINT "agents_default_primary_check";
