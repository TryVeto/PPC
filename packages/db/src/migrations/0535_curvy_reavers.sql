-- paperclip:migration-compat requires_staging: adds columns, backfills historical keyed issue runs, and builds a non-concurrent partial unique index inside one transaction. The table locks from ALTER TABLE are held through the backfill and index build; drain application traffic before applying. The previous release can use the additive schema, but ordinal allocation remains active while the trigger is installed.
--
-- Rollback: drop the trigger, then the function, the unique index, the six
-- CHECK constraints and the seven columns:
--   DROP TRIGGER IF EXISTS paperclip_heartbeat_run_join ON heartbeat_runs;
--   DROP FUNCTION IF EXISTS paperclip_assign_heartbeat_run_join();
--   DROP INDEX IF EXISTS heartbeat_runs_company_issue_run_number_uq;
--   ALTER TABLE heartbeat_runs DROP CONSTRAINT IF EXISTS heartbeat_runs_run_number_check,
--     DROP CONSTRAINT IF EXISTS heartbeat_runs_recipe_pair_check,
--     DROP CONSTRAINT IF EXISTS heartbeat_runs_recipe_version_check;
--   ALTER TABLE issues DROP CONSTRAINT IF EXISTS issues_recipe_pair_check,
--     DROP CONSTRAINT IF EXISTS issues_recipe_version_check,
--     DROP CONSTRAINT IF EXISTS issues_run_counter_check;
--   ALTER TABLE heartbeat_runs DROP COLUMN IF EXISTS run_number, DROP COLUMN IF EXISTS issue_key,
--     DROP COLUMN IF EXISTS recipe_id, DROP COLUMN IF EXISTS recipe_version;
--   ALTER TABLE issues DROP COLUMN IF EXISTS run_counter, DROP COLUMN IF EXISTS recipe_id,
--     DROP COLUMN IF EXISTS recipe_version;
-- Rolling back after the new release has written runs discards every persisted
-- ordinal and pin. It is safe only before those runs matter: a re-applied
-- migration renumbers existing runs from 1 in created_at/id order, which need
-- not match ordinals a client already read.
--
-- Paperclip applies this file transactionally. A failed migration rolls
-- back the backfill, index, trigger and journal entry together.
ALTER TABLE "heartbeat_runs" ADD COLUMN IF NOT EXISTS "run_number" integer;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN IF NOT EXISTS "issue_key" text;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN IF NOT EXISTS "recipe_id" text;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN IF NOT EXISTS "recipe_version" integer;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "run_counter" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "recipe_id" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "recipe_version" integer;--> statement-breakpoint
-- The ordinal check deliberately requires only a positive number. A task's
-- deletion sets heartbeat_runs.issue_id to null (FK ON DELETE SET NULL) and the
-- run keeps its ordinal, key and pin as history.
ALTER TABLE "heartbeat_runs" DROP CONSTRAINT IF EXISTS "heartbeat_runs_run_number_check", ADD CONSTRAINT "heartbeat_runs_run_number_check" CHECK ("heartbeat_runs"."run_number" is null or "heartbeat_runs"."run_number" > 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" DROP CONSTRAINT IF EXISTS "heartbeat_runs_recipe_pair_check", ADD CONSTRAINT "heartbeat_runs_recipe_pair_check" CHECK (("heartbeat_runs"."recipe_id" is null) = ("heartbeat_runs"."recipe_version" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" DROP CONSTRAINT IF EXISTS "heartbeat_runs_recipe_version_check", ADD CONSTRAINT "heartbeat_runs_recipe_version_check" CHECK ("heartbeat_runs"."recipe_version" is null or "heartbeat_runs"."recipe_version" > 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_recipe_pair_check", ADD CONSTRAINT "issues_recipe_pair_check" CHECK (("issues"."recipe_id" is null) = ("issues"."recipe_version" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_recipe_version_check", ADD CONSTRAINT "issues_recipe_version_check" CHECK ("issues"."recipe_version" is null or "issues"."recipe_version" > 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "issues" DROP CONSTRAINT IF EXISTS "issues_run_counter_check", ADD CONSTRAINT "issues_run_counter_check" CHECK ("issues"."run_counter" >= 0) NOT VALID;--> statement-breakpoint
-- The run join context is server-owned. Callers may pass the columns, but this
-- trigger always overwrites them, so a supplied ordinal, key or pin can never
-- become join identity. Allocation increments the issue's own counter, which
-- serializes concurrent runs of one task on that row and yields each ordinal
-- exactly once. The same statement returns the identifier and recipe pair
-- under that lock, so the pin is the recipe current at allocation.
CREATE OR REPLACE FUNCTION paperclip_assign_heartbeat_run_join()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  bound_issue_id uuid := NEW."issue_id";
  allocated_number integer;
  allocated_key text;
  issue_recipe_id text;
  issue_recipe_version integer;
  original_recipe_id text;
  original_recipe_version integer;
BEGIN
  NEW."run_number" := NULL;
  NEW."issue_key" := NULL;
  NEW."recipe_id" := NULL;
  NEW."recipe_version" := NULL;

  -- The existing heartbeat_runs_set_scope_kind BEFORE INSERT trigger runs
  -- first (alphabetical order) and canonicalizes the durable issue binding.
  -- Join metadata follows the same binding as issue read permissions.
  -- A company run must not expose an issue key via its predecessor.
  IF NEW."scope_kind" <> 'issue' OR bound_issue_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- An unkeyed issue (identifier is null, for example a standing chat) has no
  -- numbered execution.
  UPDATE "issues"
  SET "run_counter" = "run_counter" + 1
  WHERE "id" = bound_issue_id
    AND "company_id" = NEW."company_id"
    AND "identifier" IS NOT NULL
  RETURNING "run_counter", "identifier", "recipe_id", "recipe_version"
  INTO allocated_number, allocated_key, issue_recipe_id, issue_recipe_version;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  NEW."run_number" := allocated_number;
  NEW."issue_key" := allocated_key;
  NEW."recipe_id" := issue_recipe_id;
  NEW."recipe_version" := issue_recipe_version;

  -- A retry is a new execution: it keeps the fresh ordinal above but pins the
  -- recipe the original run started with, including an absent pair. Only a
  -- same-company, same-issue predecessor can supply that pin.
  IF NEW."retry_of_run_id" IS NOT NULL THEN
    SELECT "recipe_id", "recipe_version"
    INTO original_recipe_id, original_recipe_version
    FROM "heartbeat_runs"
    WHERE "id" = NEW."retry_of_run_id"
      AND "company_id" = NEW."company_id"
      AND "issue_id" = bound_issue_id;

    IF FOUND THEN
      NEW."recipe_id" := original_recipe_id;
      NEW."recipe_version" := original_recipe_version;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;--> statement-breakpoint
-- Historical runs predate the column. They get a deterministic ordinal per
-- (company, issue) in created_at order with the run id as a tie-break, and the
-- issue identifier as their key. Their recipe history is unknown, so the pair
-- stays null; only rows the trigger sees get a pin. Rows whose issue is missing,
-- foreign or unkeyed stay null.
WITH numbered AS (
  SELECT run."id", run."company_id", run."issue_id",
    row_number() OVER (
      PARTITION BY run."company_id", run."issue_id"
      ORDER BY run."created_at", run."id"
    ) AS ordinal
  FROM "heartbeat_runs" AS run
  WHERE run."scope_kind" = 'issue' AND run."issue_id" IS NOT NULL
    AND run."run_number" IS NULL
), existing_ordinals AS (
  SELECT "company_id", "issue_id", max("run_number") AS max_ordinal
  FROM "heartbeat_runs"
  WHERE "issue_id" IS NOT NULL AND "run_number" IS NOT NULL
  GROUP BY "company_id", "issue_id"
)
UPDATE "heartbeat_runs" AS run
SET "run_number" = numbered.ordinal + greatest(issue_row."run_counter", coalesce(existing_ordinals.max_ordinal, 0)),
    "issue_key" = issue_row."identifier"
FROM numbered
JOIN "issues" AS issue_row
  ON issue_row."id" = numbered."issue_id"
  AND issue_row."company_id" = numbered."company_id"
  AND issue_row."identifier" IS NOT NULL
LEFT JOIN existing_ordinals
  ON existing_ordinals."issue_id" = numbered."issue_id"
  AND existing_ordinals."company_id" = numbered."company_id"
WHERE run."id" = numbered."id";--> statement-breakpoint
-- Keep the counter at least at the highest persisted ordinal so the next live
-- run continues the series. This re-reads the counter after the row lock, so
-- it never moves a counter a concurrent allocation already advanced.
UPDATE "issues" AS issue_row
SET "run_counter" = greatest(issue_row."run_counter", ordinals.max_ordinal)
FROM (
  SELECT run."company_id", run."issue_id", max(run."run_number") AS max_ordinal
  FROM "heartbeat_runs" AS run
  WHERE run."issue_id" IS NOT NULL AND run."run_number" IS NOT NULL
  GROUP BY run."company_id", run."issue_id"
) AS ordinals
WHERE issue_row."id" = ordinals."issue_id"
  AND issue_row."company_id" = ordinals."company_id";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "heartbeat_runs_company_issue_run_number_uq" ON "heartbeat_runs" USING btree ("company_id","issue_id","run_number") WHERE "heartbeat_runs"."run_number" is not null;--> statement-breakpoint
DROP TRIGGER IF EXISTS paperclip_heartbeat_run_join ON "heartbeat_runs";--> statement-breakpoint
CREATE TRIGGER paperclip_heartbeat_run_join
BEFORE INSERT ON "heartbeat_runs"
FOR EACH ROW EXECUTE FUNCTION paperclip_assign_heartbeat_run_join();--> statement-breakpoint
ALTER TABLE "heartbeat_runs" VALIDATE CONSTRAINT "heartbeat_runs_run_number_check";--> statement-breakpoint
ALTER TABLE "heartbeat_runs" VALIDATE CONSTRAINT "heartbeat_runs_recipe_pair_check";--> statement-breakpoint
ALTER TABLE "heartbeat_runs" VALIDATE CONSTRAINT "heartbeat_runs_recipe_version_check";--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_recipe_pair_check";--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_recipe_version_check";--> statement-breakpoint
ALTER TABLE "issues" VALIDATE CONSTRAINT "issues_run_counter_check";
