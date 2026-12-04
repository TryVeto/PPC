import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  companies,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { expect, it, vi } from "vitest";
import { createIsolatedTestHome } from "../../__tests__/helpers/isolated-test-home.js";
import {
  assertHostLocalFixtureUrl,
  prepareOpenCodeProcessLossSandbox,
} from "../../__tests__/helpers/opencode-process-loss-sandbox.js";
import {
  listProcesses,
  openCodeProcessForRunner,
  processAlive,
  processCwd,
  processStartFingerprint,
  runnerProcessForRun,
} from "../../__tests__/helpers/opencode-process-loss-fixture.js";
import { startFakeOpenAiProvider } from "../../__tests__/helpers/opencode-process-loss-fixture.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueService } from "../issues.js";
import { closeIdleWarmNativeSessionsForRestart } from "./native-session-executor.js";

type RunnerApiTestServerModule = typeof import("../../__tests__/helpers/runner-api-server.js");
type RunnerApiTestServer = Awaited<ReturnType<RunnerApiTestServerModule["startRunnerApiTestServer"]>>;

const enabled = process.env.PAPERCLIP_LIVE_OPENCODE_PROCESS_LOSS === "1";

const LIVE_TIMEOUT_MS = 300_000;
// Worst-case bounded waits sum to 235s, leaving 65s for fixture setup and
// cleanup inside the 300s outer test budget.
const PERSISTED_RUN_TIMEOUT_MS = 30_000;
const PROCESS_OBSERVATION_TIMEOUT_MS = 90_000;
const FAILED_RUN_TIMEOUT_MS = 45_000;
const SETTLEMENT_TIMEOUT_MS = 45_000;
const PROCESS_EXIT_TIMEOUT_MS = 15_000;
const SUCCESSOR_OBSERVATION_WINDOW_MS = 10_000;
const CLEANUP_DRAIN_TIMEOUT_MS = 20_000;
const OPENCODE_VERSION = "1.18.34";

type ProcessObservation = {
  runnerPid: number;
  openCodePid: number;
  openCodePgid: number;
  openCodeCwd: string;
  openCodeCommand: string;
  openCodeStartedAt: string;
};

type SettlementObservation = {
  coordinator: typeof nativeRunFinalizations.$inferSelect | null;
  issue: typeof issues.$inferSelect;
  recoveryAction: typeof issueRecoveryActions.$inferSelect;
};

async function waitFor<T>(label: string, probe: () => Promise<T | null | undefined>,
  timeoutMs = PROCESS_OBSERVATION_TIMEOUT_MS, intervalMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${label} did not settle within ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** A bounded negative observation that polls for an event instead of sleeping. */
async function waitForOptional<T>(probe: () => Promise<T | null | undefined>,
  timeoutMs: number, intervalMs = 250): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Bound a cleanup promise so one wedged step cannot consume the test budget. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs); // test-budget:allow-sleep: bounded cleanup drain for a real native run
    timer.unref?.();
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

