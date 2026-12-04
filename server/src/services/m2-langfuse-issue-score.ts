import { HttpError, unprocessable } from "../errors.js";
import {
  findM2VerdictTrace,
  readM2LangfuseConfiguration,
  type M2LangfuseConfiguration,
  type M2VerdictRun,
  type M2VerdictTraceMatch,
} from "./m2-langfuse-verdict.js";

const DEFAULT_CRITIC_SCORE_NAME = "paperclip.critic";
const PERSON_VERDICT_SCORE_NAME = "paperclip.person_verdict";
const CRITIC_SCORE_NAME_ENV = "PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME";
const SCORES_PATH = "/api/public/v3/scores";
const SCORE_PAGE_LIMIT = 100;
const MAX_SCORE_PAGES = 10;
const MAX_SCORES = 1_000;
const MAX_SCORE_NAME_LENGTH = 200;
const MAX_SCORE_BODY_BYTES = 262_144;
const SCORE_DEADLINE_MS = 10_000;
const MIN_CRITIC_SCORE = 0;
const MAX_CRITIC_SCORE = 10;

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A cached critic score and the time the critic authored it. */
export type M2IssueCriticScore = {
  score: number;
  scoreAsOf: Date;
};

export type M2IssueScoreReader = {
  /** The latest exact critic score for a run, or null when there is none yet. */
  readScore(run: M2VerdictRun): Promise<M2IssueCriticScore | null>;
};

type Configuration = M2LangfuseConfiguration;

type MatchingScore = {
  id: string;
  authoredAt: number;
  value: number;
};

const unavailable = () => new HttpError(503, "The critic score reader is unavailable.");
const badUpstream = () => new HttpError(502, "The observability provider rejected the critic score read.");
const timedOut = () => new HttpError(504, "The observability provider did not respond in time.");
const lookupExceeded = () => new HttpError(503, "Critic score lookup exceeded its scan limit.");

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && /^[\x21-\x7e]+$/.test(value)
    ? value
    : undefined;
}

function nonempty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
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

