import type { Canvas, CanvasScene, CanvasSummary } from "@paperclipai/shared";
import { api } from "./client";

const collection = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/canvases`;
const item = (companyId: string, id: string) => `${collection(companyId)}/${encodeURIComponent(id)}`;
export const canvasQueries = {
  list: (companyId: string) => ["canvases", companyId] as const,
  get: (companyId: string, id: string) => ["canvas", companyId, id] as const,
};

export const canvasesApi = {
  list: (companyId: string) => api.get<CanvasSummary[]>(collection(companyId)),
  create: (companyId: string, title: string) => api.post<Canvas>(collection(companyId), { title }),
  get: (companyId: string, id: string) => api.get<Canvas>(item(companyId, id)),
  save: (companyId: string, id: string, input: { revision: number; scene: CanvasScene; title?: string }) =>
    api.patch<Pick<CanvasSummary, "revision" | "updatedAt">>(item(companyId, id), input),
};
