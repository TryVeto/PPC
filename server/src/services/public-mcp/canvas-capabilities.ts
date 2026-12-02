import { canvasTools } from "../canvas-tools.js";
import { company, object, pathId, requestId, rows, type Capability } from "./contracts.js";

const collection = (companyId: unknown) => `/companies/${pathId(companyId)}/canvases`;
const item = (companyId: unknown, id: unknown) => `${collection(companyId)}/${pathId(id)}`;

export const canvasMcpCapabilities: Capability[] = [
  {
    name: "canvas_list", description: canvasTools.canvas_list.description,
    schema: canvasTools.canvas_list.schema.extend(company),
    run: async (p, a, api) => ({ canvases: rows(await api(p, "GET", collection(a.companyId))) }),
  },
  {
    name: "canvas_get", description: canvasTools.canvas_get.description,
    schema: canvasTools.canvas_get.schema.extend(company),
    run: async (p, a, api) => object(await api(p, "GET", `${item(a.companyId, a.canvasId)}?format=text`)),
  },
  {
    name: "canvas_add", description: canvasTools.canvas_add.description,
    schema: canvasTools.canvas_add.schema.extend({ ...company, requestId }), write: true,
    run: async (p, a, api) => object(await api(p, "POST", `${item(a.companyId, a.canvasId)}/add`, {
      content: a.content, nearElementId: a.nearElementId,
    })),
  },
];
