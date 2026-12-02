CREATE TABLE IF NOT EXISTS "plugin_marketplaces" (
  "company_id" uuid PRIMARY KEY NOT NULL,
  "state" jsonb NOT NULL,
  CONSTRAINT "plugin_marketplaces_company_id_companies_id_fk"
    FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE CASCADE
);
