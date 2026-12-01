import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { currentAgentModel } from "@paperclipai/shared";
import type { JobTypeDecisionRecord } from "../job-type-models.js";

export async function persistJobTypeDecision(db: Db, run: { id: string; companyId: string }, record: JobTypeDecisionRecord) {
  await db.update(heartbeatRuns).set({
    contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ jobTypeModelDecision: record })}::jsonb`,
  }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
}

export function jobTypeDecisionMessage(record: JobTypeDecisionRecord, configuredModel: string | null) {
  if (record.version === 2) {
    const model = currentAgentModel(record.chosenModel)?.label ?? record.chosenModel ?? "the harness default";
    const effort = record.chosenEffort ? ` ${record.chosenEffort}` : "";
    const cached = record.source === "cached" ? " (cached)" : "";
    if (record.job) return `Auto model: "${record.job.name}" → ${model}${effort}${cached}`;
    const fallback = record.fallbackReason && record.target ? " fallback" : "";
    return `Auto model: ${record.reason}; using${fallback} ${model}${effort}${cached}`;
  }
  const job = record.job;
  if (job) {
    return `Auto model: "${job.name}" → ${currentAgentModel(job.model)?.label ?? job.model}${job.effort ? ` at ${job.effort} effort` : ""}`;
  }
  const model = currentAgentModel(configuredModel)?.label ?? configuredModel ?? "the harness default";
  return `Auto model: ${record.reason}; using ${model}`;
}
