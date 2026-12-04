import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { heartbeatRuns, issues, personVerdicts, projects, type Db } from "@paperclipai/db";
import {
  issueRecipeIdSchema,
  issueRecipeVersionSchema,
} from "@paperclipai/shared/validators/issue";
import { HttpError, unprocessable } from "../errors.js";
import {
  findM2VerdictTrace,
  readM2LangfuseConfiguration,
  type M2LangfuseConfiguration,
  type M2VerdictRun,
  type M2VerdictTraceMatch,
} from "./m2-langfuse-verdict.js";

/**
 * A run is sampled only once it has settled; a queued or running pin has no
 * trace or verdict yet, so counting it would report work nobody has reviewed.
 */
const FINISHED_RUN_STATUSES = ["succeeded", "failed", "timed_out", "cancelled", "interrupted"] as const;
const SAMPLE_RUNS = 30;

const OBSERVATIONS_PATH = "/api/public/v2/observations";
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const MAX_OBSERVATIONS = 2_000;
const MAX_BODY_BYTES = 262_144;
const MAX_CONCURRENCY = 3;
const REMOTE_DEADLINE_MS = 10_000;

const STATS_UNAVAILABLE_MESSAGE = "Cookbook stats are unavailable.";

export type M2CookbookStatsInput = {
  companyId: string;
  recipeId: string;
  version: number;
};

export type M2CookbookStatsOptions = {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
};

/**
 * What the board may show for one pinned recipe revision. `asOf` is the read's
 * own clock, `window.runs` is the sampled run count, and every measure that
 * cannot be supported by evidence is null rather than a guess.
 */
export type M2CookbookStats = {
  costPerAcceptedCents: number | null;
  accepted: number;
  firstPass: number | null;
  asOf: string;
  source: "Langfuse";
  window: { runs: number };
};

type SampledRun = {
  id: string;
  issueId: string;
  issueKey: string;
  runNumber: number;
  agentId: string;
};

type SampledVerdict = {
  id: string;
  runId: string;
  value: "accepted" | "sent_back";
  decidedAt: number;
  traceId: string | null;
  delivered: boolean;
  runNumber: number;
  agentId: string;
};

type TraceCost =
  | { status: "priced"; totalUsd: number }
  // Missing trace, no priced generation, or a generation the provider has not
  // priced yet: the run's spend is unknown, so the cost per accepted is null.
  | { status: "unknown" };

const statsUnavailable = () => new HttpError(503, STATS_UNAVAILABLE_MESSAGE);

/**
 * The same eligibility predicate gates case projection and stats lookups.
 * A recorded privacy edge blocks the read even if its target is open.
 */
export function m2CookbookReadableIssueSql() {
  return sql`(${issues.scope} = 'board'
    and ${issues.visibility} = 'open'
    and ${issues.privacyRootIssueId} is null
    and ${issues.privacyParentIssueId} is null
    and ${issues.conversationAgentId} is null
    and ${issues.conversationUserId} is null
    and ${issues.hiddenAt} is null
    and (${issues.projectId} is null or exists (
      select 1 from ${projects} project
      where project.id = ${issues.projectId}
        and project.company_id = ${issues.companyId}
        and project.visibility = 'open'
    )))`;
}

/** Re-check one run's task with the same predicate immediately before its read. */
async function isReadableRunIssue(db: Db, companyId: string, issueId: string): Promise<boolean> {
  const [row] = await db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), m2CookbookReadableIssueSql()))
    .limit(1);
  return Boolean(row);
}

function identifier(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || !/^[\x21-\x7e]+$/.test(value)) {
    throw unprocessable(message);
  }
  return value;
}

/**
 * The recipe pin uses the shared issue-recipe rule, but the raw value must
 * already be canonical: a padded id names a different recipe and is refused
 * instead of silently trimmed into another recipe's stats.
 */
function recipeIdentifier(value: unknown): string {
  const parsed = issueRecipeIdSchema.safeParse(value);
  if (!parsed.success || parsed.data !== value) throw unprocessable("The recipe identity is invalid.");
  return parsed.data;
}

function recipeVersion(value: unknown): number {
  const parsed = issueRecipeVersionSchema.safeParse(value);
  if (!parsed.success) throw unprocessable("The recipe identity is invalid.");
  return parsed.data;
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
    throw statsUnavailable();
  }
}

async function readBoundedBody(response: Response): Promise<string> {
  try {
    if (!response.body) {
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw statsUnavailable();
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
        if (size > MAX_BODY_BYTES) throw statsUnavailable();
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw statsUnavailable();
  }
}

async function request(
  fetchImpl: typeof fetch,
  url: URL,
  authorization: string,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      signal,
      headers: {
        authorization,
        accept: "application/json",
        "user-agent": "Paperclip/1.0 (https://paperclip.ing)",
      },
    });
  } catch {
    throw statsUnavailable();
  }
}

/**
 * Total priced generation spend on one verified trace, including every retry
 * observation. Only generation rows carry spend; a generation without a finite
 * `totalCost`, or a trace with no generation, makes the whole run unknown
 * rather than contributing a guess.
 */
