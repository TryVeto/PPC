import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { agents, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createIsolatedTestHome } from "../../__tests__/helpers/isolated-test-home.js";
import { startRunnerApiTestServer } from "../../__tests__/helpers/runner-api-server.js";
import { agentObservabilityService } from "../agent-observability.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueService } from "../issues.js";
import { closeIdleWarmNativeSessionsForRestart } from "./native-session-executor.js";

const origin = "http://127.0.0.1:3300";
// Qualification pin to Cookbook commit 912aad6 (design-handoff manifest 0.1.0).
const recipe = { recipeId: "design-handoff", recipeVersion: 1 } as const;
// OpenCode Go routes through its OpenAI-compatible gateway. The paid model is
// served by the local OpenCode workers' existing OAuth login, exported in
// memory below and never written to the database or the filesystem.
const goModel = "deepseek-v4.1-flash";
const goChatEndpoint = "https://opencode.ai/inference/go/openai/v1/chat/completions";

type Observation = {
  traceId: string;
  sessionId: string;
  isRootObservation: boolean;
  metadata: Record<string, unknown>;
};

type LiveRoute = {
  model: string;
  credential: string;
  baseUrl: string;
  relay: Server;
  successfulCompletions: () => number;
};

function localLangfuseAuthorization(): string {
  try {
    return `Basic ${execFileSync("docker", [
      "exec", "langfuse-langfuse-web-1", "node", "-e",
      `process.stdout.write(['PUBLIC','SECRET'].map(k=>process.env['LANGFUSE_INIT_PROJECT_'+k+'_KEY']).join(':'))`,
    ], { timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }).toString("base64")}`;
  } catch {
    throw new Error("Could not read the local Langfuse qualification credentials");
  }
}

/** Read the paid OpenCode Go OAuth access token without persisting it anywhere. */
function openCodeGoAccessToken(): string | undefined {
  const candidates = [
    process.env.OPENCODE_BIN,
    "opencode",
    join(homedir(), ".opencode", "bin", "opencode"),
    join(homedir(), "bin", "opencode"),
    "/opt/homebrew/bin/opencode",
    "/usr/local/bin/opencode",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const command of candidates) {
    try {
      const raw = execFileSync(command, ["auth", "export", "opencode"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      });
      const entries = JSON.parse(raw) as Array<{
        integrationID?: string;
        active?: boolean;
        value?: { access?: string };
      }>;
      const entry = entries.find((candidate) =>
        candidate.integrationID === "opencode" &&
        candidate.active === true &&
        typeof candidate.value?.access === "string" &&
        candidate.value.access.length > 0);
      if (entry?.value?.access) return entry.value.access;
    } catch {
      // Try the next installed OpenCode command. Never surface stdout/stderr:
      // an export can carry the credential.
    }
  }
  return undefined;
}

/**
 * Loopback relay registered as the fixture's OpenAI-compatible gateway. The
 * native OpenCode driver's own gateway proxy does not forward
 * `x-opencode-session`, so the relay adds the stable per-fixture session and
 * Paperclip user agent before calling OpenCode Go. The real OAuth bearer stays
 * in this process; the fixture stores only the random dummy key.
 */
