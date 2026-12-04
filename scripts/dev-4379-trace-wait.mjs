/**
 * DEV-4379 exact-trace wait helper.
 *
 * Read-only library, imported by the private retry-once runner. It never
 * fetches, writes or wakes anything: the caller injects `lookup`, and the
 * helper only decides when to ask again.
 *
 * Interface (exact)
 *
 *   waitForExactTrace({
 *     lookup,                  // async (signal: AbortSignal) => response | null
 *     matches,                 // (response) => boolean, the driver's exact predicate
 *     timeoutMs = 120000,      // hard cap over requests AND sleeps; clamped to 120s
 *     requestTimeoutMs,        // per-request abort budget, clamped to the remaining cap
 *     initialBackoffMs = 1000,
 *     maxBackoffMs = 8000,     // delays: 1s, 2s, 4s, 8s, 8s, ...
 *     now = () => performance.now(),
 *     sleep = realSleep,       // async (ms, signal) => void, test seam
 *     signal = null,           // external abort; also aborts the in-flight lookup
 *     onAttempt = null,        // (record) => void, test seam; never touches the response
 *   }) => Promise<matchedResponse>
 *
 * It resolves with the exact response object from `lookup`, unchanged, the
 * first time `matches` returns true. It adds no provider/model assertion of its
 * own; provenance and unknown stay with the caller.
 *
 * Retry matrix
 *
 *   retried: missing (no record, HTTP 404), healthy no-index, transient
 *            (HTTP 408/425/429/5xx, ECONNRESET and friends, request timeout)
 *   fatal:   auth (HTTP 401/403 or `auth: true`), malformed (unclassified
 *            throw, or a `matches` predicate that throws)
 *
 * The first check runs immediately; there is no sleep before it. A request
 * that ignores the AbortSignal still cannot exceed its budget: the race with
 * the abort timer settles and the helper moves on. When the cap is used up it
 * rejects with TraceWaitError subclasses carrying `interface`, `code`, `reason`,
 * `attempts`, `elapsedMs`, `timeoutMs` and the last outcome.
 *
 * Tests: scripts/dev-4379-trace-wait.test.mjs (injected clock, no network).
 */

export const HARD_TIMEOUT_MS = 120_000;
export const INITIAL_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 8_000;
export const REQUEST_TIMEOUT_MS = 15_000;

export const TRACE_WAIT_INTERFACE = Object.freeze({
  name: "waitForExactTrace",
  signature:
    "waitForExactTrace({ lookup, matches, timeoutMs?, requestTimeoutMs?, initialBackoffMs?, maxBackoffMs?, now?, sleep?, signal?, onAttempt? })",
  lookup: "async (signal: AbortSignal) => response | null | undefined",
  matches: "(response) => boolean; the driver's exact predicate, foreign roots return false",
  resolves: "the exact matched response, unchanged; no provider/model claim is added",
  rejects: [
    "TraceWaitExhaustedError",
    "TraceWaitAbortedError",
    "TraceWaitRejectedError",
  ],
  retried: ["missing", "no-index", "transient", "timeout"],
  fatal: ["auth", "malformed"],
  timeout:
    "timeoutMs caps requests and sleeps together and is clamped to 120000ms; the first check runs before any sleep",
  backoff: "1000ms, 2000ms, 4000ms, 8000ms, then 8000ms",
  signal: "passed to lookup; aborting it settles the in-flight request",
});

const RETRY_STATUSES = new Set(["missing", "no-index", "transient", "timeout"]);

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const AUTH_CODES = new Set(["EACCES", "EPERM"]);

export class TraceWaitError extends Error {
  constructor(message, options = {}) {
    super(message);
    const {
      code = "TRACE_WAIT_ERROR",
      reason = "error",
      attempts = 0,
      elapsedMs = 0,
      timeoutMs = HARD_TIMEOUT_MS,
      lastOutcome = null,
      cause,
    } = options;
    this.name = "TraceWaitError";
    this.code = code;
    this.reason = reason;
    this.matched = false;
    this.attempts = attempts;
    this.elapsedMs = elapsedMs;
    this.timeoutMs = timeoutMs;
    this.lastOutcome = lastOutcome;
    this.interface = TRACE_WAIT_INTERFACE;
    if (cause !== undefined) this.cause = cause;
  }
}

