import { eq } from "drizzle-orm";
import { userWorkspacePreferences, type Db } from "@paperclipai/db";
import {
  CHAT_RAIL_PIN_LIMIT,
  ENTER_WHILE_WORKING_MODES,
  type ChatRailPreferences,
  type EnterWhileWorkingMode,
  type UpdateWorkspacePreference,
  type WorkspacePreference,
} from "@paperclipai/shared";
import { persistActivity, publishActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

function readEnterWhileWorking(value: string | null | undefined): EnterWhileWorkingMode {
  return (ENTER_WHILE_WORKING_MODES as readonly string[]).includes(value ?? "")
    ? value as EnterWhileWorkingMode
    : "steer";
}

export function workspacePreferenceService(db: Db) {
  async function get(userId: string): Promise<WorkspacePreference> {
    const row = await db.query.userWorkspacePreferences.findFirst({
      columns: {
        classicWorkspaceEnabled: true,
        timeZone: true,
        timeZoneSetByUser: true,
        preferredName: true,
        city: true,
        country: true,
        notes: true,
        enterWhileWorking: true,
        updatedAt: true,
      },
      where: eq(userWorkspacePreferences.userId, userId),
    });
    return {
      userId,
      coordinatorWorkspaceEnabled: !(row?.classicWorkspaceEnabled ?? false),
      timeZone: row?.timeZone ?? null,
      timeZoneSetByUser: row?.timeZoneSetByUser ?? false,
      preferredName: row?.preferredName ?? null,
      city: row?.city ?? null,
      country: row?.country ?? null,
      notes: row?.notes ?? null,
      enterWhileWorking: readEnterWhileWorking(row?.enterWhileWorking),
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }
  return {
    get,
    async getChatRail(companyId: string, userId: string): Promise<ChatRailPreferences> {
      const row = await db.query.userWorkspacePreferences.findFirst({
        columns: { chatRailPins: true },
        where: eq(userWorkspacePreferences.userId, userId),
      });
      return { pinnedIds: row?.chatRailPins[companyId] ?? [] };
    },
    async setChatRailPin(companyId: string, userId: string, issueId: string, pinned: boolean): Promise<ChatRailPreferences> {
      const result = await db.transaction(async tx => {
        await tx.insert(userWorkspacePreferences).values({ userId }).onConflictDoNothing();
        const [row] = await tx.select({ pins: userWorkspacePreferences.chatRailPins })
          .from(userWorkspacePreferences).where(eq(userWorkspacePreferences.userId, userId)).for("update");
        const previous = row.pins[companyId] ?? [];
        if (previous.includes(issueId) === pinned) return { pinnedIds: previous };
        const pinnedIds = pinned ? [...previous, issueId].slice(-CHAT_RAIL_PIN_LIMIT) : previous.filter(id => id !== issueId);
        await tx.update(userWorkspacePreferences).set({
          chatRailPins: { ...row.pins, [companyId]: pinnedIds },
          updatedAt: new Date(),
        }).where(eq(userWorkspacePreferences.userId, userId));
        const { publication } = await persistActivity(tx as unknown as Db, {
          companyId, actorType: "user", actorId: userId, action: "chat_rail.pins_updated",
          entityType: "user_preference", entityId: userId,
        });
        return { pinnedIds, publication };
      });
      if (result.publication) {
        try { publishActivity(result.publication); }
        catch (error) { logger.warn({ err: error }, "Could not publish chat rail preference update"); }
      }
      return { pinnedIds: result.pinnedIds };
    },
    /** Updates only the fields the caller supplied. */
    async set(companyId: string, userId: string, update: UpdateWorkspacePreference): Promise<WorkspacePreference> {
      const result = await db.transaction(async tx => {
        const txDb = tx as unknown as Db;
        const current = await workspacePreferenceService(txDb).get(userId);
        // A zone the person chose stays until they hand it back to the browser.
        // A browser report alone (no timeZoneSetByUser) never replaces it.
        const browserReportOverChoice = update.timeZone !== undefined
          && update.timeZoneSetByUser === undefined && current.timeZoneSetByUser;
        const changes = {
          ...(update.coordinatorWorkspaceEnabled === undefined ? {} : {
            coordinatorWorkspaceEnabled: update.coordinatorWorkspaceEnabled,
            classicWorkspaceEnabled: !update.coordinatorWorkspaceEnabled,
          }),
          ...(update.timeZone === undefined || browserReportOverChoice ? {} : { timeZone: update.timeZone }),
          ...(update.timeZoneSetByUser === undefined ? {} : { timeZoneSetByUser: update.timeZoneSetByUser }),
          ...(update.preferredName === undefined ? {} : { preferredName: update.preferredName }),
          ...(update.city === undefined ? {} : { city: update.city }),
          ...(update.country === undefined ? {} : { country: update.country }),
          ...(update.notes === undefined ? {} : { notes: update.notes }),
          ...(update.enterWhileWorking === undefined ? {} : { enterWhileWorking: update.enterWhileWorking }),
        };
        if (Object.keys(changes).length === 0) return { preference: current, publication: null };
        await tx.insert(userWorkspacePreferences).values({ userId, ...changes })
          .onConflictDoUpdate({
            target: userWorkspacePreferences.userId,
            set: { ...changes, updatedAt: new Date() },
          });
        const { publication } = await persistActivity(txDb, {
          companyId, actorType: "user", actorId: userId,
          action: "workspace_preferences.updated", entityType: "user_preference", entityId: userId,
        });
        return { preference: await workspacePreferenceService(txDb).get(userId), publication };
      });
      // Persistence and its audit are already committed. A live-event failure
      // must not report that the saved personal preference was rolled back.
      if (result.publication) {
        try { publishActivity(result.publication); }
        catch (error) { logger.warn({ err: error }, "Could not publish workspace preference update"); }
      }
      return result.preference;
    },
  };
}
