import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agents, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createIsolatedTestHome } from "../../__tests__/helpers/isolated-test-home.js";
import { startRunnerApiTestServer } from "../../__tests__/helpers/runner-api-server.js";
import { agentObservabilityService } from "../agent-observability.js";
import { aiConnectionService } from "../ai-connections.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueService } from "../issues.js";
import { closeIdleWarmNativeSessionsForRestart } from "./native-session-executor.js";

const origin = "http://127.0.0.1:3300";
const model = "gpt-4.1-mini";
// Qualification pin to Cookbook commit 912aad6 (design-handoff manifest 0.1.0).
const recipe = { recipeId: "design-handoff", recipeVersion: 1 } as const;

type Observation = {
  traceId: string;
  sessionId: string;
  isRootObservation: boolean;
  metadata: Record<string, unknown>;
};

it.skipIf(process.env.PAPERCLIP_LIVE_OPENCODE_RUN_JOIN !== "1")(
  "projects stored Paperclip run identity on two turns with a retained OpenCode provider",
  async () => {
    const providerKey = process.env.PAPERCLIP_LIVE_OPENAI_KEY;
    if (!providerKey) throw new Error("Set PAPERCLIP_LIVE_OPENAI_KEY for this opt-in test");
    const canComplete = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${providerKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model, max_completion_tokens: 4, messages: [{ role: "user", content: "Reply OK." }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!canComplete.ok) {
      const failure = await canComplete.json().catch(() => ({})) as { error?: { code?: string } };
      const code = failure.error?.code;
      throw new Error(`OpenAI completion preflight failed: HTTP ${canComplete.status}${code && /^[a-z0-9_]+$/.test(code) ? ` (${code})` : ""}`);
    }
    await canComplete.body?.cancel();
    const auth = `Basic ${Buffer.from(execFileSync("docker", [
      "exec", "langfuse-langfuse-web-1", "node", "-e",
      `process.stdout.write(['PUBLIC','SECRET'].map(k=>process.env['LANGFUSE_INIT_PROJECT_'+k+'_KEY']).join(':'))`,
    ])).toString("base64")}`;
    async function readLangfuse(path: string) {
      const response = await fetch(`${origin}/api/public/${path}`, {
        headers: { authorization: auth }, redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Langfuse read failed (${response.status})`);
      return (await response.json()) as { data: unknown[] };
    }
    expect((await readLangfuse("projects")).data.map(row => (row as { id: string }).id)).toEqual(["paperclip"]);
    const home = createIsolatedTestHome();
    const runnerRoot = join(home.home, "runner");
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
    vi.stubEnv("PAPERCLIP_LIVE_OPENAI_KEY", undefined);
    let server: Awaited<ReturnType<typeof startRunnerApiTestServer>> | undefined;
    let heartbeat: ReturnType<typeof heartbeatService> | undefined;
    try {
      server = await startRunnerApiTestServer({ deploymentMode: "local_trusted" });
      vi.stubEnv("PAPERCLIP_API_URL", server.apiUrl);
      const { db } = server;
      const fixture = await server.fixture({ connectionScenario: "fresh" });
      const userId = fixture.userId!;
      const connection = await aiConnectionService(db).save(fixture.companyId, userId, {
        provider: "openai", method: "api_key", ownership: "personal", name: "Join qualification model",
        agentIds: [fixture.agentId], allAgents: false,
        routing: { kind: "gateway", protocol: "chat", auth: "bearer",
          baseUrl: "https://api.openai.com/v1", models: [{ id: model }] },
      }, providerKey);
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
      await db.update(issues).set({
        executionRunId: null, executionWorkspaceSettings: { mode: "shared_workspace" },
        title: "Confirm two disposable run receipts",
        description: "Follow the latest comment and finish this task. Do not access credentials, other files or network.",
      }).where(eq(issues.id, fixture.issueId));
      await db.update(agents).set({
        adapterConfig: {
          provider: "opencode", model: `paperclip/${model}`, lifecycleMode: "warm", idleTimeoutMs: 900_000,
          cwd: fixture.workspace, workspaceStrategy: { type: "project_primary" },
        },
        runtimeConfig: {
          timeoutSec: 90,
          heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 },
          aiConnection: { provider: "openai", method: "api_key", mode: "delegated", ...connection },
        },
      }).where(eq(agents.id, fixture.agentId));
      await instanceSettingsService(db).updateExperimental({ enableNativeRunner: true, enableIsolatedWorkspaces: true });
      heartbeat = heartbeatService(db);
      const service = issueService(db);
      const accepted: (typeof heartbeatRuns.$inferSelect)[] = [];
      const processGenerations: number[] = [];
      const retainedCheckpointPaths: string[] = [];
      for (const index of [0, 1]) {
        await service.update(fixture.issueId, {
          status: "todo", actorUserId: userId, ...recipe,
        });
        const comment = await service.addComment(fixture.issueId,
          `The current task is to acknowledge disposable receipt ${index + 1}. Use paperclip_finish with summary “Receipt ${index + 1} acknowledged” and reportedWorkDisposition done. Do not modify files.`,
          { userId });
        const run = await heartbeat.wakeup(fixture.agentId, {
          source: "automation", triggerDetail: "system", reason: "issue_reopened_via_comment",
          requestedByActorType: "user", requestedByActorId: userId,
          payload: { issueId: fixture.issueId, commentId: comment.id, mutation: "comment", reopenedFrom: "done" },
          contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId, wakeCommentId: comment.id, skipIssueComment: true },
        });
        expect(run?.id).toBeTruthy();
        await heartbeat.drainActiveRunExecutions();
        const [settled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
        expect(settled.status, `${settled.errorCode ?? ""}: ${settled.error ?? ""}`).toBe("succeeded");
        expect(settled).toMatchObject({ agentId: fixture.agentId, ...recipe });
        accepted.push(settled);
        const checkpoints = (await readdir(runnerRoot, { recursive: true }))
          .filter(path => path.endsWith("codex-provider-state.json"));
        expect(checkpoints).toHaveLength(1);
        const checkpoint = JSON.parse(await readFile(join(runnerRoot, checkpoints[0]), "utf8"));
        expect(checkpoint.providerProcessGeneration).toBeGreaterThan(0);
        expect(checkpoint.runJoinContext).toMatchObject({
          issueKey: settled.issueKey, runNumber: settled.runNumber, agentId: settled.agentId, ...recipe,
        });
        processGenerations.push(checkpoint.providerProcessGeneration);
        retainedCheckpointPaths.push(checkpoints[0]);
      }
      expect(accepted[0].issueKey).toBeTruthy();
      expect(accepted[1].issueKey).toBe(accepted[0].issueKey);
      expect(accepted[1].runNumber).toBe(accepted[0].runNumber! + 1);
      expect(accepted[0].sessionIdAfter).toBeTruthy();
      expect(accepted[1].sessionIdAfter).toBe(accepted[0].sessionIdAfter);
      expect(retainedCheckpointPaths[1]).toBe(retainedCheckpointPaths[0]);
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
      console.log(JSON.stringify({
        issueKey: accepted[0].issueKey,
        runs: accepted.map((run, index) => ({
          runNumber: run.runNumber, runId: run.id, nativeSessionId: run.nativeSessionId, providerSessionId: run.sessionIdAfter,
          providerProcessGeneration: processGenerations[index],
          traces: roots.filter(root => root.metadata.runNumber === run.runNumber)
            .map(root => `${origin}/project/paperclip/traces/${root.traceId}`),
        })),
      }));
    } finally {
      await heartbeat?.drainActiveRunExecutions();
      await closeIdleWarmNativeSessionsForRestart();
      await server?.close();
      vi.unstubAllEnvs();
      home.cleanup();
    }
  },
  300_000,
);
