import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export type UpstreamServed = {
  /** The serving vendor the provider's response reported; absent when it names none. */
  upstreamProvider: string | null;
  providerRequestId: string | null;
  /** The model id the provider's own response reported, never the configured alias. */
  observedModel: string | null;
};

const STREAM_SCAN_LIMIT = 64 * 1024;
const JSON_SCAN_LIMIT = 1024 * 1024;
const FIELD_LIMIT = 240;

function boundedField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/redacted/i.test(trimmed) || trimmed.includes("***")) return null;
  return trimmed.length > 0 && trimmed.length <= FIELD_LIMIT && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : null;
}

function servedFrom(value: unknown): UpstreamServed | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { provider, id, model } = value as Record<string, unknown>;
  const upstreamProvider = boundedField(provider);
  const observedModel = boundedField(model);
  // A model-only body is still authoritative: the configured alias never substitutes for it.
  if (upstreamProvider === null && observedModel === null) return null;
  return { upstreamProvider, providerRequestId: boundedField(id), observedModel };
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

export function createUpstreamServedTap(input: {
  contentType: string | undefined;
  contentEncoding: string | undefined;
  onServed: (served: UpstreamServed) => void;
}): Transform {
  const mode = input.contentEncoding && input.contentEncoding !== "identity" ? null
    : /^text\/event-stream\b/i.test(input.contentType ?? "") ? "stream"
      : /^application\/json\b/i.test(input.contentType ?? "") ? "json" : null;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let scanned = 0;
  let done = mode === null;
  let observed: UpstreamServed | null = null;
  let emittedKey: string | null = null;
  // Provider identity can be split across events, so merge each observation
  // instead of stopping at the first one that names only one field. Report it
  // as soon as it is read, before the bytes that carry it are forwarded.
  const emit = () => {
    const value = observed;
    if (!value) return;
    const key = `${value.upstreamProvider ?? ""}\u0000${value.providerRequestId ?? ""}\u0000${value.observedModel ?? ""}`;
    if (key === emittedKey) return;
    emittedKey = key;
    try { input.onServed({ ...value }); } catch { /* Recording never affects the response. */ }
  };
  const observe = (served: UpstreamServed | null) => {
    if (!served) return;
    observed = {
      upstreamProvider: observed?.upstreamProvider ?? served.upstreamProvider,
      providerRequestId: observed?.providerRequestId ?? served.providerRequestId,
      observedModel: observed?.observedModel ?? served.observedModel,
    };
    if (observed.upstreamProvider !== null && observed.observedModel !== null) {
      done = true;
      pending = "";
    }
    emit();
  };
  const inspect = (chunk: Buffer, end: boolean) => {
    scanned += chunk.length;
    pending += end ? decoder.end() : decoder.write(chunk);
    if (mode === "json") {
      if (scanned > JSON_SCAN_LIMIT) { done = true; pending = ""; }
      else if (end) observe(servedFrom(parse(pending)));
      return;
    }
    let newline = pending.indexOf("\n");
    while (!done && newline >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data && data !== "[DONE]") observe(servedFrom(parse(data)));
      }
      newline = pending.indexOf("\n");
    }
    if (!done && scanned > STREAM_SCAN_LIMIT) { done = true; pending = ""; }
  };
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      if (!done) {
        try { inspect(chunk, false); } catch { done = true; pending = ""; }
      }
      this.push(chunk);
      callback();
    },
    flush(callback: TransformCallback) {
      if (!done) {
        try { inspect(Buffer.alloc(0), true); } catch { /* Skip recording. */ }
      }
      emit();
      done = true;
      pending = "";
      callback();
    },
  });
}
