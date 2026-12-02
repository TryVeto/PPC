ALTER TABLE "case_handoffs" ADD COLUMN IF NOT EXISTS "workflow_graph" jsonb;--> statement-breakpoint
ALTER TABLE "cases" ADD COLUMN IF NOT EXISTS "workflow_graph" jsonb;--> statement-breakpoint
ALTER TABLE "workflows" ADD COLUMN IF NOT EXISTS "graph" jsonb;
