// Optional Langfuse tracing for the model calls the server makes itself: fast
// responses, responsibility summaries, decision models and the prompt-injection
// classifier. Agent runs (Claude Code, Codex and other adapters) run in their own
// processes and are not covered here.
//
// Activated only when an operator sets `LANGFUSE_PUBLIC_KEY` and
// `LANGFUSE_SECRET_KEY`. When either is unset, no Langfuse package is imported,
// every call keeps AI SDK telemetry off, and nothing leaves the instance.
//
// Langfuse runs on its own isolated tracer provider, so its spans never reach
// the operator's OTLP collector (`instrumentation.ts`) and HTTP, Express and
// Postgres spans never reach Langfuse. Each traced call starts a new root trace
// for the same reason: a parent from the other provider would leave the
// Langfuse trace orphaned.
//
// Configuration (all read once at startup):
//   LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY  required to turn tracing on
//   LANGFUSE_BASE_URL (or LANGFUSE_HOST)      default https://cloud.langfuse.com
//   LANGFUSE_TRACING_ENVIRONMENT              e.g. production, staging
//   LANGFUSE_RELEASE                          default: the build or git commit
//   PAPERCLIP_LANGFUSE_RECORD_CONTENT=false   send metadata, usage and timing only,
//                                             no prompts or completions
//
// Prompts and completions pass through `redactSensitiveText` before export.
// Export is batched and asynchronous; a slow or unreachable Langfuse never
// blocks or fails a model call.

import type { Telemetry, TelemetryOptions } from "ai";
import { context as otelContext, trace as otelTrace } from "@opentelemetry/api";
import { readBuildStamp, readGitCommit } from "./instrumentation.js";
import { redactSensitiveText } from "./redaction.js";

/** Who and what a traced model call belongs to. Identifiers only, no content. */
export interface LlmTraceContext {
  /** Langfuse trace name, such as `fast-response.acknowledgement`. */
  name: string;
  companyId: string;
  /** The person the call acts for, when there is one. */
  userId?: string | null;
  /** Groups calls about one conversation, such as an issue thread. */
  sessionId?: string | null;
  tags?: string[];
  /** Short correlating identifiers (at most 200 characters each). */
  metadata?: Record<string, string | null | undefined>;
  /** The meaningful input for the trace, such as the user's message. */
  input?: unknown;
}

export type LlmTelemetryOptions = Pick<
  TelemetryOptions,
  "isEnabled" | "recordInputs" | "recordOutputs" | "functionId" | "integrations"
>;

type ObservationLevel = "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";

export interface LlmTraceOutcome {
  output?: unknown;
  level?: ObservationLevel;
  statusMessage?: string;
  metadata?: Record<string, unknown>;
}

export interface LlmGenerationRecord {
  model: string;
  input?: unknown;
  output?: unknown;
  modelParameters?: Record<string, string | number>;
  usageDetails?: Record<string, number>;
  /** Cost in US dollars, keyed like Langfuse expects (`total`). */
  costDetails?: Record<string, number>;
  level?: ObservationLevel;
  statusMessage?: string;
  metadata?: Record<string, unknown>;
}

export interface LlmTraceScope {
  /** Pass as `telemetry` to the AI SDK call. */
  telemetry: LlmTelemetryOptions;
  /** Record the call's outcome on the trace's root observation. */
  end(outcome: LlmTraceOutcome): void;
  /**
   * Record a model call the AI SDK integration cannot see (a raw HTTP call or
   * an AI SDK function without telemetry events) as a Langfuse generation.
   */
  generation<T>(name: string, run: () => Promise<T>, describe: (result: T) => LlmGenerationRecord): Promise<T>;
}

/** The AI SDK settings every call used before Langfuse: no telemetry at all. */
export const LLM_TELEMETRY_OFF: LlmTelemetryOptions = Object.freeze({
  isEnabled: false,
  recordInputs: false,
  recordOutputs: false,
});

const NOOP_SCOPE: LlmTraceScope = {
  telemetry: LLM_TELEMETRY_OFF,
  end() {},
  generation: (_name, run) => run(),
};

interface LangfuseObservation {
  update(attributes: Record<string, unknown>): unknown;
}

interface LangfuseRuntime {
  integration: Telemetry;
  recordContent: boolean;
  propagateAttributes<T>(params: Record<string, unknown>, fn: () => T): T;
  startActiveObservation<T>(
    name: string,
    fn: (observation: LangfuseObservation) => Promise<T>,
    options: { asType: "span" | "generation" },
  ): Promise<T>;
  shutdown(): Promise<void>;
}

