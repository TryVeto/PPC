import { and, desc, eq, sql } from "drizzle-orm";
import { companyJobTypeModels, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  currentAgentModel, jobTypeDecisionRequest, jobTypeModelSchema, jobTypeRuntimeConfig, parseJobTypeAnswer,
  updateJobTypeModelsSchema,
  type AiConnectionBinding, type JobTypeModel, type JobTypeModelsView,
  type ModelRouterTaskInput, type UpdateJobTypeModels,
} from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { aiConnectionService } from "./ai-connections.js";
import { companyDefaultModelService } from "./company-default-models.js";
import { decisionModelService, defineDecisionFeature } from "./decision-models.js";

export const jobTypeDecisionFeature = defineDecisionFeature("model_router.job_type", { background: true });

const decisionContext = (companyId: string) => ({
  companyId, feature: jobTypeDecisionFeature, actor: { type: "system" as const },
});

export interface JobTypeDecisionRecord {
  version: 1;
  taskKey: string;
  job: JobTypeModel | null;
  reason: string;
  invocationId?: string;
}

export type JobTypeRoutingOutcome = {
  record: JobTypeDecisionRecord;
  config?: Record<string, unknown>;
  binding?: AiConnectionBinding;
};

interface RoutingInput {
  companyId: string;
  agentId: string;
  issueId: string;
  taskKey: string;
  task: ModelRouterTaskInput;
  adapterType: string;
  responsibleUserId: string | null;
  humanModelOverride: boolean;
  hasSession: boolean;
  recovering: boolean;
  persisted: unknown;
}

type ChooseJob = (input: RoutingInput, jobs: readonly JobTypeModel[]) => Promise<Pick<JobTypeDecisionRecord, "job" | "reason" | "invocationId">>;
type ResolveBinding = (input: RoutingInput, job: JobTypeModel, config: Record<string, unknown>) => Promise<AiConnectionBinding>;
interface RoutingDependencies {
  settings?: (companyId: string) => Promise<UpdateJobTypeModels>;
  history?: (input: RoutingInput) => Promise<JobTypeDecisionRecord | undefined>;
  decide?: ReturnType<typeof decisionModelService>["decide"];
  binding?: ResolveBinding;
}

