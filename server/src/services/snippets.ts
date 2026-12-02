import { randomUUID } from "node:crypto";
import { userWorkspacePreferences, type Db } from "@paperclipai/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Snippet, UpdateSnippets } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { persistActivity, publishActivity } from "./activity-log.js";

const defaults = [
  {
    name: "Open tasks",
    text: "Please review the conversation and give me a list of all of the open tasks as well as their status as either in progress, resolved or needs me.",
  },
  {
    name: "Agent check",
    text: "Please review all of your agents. For those that are done, mark them done. For those that are stuck, let me know why. For those that are cooking, leave them be.",
  },
  {
    name: "Codex it",
    text: "For the rest of this conversation, please write the minimal amount of code necessary. More than anything, I value your perspective and how you solve problems. For well-defined work, write a bash script that launches a Codex agent to take it all the way. Once the relevant tests, typechecks, and PR checks pass, merge the PR and deploy the merged commit with scripts/deploy/enqueue.sh without asking me again. Let the deployer build and safely restart Paperclip after active runs drain. Wait for the deployment to report healthy, verify the health endpoint, and report lost runs or any blocker.",
  },
] satisfies Omit<Snippet, "id">[];

export function snippetService(db: Db) {
  async function read(userId: string) {
    const row = await db.query.userWorkspacePreferences.findFirst({
      columns: { snippets: true },
      where: eq(userWorkspacePreferences.userId, userId),
    });
    return row?.snippets;
  }

  return {
    async get(userId: string) {
      const saved = await read(userId);
      if (saved) return { userId, ...saved };

      const initial = {
        revision: randomUUID(),
        snippets: defaults.map(snippet => ({ ...snippet, id: randomUUID() })),
      };
      const [seeded] = await db.insert(userWorkspacePreferences)
        .values({ userId, snippets: initial })
        .onConflictDoUpdate({
          target: userWorkspacePreferences.userId,
          set: { snippets: initial },
          setWhere: isNull(userWorkspacePreferences.snippets),
        })
        .returning({ snippets: userWorkspacePreferences.snippets });
      // Another request can win the seed before the upsert acquires its lock.
      const snippets = seeded?.snippets ?? await read(userId);
      if (!snippets) throw new Error("Could not initialize snippets");
      return { userId, ...snippets };
    },

    async set(companyId: string, userId: string, update: UpdateSnippets) {
      const data = { revision: randomUUID(), snippets: update.snippets };
      const { publication } = await db.transaction(async tx => {
        const [saved] = await tx.update(userWorkspacePreferences)
          .set({ snippets: data })
          .where(and(
            eq(userWorkspacePreferences.userId, userId),
            sql`${userWorkspacePreferences.snippets}->>'revision' = ${update.revision}`,
          ))
          .returning({ userId: userWorkspacePreferences.userId });
        if (!saved) throw conflict("Snippets changed. Reload them and try again.");
        return persistActivity(tx as unknown as Db, {
          companyId, actorType: "user", actorId: userId,
          action: "snippets.updated", entityType: "user_preference", entityId: userId,
        });
      });
      try { publishActivity(publication); }
      catch (error) { logger.warn({ err: error }, "Could not publish snippets update"); }
      return { userId, ...data };
    },
  };
}