let runtime: LangfuseRuntime | null = null;
let readyPromise: Promise<void> | null = null;
let shutdownPromise: Promise<void> | null = null;

export function llmTracingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.LANGFUSE_PUBLIC_KEY?.trim() && env.LANGFUSE_SECRET_KEY?.trim());
}

/** True once Langfuse is configured and started. */
export function llmTracingActive(): boolean {
  return runtime !== null;
}

/**
 * Start Langfuse tracing when it is configured. Call after
 * `instrumentationReady`, so an operator's OpenTelemetry SDK owns the global
 * context manager when both are on. Never throws: a failure logs once and
 * leaves every call untraced.
 */
export function initLlmTracing(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  readyPromise ??= llmTracingConfigured(env) ? bootstrap(env) : Promise.resolve();
  return readyPromise;
}

/** Flush buffered spans and stop. Idempotent; a no-op when tracing is off. */
export function shutdownLlmTracing(): Promise<void> {
  shutdownPromise ??= (async () => {
    await readyPromise;
    const current = runtime;
    runtime = null;
    if (!current) return;
    try {
      await current.shutdown();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[paperclip] Langfuse shutdown failed", err);
    }
  })();
  return shutdownPromise;
}

function maskContent(data: unknown, depth = 0): unknown {
  if (typeof data === "string") return redactSensitiveText(data);
  if (depth > 20 || data === null || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map((item) => maskContent(item, depth + 1));
  return Object.fromEntries(
    Object.entries(data as Record<string, unknown>).map(([key, value]) => [key, maskContent(value, depth + 1)]),
  );
}

type MutableAttributes = Record<string, unknown>;

function redactAttributes(attributes: MutableAttributes | undefined) {
  if (!attributes) return;
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string") attributes[key] = redactSensitiveText(value);
    else if (Array.isArray(value) && value.some((item) => typeof item === "string")) {
      attributes[key] = value.map((item) => (typeof item === "string" ? redactSensitiveText(item) : item));
    }
  }
}

/** Redact secrets in every text attribute of a finished span and of its events. */
export function redactSpanText(span: { attributes: unknown; events?: ReadonlyArray<{ attributes?: unknown }> }) {
  redactAttributes(span.attributes as MutableAttributes);
  for (const event of span.events ?? []) redactAttributes(event.attributes as MutableAttributes | undefined);
}

function definedEntries(values: Record<string, string | null | undefined> | undefined) {
  return Object.fromEntries(
    Object.entries(values ?? {}).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].length > 0 && entry[1].length <= 200),
  );
}

async function bootstrap(env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const [otel, tracing, vercel, sdkTraceBase, contextHooks] = await Promise.all([
      import("@langfuse/otel"),
      import("@langfuse/tracing"),
      import("@langfuse/vercel-ai-sdk"),
      import("@opentelemetry/sdk-trace-base"),
      import("@opentelemetry/context-async-hooks"),
    ]);

    // Langfuse nests spans and carries trace attributes through the active
    // context. Register a context manager unless the operator's OTel SDK
    // already did; then both providers share it.
    const contextManager = new contextHooks.AsyncLocalStorageContextManager();
    const ownsContextManager = otelContext.setGlobalContextManager(contextManager.enable());
    if (!ownsContextManager) contextManager.disable();

    const recordContent = env.PAPERCLIP_LANGFUSE_RECORD_CONTENT?.trim().toLowerCase() !== "false";
    const processor = new otel.LangfuseSpanProcessor({
      publicKey: env.LANGFUSE_PUBLIC_KEY!.trim(),
      secretKey: env.LANGFUSE_SECRET_KEY!.trim(),
      baseUrl: (env.LANGFUSE_BASE_URL ?? env.LANGFUSE_HOST)?.trim() || undefined,
      release: env.LANGFUSE_RELEASE?.trim() || readBuildStamp() || readGitCommit() || undefined,
      mask: ({ data }) => maskContent(data),
    });
    // Langfuse's `mask` covers only its own `langfuse.*` attributes. The AI SDK
    // integration also writes prompts and completions to OpenTelemetry GenAI
    // attributes (`gen_ai.*`), so every text attribute is redacted before export.
    const redacting: import("@opentelemetry/sdk-trace-base").SpanProcessor = {
      onStart: (span, parentContext) => processor.onStart(span, parentContext),
      onEnd: (span) => {
        redactSpanText(span);
        processor.onEnd(span);
      },
      forceFlush: () => processor.forceFlush(),
      shutdown: () => processor.shutdown(),
    };
    const provider = new sdkTraceBase.BasicTracerProvider({ spanProcessors: [redacting] });
    // Not registered globally: Langfuse spans stay on this provider only.
    tracing.setLangfuseTracerProvider(provider);
    const integration = new vercel.LangfuseVercelAiSdkIntegration({
      tracer: provider.getTracer("paperclip.llm"),
    }) as unknown as Telemetry;

    runtime = {
      integration,
      recordContent,
      propagateAttributes: (params, fn) => tracing.propagateAttributes(params, fn),
      startActiveObservation: (name, fn, options) =>
        tracing.startActiveObservation(name, fn as never, options as never) as never,
      async shutdown() {
        await Promise.race([
          provider.shutdown(),
          new Promise<void>((_, reject) => {
            const timer = setTimeout(() => reject(new Error("Langfuse shutdown timed out")), 5_000);
            timer.unref?.();
          }),
        ]);
        if (ownsContextManager) contextManager.disable();
      },
    };
    // eslint-disable-next-line no-console
    console.log(`[paperclip] Langfuse tracing on for server model calls (content ${recordContent ? "recorded, redacted" : "omitted"})`);
  } catch (err) {
    runtime = null;
    // eslint-disable-next-line no-console
    console.warn("[paperclip] LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set, but Langfuse failed to start. Continuing without it.", err);
  }
}

