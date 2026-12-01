import { boolean, jsonb, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import type { JobTypeFallbackSettings, JobTypeModel } from "@paperclipai/shared";
import { companies } from "./companies.js";

export const companyJobTypeModels = pgTable("company_job_type_models", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  jobTypes: jsonb("job_types").$type<JobTypeModel[]>().notNull().default([]),
  fallbackSettings: jsonb("fallback_settings").$type<JobTypeFallbackSettings>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
