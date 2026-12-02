import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { CanvasScene } from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

export const canvases = pgTable("canvases", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  scene: jsonb("scene").$type<CanvasScene>().notNull().default({ elements: [], files: {} }),
  createdByUserId: text("created_by_user_id"),
  createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
  revision: integer("revision").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index("canvases_company_updated_idx").on(table.companyId, table.updatedAt),
]);
