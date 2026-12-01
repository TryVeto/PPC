import { createHash } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { companyJobTypeModels, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  currentAgentModel, defaultJobTypeEffort, DEFAULT_JOB_TYPE_CONFIDENCE_BAR, jobTypeDecisionRequest,
  jobTypeFallbackSchema, jobTypeModelSchema, jobTypeRuntimeConfig, parseJobTypeAnswer,
  updateJobTypeModelsSchema,
  type AiConnectionBinding, type DecisionResult, type JobTypeFallback, type JobTypeModel, type JobTypeModelsView,
  type ResolvedDefaultModel,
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

interface LegacyJobTypeDecisionRecord {
  version: 1;
  taskKey: string;
  job: JobTypeModel | null;
  reason: string;
  invocationId?: string;
}

type FallbackReason = "error" | "timeout" | "unavailable" | "low_confidence" | "hold";
type Selection = {
  job: JobTypeModel | null;
  confidence: number | null;
  fallbackReason?: FallbackReason;
  invocationId?: string;
};

interface CachedJobTypeDecisionRecord extends Omit<LegacyJobTypeDecisionRecord, "version"> {
  version: 2;
  cacheKey: string;
  source: "fresh" | "cached" | "fallback";
  selection: Selection;
  target: JobTypeFallback | null;
  chosenModel: string | null;
  chosenEffort: string | null;
  confidence: number | null;
  fallbackReason?: FallbackReason;
}
export type JobTypeDecisionRecord = LegacyJobTypeDecisionRecord | CachedJobTypeDecisionRecord;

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

type ResolveBinding = (input: RoutingInput, job: JobTypeFallback, config: Record<string, unknown>) => Promise<AiConnectionBinding>;
interface RoutingDependencies {
  settings?: (companyId: string) => Promise<UpdateJobTypeModels>;
  history?: (input: RoutingInput, cacheKey: string) => Promise<JobTypeDecisionRecord | undefined>;
  backgroundAllowed?: (companyId: string) => Promise<boolean>;
  lightDefault?: (companyId: string) => Promise<ResolvedDefaultModel>;
  decide?: ReturnType<typeof decisionModelService>["decide"];
  binding?: ResolveBinding;
}

export function companyJobTypeModelService(db: Db, deps: RoutingDependencies = {}) {
  const defaultModels = companyDefaultModelService(db);
  const decisions = decisionModelService(db);
  const backgroundAllowed = deps.backgroundAllowed ?? (async (companyId) => (await decisions.settings(companyId)).allowBackground);
  const lightDefault = deps.lightDefault ?? ((companyId) => defaultModels.resolve(companyId, "light"));

  const settings = deps.settings ?? (async (companyId: string): Promise<UpdateJobTypeModels> => {
    const [row] = await db.select().from(companyJobTypeModels).where(eq(companyJobTypeModels.companyId, companyId));
    return row ? { enabled: row.enabled, jobTypes: row.jobTypes, ...row.fallbackSettings } : { enabled: false, jobTypes: [] };
  });

  async function view(companyId: string, userId: string, canManage: boolean): Promise<JobTypeModelsView> {
    const [current, availability, connections, light] = await Promise.all([
      settings(companyId), decisions.availability(decisionContext(companyId)),
      canManage ? defaultModels.connections(companyId, userId) : [], lightDefault(companyId),
    ]);
    const connection = connections.find((choice) => choice.connectionId === light.binding?.connectionId
      && choice.grantId === light.binding?.grantId);
    return {
      ...current, canManage, availability, connections,
      lightDefault: { model: light.model, connectionName: connection?.name ?? null, hasConnection: Boolean(light.binding) },
    };
  }

  async function configure(companyId: string, userId: string, input: UpdateJobTypeModels) {
    const data = updateJobTypeModelsSchema.parse(input);
    const { enabled, jobTypes, ...fallbackSettings } = data;
    const targets = [...jobTypes, data.fallback, data.holdFallback].filter((target) => target != null);
    const choices = targets.length ? await defaultModels.connections(companyId, userId) : [];
    for (const job of targets) {
      const choice = choices.find((row) => row.connectionId === job.connectionId && row.grantId === job.grantId);
      if (!choice) throw forbidden("Choose a shared AI connection you can use");
      const model = currentAgentModel(job.model)!;
      if (choice.aiProvider !== model.aiProvider) {
        throw unprocessable(`${model.label} does not run on ${choice.name}`, { code: "incompatible_connection" });
      }
    }
    const values = { enabled, jobTypes, fallbackSettings };
    const publication = await db.transaction(async (tx) => {
      await tx.insert(companyJobTypeModels).values({ companyId, ...values })
        .onConflictDoUpdate({ target: companyJobTypeModels.companyId, set: { ...values, updatedAt: new Date() } });
      const activity = await persistActivity(tx as unknown as Db, {
        companyId, actorType: "user", actorId: userId, action: "job_type_models.configured",
        entityType: "company", entityId: companyId,
        details: {
          enabled, jobTypeCount: jobTypes.length, models: jobTypes.map((job) => job.model),
          confidenceBar: data.confidenceBar ?? DEFAULT_JOB_TYPE_CONFIDENCE_BAR,
          fallbackModel: data.fallback?.model, holdFallbackModel: data.holdFallback?.model,
        },
      });
      return activity.publication;
    });
    publishActivity(publication);
    return data;
  }

  const history = deps.history ?? (async (input: RoutingInput, cacheKey: string) => {
    const decision = sql`${heartbeatRuns.contextSnapshot} -> 'jobTypeModelDecision'`;
    const hit = sql`(${decision} ->> 'cacheKey' = ${cacheKey} AND
      (${decision} -> 'selection' ->> 'fallbackReason' IS NULL OR
        ${decision} -> 'selection' ->> 'fallbackReason' IN ('low_confidence', 'hold')))`;
    const sessionHistory = sql`(${decision} ->> 'taskKey' = ${input.taskKey} AND
      (${decision} ->> 'version' = '2' OR ${decision} ->> 'invocationId' IS NOT NULL))`;
    const [row] = await db.select({ snapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      or(
        eq(heartbeatRuns.issueId, input.issueId),
        eq(heartbeatRuns.nativeIssueId, input.issueId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
        sql`${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${input.issueId}`,
        sql`${heartbeatRuns.contextSnapshot} ->> 'taskKey' = ${input.taskKey}`,
      ),
      input.hasSession ? or(hit, sessionHistory) : hit,
    )).orderBy(sql`CASE WHEN ${hit} THEN 0 ELSE 1 END`, desc(heartbeatRuns.createdAt)).limit(1);
    return readRecord(row?.snapshot?.jobTypeModelDecision);
  });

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
    // Recovery of an admitted launch reuses its exact route, including a transient fallback.
    const retained = readRecord(input.persisted, input.taskKey);
    if (input.recovering) {
      if (!retained) return null;
      const target = retained.version === 1 ? retained.job : retained.target;
      const applied = await applyTarget(input, target);
      return { record: retained, ...applied.runtime };
    }
    if (input.humanModelOverride) return null;
    const current = await settings(input.companyId);
    if (!current.enabled || !current.jobTypes.length || !(await backgroundAllowed(input.companyId))) return null;

    const bar = current.confidenceBar ?? DEFAULT_JOB_TYPE_CONFIDENCE_BAR;
    const light = !current.fallback || !current.holdFallback ? await lightDefault(input.companyId) : null;
    const lightTarget = (hold: boolean): JobTypeFallback | null => {
      if (light?.binding?.mode !== "shared") return null;
      return {
        connectionId: light.binding.connectionId, grantId: light.binding.grantId,
        model: light.model, effort: defaultJobTypeEffort(light.model, hold),
      };
    };
    const fallback = current.fallback ?? lightTarget(false);
    const holdFallback = current.holdFallback ?? lightTarget(true);
    const policyVersion = digest([current.jobTypes, bar, fallback, holdFallback]);
    const request = jobTypeDecisionRequest(input.task, current.jobTypes);
    const cacheKey = digest([policyVersion, input.issueId, request.state]);
    const previous = cacheHit(retained, cacheKey) ? retained : await history(input, cacheKey);
    const cached = cacheHit(previous, cacheKey);
    if (input.hasSession && !previous && !retained) return null;

    let selection: Selection;
    if (cached) {
      selection = previous.selection;
    } else {
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const expired = new Promise<null>((resolve) => {
          timeout = setTimeout(() => {
            resolve(null);
            controller.abort();
          }, 8000);
          timeout.unref();
        });
        const result = await Promise.race([
          (deps.decide ?? decisions.decide)(
            { ...decisionContext(input.companyId), issueId: input.issueId }, request, controller.signal,
          ),
          expired,
        ]);
        if (result?.status === "unavailable" && result.reason === "background_disabled") return null;
        selection = selectAnswer(result, current.jobTypes, bar);
      } catch {
        selection = { job: null, confidence: null, fallbackReason: "error" };
      } finally {
        clearTimeout(timeout);
      }
    }

    const fallbackReason = selection.fallbackReason;
    const selectedTarget = fallbackReason === "hold" ? holdFallback : fallbackReason ? fallback : selection.job;
    const target = selectedTarget && {
      connectionId: selectedTarget.connectionId, grantId: selectedTarget.grantId,
      model: selectedTarget.model, effort: selectedTarget.effort,
    };
    const applied = await applyTarget(input, target);
    const reason = [
      selectionReason(selection, bar),
      applied.reason ?? (fallbackReason && !target ? "the Light jobs default has no usable connection" : null),
    ].filter(Boolean).join("; ");
    const record: CachedJobTypeDecisionRecord = {
      version: 2, taskKey: input.taskKey, cacheKey, selection,
      source: cached ? "cached" : fallbackReason ? "fallback" : "fresh",
      job: applied.runtime ? selection.job : null,
      target: applied.runtime ? target : null,
      chosenModel: applied.runtime ? target!.model : null,
      chosenEffort: applied.runtime ? target!.effort ?? null : null,
      reason, confidence: selection.confidence, fallbackReason, invocationId: selection.invocationId,
    };
    return { record, ...applied.runtime };
  }

  async function applyTarget(input: RoutingInput, target: JobTypeFallback | null) {
    if (!target) return {};
    const config = jobTypeRuntimeConfig(input.adapterType, target);
    if (!config) return { reason: `this adapter cannot run ${target.model}` };
    try {
      const binding = await resolveBinding(input, target, config);
      return { runtime: { config, binding } };
    } catch {
      return { reason: "the selected connection was unavailable" };
    }
  }

  return { view, configure, route };
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function cacheHit(record: JobTypeDecisionRecord | undefined, key: string): record is CachedJobTypeDecisionRecord {
  if (record?.version !== 2 || record.cacheKey !== key) return false;
  const reason = record.selection.fallbackReason;
  return reason === undefined || reason === "low_confidence" || reason === "hold";
}

function selectAnswer(result: DecisionResult | null, jobs: readonly JobTypeModel[], bar: number): Selection {
  if (!result || result.status !== "succeeded") {
    const fallbackReason = !result || (result.status === "failed" && result.errorCode === "timeout")
      ? "timeout" : result.status === "unavailable" ? "unavailable" : "error";
    return { job: null, confidence: null, fallbackReason, invocationId: result?.invocationId };
  }
  const safety = result.answers.safety;
  const answer = safety?.type === "choice" && safety.choice === "hold" ? safety : result.answers.jobType;
  const choice = parseJobTypeAnswer(answer, jobs);
  const value = answer?.confidence;
  const confidence = typeof value === "number" && value >= 0 && value <= 1 ? value : null;
  const selection = { job: null, confidence, invocationId: result.invocationId };
  if (choice === undefined) return { ...selection, fallbackReason: "error" };
  if (choice === "hold") return { ...selection, fallbackReason: "hold" };
  if (confidence === null || confidence < bar) return { ...selection, fallbackReason: "low_confidence" };
  return { ...selection, job: choice };
}

function selectionReason(selection: Selection, bar: number) {
  switch (selection.fallbackReason) {
    case "error": return "the decision model failed";
    case "timeout": return "the decision model timed out";
    case "unavailable": return "the decision model was unavailable";
    case "hold": return "the decision model found no safe progress";
    case "low_confidence": return selection.confidence === null
      ? "the decision model gave no confidence"
      : `decision model unsure (${selection.confidence} < ${bar})`;
    default: return selection.job ? "matched" : "no job type fit";
  }
}

function readRecord(value: unknown, taskKey?: string): JobTypeDecisionRecord | undefined {
  const record = value as JobTypeDecisionRecord | null | undefined;
  if (typeof record?.taskKey !== "string" || (taskKey !== undefined && record.taskKey !== taskKey)
    || typeof record.reason !== "string") return undefined;
  if (record.job !== null && !jobTypeModelSchema.safeParse(record.job).success) return undefined;
  if (record.version === 1) return record;
  if (record.version !== 2 || typeof record.cacheKey !== "string" || !record.selection) return undefined;
  if (record.target !== null && !jobTypeFallbackSchema.safeParse(record.target).success) return undefined;
  if (record.selection.job !== null && !jobTypeModelSchema.safeParse(record.selection.job).success) return undefined;
  return record;
}