/**
 * Run one model call as its own Langfuse trace. Without Langfuse, or without a
 * trace context, `run` gets AI SDK telemetry off and a no-op scope, exactly as
 * before. Tracing never changes the call's result: an error in Langfuse
 * bookkeeping is swallowed, and an error from `run` propagates unchanged.
 */
export function traceLlmCall<T>(
  trace: LlmTraceContext | undefined,
  run: (scope: LlmTraceScope) => Promise<T>,
): Promise<T> {
  const rt = runtime;
  if (!rt || !trace) return run(NOOP_SCOPE);
  const content = (value: unknown) => (rt.recordContent ? value : undefined);
  const telemetry: LlmTelemetryOptions = {
    isEnabled: true,
    recordInputs: rt.recordContent,
    recordOutputs: rt.recordContent,
    functionId: trace.name,
    integrations: [rt.integration],
  };
  const attributes = {
    traceName: trace.name,
    ...(trace.userId ? { userId: trace.userId } : {}),
    ...(trace.sessionId ? { sessionId: trace.sessionId } : {}),
    ...(trace.tags?.length ? { tags: trace.tags } : {}),
    metadata: { companyId: trace.companyId, ...definedEntries(trace.metadata) },
  };
  // A new root: drop any active span from the operator's OTel provider.
  const root = otelTrace.deleteSpan(otelContext.active());
  return otelContext.with(root, () =>
    rt.propagateAttributes(attributes, () =>
      rt.startActiveObservation(trace.name, async (observation) => {
        safely(() => observation.update({ input: content(trace.input) }));
        const scope: LlmTraceScope = {
          telemetry,
          end(outcome) {
            safely(() => observation.update({ ...outcome, output: content(outcome.output) }));
          },
          generation(name, call, describe) {
            return rt.startActiveObservation(name, async (generation) => {
              const result = await call();
              safely(() => {
                const record = describe(result);
                generation.update({ ...record, input: content(record.input), output: content(record.output) });
              });
              return result;
            }, { asType: "generation" });
          },
        };
        return run(scope);
      }, { asType: "span" })));
}

/** The trace record of a provider outcome: its output or closed error code, and its billing receipt. */
export function providerOutcomeTrace(
  outcome: {
    text?: string;
    errorCode?: string;
    noProviderWork?: boolean;
    receipt: {
      costStatus: string; costCents: string | null; inputTokens: number | null;
      outputTokens: number | null; providerRequestId: string | null;
    };
  },
  output: unknown = outcome.text ?? null,
): LlmTraceOutcome {
  const { receipt } = outcome;
  return {
    output,
    ...(outcome.errorCode
      ? { level: outcome.errorCode === "invalid_output" || outcome.errorCode === "refused" ? "WARNING" : "ERROR", statusMessage: outcome.errorCode }
      : {}),
    metadata: {
      costStatus: receipt.costStatus,
      costCents: receipt.costCents,
      inputTokens: receipt.inputTokens,
      outputTokens: receipt.outputTokens,
      providerRequestId: receipt.providerRequestId,
      ...(outcome.noProviderWork ? { noProviderWork: true } : {}),
    },
  };
}

function safely(fn: () => void) {
  try {
    fn();
  } catch {
    // Observability must not change control flow.
  }
}
