import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const companyGuardrailSpendReservations = pgTable("company_guardrail_spend_reservations", {
  invocationId: uuid("invocation_id").primaryKey(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  monthUtc: text("month_utc").notNull(),
  amountCents: integer("amount_cents").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("guardrail_spend_reservation_month_idx").on(table.companyId, table.monthUtc)]);

export const companyGuardrailSpendLedger = pgTable("company_guardrail_spend_ledger", {
  invocationId: uuid("invocation_id").primaryKey(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  monthUtc: text("month_utc").notNull(),
  amountCents: integer("amount_cents").notNull(),
  executedAt: timestamp("executed_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("guardrail_spend_ledger_month_idx").on(table.companyId, table.monthUtc)]);
