import type { WorkflowGraph } from "@paperclipai/shared";
import { api } from "./client";

interface WorkflowSummary { id: string; name: string }
export interface Workflow extends WorkflowSummary { graph: WorkflowGraph | null; prompt: string }
type GraphWrite = { name: string; graph: WorkflowGraph };

export const workflowsApi = {
  list: (companyId: string, offset: number) => api.get<WorkflowSummary[]>(`/companies/${companyId}/workflows?limit=50&offset=${offset}`),
  get: (id: string) => api.get<Workflow>(`/workflows/${id}`),
  create: (companyId: string, input: GraphWrite) => api.post<Omit<Workflow, "prompt">>(`/companies/${companyId}/workflows`, input),
  update: (id: string, input: GraphWrite) => api.patch<Omit<Workflow, "prompt">>(`/workflows/${id}`, input),
};
