import { index, integer, pgTable, text, timestamp, uuid, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { PersonVerdictValue } from "@paperclipai/shared";
import { companies } from "./companies.js";

/**
 * The operator's accept or send-back decision on one run, and the delivery of
 * that decision to Langfuse, in one company-scoped row.
 *
 * The row is written before any external call, so an outage cannot lose a
 * sent-back note. `id` is the normalized-submission hash and idempotency key.
 * The worker pins `scoreId` and the destination trace before posting to Langfuse.
 * Delivery columns also hold the worker's lease and backoff state.
 *
 * `runId` and `issueId` are immutable provenance, not foreign keys: a verdict
 * outlives the run or task it describes, and the company FK is the only
 * cascade. Never update them after insert.
 */
export const personVerdicts = pgTable(
  "person_verdicts",
  {
    id: text("id").primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull(),
    issueId: uuid("issue_id").notNull(),
    issueKey: text("issue_key").notNull(),
    runNumber: integer("run_number").notNull(),
    agentId: uuid("agent_id").notNull(),
    actorId: text("actor_id").notNull(),
    value: text("value").$type<PersonVerdictValue>().notNull(),
    note: text("note"),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    traceId: text("trace_id"),
    scoreId: text("score_id"),
    traceEnvironment: text("trace_environment"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    index("person_verdicts_due_idx")
      .on(table.companyId, table.nextAttemptAt)
      .where(sql`${table.deliveredAt} is null`),
    check("person_verdicts_value_check", sql`${table.value} in ('accepted', 'sent_back')`),
    check("person_verdicts_attempts_check", sql`${table.attempts} >= 0`),
  ],
);
