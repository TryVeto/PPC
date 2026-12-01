import { pgTable, uuid, text, timestamp, index, jsonb } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * One row per task that Jev has labelled, so it labels each task once and
 * people can see which labels came from Jev. Removing a label by hand is never
 * undone by Jev.
 */
export const issueAutoLabels = pgTable(
  "issue_auto_labels",
  {
    issueId: uuid("issue_id").primaryKey().references(() => issues.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** "labeled" when Jev added at least one label, "none" when nothing fit. */
    status: text("status").notNull(),
    labelIds: jsonb("label_ids").$type<string[]>().notNull().default([]),
    decisionInvocationId: uuid("decision_invocation_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("issue_auto_labels_company_idx").on(table.companyId, table.createdAt),
  }),
);
