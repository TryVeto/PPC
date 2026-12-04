import { recipeCaseInputSchema } from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../errors.js";
import { readM2LangfuseConfiguration } from "./m2-langfuse-verdict.js";

const DATASET_PREFIX = "paperclip-cases/";
const DATASET_ITEMS_PATH = "/api/public/dataset-items";
const OUTPUT_REF_PREFIX = "/api/heartbeat-runs/";
const USER_AGENT = "Paperclip/1.0 (https://paperclip.ing)";
const MAX_IDENTIFIER_LENGTH = 255;
/** Same bound the issue recipe pin enforces; the dataset name embeds it. */
const MAX_RECIPE_ID_LENGTH = 240;
const MAX_REQUEST_BYTES = 1_000_000;
const MAX_RESPONSE_BYTES = 2_000_000;
const CASE_DEADLINE_MS = 10_000;

export type M2CaseDeliveryItem = {
  id: string;
  companyId: string;
  datasetName: string;
  runId: string;
  issueKey: string;
  runNumber: number;
  recipeId: string;
  recipeVersion: number;
  input: { title: string; description: string | null };
  outputRef: string;
  note: string | null;
};

export type M2CaseTransport = {
  deliverCase(item: M2CaseDeliveryItem): Promise<void>;
};

type ValidatedCase = M2CaseDeliveryItem;

type CasePayload = {
  id: string;
  datasetName: string;
  input: { title: string; description: string | null };
  metadata: Record<string, unknown>;
};

const unavailable = () => new HttpError(503, "Case capture is unavailable.");
const invalidItem = () => unprocessable("The case item is invalid.");
const badUpstream = () => new HttpError(502, "The observability provider rejected the case request.");
const timedOut = () => new HttpError(504, "The observability provider did not respond in time.");
const mismatched = () => conflict("A different case item already exists.");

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

function identifier(value: unknown, maxLength = MAX_IDENTIFIER_LENGTH): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || !/^[\x21-\x7e]+$/.test(value)) {
    throw invalidItem();
  }
  return value;
}

/** Dataset item ids travel in the URL path, so they must be a single safe token. */
function itemId(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_IDENTIFIER_LENGTH || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) {
    throw invalidItem();
  }
  return value;
}

function validateItem(item: M2CaseDeliveryItem): ValidatedCase {
  const id = itemId(item.id);
  const companyId = identifier(item.companyId);
  const runId = identifier(item.runId);
  const issueKey = identifier(item.issueKey);
  const recipeId = identifier(item.recipeId, MAX_RECIPE_ID_LENGTH);
  if (!Number.isSafeInteger(item.runNumber) || item.runNumber < 1) throw invalidItem();
  if (!Number.isSafeInteger(item.recipeVersion) || item.recipeVersion < 1) throw invalidItem();

  // The dataset and the reference are server-derived from the run's pin; a
  // mismatch means the row is lying about what it delivers, so refuse it.
  const datasetName = `${DATASET_PREFIX}${recipeId}`;
  if (item.datasetName !== datasetName) throw invalidItem();
  const outputRef = identifier(item.outputRef);
  if (outputRef !== `${OUTPUT_REF_PREFIX}${runId}`) throw invalidItem();

  const input: unknown = item.input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalidItem();
  const { title, description } = input as { title?: unknown; description?: unknown };
  if (typeof title !== "string" || title.trim().length === 0) throw invalidItem();
  if (description !== null && typeof description !== "string") throw invalidItem();

  const note = recipeCaseInputSchema.safeParse({ note: item.note ?? undefined });
  if (!note.success) throw invalidItem();

  return {
    id,
    companyId,
    datasetName,
    runId,
    issueKey,
    runNumber: item.runNumber,
    recipeId,
    recipeVersion: item.recipeVersion,
    input: { title, description: description as string | null },
    outputRef,
    note: note.data.note ?? null,
  };
}

function payloadFor(item: ValidatedCase): CasePayload {
  return {
    id: item.id,
    datasetName: item.datasetName,
    input: { title: item.input.title, description: item.input.description },
    metadata: {
      companyId: item.companyId,
      runId: item.runId,
      issueKey: item.issueKey,
      runNumber: item.runNumber,
      recipeId: item.recipeId,
      recipeVersion: item.recipeVersion,
      outputRef: item.outputRef,
      ...(item.note ? { note: item.note } : {}),
    },
  };
}

function serialize(payload: CasePayload): string {
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch {
    throw invalidItem();
  }
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw invalidItem();
  return body;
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

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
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

/** Structural JSON equality, because PostgreSQL may reorder stored keys. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameJson(value, right[index]));
  }
  if (typeof left !== "object" || typeof right !== "object") return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key =>
    Object.prototype.hasOwnProperty.call(b, key) && sameJson(a[key], b[key]));
}

function matchesItem(row: Record<string, unknown>, payload: CasePayload): boolean {
  return row.id === payload.id &&
    row.datasetName === payload.datasetName &&
    row.status === "ACTIVE" &&
    row.expectedOutput === null &&
    sameJson(row.input, payload.input) &&
    sameJson(row.metadata, payload.metadata);
}

function requestHeaders(configuration: { authorization: string }, json = false): Record<string, string> {
  return {
    authorization: configuration.authorization,
    accept: "application/json",
    ...(json ? { "content-type": "application/json" } : {}),
    "user-agent": USER_AGENT,
  };
}

/**
 * Read the item by its stable id before writing, because the create endpoint
 * upserts. An exact prior item is already delivered; any other item under the
 * same id is someone else's and is never overwritten.
 */
async function deliverWith(
  configuration: { origin: string; authorization: string },
  item: ValidatedCase,
  payload: CasePayload,
  body: string,
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): Promise<void> {
  const lookupUrl = new URL(`${DATASET_ITEMS_PATH}/${encodeURIComponent(item.id)}`, configuration.origin);
  const lookup = await request(fetchImpl, lookupUrl, {
    method: "GET",
    headers: requestHeaders(configuration),
  }, deadline);

  if (lookup.status === 200) {
    const existing = record(parseJson(await readBoundedBody(lookup, MAX_RESPONSE_BYTES)));
    if (!existing) throw badUpstream();
    if (!matchesItem(existing, payload)) throw mismatched();
    return;
  }
  if (lookup.status !== 404) {
    discardBody(lookup);
    throw badUpstream();
  }
  discardBody(lookup);

  const response = await request(fetchImpl, new URL(DATASET_ITEMS_PATH, configuration.origin), {
    method: "POST",
    headers: requestHeaders(configuration, true),
    body,
  }, deadline);
  if (response.status !== 200) {
    discardBody(response);
    throw badUpstream();
  }

  const created = record(parseJson(await readBoundedBody(response, MAX_RESPONSE_BYTES)));
  if (!created || !matchesItem(created, payload)) throw badUpstream();
}

/** Check the worker's local configuration without contacting Langfuse. */
export function validateM2LangfuseCaseConfiguration(env: NodeJS.ProcessEnv): void {
  if (!readM2LangfuseConfiguration(env)) throw unavailable();
}

export function createM2LangfuseCases(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): M2CaseTransport {
  return {
    async deliverCase(item) {
      const validated = validateItem(item);
      const configuration = readM2LangfuseConfiguration(env);
      if (!configuration || configuration.companyId !== validated.companyId) throw unavailable();
      const payload = payloadFor(validated);
      const body = serialize(payload);
      const deadline = AbortSignal.timeout(CASE_DEADLINE_MS);
      await deliverWith(configuration, validated, payload, body, fetchImpl, deadline);
    },
  };
}