async function startGoRelay(access: string, session: string, relayKey: string) {
  let completions = 0;
  const relay = createServer((request, response) => {
    const cancelled = new AbortController();
    response.once("close", () => cancelled.abort());
    void (async () => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      if (request.headers.authorization !== `Bearer ${relayKey}`) {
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
      const body = Buffer.concat(chunks);
      if (JSON.parse(body.toString("utf8"))?.model !== goModel) {
        response.writeHead(400).end();
        return;
      }
      const upstream = await fetch(goChatEndpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${access}`,
          "content-type": "application/json",
          accept: typeof request.headers.accept === "string" ? request.headers.accept : "application/json",
          "x-opencode-session": session,
          "user-agent": "Paperclip/1.0",
        },
        body,
        redirect: "error",
        signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(105_000)]),
      });
      const headers: Record<string, string> = {};
      for (const name of ["content-type", "cache-control", "retry-after"]) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      response.writeHead(upstream.status, headers);
      if (upstream.body) {
        await pipeline(Readable.from(upstream.body as unknown as AsyncIterable<Uint8Array>), response);
      } else response.end();
      if (upstream.ok) completions++;
    })().catch(() => {
      if (!response.headersSent) response.writeHead(502).end("Provider request failed");
      else response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(0, "127.0.0.1", () => {
      relay.off("error", reject);
      resolve();
    });
  });
  return { relay, successfulCompletions: () => completions };
}

function relayBaseUrl(relay: Server): string {
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("Could not bind the OpenCode Go relay");
  return `http://127.0.0.1:${address.port}/v1`;
}

async function resolveLiveRoute(providerSessionId: string): Promise<LiveRoute> {
  const access = openCodeGoAccessToken();
  if (!access) throw new Error("The existing OpenCode Go sign-in could not be read");
  const credential = randomBytes(32).toString("base64url");
  const { relay, successfulCompletions } = await startGoRelay(access, providerSessionId, credential);
  return { model: goModel, credential, baseUrl: relayBaseUrl(relay), relay, successfulCompletions };
}

it.skipIf(process.env.PAPERCLIP_LIVE_OPENCODE_RUN_JOIN !== "1")(
  "projects stored Paperclip run identity on two turns with a retained OpenCode Go provider",
  async () => {
    // One stable provider session for the whole fixture, shared by both turns.
    const providerSessionId = randomUUID();
    const home = createIsolatedTestHome();
    const runnerRoot = join(home.home, "runner");
    let route: LiveRoute | undefined;
    let server: Awaited<ReturnType<typeof startRunnerApiTestServer>> | undefined;
    let heartbeat: ReturnType<typeof heartbeatService> | undefined;
    try {
      route = await resolveLiveRoute(providerSessionId);
      const auth = localLangfuseAuthorization();
      async function readLangfuse(path: string) {
        const response = await fetch(`${origin}/api/public/${path}`, {
          headers: { authorization: auth }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`Langfuse read failed (${response.status})`);
        return (await response.json()) as { data: unknown[] };
      }
      expect((await readLangfuse("projects")).data.map(row => (row as { id: string }).id)).toEqual(["paperclip"]);
      vi.stubEnv("PAPERCLIP_HOME", join(home.home, "instance"));
      vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", runnerRoot);
      // Package preflight can leave a release daemon in dist/bin. Qualification
      // must exercise the debug daemon built from this worktree instead.
      vi.stubEnv("PAPERCLIP_RUNNER_BINARY", fileURLToPath(new URL(
        `../../../../packages/paperclip-runner/runner/target/debug/paperclip-runnerd${process.platform === "win32" ? ".exe" : ""}`,
        import.meta.url,
      )));
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", randomUUID());
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
      vi.stubEnv("PAPERCLIP_TELEMETRY_DISABLED", "1");
      server = await startRunnerApiTestServer({ deploymentMode: "local_trusted" });
      vi.stubEnv("PAPERCLIP_API_URL", server.apiUrl);
      const { db } = server;
      const fixture = await server.fixture({ connectionScenario: "fresh" });
      const userId = fixture.userId!;
      await agentObservabilityService(db).configure(fixture.companyId, userId, {
        expectedRevision: null,
        enabled: true,
        destination: { provider: "otlp", endpointBaseUrl: `${origin}/api/public/otel` },
        credentials: { mode: "replace", headers: [
          { name: "authorization", value: auth },
          { name: "x-langfuse-ingestion-version", value: "4" },
        ] },
        capture: { userPrompts: false, assistantResponses: false, toolDetails: false, toolContent: false },
      });
      await db.update(companies).set({ defaultResponsibleUserId: userId }).where(eq(companies.id, fixture.companyId));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, fixture.runId));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, fixture.issueId));
      const service = issueService(db);
      // The fixture's synthetic run already consumed ordinal 1 on its own task.
      // A fresh keyed issue starts this qualification at exactly 1 and 2 without
      // resetting a counter or mutating run history. It uses the projectless
      // shared-workspace default; no project source is re-resolved on turn 2.
      const issue = await service.create(fixture.companyId, {
        title: "Confirm two disposable run receipts",
        description: "Follow the latest comment and finish this task. Do not access credentials, other files or network.",
        assigneeAgentId: fixture.agentId,
        status: "todo",
        createdByUserId: userId,
        responsibleUserId: userId,
      });
      await db.update(agents).set({
        adapterConfig: {
          provider: "opencode", model: `paperclip/${route.model}`, lifecycleMode: "warm", idleTimeoutMs: 900_000,
          cwd: fixture.workspace, timeoutSec: 120,
          // A managed OpenCode AI connection intentionally forces per-turn
          // processes. Use the local provider environment instead. It contains
          // only the fixture relay address and its throwaway bearer.
          env: { PAPERCLIP_AI_PROVIDER_URL: route.baseUrl, PAPERCLIP_AI_PROVIDER_KEY: route.credential },
        },
        runtimeConfig: {
          heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 },
        },
      }).where(eq(agents.id, fixture.agentId));
      await instanceSettingsService(db).updateExperimental({ enableNativeRunner: true, enableIsolatedWorkspaces: true });
      heartbeat = heartbeatService(db);
      const accepted: (typeof heartbeatRuns.$inferSelect)[] = [];
      const processGenerations: number[] = [];
      const retainedCheckpointPaths: string[] = [];
      for (const index of [0, 1]) {
        const completionsBefore = route.successfulCompletions();
        await service.update(issue.id, {
          status: "todo", actorUserId: userId, ...recipe,
        });
        const comment = await service.addComment(issue.id,
          `The current task is to acknowledge disposable receipt ${index + 1}. Use paperclip_finish with summary “Receipt ${index + 1} acknowledged” and reportedWorkDisposition done. Do not modify files.`,
          { userId });
        const run = await heartbeat.wakeup(fixture.agentId, {
          source: "automation", triggerDetail: "system", reason: "issue_reopened_via_comment",
          requestedByActorType: "user", requestedByActorId: userId,
          payload: { issueId: issue.id, commentId: comment.id, mutation: "comment", reopenedFrom: "done" },
          contextSnapshot: { issueId: issue.id, taskId: issue.id, wakeCommentId: comment.id, skipIssueComment: true },
        });
        expect(run?.id).toBeTruthy();
        await heartbeat.drainActiveRunExecutions();
        const [settled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
        expect(settled.status, `${settled.errorCode ?? ""}: ${settled.error ?? ""}`).toBe("succeeded");
        expect(route.successfulCompletions(), "turn must receive a real OpenCode Go response").toBeGreaterThan(completionsBefore);
        expect(settled).toMatchObject({ agentId: fixture.agentId, ...recipe });
        accepted.push(settled);
        const checkpoints = (await readdir(runnerRoot, { recursive: true }))
          .filter(path => path.endsWith("codex-provider-state.json"));
        const bindings = await Promise.all(checkpoints.map(async path => {
          const saved = JSON.parse(await readFile(join(runnerRoot, path), "utf8"));
          return { path, runJoinContext: saved.runJoinContext, generation: saved.providerProcessGeneration };
        }));
        const activeBindings = bindings.filter(saved => saved.runJoinContext?.runNumber === settled.runNumber);
        expect(activeBindings, `run ${settled.id}: ${JSON.stringify(bindings)}`).toHaveLength(1);
        const checkpoint = activeBindings[0]!;
        expect(checkpoint.generation).toBeGreaterThan(0);
        expect(checkpoint.runJoinContext).toMatchObject({
          issueKey: settled.issueKey, runNumber: settled.runNumber, agentId: settled.agentId, ...recipe,
        });
        processGenerations.push(checkpoint.generation);
        retainedCheckpointPaths.push(checkpoint.path);
      }
      expect(accepted.map(run => run.runNumber)).toEqual([1, 2]);
      expect(accepted[0].issueKey).toBeTruthy();
      expect(accepted[0].issueKey).toBe(issue.identifier);
      expect(accepted[1].issueKey).toBe(accepted[0].issueKey);
      expect(accepted[0].sessionIdAfter).toBeTruthy();
      const continuity = accepted.map((run, index) => {
        const execution = run.runnerProfileJson?.nativeExecutionInput as
          { binding?: { executionWorkspaceId?: string }; session?: { lifecyclePolicy?: unknown }; runtimeContext?: { aggregateDigest?: string } } | undefined;
        return {
          runNumber: run.runNumber,
          nativeSessionId: run.nativeSessionId,
          workspaceId: execution?.binding?.executionWorkspaceId,
          lifecycle: execution?.session?.lifecyclePolicy,
          runtimeContextDigest: execution?.runtimeContext?.aggregateDigest,
          generation: processGenerations[index],
        };
      });
      expect(retainedCheckpointPaths[1], JSON.stringify(continuity)).toBe(retainedCheckpointPaths[0]);
      expect(accepted[1].sessionIdAfter).toBe(accepted[0].sessionIdAfter);
      expect(processGenerations[1]).toBeGreaterThan(0);
      expect(processGenerations[1]).toBe(processGenerations[0]);

      let roots: Observation[] = [];
      await vi.waitFor(async () => {
        const params = new URLSearchParams({
          sessionId: accepted[0].issueKey!, fields: "basic,metadata,trace_context", limit: "100",
        });
        roots = ((await readLangfuse(`v2/observations?${params}`)).data as Observation[])
          .filter(observation => observation.isRootObservation);
        for (const run of accepted) {
          expect(roots).toEqual(expect.arrayContaining([expect.objectContaining({
            sessionId: run.issueKey,
            metadata: expect.objectContaining({
              runNumber: run.runNumber, agentId: run.agentId, recipeId: run.recipeId, recipeVersion: run.recipeVersion,
            }),
          })]));
        }
      }, { timeout: 30_000, interval: 1_500 });
      const runNumbers = accepted.map(run => run.runNumber);
      const matched = roots.filter(root => runNumbers.includes(Number(root.metadata.runNumber)));
      expect(matched).toHaveLength(2);
      expect(new Set(matched.map(root => root.traceId)).size).toBe(2);
      expect(matched.every(root => root.sessionId === accepted[0].issueKey)).toBe(true);
      console.log(JSON.stringify({
        route: "opencode-go",
        model: goModel,
        issueKey: accepted[0].issueKey,
        runs: accepted.map((run, index) => ({
          runNumber: run.runNumber, runId: run.id, nativeSessionId: run.nativeSessionId, providerSessionId: run.sessionIdAfter,
          providerProcessGeneration: processGenerations[index],
          traces: matched.filter(root => Number(root.metadata.runNumber) === run.runNumber)
            .map(root => `${origin}/project/paperclip/traces/${root.traceId}`),
        })),
      }));
    } finally {
      await heartbeat?.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      const relay = route?.relay;
      if (relay) {
        await new Promise<void>((resolve) => {
          relay.close(() => resolve());
          relay.closeAllConnections();
        });
      }
      await server?.close();
      vi.unstubAllEnvs();
      home.cleanup();
    }
  },
  300_000,
);
