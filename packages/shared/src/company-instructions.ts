import { z } from "zod";
import type { AgentRole } from "./constants.js";

export const COMPANY_INSTRUCTIONS_MAX_CHARS = 20_000;

const repoInstructionFilesValue = z.enum(["off", "on"]);
export const repoInstructionFilesSchema = z.object({
  default: repoInstructionFilesValue,
  agentOverrides: z.record(z.string().uuid(), repoInstructionFilesValue),
}).strict();

export const updateCompanyInstructionsSchema = z.object({
  instructions: z.string().max(COMPANY_INSTRUCTIONS_MAX_CHARS).optional(),
  adhdMode: z.boolean().optional(),
  writingGuide: z.string().max(COMPANY_INSTRUCTIONS_MAX_CHARS).optional(),
  repoInstructionFiles: repoInstructionFilesSchema.optional(),
});

export type RepoInstructionFiles = z.infer<typeof repoInstructionFilesSchema>;
export type UpdateCompanyInstructions = z.infer<typeof updateCompanyInstructionsSchema>;

const repoInstructionRoles = new Set<AgentRole>(["cto", "engineer", "qa", "devops"]);

export function resolveRepoInstructionFiles(settings: RepoInstructionFiles, agent: { id: string; role: string }) {
  const override = settings.agentOverrides[agent.id];
  if (override !== undefined) return { value: override, source: "override" } as const;
  if (repoInstructionRoles.has(agent.role as AgentRole)) return { value: "on", source: "role" } as const;
  return { value: settings.default, source: "company" } as const;
}