async function readTraceCost(
  configuration: M2LangfuseConfiguration,
  traceId: string,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<TraceCost> {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let rows = 0;
  let generations = 0;
  let totalUsd = 0;

  for (;;) {
    pages += 1;
    if (pages > MAX_PAGES) throw statsUnavailable();

    const url = new URL(OBSERVATIONS_PATH, configuration.origin);
    url.searchParams.set("traceId", traceId);
    url.searchParams.set("fields", "usage");
    url.searchParams.set("limit", String(PAGE_LIMIT));
    if (cursor) url.searchParams.set("cursor", cursor);

    const response = await request(fetchImpl, url, configuration.authorization, deadline);
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      throw statsUnavailable();
    }

    const body = record(parseJson(await readBoundedBody(response)));
    const data = body?.data;
    const meta = record(body?.meta);
    if (!body || !meta || !Array.isArray(data) || data.length > PAGE_LIMIT) throw statsUnavailable();
    rows += data.length;
    if (rows > MAX_OBSERVATIONS) throw statsUnavailable();

    for (const value of data) {
      const observation = record(value);
      if (!observation || typeof observation.type !== "string") throw statsUnavailable();
      // Only observations on the requested trace are attributable to this run.
      if (observation.traceId !== traceId) throw statsUnavailable();
      if (observation.type !== "GENERATION") continue;
      const cost = observation.totalCost;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return { status: "unknown" };
      generations += 1;
      totalUsd += cost;
    }

    const next = meta.cursor;
    if (next === undefined || next === null || next === "") break;
    if (typeof next !== "string" || seenCursors.has(next)) throw statsUnavailable();
    seenCursors.add(next);
    cursor = next;
  }

  if (generations === 0) return { status: "unknown" };
  return { status: "priced", totalUsd };
}

/**
 * A bounded worker pool: no more than `limit` reads may be in flight, and once
 * `stop` aborts no further read is started, so a provider failure does not keep
 * spending sibling requests.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  stop: AbortSignal,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      if (stop.aborted) return;
      const current = index;
      index += 1;
      if (current >= items.length) return;
      results[current] = await work(items[current]!);
    }
  });
  await Promise.all(workers);
  return results;
}

type RunRead = { run: SampledRun; trace: M2VerdictTraceMatch | null; cost: TraceCost };

async function readRun(
  db: Db,
  configuration: M2LangfuseConfiguration,
  companyId: string,
  run: SampledRun,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<RunRead | null> {
  // Access can become private between the sample and the read. Re-check right
  // before the remote lookup and drop the run rather than report on a task the
  // company no longer shares.
  if (!(await isReadableRunIssue(db, companyId, run.issueId))) return null;

  const identity: M2VerdictRun = {
    id: run.id,
    companyId,
    issueKey: run.issueKey,
    runNumber: run.runNumber,
    agentId: run.agentId,
  };
  let trace: M2VerdictTraceMatch | null;
  try {
    trace = await findM2VerdictTrace(configuration, identity, fetchImpl, deadline);
  } catch (error) {
    // No indexed trace is unknown evidence, not an outage: the run stays in the
    // window and its verdict and spend stay uncounted.
    if (error instanceof HttpError && error.status === 409) {
      return { run, trace: null, cost: { status: "unknown" } };
    }
    throw statsUnavailable();
  }

  const cost = await readTraceCost(configuration, trace.traceId, fetchImpl, deadline);
  return { run, trace, cost };
}

/** The last row per run wins: the query is ordered by decision time and id. */
function latestVerdicts(rows: readonly SampledVerdict[]): Map<string, SampledVerdict> {
  const latest = new Map<string, SampledVerdict>();
  for (const row of rows) latest.set(row.runId, row);
  return latest;
}

/**
 * Accepted Run 1 reviews over reviewed Run 1 reviews. Only the first execution
 * of a task says whether the recipe passed first time: a review of Run 2 is
 * already rework, and with no reviewed Run 1 there is nothing to divide.
 */
function firstPassFor(reviewed: readonly SampledVerdict[]): number | null {
  const firstRuns = reviewed.filter(row => row.runNumber === 1);
  if (firstRuns.length === 0) return null;
  return firstRuns.filter(row => row.value === "accepted").length / firstRuns.length;
}

/**
 * Read the board's cookbook numbers for one pinned recipe revision.
 *
 * Only the 30 most recent finished, numbered runs are sampled, and the sample
 * applies the conservative Cookbook privacy predicate in the same statement, so
 * an ineligible run never consumes one of the slots. Each sampled run is
 * re-checked and must resolve to its own exact trace before any Langfuse read.
 * A run with no trace or no priced generation keeps the sample honest by making
 * the cost null instead of zero, and an unavailable provider fails the whole
 * read rather than returning partial numbers as if they were complete.
 */