function validateRun(run: M2VerdictRun): M2VerdictRun {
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

/**
 * The exact critic score name from operator configuration. A blank setting
 * keeps the documented default; an unusable one makes the reader unavailable
 * instead of quietly accepting a differently named score. The person verdict
 * name and commas are refused: verdicts are never critic evidence, and the
 * upstream `name` filter is a comma-separated list, so a comma would widen it.
 */
function readCriticScoreName(env: NodeJS.ProcessEnv): string | null {
  const configured = nonempty(env[CRITIC_SCORE_NAME_ENV]);
  const name = configured ?? DEFAULT_CRITIC_SCORE_NAME;
  if (name.length > MAX_SCORE_NAME_LENGTH || CONTROL_CHARACTER.test(name)) return null;
  if (name.includes(",")) return null;
  if (name === PERSON_VERDICT_SCORE_NAME) return null;
  return name;
}

/** Check the worker's local critic score configuration without contacting Langfuse. */
export function validateM2IssueScoreConfiguration(env: NodeJS.ProcessEnv): void {
  if (!readM2LangfuseConfiguration(env) || !readCriticScoreName(env)) throw unavailable();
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

function safeString(value: unknown): string | undefined {
  return typeof value === "string" && !CONTROL_CHARACTER.test(value) ? value : undefined;
}

function parseScoreTimestamp(value: string): number {
  if (!ISO_TIMESTAMP.test(value) || value.slice(11, 13) === "24") throw badUpstream();
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) throw badUpstream();

  // Date.parse rolls impossible days into the following month. Validate the
  // stated local calendar date separately from its UTC offset.
  const monthEnd = new Date(`${value.slice(0, 7)}-01T00:00:00Z`);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  if (Number(value.slice(8, 10)) > monthEnd.getUTCDate()) throw badUpstream();
  return instant;
}

/**
 * A score is critic evidence only when its subject is exactly the selected
 * trace, or an observation on that trace. Langfuse attaches the critic score to
 * the evaluator (child) observation, so any observation id is accepted as long
 * as the selected trace is confirmed. An observation that omits `traceId` can
 * only be trusted when it names the exact joined root. A contradictory
 * `traceId` is never accepted, even on the root. Session and experiment
 * subjects are not evidence.
 */
function matchesSubject(subject: unknown, traceId: string, rootObservationId: string): boolean {
  const value = record(subject);
  if (!value) return false;
  if (value.kind === "trace") return identifier(value.id) === traceId;
  if (value.kind === "observation") {
    const id = identifier(value.id);
    if (!id) return false;
    if (value.traceId === undefined || value.traceId === null) return id === rootObservationId;
    return identifier(value.traceId) === traceId;
  }
  return false;
}

/**
 * Read one score row. Rows that are not the configured critic score on the
 * selected trace are ignored; a row that claims to be one but carries a
 * malformed value, timestamp or identifier fails the whole read so a cached
 * score is never replaced by untrusted data.
 */
function matchScore(
  value: unknown,
  traceId: string,
  rootObservationId: string,
  criticName: string,
): MatchingScore | undefined {
  const row = record(value);
  if (!row) throw badUpstream();
  if (row.name !== criticName) return undefined;
  if (row.dataType !== "NUMERIC") return undefined;

  const rawId = row.id;
  const rawTimestamp = row.timestamp;
  if (typeof rawId !== "string" || typeof rawTimestamp !== "string") throw badUpstream();
  if (CONTROL_CHARACTER.test(rawId) || CONTROL_CHARACTER.test(rawTimestamp)) throw badUpstream();
  const id = identifier(rawId);
  if (!id) throw badUpstream();
  const authoredAt = parseScoreTimestamp(rawTimestamp);

  if (!matchesSubject(row.subject, traceId, rootObservationId)) return undefined;

  const score = row.value;
  if (typeof score !== "number" || !Number.isFinite(score)) throw badUpstream();
  if (score < MIN_CRITIC_SCORE || score > MAX_CRITIC_SCORE) throw badUpstream();

  return { id, authoredAt, value: score };
}

/** Latest by the critic's timestamp, with the score id as a stable tie break. */
function latestScore(matches: MatchingScore[]): MatchingScore | undefined {
  const descending = (left: string, right: string) =>
    left === right ? 0 : left < right ? 1 : -1;
  return [...matches].sort((left, right) =>
    right.authoredAt - left.authoredAt ||
    descending(left.id, right.id))[0];
}

async function findLatestScore(
  configuration: Configuration,
  trace: M2VerdictTraceMatch,
  criticName: string,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<MatchingScore | undefined> {
  const matches: MatchingScore[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let rows = 0;

  for (;;) {
    pages += 1;
    if (pages > MAX_SCORE_PAGES) throw lookupExceeded();

    const url = new URL(SCORES_PATH, configuration.origin);
    url.searchParams.set("traceId", trace.traceId);
    url.searchParams.set("name", criticName);
    url.searchParams.set("dataType", "NUMERIC");
    url.searchParams.set("fields", "subject");
    url.searchParams.set("limit", String(SCORE_PAGE_LIMIT));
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

    const body = record(parseJson(await readBoundedBody(response, MAX_SCORE_BODY_BYTES)));
    const data = body?.data;
    const meta = record(body?.meta);
    if (!meta || !Array.isArray(data) || data.length > SCORE_PAGE_LIMIT) throw badUpstream();
    rows += data.length;
    if (rows > MAX_SCORES) throw lookupExceeded();

    for (const row of data) {
      const match = matchScore(row, trace.traceId, trace.id, criticName);
      if (match) matches.push(match);
    }

    const next = meta.cursor;
    if (next === undefined || next === null || next === "") break;
    if (typeof next !== "string" || !safeString(next)) throw badUpstream();
    if (seenCursors.has(next)) throw badUpstream();
    seenCursors.add(next);
    cursor = next;
  }

  return latestScore(matches);
}

export function createM2IssueScoreReader(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): M2IssueScoreReader {
  return {
    /**
     * Read-only and bounded: resolves the run's exact root observation, then
     * the latest exact critic score on that trace. A missing trace or a missing
     * score is null; a provider or payload failure throws, so the caller keeps
     * the last known cached score.
     */
    async readScore(run) {
      const identity = validateRun(run);
      const configuration = readM2LangfuseConfiguration(env);
      if (!configuration || configuration.companyId !== identity.companyId) throw unavailable();
      const criticName = readCriticScoreName(env);
      if (!criticName) throw unavailable();

      const deadline = AbortSignal.timeout(SCORE_DEADLINE_MS);
      let trace: M2VerdictTraceMatch;
      try {
        trace = await findM2VerdictTrace(configuration, identity, fetchImpl, deadline);
      } catch (error) {
        // No indexed trace yet is a missing score, not a provider failure.
        if (error instanceof HttpError && error.status === 409) return null;
        throw error;
      }

      const latest = await findLatestScore(configuration, trace, criticName, fetchImpl, deadline);
      if (!latest) return null;
      return { score: latest.value, scoreAsOf: new Date(latest.authoredAt) };
    },
  };
}
