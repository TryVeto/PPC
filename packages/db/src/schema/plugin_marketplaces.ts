import { jsonb, pgTable, uuid } from "drizzle-orm/pg-core";
import type { PluginMarketplace } from "@paperclipai/shared";
import { companies } from "./companies.js";

export const pluginMarketplaces = pgTable("plugin_marketplaces", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  state: jsonb("state").$type<PluginMarketplace>().notNull(),
});