export class TraceWaitExhaustedError extends TraceWaitError {
  constructor(message, options = {}) {
    super(message, { ...options, code: "TRACE_WAIT_EXHAUSTED", reason: "exhausted" });
    this.name = "TraceWaitExhaustedError";
  }
}

export class TraceWaitAbortedError extends TraceWaitError {
  constructor(message, options = {}) {
    super(message, { ...options, code: "TRACE_WAIT_ABORTED", reason: "aborted" });
    this.name = "TraceWaitAbortedError";
  }
}

export class TraceWaitRejectedError extends TraceWaitError {
  constructor(message, options = {}) {
    super(message, { ...options, code: "TRACE_WAIT_REJECTED" });
    this.name = "TraceWaitRejectedError";
  }
}

function normalizeTimeoutMs(value) {
  const timeout = Number(value);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError("timeoutMs must be a positive number");
  }
  return Math.min(Math.floor(timeout), HARD_TIMEOUT_MS);
}

function normalizeBackoffMs(value, name) {
  const backoff = Number(value);
  if (!Number.isFinite(backoff) || backoff <= 0) {
    throw new RangeError(`${name} must be a positive number`);
  }
  return Math.floor(backoff);
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR" || error?.code === 20;
}

function abortError() {
  const error = new Error("trace wait aborted");
  error.name = "AbortError";
  return error;
}

function realSleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function numericStatus(value) {
  if (!value || typeof value !== "object") return null;
  for (const candidate of [value.status, value.statusCode, value.response?.status]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return null;
}

function isNoIndex(value) {
  if (!value || typeof value !== "object") return false;
  if (value.indexed === false || value.index === false) return true;
  return (
    value.status === "no-index" ||
    value.status === "no_index" ||
    value.indexState === "no-index" ||
    value.indexState === "missing"
  );
}

function statusFailure(status, label) {
  if (status === 401 || status === 403) {
    return { kind: "fatal", reason: "auth", detail: `${label} ${status}` };
  }
  if (status === 404 || status === 204) {
    return { kind: "retry", status: "missing", detail: `${label} ${status}` };
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return { kind: "retry", status: "transient", detail: `${label} ${status}` };
  }
  return { kind: "fatal", reason: "malformed", detail: `${label} ${status}` };
}

function classifyValue(value, matches) {
  if (value === null || value === undefined) {
    return { kind: "retry", status: "missing", detail: "lookup returned no record" };
  }

  let matched;
  try {
    matched = matches(value);
  } catch (error) {
    return {
      kind: "fatal",
      reason: "malformed",
      detail: `matches predicate threw: ${error?.message ?? error}`,
      error,
    };
  }
  if (matched === true) return { kind: "match", value };
  if (isNoIndex(value)) {
    return { kind: "retry", status: "no-index", detail: "healthy response, trace not indexed" };
  }

  const status = numericStatus(value);
  if (status !== null) {
    const failure = statusFailure(status, "HTTP");
    if (failure.kind === "retry") return { ...failure, detail: `${failure.detail}, no exact trace` };
    return failure;
  }
  return { kind: "retry", status: "missing", detail: "healthy response without the exact trace" };
}

function classifyError(error, { timedOut = false } = {}) {
  if (timedOut || isAbortError(error)) {
    return { kind: "retry", status: "timeout", detail: "request did not answer inside its budget" };
  }

  const status = numericStatus(error);
  if (status !== null) return statusFailure(status, "HTTP");

  if (error?.transient === true || error?.retryable === true) {
    return { kind: "retry", status: "transient", detail: "lookup marked itself transient" };
  }
  if (error?.auth === true) {
    return { kind: "fatal", reason: "auth", detail: "lookup marked itself auth" };
  }
  if (error?.malformed === true) {
    return { kind: "fatal", reason: "malformed", detail: "lookup marked itself malformed" };
  }
  const networkCode = error?.code ?? error?.cause?.code;
  if (TRANSIENT_CODES.has(networkCode)) {
    return { kind: "retry", status: "transient", detail: networkCode };
  }
  if (AUTH_CODES.has(error?.code)) {
    return { kind: "fatal", reason: "auth", detail: String(error.code) };
  }
  return {
    kind: "fatal",
    reason: "malformed",
    detail: `unclassified lookup failure: ${error?.message ?? error}`,
    error,
  };
}

async function runLookup({ lookup, matches, requestTimeoutMs, externalSignal }) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;

  const abortMarker = Symbol("trace-wait-abort");
  let finishAbort;
  const abortPromise = new Promise(resolve => { finishAbort = resolve; });
  const forwardAbort = () => {
    controller.abort(externalSignal.reason);
    finishAbort(abortMarker);
  };
  if (externalSignal) {
    if (externalSignal.aborted) forwardAbort();
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }

  const timeoutMarker = Symbol("trace-wait-timeout");
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`trace lookup exceeded ${requestTimeoutMs}ms`));
      resolve(timeoutMarker);
    }, requestTimeoutMs);
  });

  let lookupPromise;
  try {
    lookupPromise = Promise.resolve(lookup(controller.signal));
  } catch (error) {
    lookupPromise = Promise.reject(error);
  }
  // If the timer wins, this keeps a late rejection from becoming unhandled.
  lookupPromise.catch(() => {});

  try {
    const settled = await Promise.race([
      lookupPromise.then(
        (value) => ({ kind: "value", value }),
        (error) => ({ kind: "error", error }),
      ),
      timeoutPromise,
      abortPromise,
    ]);
    if (settled === abortMarker) return { kind: "retry", status: "timeout", detail: "lookup externally aborted" };
    if (settled === timeoutMarker) {
      return { kind: "retry", status: "timeout", detail: `no answer within ${requestTimeoutMs}ms` };
    }
    if (settled.kind === "error") return classifyError(settled.error, { timedOut });
    return classifyValue(settled.value, matches);
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", forwardAbort);
  }
}

function recordOf(outcome, attempt, elapsedMs, nextDelayMs) {
  const record = {
    attempt,
    matched: outcome.kind === "match",
    status: outcome.kind === "match" ? "matched" : (outcome.status ?? outcome.reason),
    detail: outcome.detail ?? null,
    elapsedMs,
    nextDelayMs,
  };
  return record;
}

