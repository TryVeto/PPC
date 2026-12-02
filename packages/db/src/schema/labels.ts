import { pgTable, uuid, text, timestamp, index, uniqueIndex, boolean, type AnyPgColumn } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const labels = pgTable(
  "labels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").notNull(),
    /** What the label means. Jev reads it when deciding whether a task gets this label. */
    description: text("description"),
    /** A label with children is a group; nesting is one level deep. */
    parentId: uuid("parent_id").references((): AnyPgColumn => labels.id, { onDelete: "set null" }),
    /** When false, Jev never adds this label; people still can. */
    autoApply: boolean("auto_apply").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("labels_company_idx").on(table.companyId),
    companyNameIdx: uniqueIndex("labels_company_name_idx").on(table.companyId, table.name),
    parentIdx: index("labels_parent_idx").on(table.parentId),
  }),
);
