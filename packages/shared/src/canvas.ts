import { z } from "zod";

export const canvasCardKinds = ["issue", "project", "goal", "routine", "chat", "artifact", "wiki"] as const;
export const canvasCardSchema = z.object({
  kind: z.enum(canvasCardKinds),
  id: z.string().trim().min(1).max(250),
}).strict();
export type CanvasCard = z.infer<typeof canvasCardSchema>;

// Keep the editor's element fields intact. Validate the geometry and IDs used by
// server-side placement and summaries independently of the browser library.
const canvasElementSchema = z.looseObject({
  id: z.string().min(1).max(128),
  type: z.string().min(1).max(40),
  x: z.number().min(-1e9).max(1e9),
  y: z.number().min(-1e9).max(1e9),
  width: z.number().min(0).max(1e9),
  height: z.number().min(0).max(1e9),
  angle: z.number().optional(),
  isDeleted: z.boolean().optional(),
  frameId: z.string().nullable().optional(),
  customData: z.record(z.string(), z.unknown()).optional(),
});
export type CanvasElement = z.infer<typeof canvasElementSchema>;
export const canvasSceneSchema = z.object({
  elements: z.array(canvasElementSchema).max(10_000).refine(
    elements => new Set(elements.map(element => element.id)).size === elements.length,
    "Canvas element IDs must be unique",
  ),
  files: z.record(z.string(), z.unknown()),
  appState: z.object({
    viewBackgroundColor: z.string().regex(/^#[a-f\d]{3,8}$/i).optional(),
    gridSize: z.number().min(1).max(1000).optional(),
    gridStep: z.number().min(1).max(1000).optional(),
    gridModeEnabled: z.boolean().optional(),
  }).optional(),
}).strict();

export type CanvasScene = z.infer<typeof canvasSceneSchema>;
export const canvasTitleSchema = z.string().trim().min(1).max(200);
export const canvasCreateSchema = z.object({ title: canvasTitleSchema }).strict();
export const canvasSaveSchema = z.object({
  revision: z.number().int().min(0).max(2_147_483_646),
  scene: canvasSceneSchema,
  title: canvasTitleSchema.optional(),
}).strict();

const note = z.string().trim().min(1).max(480);
export const canvasContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("note"), text: note }).strict(),
  z.object({ type: z.literal("frame"), title: canvasTitleSchema, notes: z.array(note).min(1).max(12) }).strict(),
  z.object({ type: z.literal("card"), card: canvasCardSchema }).strict(),
]);
export const canvasAddSchema = z.object({
  content: canvasContentSchema,
  nearElementId: z.string().min(1).max(128).optional(),
}).strict();
export type CanvasAdd = z.infer<typeof canvasAddSchema>;

export interface CanvasSummary {
  id: string;
  companyId: string;
  title: string;
  revision: number;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Canvas extends CanvasSummary {
  scene: CanvasScene;
}

export function isCanvasHttpsUrl(value: string) {
  if (!/^https:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

// A reserved HTTPS address identifies a PPC card without loading any website.
export const canvasCardLink = "https://canvas.paperclip.invalid/card";

function bindingId(binding: unknown) {
  return binding && typeof binding === "object" && "elementId" in binding && typeof binding.elementId === "string"
    ? binding.elementId : null;
}

function elementDescription(element: CanvasElement): string {
  const card = canvasCardSchema.safeParse(element.customData?.canvasCard);
  if (element.type === "embeddable" && element.link === canvasCardLink && card.success) {
    return `Card: ${card.data.kind} ${card.data.id}`;
  }
  if (element.type === "frame" || element.type === "magicframe") {
    return `Frame: ${typeof element.name === "string" && element.name ? element.name : "Untitled"}`;
  }
  if (element.type === "text" && typeof element.text === "string") {
    const note = element.customData?.canvasRole === "note";
    const value = note && typeof element.originalText === "string" ? element.originalText : element.text;
    return `${note ? "Note" : "Text"}: ${value}`;
  }
  if (element.type === "embeddable" && typeof element.link === "string" && isCanvasHttpsUrl(element.link)) {
    return `Embed: ${element.link}`;
  }
  return element.type;
}

export function canvasText(elements: readonly CanvasElement[], selectedIds?: ReadonlySet<string>): string {
  const byId = new Map(elements.filter(element => !element.isDeleted).map(element => [element.id, element]));
  const grouped = new Map<string, CanvasElement>();
  for (const element of byId.values()) {
    if (element.customData?.canvasRole === "note" && Array.isArray(element.groupIds)) {
      for (const group of element.groupIds) if (typeof group === "string") grouped.set(group, element);
    }
  }
  const label = (id: string | null, fallback: string) => {
    const element = id ? byId.get(id) : undefined;
    const note = element && Array.isArray(element.groupIds)
      ? element.groupIds.map(group => grouped.get(group)).find(Boolean) : undefined;
    return element ? `${elementDescription(note ?? element).replace(/\s+/g, " ").slice(0, 100)} [${id}]` : fallback;
  };
  const lines: string[] = [];
  let length = 0;
  for (const element of byId.values()) {
    if (selectedIds && !selectedIds.has(element.id) && !(element.frameId && selectedIds.has(element.frameId))) continue;
    if (element.customData?.canvasRole === "label" || element.customData?.canvasRole === "note-background") continue;
    let description = elementDescription(element);
    if (element.type === "arrow") {
      const points = Array.isArray(element.points) ? element.points : [];
      const at = (point: unknown) => Array.isArray(point) && typeof point[0] === "number" && typeof point[1] === "number"
        ? `(${Math.round(element.x + point[0])}, ${Math.round(element.y + point[1])})` : "unbound";
      description = `Arrow: ${label(bindingId(element.startBinding), at(points[0]))} -> ${label(bindingId(element.endBinding), at(points.at(-1)))}`;
    }
    const frame = element.frameId ? ` (frame ${element.frameId})` : "";
    const line = `[${element.id}] ${description.replace(/\s+/g, " ").slice(0, 700)}${frame}`;
    if (length + line.length > 24_000) {
      lines.push("… additional elements omitted");
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join("\n");
}