export function companyJobTypeModelService(db: Db, deps: RoutingDependencies = {}) {
  const defaultModels = companyDefaultModelService(db);
  const decisions = decisionModelService(db);

  const settings = deps.settings ?? (async (companyId: string): Promise<UpdateJobTypeModels> => {
    const [row] = await db.select().from(companyJobTypeModels).where(eq(companyJobTypeModels.companyId, companyId));
    return row ? { enabled: row.enabled, jobTypes: row.jobTypes } : { enabled: false, jobTypes: [] };
  });

  async function view(companyId: string, userId: string, canManage: boolean): Promise<JobTypeModelsView> {
    const [current, availability, connections] = await Promise.all([
      settings(companyId), decisions.availability(decisionContext(companyId)),
      canManage ? defaultModels.connections(companyId, userId) : [],
    ]);
    return { ...current, canManage, availability, connections };
  }

  async function configure(companyId: string, userId: string, input: UpdateJobTypeModels) {
    const data = updateJobTypeModelsSchema.parse(input);
    const choices = data.jobTypes.length ? await defaultModels.connections(companyId, userId) : [];
    for (const job of data.jobTypes) {
      const choice = choices.find((row) => row.connectionId === job.connectionId && row.grantId === job.grantId);
      if (!choice) throw forbidden("Choose a shared AI connection you can use");
      const model = currentAgentModel(job.model)!;
      if (choice.aiProvider !== model.aiProvider) {
        throw unprocessable(`${model.label} does not run on ${choice.name}`, { code: "incompatible_connection" });
      }
    }
    const publication = await db.transaction(async (tx) => {
      await tx.insert(companyJobTypeModels).values({ companyId, ...data })
        .onConflictDoUpdate({ target: companyJobTypeModels.companyId, set: { ...data, updatedAt: new Date() } });
      const activity = await persistActivity(tx as unknown as Db, {
        companyId, actorType: "user", actorId: userId, action: "job_type_models.configured",
        entityType: "company", entityId: companyId,
        details: { enabled: data.enabled, jobTypeCount: data.jobTypes.length, models: data.jobTypes.map((job) => job.model) },
      });
      return activity.publication;
    });
    publishActivity(publication);
    return data;
  }

  const history = deps.history ?? (async (input: RoutingInput) => {
    const [row] = await db.select({ snapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      sql`${heartbeatRuns.contextSnapshot} -> 'jobTypeModelDecision' ->> 'taskKey' = ${input.taskKey}`,
    )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    return readRecord(row?.snapshot?.jobTypeModelDecision, input.taskKey);
  });

  const choose: ChooseJob = async (input, jobs) => {
    const result = await (deps.decide ?? decisions.decide)(
      { ...decisionContext(input.companyId), issueId: input.issueId },
      jobTypeDecisionRequest(input.task, jobs),
      AbortSignal.timeout(8000),
    );
    if (result.status !== "succeeded") {
      return { job: null, reason: result.status === "failed" ? "the decision model failed" : "the decision model was unavailable", invocationId: result.invocationId };
    }
    const job = parseJobTypeAnswer(result.answers.jobType, jobs);
    return { job: job ?? null, reason: job === null ? "no job type fit" : job ? "matched" : "the decision model returned an invalid choice", invocationId: result.invocationId };
  };

  const resolveBinding: ResolveBinding = deps.binding ?? (async (input, job, config) => {
    const method = await defaultModels.connectionMethod(input.companyId, job.connectionId);
    if (!method) throw new Error("Job type connection is missing");
    const binding = {
      mode: "shared" as const, provider: currentAgentModel(job.model)!.aiProvider,
      method, connectionId: job.connectionId, grantId: job.grantId,
    };
    await aiConnectionService(db).select({
      companyId: input.companyId, userId: input.responsibleUserId, agentId: input.agentId,
      adapterType: input.adapterType, model: config.model, runnerProvider: config.provider, acpxAgent: config.acpxAgent, binding,
    });
    return binding;
  });

  async function route(input: RoutingInput): Promise<JobTypeRoutingOutcome | null> {
    const retained = readRecord(input.persisted, input.taskKey);
    const current = retained ? null : await settings(input.companyId);
    if (!retained && (!current?.enabled || input.recovering)) return null;
    const fallback = (reason: string, invocationId?: string) => ({
      record: { version: 1 as const, taskKey: input.taskKey, job: null, reason, ...(invocationId ? { invocationId } : {}) },
    });

    if (input.humanModelOverride && !(input.recovering && retained)) return fallback("a model is set on the task");
    const previous = retained ?? await history(input);
    if (!previous && input.hasSession) return fallback("the task already has a session");
    if (!previous && !current?.jobTypes.length) return fallback("no job types are configured");

    let selection: Awaited<ReturnType<ChooseJob>>;
    try {
      selection = previous ?? await choose(input, current!.jobTypes);
    } catch {
      return fallback("the decision model failed");
    }
    const { job, reason, invocationId } = selection;
    if (!job) return fallback(reason, invocationId);
    const config = jobTypeRuntimeConfig(input.adapterType, job);
    if (!config) return fallback(`this adapter cannot run ${job.model}`, invocationId);
    try {
      const binding = await resolveBinding(input, job, config);
      return { record: { version: 1 as const, taskKey: input.taskKey, job, reason, invocationId }, config, binding };
    } catch {
      return fallback("the job type’s connection was unavailable", invocationId);
    }
  }

  return { view, configure, route };
}

function readRecord(value: unknown, taskKey: string): JobTypeDecisionRecord | undefined {
  const record = value as Partial<JobTypeDecisionRecord> | null | undefined;
  if (record?.version !== 1 || record.taskKey !== taskKey || typeof record.reason !== "string") return undefined;
  if (record.job !== null && !jobTypeModelSchema.safeParse(record.job).success) return undefined;
  return record as JobTypeDecisionRecord;
}
