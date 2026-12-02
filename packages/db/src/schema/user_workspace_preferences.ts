import type { UpdateSnippets } from "@paperclipai/shared";
import { boolean, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/** One presentation choice per person across companies on this instance.
 * local_trusted instances use their existing local-board principal. */
export const userWorkspacePreferences = pgTable("user_workspace_preferences", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  coordinatorWorkspaceEnabled: boolean("coordinator_workspace_enabled").notNull().default(true),
  classicWorkspaceEnabled: boolean("classic_workspace_enabled").notNull().default(false),
  /** IANA zone reported by the person's browser, used to read their times and dates. */
  timeZone: text("time_zone"),
  /** Set by the person on the Preferences page; a browser report never replaces it. */
  timeZoneSetByUser: boolean("time_zone_set_by_user").notNull().default(false),
  /** How agents should address the person. */
  preferredName: text("preferred_name"),
  city: text("city"),
  country: text("country"),
  /** Free-form context the person writes for their agents. */
  notes: text("notes"),
  /** What Enter does in a chat while the agent is working: "steer" or "queue". */
  enterWhileWorking: text("enter_while_working").notNull().default("steer"),
  chatRailPins: jsonb("chat_rail_pins").$type<Record<string, string[]>>().notNull().default({}),
  /** A null column has never been seeded. An empty list is a saved preference. */
  snippets: jsonb("snippets").$type<UpdateSnippets>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => ({
  userUq: uniqueIndex("user_workspace_preferences_user_uq").on(table.userId),
}));