export async function waitForExactTrace(options = {}) {
  const {
    lookup,
    matches,
    timeoutMs = HARD_TIMEOUT_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    initialBackoffMs = INITIAL_BACKOFF_MS,
    maxBackoffMs = MAX_BACKOFF_MS,
    now = () => performance.now(),
    sleep = realSleep,
    signal = null,
    onAttempt = null,
  } = options;

  if (typeof lookup !== "function") throw new TypeError("lookup must be a function");
  if (typeof matches !== "function") throw new TypeError("matches must be a function");
  if (typeof now !== "function") throw new TypeError("now must be a function");
  if (typeof sleep !== "function") throw new TypeError("sleep must be a function");
  if (onAttempt !== null && typeof onAttempt !== "function") {
    throw new TypeError("onAttempt must be a function or null");
  }
  if (
    signal !== null &&
    (typeof signal?.aborted !== "boolean" || typeof signal?.addEventListener !== "function")
  ) {
    throw new TypeError("signal must be an AbortSignal or null");
  }

  const cap = normalizeTimeoutMs(timeoutMs);
  const requestBudget = Math.min(normalizeTimeoutMs(requestTimeoutMs), cap);
  const initialDelay = Math.min(normalizeBackoffMs(initialBackoffMs, "initialBackoffMs"), cap);
  const maxDelay = Math.max(
    initialDelay,
    normalizeBackoffMs(maxBackoffMs, "maxBackoffMs"),
  );

  const startedAt = now();
  const deadline = startedAt + cap;
  let attempt = 0;
  let delay = initialDelay;
  let lastOutcome = null;

  const elapsed = () => Math.max(0, now() - startedAt);
  const aborted = () =>
    new TraceWaitAbortedError(`trace wait aborted after ${elapsed()}ms and ${attempt} attempt(s)`, {
      attempts: attempt,
      elapsedMs: elapsed(),
      timeoutMs: cap,
      lastOutcome,
      cause: signal?.reason,
    });

  for (;;) {
    if (signal?.aborted) throw aborted();

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new TraceWaitExhaustedError(
        `no exact trace within ${cap}ms after ${attempt} attempt(s)` +
          (lastOutcome ? `; last=${lastOutcome.status}` : ""),
        { attempts: attempt, elapsedMs: elapsed(), timeoutMs: cap, lastOutcome },
      );
    }

    attempt += 1;
    const outcome = await runLookup({
      lookup,
      matches,
      requestTimeoutMs: Math.min(requestBudget, remaining),
      externalSignal: signal,
    });

    // An external abort always wins, even if the lookup answered first.
    if (signal?.aborted) throw aborted();
    if (now() >= deadline) {
      lastOutcome = { status: "timeout", detail: "wait budget elapsed during lookup", attempt };
      continue;
    }

    if (outcome.kind === "match") {
      if (onAttempt) {
        onAttempt(recordOf(outcome, attempt, elapsed(), null));
      }
      return outcome.value;
    }

    lastOutcome = {
      status: outcome.status ?? outcome.reason,
      detail: outcome.detail ?? null,
      attempt,
    };

    if (outcome.kind === "fatal") {
      const error = new TraceWaitRejectedError(
        `${outcome.reason} while waiting for the exact trace: ${outcome.detail}`,
        {
          attempts: attempt,
          elapsedMs: elapsed(),
          timeoutMs: cap,
          lastOutcome,
          cause: outcome.error,
        },
      );
      error.reason = outcome.reason;
      if (onAttempt) {
        onAttempt(recordOf(outcome, attempt, elapsed(), null));
      }
      throw error;
    }

    const left = deadline - now();
    const waitMs = Math.min(delay, maxDelay, Math.max(0, left));
    if (onAttempt) {
      onAttempt(recordOf(outcome, attempt, elapsed(), left > 0 ? waitMs : null));
    }
    if (left <= 0) {
      throw new TraceWaitExhaustedError(
        `no exact trace within ${cap}ms after ${attempt} attempt(s); last=${lastOutcome.status}`,
        { attempts: attempt, elapsedMs: elapsed(), timeoutMs: cap, lastOutcome },
      );
    }

    const sleepController = new AbortController();
    const sleepSignal = signal ? AbortSignal.any([signal, sleepController.signal]) : sleepController.signal;
    try {
      const capReached = await Promise.race([
        Promise.resolve(sleep(waitMs, sleepSignal)).then(() => false),
        realSleep(Math.ceil(left), sleepSignal).then(() => true),
      ]);
      if (capReached) {
        throw new TraceWaitExhaustedError(`no exact trace within ${cap}ms after ${attempt} attempt(s)`, {
          attempts: attempt, elapsedMs: elapsed(), timeoutMs: cap, lastOutcome,
        });
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw aborted();
      if (error instanceof TraceWaitExhaustedError) throw error;
      throw new TraceWaitRejectedError(
        `sleep failed while waiting for the exact trace: ${error?.message ?? error}`,
        {
          attempts: attempt,
          elapsedMs: elapsed(),
          timeoutMs: cap,
          lastOutcome,
          cause: error,
        },
      );
    } finally {
      sleepController.abort();
    }
    delay = Math.min(delay * 2, maxDelay);
  }
}

export default waitForExactTrace;
