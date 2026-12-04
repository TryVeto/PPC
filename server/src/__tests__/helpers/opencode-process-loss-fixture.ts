import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

/**
 * A loopback-only OpenAI-compatible listener for the native OpenCode process
 * loss qualification. It has no upstream: every request is answered by this
 * process or deliberately held. The bearer is minted here and never leaves the
 * fixture, so a run that reaches it cannot spend on a real model provider.
 */
export type FakeOpenAiProvider = {
  baseUrl: string;
  credential: string;
  model: string;
  requests: FakeProviderRequest[];
  heldNonceRequests: () => number;
  /** Nonce-qualified requests whose SSE response is still open right now. */
  activeNonceRequests: () => number;
  waitForHeldNonce: (timeoutMs?: number) => Promise<void>;
  /** End any held SSE responses so cleanup cannot strand an OpenCode request. */
  completeAll: () => void;
  close: () => Promise<void>;
};

export type FakeProviderRequest = {
  path: string;
  authorization: string | null;
  model: string | null;
  nonceSeen: boolean;
  stream: boolean;
  receivedAt: string;
};

type HeldResponse = {
  finish: () => void;
};

export async function startFakeOpenAiProvider(input: {
  nonce: string;
  model: string;
}): Promise<FakeOpenAiProvider> {
  if (!input.nonce.trim() || !input.model.trim()) {
    throw new Error("The fixture provider needs a non-empty nonce and model");
  }
  const credential = randomBytes(32).toString("base64url");
  const requests: FakeProviderRequest[] = [];
  const held = new Set<HeldResponse>();
  const waiters = new Set<() => void>();
  let heldNonceRequests = 0;

  const notify = () => {
    for (const resolve of [...waiters]) resolve();
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      // No path other than the fixture's OpenAI-compatible completion route is
      // served. There is no redirect and no upstream fallback.
      if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
        response.writeHead(404).end();
        return;
      }
      if (request.headers.authorization !== `Bearer ${credential}`) {
        response.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        response.writeHead(400).end();
        return;
      }
      const model = typeof body.model === "string" ? body.model : null;
      if (model !== input.model) {
        response.writeHead(400).end();
        return;
      }
      const nonceSeen = JSON.stringify(body).includes(input.nonce);
      const stream = body.stream === true;
      requests.push({
        path: request.url,
        authorization: request.headers.authorization ?? null,
        model,
        nonceSeen,
        stream,
        receivedAt: new Date().toISOString(),
      });

      const sendChunk = (delta: Record<string, unknown>, finishReason: string | null) => {
        response.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-paperclip-fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: input.model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };

      if (!nonceSeen) {
        // A non-turn request (for example a title probe) is answered without
        // ever reaching OpenCode's turn machinery. It carries no nonce, so it
        // can never satisfy the qualification's held-request proof.
        if (!stream) {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            id: "chatcmpl-paperclip-fixture",
            object: "chat.completion",
            created: 1,
            model: input.model,
            choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sendChunk({ role: "assistant", content: "" }, null);
        sendChunk({}, "stop");
        response.end("data: [DONE]\n\n");
        return;
      }

      // The qualified turn request stays open. OpenCode and its runner remain
      // mid-turn until the fixture kills the proven OpenCode PID or releases it.
      heldNonceRequests += 1;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      sendChunk({ role: "assistant", content: "" }, null);
      const heldResponse: HeldResponse = {
        finish: () => {
          if (response.writableEnded) return;
          sendChunk({}, "stop");
          response.end("data: [DONE]\n\n");
        },
      };
      held.add(heldResponse);
      notify();
      await new Promise<void>((resolve) => {
        // Only the server response's close proves the peer disconnected.
        // IncomingMessage "close" is not a peer-disconnect signal here.
        response.once("close", resolve);
      }).finally(() => held.delete(heldResponse));
    })().catch(() => {
      if (!response.headersSent) response.writeHead(502).end("Fixture provider request failed");
      else response.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not bind the fixture OpenAI listener");
  }
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  return {
    baseUrl,
    credential,
    model: input.model,
    requests,
    heldNonceRequests: () => heldNonceRequests,
    activeNonceRequests: () => held.size,
    waitForHeldNonce: async (timeoutMs = 120_000) => {
      if (heldNonceRequests > 0) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(onHeld);
          reject(new Error(`No nonce-qualified model request after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        const onHeld = () => {
          if (heldNonceRequests === 0) return;
          clearTimeout(timer);
          waiters.delete(onHeld);
          resolve();
        };
        waiters.add(onHeld);
      });
    },
    completeAll: () => {
      for (const response of [...held]) response.finish();
    },
    close: async () => {
      for (const response of [...held]) response.finish();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

export type ProcessRow = {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
};

/** Every process visible to this user, with the full command line (never truncated). */
export function listProcesses(): ProcessRow[] {
  const output = execFileSync(
    "ps",
    ["-axo", "pid=,ppid=,pgid=,command=", "-ww"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      command: match[4]!,
    });
  }
  return rows;
}

export function descendantsOf(rows: ProcessRow[], rootPid: number): ProcessRow[] {
  const byParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const children = byParent.get(row.ppid) ?? [];
    children.push(row);
    byParent.set(row.ppid, children);
  }
  const found: ProcessRow[] = [];
  const queue = [...(byParent.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const row = queue.shift()!;
    found.push(row);
    queue.push(...(byParent.get(row.pid) ?? []));
  }
  return found;
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The working directory of one exact process, or null when it cannot be read. */
export function processCwd(pid: number): string | null {
  try {
    const output = execFileSync(
      "lsof",
      ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
      { encoding: "utf8", maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    for (const line of output.split("\n")) {
      if (line.startsWith("n") && line.length > 1) return line.slice(1);
    }
    return null;
  } catch {
    return null;
  }
}

/** A process-start fingerprint from ps, used to rule out PID reuse. */
export function processStartFingerprint(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const output = execFileSync(
      "ps",
      ["-p", String(pid), "-o", "lstart="],
      { encoding: "utf8", maxBuffer: 16 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return output.length > 0 ? output : null;
  } catch {
    return null;
  }
}

function argumentValue(command: string, name: string): string | null {
  const match = new RegExp(`${name}\\s+(\\S+)`).exec(command);
  return match?.[1] ?? null;
}

/** The runner serving this exact persisted run under this fixture's state root. */
export function runnerProcessForRun(input: {
  rows: ProcessRow[];
  runId: string;
  stateRoot: string;
}): ProcessRow | null {
  const matches = input.rows.filter((row) => {
    if (!row.command.includes("paperclip-runnerd")) return false;
    if (argumentValue(row.command, "--run-id") !== input.runId) return false;
    const stateDirectory = argumentValue(row.command, "--state-dir");
    return stateDirectory !== null && stateDirectory.startsWith(input.stateRoot);
  });
  if (matches.length > 1) {
    throw new Error(`More than one fixture runner serves run ${input.runId}`);
  }
  return matches[0] ?? null;
}

/** The one OpenCode provider process owned by the fixture runner. The pinned
 * executable is copied to a verified-path name, so its argv may not contain
 * "opencode"; its `launch serve` invocation and runner ancestry are the proof. */
export function openCodeProcessForRunner(rows: ProcessRow[], runnerPid: number): ProcessRow {
  const matches = descendantsOf(rows, runnerPid).filter((row) =>
    /\bserve\s+--hostname\s+127\.0\.0\.1\s+--port\s+\d+\b/.test(row.command));
  if (matches.length !== 1) {
    const descendants = descendantsOf(rows, runnerPid)
      .map((row) => `${row.pid}:${row.command.slice(0, 160)}`);
    throw new Error(`Expected one fixture OpenCode process under runner ${runnerPid}, found ${matches.length}: ${descendants.join(" | ")}`);
  }
  return matches[0]!;
}
