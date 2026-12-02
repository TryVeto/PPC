import { z } from "zod";
import { canvasAddSchema } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import { canvasService } from "./canvases.js";

const item = z.object({ canvasId: z.uuid() }).strict();
const add = canvasAddSchema.extend(item.shape);
export const canvasTools = {
  canvas_list: { description: "List the company's canvases by last update.", schema: z.object({}).strict() },
  canvas_get: { description: "Read a canvas as compact text with element IDs, notes, frames, card reference IDs, and arrow endpoints.", schema: item },
  canvas_add: { description: "Add a sticky note, a frame containing notes, or a PPC card to empty space. Use nearElementId from canvas_get to place the addition near existing work.", schema: add },
};

export function canvasToolDefinitions(canWrite: boolean) {
  return Object.entries(canvasTools).filter(([name]) => name !== "canvas_add" || canWrite).map(([name, tool]) => ({
    name, description: tool.description, inputSchema: z.toJSONSchema(tool.schema),
  }));
}

export async function callCanvasTool(db: Db, companyId: string, agentId: string, name: string, args: unknown) {
  const service = canvasService(db);
  switch (name) {
    case "canvas_list":
      canvasTools.canvas_list.schema.parse(args);
      return { canvases: await service.list(companyId) };
    case "canvas_get":
      return service.getText(companyId, item.parse(args).canvasId);
    case "canvas_add": {
      const { canvasId, ...content } = add.parse(args);
      return service.add(companyId, canvasId, content, { actorType: "agent", actorId: agentId, agentId });
    }
    default:
      throw new Error("Unknown canvas tool");
  }
}
