import { createHash } from "node:crypto";
import {
  personVerdictInputSchema,
  type PersonVerdictDeliveryReceipt,
  type PersonVerdictInput,
} from "@paperclipai/shared";
import { HttpError, unprocessable } from "../errors.js";

export type { PersonVerdictDeliveryReceipt } from "@paperclipai/shared";

const SCORE_NAME = "paperclip.person_verdict";
const OBSERVATIONS_PATH = "/api/public/v2/observations";
const SCORES_PATH = "/api/public/scores";
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const MAX_OBSERVATIONS = 2_000;
const MAX_OBSERVATION_BODY_BYTES = 2_000_000;
const MAX_SCORE_RESPONSE_BYTES = 65_536;
const VERDICT_DEADLINE_MS = 10_000;
const RUN_ATTRIBUTE = "attributes.paperclip.run.id";
const COMPANY_ATTRIBUTE = "attributes.paperclip.company.id";

export type M2VerdictRun = {
  id: string;
  companyId: string;
  issueId?: string;
  issueKey: string;
  runNumber: number;
  agentId: string;
};

export type M2VerdictTarget = {
  traceId: string;
  scoreId: string;
  environment?: string;
};

export type M2VerdictTransport = {
  resolveTarget(run: M2VerdictRun, decision: PersonVerdictInput, actorId: string): Promise<M2VerdictTarget>;
  postScore(
    run: M2VerdictRun,
    decision: PersonVerdictInput,
    actorId: string,
    target: M2VerdictTarget,
  ): Promise<PersonVerdictDeliveryReceipt>;
};

type RunIdentity = M2VerdictRun;

/** The M2 Langfuse deployment settings every M2 delivery surface shares. */
export type M2LangfuseConfiguration = {
  origin: string;
  companyId: string;
  authorization: string;
};

type Configuration = M2LangfuseConfiguration;

/** The exact root observation a run resolves to, with the score subject metadata. */
export type M2VerdictTraceMatch = {
  id: string;
  traceId: string;
  startTime: number;
  environment?: string;
};

type MatchingObservation = M2VerdictTraceMatch;

type ValidatedDecision = {
  value: "accepted" | "sent_back";
  note?: string;
  timestamp: string;
};

const unavailable = () => new HttpError(503, "Person verdict capture is unavailable.");
const noTrace = () => new HttpError(409, "No indexed trace was found for this run.");
const lookupExceeded = () => new HttpError(503, "Verdict trace lookup exceeded its scan limit.");
const badUpstream = () => new HttpError(502, "The observability provider rejected the verdict request.");
const timedOut = () => new HttpError(504, "The observability provider did not respond in time.");

function nonempty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && /^[\x21-\x7e]+$/.test(value)
    ? value
    : undefined;
}

function isTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const current = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (
    current.name === "TimeoutError" ||
    current.name === "AbortError" ||
    current.code === "ABORT_ERR" ||
    current.code === "UND_ERR_ABORTED"
  ) {
    return true;
  }
  return current.cause !== undefined && current.cause !== error && isTimeout(current.cause);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    /^127(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * Parse the shared deployment settings without contacting Langfuse. Returns
 * null when a setting is missing or unsafe, so each M2 surface can name its own
 * unavailable error instead of inheriting another surface's wording.
 */
export function readM2LangfuseConfiguration(env: NodeJS.ProcessEnv): M2LangfuseConfiguration | null {
  const companyId = nonempty(env.PAPERCLIP_M2_LANGFUSE_COMPANY_ID);
  const urlValue = nonempty(env.PAPERCLIP_M2_LANGFUSE_URL);
  const publicKey = nonempty(env.PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY);
  const secretKey = nonempty(env.PAPERCLIP_M2_LANGFUSE_SECRET_KEY);
  if (!companyId || !urlValue || !publicKey || !secretKey) return null;

  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  if (url.protocol === "http:" && !isLoopback(url.hostname)) return null;

  return {
    origin: url.origin,
    companyId,
    authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`,
  };
}

function readConfiguration(env: NodeJS.ProcessEnv): Configuration {
  const configuration = readM2LangfuseConfiguration(env);
  if (!configuration) throw unavailable();
  return configuration;
}

/** Check the worker's local configuration without contacting Langfuse. */
export function validateM2LangfuseVerdictConfiguration(env: NodeJS.ProcessEnv): void {
  readConfiguration(env);
}

function validateRun(run: RunIdentity): RunIdentity {
  const id = identifier(run.id);
  const companyId = identifier(run.companyId);
  const issueKey = identifier(run.issueKey);
  const agentId = identifier(run.agentId);
  if (!id || !companyId || !issueKey || !agentId) throw unprocessable("The run identity is invalid.");
  if (!Number.isSafeInteger(run.runNumber) || run.runNumber < 1) {
    throw unprocessable("The run number is invalid.");
  }
  return { id, companyId, issueKey, agentId, runNumber: run.runNumber };
}

function validateActor(actorId: string): string {
  const actor = identifier(actorId);
  if (!actor) throw unprocessable("The deciding actor is invalid.");
  return actor;
}

function validateDecision(decision: PersonVerdictInput): ValidatedDecision {
  const result = personVerdictInputSchema.safeParse(decision);
  if (!result.success) throw unprocessable("The verdict is invalid.");
  const { value, note, decidedAt } = result.data;
  return { value, timestamp: decidedAt, ...(note ? { note } : {}) };
}

async function request(
  fetchImpl: typeof fetch,
  url: URL,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal,
    });
  } catch (error) {
    if (isTimeout(error)) throw timedOut();
    throw badUpstream();
  }
}

async function readBoundedBody(response: Response, limit: number): Promise<string> {
  try {
    if (!response.body) {
      const text = await response.text();
      if (Buffer.byteLength(text) > limit) throw badUpstream();
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > limit) throw badUpstream();
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isTimeout(error)) throw timedOut();
    throw badUpstream();
  }
}

function requireUpstreamStatus(response: Response, expected: number): void {
  if (response.status === expected) return;
  void response.body?.cancel().catch(() => undefined);
  throw badUpstream();
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw badUpstream();
  }
}

function matchObservation(value: unknown, run: RunIdentity): MatchingObservation | undefined {
  const row = record(value);
  if (!row || row.sessionId !== run.issueKey) return undefined;

  // The deployed read API exposes the root flag; parentObservationId is the
  // fallback for shapes that omit it. An explicit false always loses.
  const isRoot = row.isRootObservation;
  if (isRoot !== true && !(isRoot === undefined && row.parentObservationId === null)) {
    return undefined;
  }

  const metadata = record(row.metadata);
  if (!metadata) return undefined;
  if (metadata.runNumber !== run.runNumber) return undefined;
  if (metadata.agentId !== run.agentId) return undefined;
  if (metadata[RUN_ATTRIBUTE] !== run.id) return undefined;
  if (metadata[COMPANY_ATTRIBUTE] !== run.companyId) return undefined;

  const id = identifier(row.id);
  const traceId = identifier(row.traceId);
  const startTime = typeof row.startTime === "string" ? Date.parse(row.startTime) : Number.NaN;
  if (!id || !traceId || !Number.isFinite(startTime)) return undefined;

  const environment = nonempty(typeof row.environment === "string" ? row.environment : undefined);
  return { id, traceId, startTime, ...(environment ? { environment } : {}) };
}

function latestMatch(matches: MatchingObservation[]): MatchingObservation | undefined {
  const descending = (left: string, right: string) =>
    left === right ? 0 : left < right ? 1 : -1;
  return [...matches].sort((left, right) =>
    right.startTime - left.startTime ||
    descending(left.id, right.id) ||
    descending(left.traceId, right.traceId))[0];
}

async function findTrace(
  configuration: Configuration,
  run: RunIdentity,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<MatchingObservation> {
  const matches: MatchingObservation[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let rows = 0;
  const filter = JSON.stringify([
    { type: "stringObject", column: "metadata", key: RUN_ATTRIBUTE, operator: "=", value: run.id },
    { type: "stringObject", column: "metadata", key: COMPANY_ATTRIBUTE, operator: "=", value: run.companyId },
  ]);

  for (;;) {
    pages += 1;
    if (pages > MAX_PAGES) throw lookupExceeded();

    const url = new URL(OBSERVATIONS_PATH, configuration.origin);
    url.searchParams.set("sessionId", run.issueKey);
    url.searchParams.set("isRootObservation", "true");
    url.searchParams.set("filter", filter);
    url.searchParams.set("fields", "basic,metadata,trace_context");
    url.searchParams.set("limit", String(PAGE_LIMIT));
    if (cursor) url.searchParams.set("cursor", cursor);

    const response = await request(fetchImpl, url, {
      method: "GET",
      headers: {
        authorization: configuration.authorization,
        accept: "application/json",
        "user-agent": "Paperclip/1.0 (https://paperclip.ing)",
      },
    }, deadline);
    requireUpstreamStatus(response, 200);

    const body = record(parseJson(await readBoundedBody(response, MAX_OBSERVATION_BODY_BYTES)));
    const data = body?.data;
    if (!body || !Array.isArray(data) || data.length > PAGE_LIMIT) throw badUpstream();
    rows += data.length;
    if (rows > MAX_OBSERVATIONS) throw lookupExceeded();

    for (const row of data) {
      const match = matchObservation(row, run);
      if (match) matches.push(match);
    }

    const metadata = record(body.meta);
    const rawCursor = metadata?.cursor ?? metadata?.nextCursor ?? body.cursor ?? body.nextCursor;
    if (rawCursor === undefined || rawCursor === null || rawCursor === "") break;
    if (typeof rawCursor !== "string") throw badUpstream();
    if (seenCursors.has(rawCursor)) throw badUpstream();
    seenCursors.add(rawCursor);
    cursor = rawCursor;
  }

  const match = latestMatch(matches);
  if (!match) throw noTrace();
  return match;
}

/**
 * The exact company/issue/run/agent root-observation join used for verdict
 * delivery. Shared, unchanged, with the issue score reader so both surfaces
 * resolve a run's trace identically.
 */
export async function findM2VerdictTrace(
  configuration: M2LangfuseConfiguration,
  run: M2VerdictRun,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<M2VerdictTraceMatch> {
  return findTrace(configuration, run, fetchImpl, deadline);
}

function scoreId(run: RunIdentity, decision: ValidatedDecision, actorId: string, traceId: string): string {
  return createHash("sha256")
    .update(JSON.stringify({
      runId: run.id,
      actorId,
      decidedAt: decision.timestamp,
      value: decision.value,
      note: decision.note ?? null,
      traceId,
    }))
    .digest("hex");
}

function validateTarget(target: M2VerdictTarget): M2VerdictTarget {
  const traceId = identifier(target.traceId);
  const id = identifier(target.scoreId);
  if (!traceId || !id) throw unprocessable("The verdict target is invalid.");
  const environment = nonempty(target.environment);
  return { traceId, scoreId: id, ...(environment ? { environment } : {}) };
}

async function resolveTargetWith(
  configuration: Configuration,
  run: RunIdentity,
  decision: ValidatedDecision,
  actorId: string,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<M2VerdictTarget> {
  const trace = await findTrace(configuration, run, fetchImpl, deadline);
  return {
    traceId: trace.traceId,
    scoreId: scoreId(run, decision, actorId, trace.traceId),
    ...(trace.environment ? { environment: trace.environment } : {}),
  };
}

async function postScoreWith(
  configuration: Configuration,
  run: RunIdentity,
  decision: ValidatedDecision,
  _actorId: string,
  target: M2VerdictTarget,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<PersonVerdictDeliveryReceipt> {
  const payload = [{
    id: target.scoreId,
    traceId: target.traceId,
    name: SCORE_NAME,
    value: decision.value,
    dataType: "CATEGORICAL",
    ...(decision.note ? { comment: decision.note } : {}),
    metadata: { source: "person" },
    timestamp: decision.timestamp,
    ...(target.environment ? { environment: target.environment } : {}),
  }];

  const response = await request(fetchImpl, new URL(SCORES_PATH, configuration.origin), {
    method: "POST",
    headers: {
      authorization: configuration.authorization,
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "Paperclip/1.0 (https://paperclip.ing)",
    },
    body: JSON.stringify(payload),
  }, deadline);
  requireUpstreamStatus(response, 202);

  const acknowledgement = record(parseJson(await readBoundedBody(response, MAX_SCORE_RESPONSE_BYTES)));
  if (acknowledgement?.message !== "Accepted") throw badUpstream();

  return {
    scoreId: target.scoreId,
    traceId: target.traceId,
    issueKey: run.issueKey,
    runNumber: run.runNumber,
  };
}

export type M2VerdictWriter = M2VerdictTransport & {
  write(
    run: M2VerdictRun,
    decision: PersonVerdictInput,
    actorId: string,
  ): Promise<PersonVerdictDeliveryReceipt>;
};

export function createM2LangfuseVerdicts(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): M2VerdictWriter {
  function configurationFor(run: RunIdentity): Configuration {
    const configuration = readConfiguration(env);
    if (configuration.companyId !== run.companyId) throw unavailable();
    return configuration;
  }

  return {
    async write(run, decision, actorId) {
      const identity = validateRun(run);
      const validated = validateDecision(decision);
      const actor = validateActor(actorId);
      const configuration = configurationFor(identity);
      const deadline = AbortSignal.timeout(VERDICT_DEADLINE_MS);
      const target = await resolveTargetWith(configuration, identity, validated, actor, fetchImpl, deadline);
      return postScoreWith(configuration, identity, validated, actor, target, fetchImpl, deadline);
    },

    async resolveTarget(run, decision, actorId) {
      const identity = validateRun(run);
      const validated = validateDecision(decision);
      const actor = validateActor(actorId);
      const configuration = configurationFor(identity);
      const deadline = AbortSignal.timeout(VERDICT_DEADLINE_MS);
      return resolveTargetWith(configuration, identity, validated, actor, fetchImpl, deadline);
    },

    async postScore(run, decision, actorId, target) {
      const identity = validateRun(run);
      const validated = validateDecision(decision);
      const actor = validateActor(actorId);
      const pinned = validateTarget(target);
      const configuration = configurationFor(identity);
      const deadline = AbortSignal.timeout(VERDICT_DEADLINE_MS);
      return postScoreWith(configuration, identity, validated, actor, pinned, fetchImpl, deadline);
    },
  };
}
