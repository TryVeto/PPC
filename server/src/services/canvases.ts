import { and, desc, eq, sql } from "drizzle-orm";
import { agents, canvases, type Db } from "@paperclipai/db";
import { canvasText, type CanvasAdd, type CanvasScene } from "@paperclipai/shared";
import { badRequest, conflict, notFound, unauthorized } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { placeCanvasContent } from "./canvas-elements.js";

type CanvasActor = { actorType: "user" | "agent"; actorId: string; agentId: string | null };

export function canvasService(db: Db) {
  const scope = (companyId: string, id: string) => and(eq(canvases.companyId, companyId), eq(canvases.id, id));
  const log = (tx: unknown, actor: CanvasActor, row: typeof canvases.$inferSelect, action: string, publications: ActivityPublication[]) =>
    logActivity(tx as Db, { ...actor, companyId: row.companyId, entityType: "canvas", entityId: row.id, action, details: { revision: row.revision } }, publications);
  async function mutate<T>(operation: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0], publications: ActivityPublication[]) => Promise<T>) {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(tx => operation(tx, publications));
    publications.forEach(publishActivity);
    return result;
  }

  async function get(companyId: string, id: string) {
    const [row] = await db.select().from(canvases).where(scope(companyId, id));
    if (!row) throw notFound("Canvas not found");
    return row;
  }

  return {
    list: (companyId: string) => db.select({
      id: canvases.id, companyId: canvases.companyId, title: canvases.title, revision: canvases.revision,
      createdByAgentId: canvases.createdByAgentId, createdByUserId: canvases.createdByUserId,
      createdAt: canvases.createdAt, updatedAt: canvases.updatedAt,
    }).from(canvases).where(eq(canvases.companyId, companyId)).orderBy(desc(canvases.updatedAt), canvases.id),
    get,
    async getText(companyId: string, id: string) {
      const { scene, ...canvas } = await get(companyId, id);
      return { ...canvas, text: canvasText(scene.elements) };
    },
    create: (companyId: string, title: string, actor: CanvasActor) => mutate(async (tx, publications) => {
      const [row] = await tx.insert(canvases).values({
        companyId, title, createdByUserId: actor.actorType === "user" ? actor.actorId : null, createdByAgentId: actor.agentId,
      }).returning();
      await log(tx, actor, row!, "canvas.created", publications);
      return row!;
    }),
    save: (companyId: string, id: string, input: { scene: CanvasScene; revision: number; title?: string }, actor: CanvasActor) =>
      mutate(async (tx, publications) => {
        const [row] = await tx.update(canvases).set({
          scene: input.scene, title: input.title, revision: sql`${canvases.revision} + 1`, updatedAt: new Date(),
        }).where(and(scope(companyId, id), eq(canvases.revision, input.revision))).returning();
        if (!row) {
          const [existing] = await tx.select({ id: canvases.id }).from(canvases).where(scope(companyId, id));
          if (!existing) throw notFound("Canvas not found");
          throw conflict("Canvas changed. Reload its latest revision.");
        }
        await log(tx, actor, row, "canvas.saved", publications);
        return { revision: row.revision, updatedAt: row.updatedAt };
      }),
    add: (companyId: string, id: string, input: CanvasAdd, actor: CanvasActor) => mutate(async (tx, publications) => {
      // The same row lock serializes placement with saves and other additions.
      const [current] = await tx.select().from(canvases).where(scope(companyId, id)).for("update");
      if (!current) throw notFound("Canvas not found");
      if (input.nearElementId && !current.scene.elements.some(item => item.id === input.nearElementId && !item.isDeleted)) {
        throw badRequest("The anchor element is no longer on this canvas.");
      }
      const [agent] = actor.agentId ? await tx.select({ id: agents.id, name: agents.name }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, actor.agentId))) : [];
      if (actor.actorType === "agent" && !agent) throw unauthorized("Canvas additions require a company agent");
      const elements = placeCanvasContent(current.scene.elements, input, agent ? { agentId: agent.id, agentName: agent.name } : null);
      const nextElements = [...current.scene.elements, ...elements];
      if (nextElements.length > 10_000) throw badRequest("This canvas has reached its element limit.");
      const [row] = await tx.update(canvases).set({
        scene: { ...current.scene, elements: nextElements }, revision: sql`${canvases.revision} + 1`, updatedAt: new Date(),
      }).where(scope(companyId, id)).returning();
      await log(tx, actor, row!, "canvas.elements_added", publications);
      return { revision: row!.revision, elementIds: elements.map(element => element.id), text: canvasText(elements) };
    }),
  };
}