it.skipIf(!enabled)(
  "records the durable recovery-required outcome after a mid-run OpenCode process is stopped",
  async () => {
    // The fixture must own its database. A supplied database could belong to a
    // real deployment and would defeat the isolated run identity.
    for (const key of ["DATABASE_URL", "PAPERCLIP_TEST_DATABASE_URL", "PAPERCLIP_TEST_POSTGRES_ADMIN_URL"]) {
      if (process.env[key]?.trim()) {
        throw new Error(`${key} must be unset before the isolated OpenCode process-loss fixture starts`);
      }
    }

    const nonce = randomUUID();
    const home = createIsolatedTestHome();
    const runnerRoot = join(home.home, "runner");
    const model = `m2-process-loss-${randomBytes(4).toString("hex")}`;
    let provider: Awaited<ReturnType<typeof startFakeOpenAiProvider>> | undefined;
    let server: RunnerApiTestServer | undefined;
    let heartbeat: ReturnType<typeof heartbeatService> | undefined;
    let companyId: string | undefined;
    let runId: string | undefined;
    let observed: Record<string, unknown> | undefined;
    let primaryFailed = false;
    const killedPids: number[] = [];
    try {
      const fakeProvider = await startFakeOpenAiProvider({ nonce, model });
      provider = fakeProvider;
      const providerUrl = assertHostLocalFixtureUrl(fakeProvider.baseUrl);
      // The fake provider is loopback-only and has no upstream. Blank ambient
      // provider keys so a missed projection cannot select a paid connection.
      for (const key of [
        "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
        "OPENROUTER_API_KEY", "PAPERCLIP_OPENROUTER_PROXY_URL", "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
      ]) vi.stubEnv(key, "");
      vi.stubEnv("PAPERCLIP_HOME", join(home.home, "instance"));
      vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", runnerRoot);
      // The repository-pinned debug runner is launched through a bash shim that
      // applies the OS-level network sandbox before exec.
      const runnerBinary = fileURLToPath(new URL(
        `../../../../packages/paperclip-runner/runner/target/debug/paperclip-runnerd${process.platform === "win32" ? ".exe" : ""}`,
        import.meta.url,
      ));
      const runnerShim = await prepareOpenCodeProcessLossSandbox({
        root: join(home.home, "sandbox"),
        runnerBinary,
      });
      vi.stubEnv("PAPERCLIP_RUNNER_BINARY", runnerShim);
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", randomUUID());
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
      vi.stubEnv("PAPERCLIP_TELEMETRY_DISABLED", "1");
      // The DB/server helper is loaded only after the external-database guard
      // above has rejected every caller-supplied database URL.
      const { startRunnerApiTestServer: startServer } = await import("../../__tests__/helpers/runner-api-server.js");
      server = await startServer({ deploymentMode: "local_trusted" });
      vi.stubEnv("PAPERCLIP_API_URL", assertHostLocalFixtureUrl(server.apiUrl));
      const { db } = server;
      const fixture = await server.fixture({ connectionScenario: "fresh" });
      companyId = fixture.companyId;
      const userId = fixture.userId!;
      await db.update(companies).set({ defaultResponsibleUserId: userId }).where(eq(companies.id, fixture.companyId));
      // Retire the synthetic fixture run so this qualification owns a fresh
      // ordinal on the same persisted issue.
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, fixture.runId));
      await db.update(issues).set({
        executionRunId: null,
        status: "todo",
        title: "OpenCode process loss qualification",
        description: `Fixture nonce ${nonce}. The qualification holds the model request open and then stops the proven OpenCode process. Do not perform file or network work.`,
      }).where(eq(issues.id, fixture.issueId));
      await db.update(agents).set({
        adapterConfig: {
          provider: "opencode", model: `paperclip/${model}`, lifecycleMode: "warm", idleTimeoutMs: 900_000,
          cwd: fixture.workspace, timeoutSec: 120,
          env: { PAPERCLIP_AI_PROVIDER_URL: providerUrl, PAPERCLIP_AI_PROVIDER_KEY: fakeProvider.credential },
        },
        runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      }).where(eq(agents.id, fixture.agentId));
      await instanceSettingsService(db).updateExperimental({ enableNativeRunner: true, enableIsolatedWorkspaces: true });
      heartbeat = heartbeatService(db);
      const service = issueService(db);
      const comment = await service.addComment(fixture.issueId,
        `Fixture nonce ${nonce}. Hold this turn open and reply with the nonce. Do not change any file.`,
        { userId });
      const wakeup = await heartbeat.wakeup(fixture.agentId, {
        source: "automation", triggerDetail: "system", reason: "issue_reopened_via_comment",
        requestedByActorType: "user", requestedByActorId: userId,
        payload: { issueId: fixture.issueId, commentId: comment.id, mutation: "comment", reopenedFrom: "done" },
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId, wakeCommentId: comment.id, skipIssueComment: true },
      });
      expect(wakeup?.id).toBeTruthy();
      runId = wakeup!.id;
      const initialWakeupIds = new Set((await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.agentId, fixture.agentId))).map((row) => row.id));

      // The run is persisted before any process is observed, and its issue
      // ordinal is the durable identity the recovery references.
      const persisted = await waitFor("the persisted run", async () => {
        const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
        return row ?? null;
      }, PERSISTED_RUN_TIMEOUT_MS);
      const [issue] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
      expect(persisted.agentId).toBe(fixture.agentId);
      expect(Number.isInteger(persisted.runNumber)).toBe(true);
      expect(persisted.runNumber).toBeGreaterThan(0);
      expect(issue?.identifier).toBeTruthy();
      expect([null, runId]).toContain(issue?.executionRunId ?? null);

      // Wait until this exact run's runner exists and its model request is
      // active. The fake provider only counts the request as qualified when the
      // unique nonce is in its body.
      const observation: ProcessObservation = await waitFor("the fixture OpenCode process", async () => {
        if (fakeProvider.heldNonceRequests() === 0) return null;
        const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
        if (!row || row.status !== "running") return null;
        const rows = listProcesses();
        const runner = runnerProcessForRun({ rows, runId: runId!, stateRoot: runnerRoot });
        if (!runner) return null;
        const openCode = openCodeProcessForRunner(rows, runner.pid);
        const cwd = processCwd(openCode.pid);
        // The process is proven fixture-owned by the exact persisted run id and
        // fixture state root in its runner's argv, by being that runner's direct
        // descendant, and by a verified working directory that is either the
        // fixture workspace exactly or strictly under the isolated test home
        // (with a real path separator boundary, not a raw string prefix).
        const homeReal = realpathSync(home.home);
        const workspaceReal = realpathSync(fixture.workspace);
        if (cwd === null) {
          throw new Error("OpenCode cwd could not be verified");
        }
        if (cwd !== workspaceReal && !cwd.startsWith(`${homeReal}${sep}`)) {
          throw new Error(`OpenCode cwd escaped the fixture: ${cwd}`);
        }
        const startedAt = processStartFingerprint(openCode.pid);
        if (startedAt === null) {
          throw new Error("OpenCode process start fingerprint could not be verified");
        }
        return {
          runnerPid: runner.pid,
          openCodePid: openCode.pid,
          openCodePgid: openCode.pgid,
          openCodeCwd: cwd,
          openCodeCommand: openCode.command,
          openCodeStartedAt: startedAt,
        };
      }, PROCESS_OBSERVATION_TIMEOUT_MS);
      expect(processAlive(observation.openCodePid)).toBe(true);
      expect(observation.openCodePid).not.toBe(process.pid);
      expect(observation.openCodePid).not.toBe(observation.runnerPid);
      // The pinned repository build is what runs, not a host v2 install.
      expect(observation.openCodeCommand).toContain(OPENCODE_VERSION);
      expect(killedPids).toHaveLength(0);
      const request = fakeProvider.requests.find((entry) => entry.nonceSeen);
      expect(request).toBeDefined();
      expect(request?.path.endsWith("/chat/completions")).toBe(true);
      expect(request?.authorization).toBe(`Bearer ${fakeProvider.credential}`);
      expect(request?.model).toBe(model);

      // Immediately before the kill, re-read the process table and re-prove the
      // exact fixture ownership. Any mismatch is ambiguity, so abort instead of
      // signalling a process the fixture cannot identify.
      const killRows = listProcesses();
      const killRunner = runnerProcessForRun({ rows: killRows, runId: runId!, stateRoot: runnerRoot });
      if (!killRunner || killRunner.pid !== observation.runnerPid) {
        throw new Error("Refusing SIGKILL: the fixture runner ownership changed");
      }
      const killOpenCode = openCodeProcessForRunner(killRows, killRunner.pid);
      if (killOpenCode.pid !== observation.openCodePid
        || killOpenCode.pgid !== observation.openCodePgid
        || killOpenCode.command !== observation.openCodeCommand) {
        throw new Error("Refusing SIGKILL: the OpenCode process identity changed");
      }
      const killCwd = processCwd(killOpenCode.pid);
      if (killCwd !== observation.openCodeCwd) {
        throw new Error("Refusing SIGKILL: the OpenCode working directory changed or could not be re-verified");
      }
      const killStartedAt = processStartFingerprint(killOpenCode.pid);
      if (killStartedAt === null || killStartedAt !== observation.openCodeStartedAt) {
        throw new Error("Refusing SIGKILL: the OpenCode process start fingerprint changed or is unavailable");
      }
      if (!processAlive(observation.openCodePid)) {
        throw new Error("Refusing SIGKILL: the OpenCode process is no longer alive");
      }
      const heldRequests = fakeProvider.requests.filter((entry) => entry.nonceSeen);
      if (heldRequests.length !== 1 || heldRequests[0] !== request
        || fakeProvider.heldNonceRequests() !== 1 || fakeProvider.activeNonceRequests() !== 1) {
        throw new Error("Refusing SIGKILL: the known nonce-qualified model request is no longer the one active request");
      }

      // One kill, to that exact PID. Its process group is left alone so no
      // sibling or unrelated process is signalled.
      process.kill(observation.openCodePid, "SIGKILL");
      killedPids.push(observation.openCodePid);
      await waitFor("the fixture OpenCode process to exit", async () =>
        processAlive(observation.openCodePid) ? null : true, PROCESS_EXIT_TIMEOUT_MS);

      const failedRun = await waitFor("the failed persisted run", async () => {
        const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
        return row?.status === "failed" ? row : null;
      }, FAILED_RUN_TIMEOUT_MS);
      // Observed on the native runner: the OpenCode server exit fails the turn
      // outside the native finalizer, so the run records an adapter failure
      // whose message names the provider exit. No successful turn is claimed.
      expect(failedRun.errorCode).toBe("adapter_failed");
      expect(failedRun.error).toContain("opencode_server_exited");

      const settlement: SettlementObservation = await waitFor("the durable recovery settlement", async () => {
        const [task] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
        const actions = await db.select().from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.sourceIssueId, fixture.issueId));
        const [coordinator] = await db.select().from(nativeRunFinalizations)
          .where(eq(nativeRunFinalizations.runId, runId!));
        const action = actions.find((entry) => entry.cause === "native_continuation_requires_reconciliation");
        if (!task || task.status !== "blocked" || task.executionRunId !== null || !action) return null;
        return { coordinator: coordinator ?? null, issue: task, recoveryAction: action };
      }, SETTLEMENT_TIMEOUT_MS);
      const coordinator = settlement.coordinator;
      const nativeFailureCode = typeof coordinator?.failureCode === "string" && coordinator.failureCode.length > 0
        ? coordinator.failureCode : null;
      // This path has no native coordinator failure (the coordinator remains
      // committed). Pin that fact instead of guessing at a native retry.
      expect(settlement.coordinator).not.toBeNull();
      expect(settlement.coordinator?.phase).toBe("committed");
      expect(nativeFailureCode).toBeNull();
      expect(settlement.issue.status).toBe("blocked");
      expect(settlement.issue.executionRunId).toBeNull();
      expect(settlement.recoveryAction.status).toBe("active");
      expect(settlement.recoveryAction.wakePolicy ?? null).toBeNull();
      expect(settlement.recoveryAction.nextAction).toContain("continues the task");

      // The runtime does not schedule an automatic successor for this path. A
      // bounded, event-driven negative window proves the absence without a
      // fixed sleep; a linked retry or a fresh ordinal would be a successor.
      const successor = await waitForOptional(async () => {
        const rows = await db.select().from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, fixture.agentId));
        const newRun = rows.find((row) =>
          row.id !== runId
          && row.id !== fixture.runId
          && (row.retryOfRunId === runId
            || row.contextSnapshot?.previousRunId === runId
            || (typeof row.runNumber === "number" && row.runNumber > (failedRun.runNumber ?? 0))),
        );
        if (newRun) return { kind: "new_run", runId: newRun.id, status: newRun.status };
        const [current] = rows.filter((row) => row.id === runId);
        if (current?.status === "running") return { kind: "same_run_resumed", runId: current.id };
        const wakeups = await db.select().from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.agentId, fixture.agentId));
        const newWakeup = wakeups.find((row) => row.runId === runId && !initialWakeupIds.has(row.id));
        return newWakeup ? { kind: "new_wakeup", wakeupId: newWakeup.id } : null;
      }, SUCCESSOR_OBSERVATION_WINDOW_MS);
      expect(successor).toBeNull();
      const nonceQualifiedRequests = fakeProvider.requests.filter((entry) => entry.nonceSeen);
      expect(nonceQualifiedRequests).toHaveLength(1);
      expect(fakeProvider.heldNonceRequests()).toBe(1);
      const successorOutcome = {
        dispatchObserved: successor !== null,
        observationWindowMs: SUCCESSOR_OBSERVATION_WINDOW_MS,
        successor,
        wakePolicy: settlement.recoveryAction.wakePolicy ?? null,
      };

      observed = {
        schema: "paperclip.opencode-process-loss-observation/v1",
        pinnedOpenCodeVersion: OPENCODE_VERSION,
        networkIsolation: "sandbox-exec: deny network* except host-local localhost; fixture endpoints bind/connect 127.0.0.1",
        nonceSeen: request?.nonceSeen === true,
        providerRequestCount: fakeProvider.requests.length,
        nonceQualifiedRequestCount: nonceQualifiedRequests.length,
        auxiliaryRequestCount: fakeProvider.requests.length - nonceQualifiedRequests.length,
        providerRequests: fakeProvider.requests.map((entry) => ({
          path: entry.path, model: entry.model, nonceSeen: entry.nonceSeen, stream: entry.stream,
        })),
        runnerShim,
        run: {
          id: failedRun.id,
          runNumber: failedRun.runNumber,
          issueKey: issue?.identifier ?? null,
          status: failedRun.status,
          errorCode: failedRun.errorCode,
          error: failedRun.error,
          nativePhase: failedRun.nativePhase,
        },
        coordinator: {
          phase: coordinator?.phase ?? null,
          failureCode: coordinator?.failureCode ?? null,
          nextAttemptAt: coordinator?.nextAttemptAt?.toISOString() ?? null,
        },
        issue: { status: settlement.issue.status, executionRunId: settlement.issue.executionRunId },
        recoveryAction: {
          cause: settlement.recoveryAction.cause,
          status: settlement.recoveryAction.status,
          nextAction: settlement.recoveryAction.nextAction,
          wakePolicy: settlement.recoveryAction.wakePolicy ?? null,
        },
        successorOutcome,
        killedPids,
        process: observation,
      };
      console.log(JSON.stringify(observed));
      if (process.env.PAPERCLIP_LIVE_EVIDENCE_PATH) {
        await writeFile(process.env.PAPERCLIP_LIVE_EVIDENCE_PATH, JSON.stringify(observed, null, 2) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      }
    } catch (error) {
      primaryFailed = true;
      if (process.env.PAPERCLIP_LIVE_EVIDENCE_PATH && server && companyId) {
        try {
          const runs = await server.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
          const actions = await server.db.select().from(issueRecoveryActions)
            .where(eq(issueRecoveryActions.companyId, companyId));
          await writeFile(`${process.env.PAPERCLIP_LIVE_EVIDENCE_PATH}.failure.json`, JSON.stringify({
            error: String(error),
            observed,
            runs: runs.map((row) => ({ id: row.id, status: row.status, errorCode: row.errorCode,
              nativePhase: row.nativePhase, retryOfRunId: row.retryOfRunId, runNumber: row.runNumber })),
            recoveryActions: actions.map((row) => ({ cause: row.cause, status: row.status,
              outcome: row.outcome, nextAction: row.nextAction, wakePolicy: row.wakePolicy })),
          }, null, 2), { flag: "wx", mode: 0o600 });
        } catch (evidenceError) {
          // A diagnostic write must never replace the original failure.
          console.error(`OpenCode process-loss failure evidence could not be written: ${String(evidenceError)}`);
        }
      }
      throw error;
    } finally {
      const cleanupFailures: unknown[] = [];
      const runCleanup = async (label: string, step: () => Promise<unknown> | unknown) => {
        try {
          await step();
        } catch (cleanupError) {
          cleanupFailures.push(new Error(`${label}: ${String(cleanupError)}`));
        }
      };
      // Release any held model request before draining so cleanup cannot leave
      // OpenCode waiting on this fixture.
      await runCleanup("release held provider request", () => { provider?.completeAll(); });
      await runCleanup("cancel active fixture runs", async () => {
        if (!heartbeat || !server || !companyId) return;
        const active = await server.db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["running", "queued"]),
        ));
        for (const row of active) {
          await heartbeat.cancelRun(row.id, "OpenCode process loss fixture finished").catch(() => undefined);
        }
      });
      await runCleanup("drain active run executions", async () => {
        if (!heartbeat) return;
        await withTimeout(heartbeat.drainActiveRunExecutions(), CLEANUP_DRAIN_TIMEOUT_MS,
          "drain active run executions");
      });
      await runCleanup("close idle warm native sessions", () => closeIdleWarmNativeSessionsForRestart());
      await runCleanup("close fake provider", async () => { await provider?.close(); });
      await runCleanup("close test server", async () => { await server?.close(); });
      await runCleanup("restore environment", () => { vi.unstubAllEnvs(); });
      await runCleanup("remove isolated test home", () => { home.cleanup(); });
      if (!primaryFailed && cleanupFailures.length > 0) throw cleanupFailures[0];
      if (primaryFailed && cleanupFailures.length > 0) {
        console.error(`OpenCode process-loss cleanup failed after the primary error: ${cleanupFailures.map(String).join("; ")}`);
      }
    }
  },
  LIVE_TIMEOUT_MS,
);