export async function readM2CookbookStats(
  db: Db,
  input: M2CookbookStatsInput,
  options: M2CookbookStatsOptions = {},
): Promise<M2CookbookStats> {
  const companyId = identifier(input?.companyId, "The company is invalid.");
  const recipeId = recipeIdentifier(input?.recipeId);
  const version = recipeVersion(input?.version);
  const now = options.now?.() ?? new Date();
  if (Number.isNaN(now.getTime())) throw unprocessable("The stats clock is invalid.");
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;

  // A stats read only ever describes the deployment's own Langfuse company.
  const configuration = readM2LangfuseConfiguration(env);
  if (!configuration || configuration.companyId !== companyId) throw statsUnavailable();

  // Privacy is decided in the same statement as the sample, so an ineligible
  // run can never consume one of the 30 slots. The task join is company-equal in
  // both directions and applies the same predicate the re-check uses.
  const candidates = await db.select({
    id: heartbeatRuns.id,
    issueId: heartbeatRuns.issueId,
    issueKey: heartbeatRuns.issueKey,
    runNumber: heartbeatRuns.runNumber,
    agentId: heartbeatRuns.agentId,
  }).from(heartbeatRuns)
    .innerJoin(issues, and(
      eq(issues.id, heartbeatRuns.issueId),
      eq(issues.companyId, heartbeatRuns.companyId),
    ))
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.recipeId, recipeId),
      eq(heartbeatRuns.recipeVersion, version),
      inArray(heartbeatRuns.status, [...FINISHED_RUN_STATUSES]),
      isNotNull(heartbeatRuns.issueId),
      isNotNull(heartbeatRuns.issueKey),
      isNotNull(heartbeatRuns.runNumber),
      m2CookbookReadableIssueSql(),
    ))
    .orderBy(
      desc(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt})`),
      desc(heartbeatRuns.id),
    ).limit(SAMPLE_RUNS);

  const sampled: SampledRun[] = [];
  for (const candidate of candidates) {
    const issueId = candidate.issueId;
    const issueKey = candidate.issueKey;
    const runNumber = candidate.runNumber;
    if (!issueId || !issueKey || runNumber === null) continue;
    sampled.push({ id: candidate.id, issueId, issueKey, runNumber, agentId: candidate.agentId });
  }

  const empty: M2CookbookStats = {
    costPerAcceptedCents: null,
    accepted: 0,
    firstPass: null,
    asOf: now.toISOString(),
    source: "Langfuse",
    window: { runs: 0 },
  };
  if (sampled.length === 0) return empty;

  const verdictRows = await db.select({
    id: personVerdicts.id,
    runId: personVerdicts.runId,
    runNumber: personVerdicts.runNumber,
    agentId: personVerdicts.agentId,
    value: personVerdicts.value,
    decidedAt: personVerdicts.decidedAt,
    traceId: personVerdicts.traceId,
    deliveredAt: personVerdicts.deliveredAt,
  }).from(personVerdicts).where(and(
    eq(personVerdicts.companyId, companyId),
    inArray(personVerdicts.runId, sampled.map(run => run.id)),
  )).orderBy(asc(personVerdicts.decidedAt), asc(personVerdicts.id));

  const verdictByRun = latestVerdicts(verdictRows.map(row => ({
    id: row.id,
    runId: row.runId,
    value: row.value,
    decidedAt: row.decidedAt.getTime(),
    traceId: row.traceId,
    delivered: row.deliveredAt !== null,
    runNumber: row.runNumber,
    agentId: row.agentId,
  })));

  // One deadline covers every read; a provider failure aborts the rest so no
  // sibling request is started or left spending after the error.
  const controller = new AbortController();
  const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(REMOTE_DEADLINE_MS)]);
  let reads: Array<RunRead | null>;
  try {
    reads = await mapWithConcurrency(sampled, MAX_CONCURRENCY, controller.signal, async (run) =>
      readRun(db, configuration, companyId, run, fetchImpl, deadline));
  } catch (error) {
    controller.abort();
    throw error;
  }
  const retained = reads.filter((read): read is RunRead => read !== null);
  if (retained.length === 0) return empty;

  const reviewed: SampledVerdict[] = [];
  let accepted = 0;
  for (const read of retained) {
    if (!read.trace) continue;
    const verdict = verdictByRun.get(read.run.id);
    // Only a delivered verdict pinned to the trace this read verified is
    // evidence, and only for the exact run ordinal and agent that wrote it.
    if (!verdict || !verdict.traceId) continue;
    if (!verdict.delivered) continue;
    if (verdict.traceId !== read.trace.traceId) continue;
    if (verdict.runNumber !== read.run.runNumber) continue;
    if (verdict.agentId !== read.run.agentId) continue;
    reviewed.push(verdict);
    if (verdict.value === "accepted") accepted += 1;
  }

  let totalUsd: number | null = 0;
  for (const read of retained) {
    if (read.cost.status !== "priced") {
      totalUsd = null;
      break;
    }
    totalUsd += read.cost.totalUsd;
  }

  return {
    costPerAcceptedCents: accepted > 0 && totalUsd !== null
      ? Math.round((totalUsd * 100) / accepted)
      : null,
    accepted,
    firstPass: firstPassFor(reviewed),
    asOf: now.toISOString(),
    source: "Langfuse",
    window: { runs: retained.length },
  };
}
