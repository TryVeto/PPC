import type { RepoInstructionFiles, UpdateCompanyInstructions } from "@paperclipai/shared";
import { api } from "./client";

/** Settings > Instructions: the text every agent in the company reads first on every run. */
export interface CompanyInstructions {
  companyId: string;
  instructions: string;
  adhdMode: boolean;
  writingGuide: string;
  repoInstructionFiles: RepoInstructionFiles;
  defaultWritingGuide: string;
  defaultAdapterPromptTemplate: string;
  nativeTurnGuidance: string;
  updatedAt: string | null;
  updatedByUserId: string | null;
  maxChars: number;
  adhdRules: string[];
  /** Exactly what a run receives ahead of the agent's own instructions. */
  layer: string;
  systemPrompt: { revision: string; text: string };
}

export type { UpdateCompanyInstructions };

export const companyInstructionsApi = {
  get: (companyId: string) => api.get<CompanyInstructions>(`/companies/${companyId}/instructions`),
  update: (companyId: string, input: UpdateCompanyInstructions) =>
    api.put<CompanyInstructions>(`/companies/${companyId}/instructions`, input),
};
