import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";

/**
 * One operator-captured case, and the delivery of that case to Langfuse, in one
 * company-scoped row.
 *
 * The row is written before any external call, so an outage cannot lose a
 * captured case. `id` is the submission hash and idempotency key, and
 * `companyId` + `runId` are unique, so a capture is immutable: a retry reads the
 * stored row and never audits or delivers twice.
 *
 * `runId`, `issueId`, `agentId` and the recipe pin are immutable provenance, not
 * foreign keys: a case outlives the run or task it describes, and the company FK
 * is the only cascade. The server derives them from the persisted run context;
 * never accept them from a request.
 *
 * `input` is the sanitized task snapshot the reviewer saw. `note` is the
 * operator's optional remark. `outputRef` points at the reviewed run.
 * Delivery columns also hold the worker's lease and backoff state.
 */
export const recipeCases = pgTable(
  "recipe_cases",
  {
    id: text("id").primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull(),
    issueId: uuid("issue_id").notNull(),
    issueKey: text("issue_key").notNull(),
    runNumber: integer("run_number").notNull(),
    agentId: uuid("agent_id").notNull(),
    actorId: text("actor_id").notNull(),
    recipeId: text("recipe_id").notNull(),
    recipeVersion: integer("recipe_version").notNull(),
    datasetName: text("dataset_name").notNull(),
    input: jsonb("input").$type<{ title: string; description: string | null }>().notNull(),
    outputRef: text("output_ref").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("recipe_cases_company_run_uq").on(table.companyId, table.runId),
    index("recipe_cases_pending_idx")
      .on(table.companyId, table.nextAttemptAt)
      .where(sql`${table.deliveredAt} is null`),
    check("recipe_cases_run_number_check", sql`${table.runNumber} > 0`),
    check("recipe_cases_recipe_version_check", sql`${table.recipeVersion} > 0`),
    check("recipe_cases_attempts_check", sql`${table.attempts} >= 0`),
  ],
);
