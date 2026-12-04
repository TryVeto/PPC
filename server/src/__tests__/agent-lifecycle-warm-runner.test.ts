import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { completionContracts, environments, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations } from "@paperclipai/db";
import type { NativeExecutionInputV1 } from "@paperclipai/paperclip-runner";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { describeEmbeddedPostgres, nativeRestartFixture, processAlive, waitForCondition } from "./helpers/native-restart.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../vendor/paperclip-runner/testing.js";
import { defaultCapabilityRunnerdBinary } from "../vendor/paperclip-runner/index.js";
import { readProcessStartedAt } from "../services/hot-restart.js";
import type { LifecycleAgent } from "../modules/agent-lifecycle/index.js";
import {
  closeWarmNativeSessionsForAgents,
  closeWarmNativeSessionsForEnvironment,
  executePaperclipNativeSession,
  readNativeSessionIdleWork,
} from "../services/native-runtime/native-session-executor.js";
import { assertNativeRunnerCheckpointOwner } from "../services/native-runtime/native-runner-checkpoint.js";
import { attachRemoteRunnerRecoveryDiagnostic } from "../services/native-runtime/remote-runner-recovery-diagnostics.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { AGENT_LIFECYCLE_STOP_REASON } from "../services/governance-pause-stop.js";

type ProviderTransport = ReturnType<NonNullable<NonNullable<Parameters<typeof import("../vendor/paperclip-runner/index.js").createNativeSessionBackend>[1]>["codexTransportFactory"]>>;
const { FakeCodexTransport } = await import(new URL("../../../packages/paperclip-runner/src/drivers/codex/codex-app-server-driver.test-support.ts", import.meta.url).href) as {
  FakeCodexTransport: new () => ProviderTransport;
};
const { runnerdRecoveryInternals } = await import(new URL("../../../packages/paperclip-runner/src/live/runnerd-codex-transport.ts", import.meta.url).href) as {
  runnerdRecoveryInternals: { releaseRunnerProcessOwnership(input: { runnerSettled: boolean; checkpoint: typeof state.checkpoint;
    release: () => Promise<void>; forceKill: () => Promise<void> }): Promise<void> };
};

const state = vi.hoisted(() => ({
  execute: vi.fn(),
  checkpoint: null as null | ((settlement: "settled" | "unsettled") => Promise<void>),
  storage: null as unknown,
  transport: null as unknown,
  closeCalls: 0,
  failCloseOnce: false,
  closeError: null as unknown,
  sandboxExecuteFault: false,
  closeGate: Promise.resolve(),
  releaseClose: undefined as undefined | (() => void),
  closeStarted: Promise.resolve(),
  resolveCloseStarted: undefined as undefined | (() => void),
  // The dummy Runner this fake transport owns. Its close stops exactly this
  // process, like the real warm owner stopping its own Runner.
  runner: null as null | { pid: number; command: string },
}));
vi.mock("../services/native-harness-backup-storage.js", async original => ({
  ...await original<typeof import("../services/native-harness-backup-storage.js")>(),
  durableNativeHarnessStorage: () => state.storage,
}));
vi.mock("../services/native-runner-execution-driver.js", async original => {
  const actual = await original<typeof import("../services/native-runner-execution-driver.js")>();
  return {
    ...actual,
    createNativeRunnerExecutionDriver: (input: Parameters<typeof actual.createNativeRunnerExecutionDriver>[0]) => {
      if (input.checkpoint) state.checkpoint = input.checkpoint as typeof state.checkpoint;
      return actual.createNativeRunnerExecutionDriver(input);
    },
  };
});
vi.mock("../vendor/paperclip-runner/index.js", async original => {
  const actual = await original<typeof import("../vendor/paperclip-runner/index.js")>();
  return {
    ...actual,
    executeNativeSession: state.execute,
    createNativeSessionBackend: (input: Parameters<typeof actual.createNativeSessionBackend>[0],
      options: Parameters<typeof actual.createNativeSessionBackend>[1]) => {
      options?.codexTransportFactory?.();
      return actual.createNativeSessionBackend(input, {
        ...options, codexTransportFactory: () => state.transport as ProviderTransport,
      });
    },
  };
});

/** Stop the dummy Runner only when this transport still owns that exact process. */
async function stopOwnedRunnerProcess() {
  const runner = state.runner;
  if (!runner) return;
  state.runner = null;
  const command = execFileSync("ps", ["-p", String(runner.pid), "-o", "command="], { encoding: "utf8" }).trim();
  if (command !== runner.command) throw new Error(`Refusing to signal process ${runner.pid}; ownership changed`);
  process.kill(runner.pid, "SIGKILL");
  await waitForCondition(`owned Runner ${runner.pid} to exit`, () => !processAlive(runner.pid));
}

function spawnDummyRunner(): { pid: number; command: string } {
  const child = spawn("sleep", ["600"], { stdio: "ignore" });
  return { pid: child.pid!, command: "sleep 600" };
}

describeEmbeddedPostgres("an agent lifecycle stop reconciles the finished run's idle warm Runner", () => {
  const environment = nativeRestartFixture();
  let root: string;
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "agent-lifecycle-warm-runner-")); });
  afterAll(async () => { state.storage = null; await rm(root, { recursive: true, force: true }); });

  async function idleWarmOwner(label: string) {
    const fixture = await environment.seedRun(label);
    const { companyId, agentId } = environment.current;
    const [contract] = await fixture.db.select().from(completionContracts).where(eq(completionContracts.issueId, fixture.issueId));
    const execution: NativeExecutionInputV1 = {
      schema: "paperclip.native-execution-input.v1",
      binding: { companyId, agentId, issueId: fixture.issueId, runId: fixture.runId, executionWorkspaceId: randomUUID() },
      provider: { kind: "codex", model: "test-model" },
      task: { identifier: "LIFE-1", title: "Finish and stay warm", description: null, prompt: "Finish and stay warm.", workMode: "standard" },
      workspace: { cwd: root, repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId: fixture.native.normalizedSessionId, driverKind: "codex_app_server", protocolVersion: 1,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      },
      completionContract: {
        id: contract.id, sha256: contract.canonicalSha256, schemaVersion: "paperclip.completion-contract.v1",
        contract: { ...contract.contractJson, revision: String(contract.revision) },
      } as NativeExecutionInputV1["completionContract"],
      interactionResponses: [], credentialBindings: [],
    };
    state.storage = createStorageService(createLocalDiskStorageProvider(join(root, "objects")));
    const transport = new FakeCodexTransport();
    const request = transport.request.bind(transport);
    transport.request = async (method, params) => {
      const response = await request(method, params);
      return method === "thread/start" || method === "thread/resume"
        ? { ...response, cwd: root, thread: { ...response.thread as Record<string, unknown>, cwd: root } }
        : response;
    };
    state.transport = transport;
    state.closeCalls = 0;
    state.failCloseOnce = false;
    state.closeError = null;
    state.sandboxExecuteFault = false;
    state.runner = null;
    state.closeGate = Promise.resolve();
    state.releaseClose = undefined;
    state.closeStarted = new Promise(resolve => { state.resolveCloseStarted = resolve; });
    transport.close = async () => {
      state.closeCalls += 1;
      state.resolveCloseStarted?.();
      await state.closeGate;
      if (state.failCloseOnce) {
        state.failCloseOnce = false;
        throw new Error("idle warm owner close is not confirmed");
      }
      if (state.closeError) throw state.closeError;
      await stopOwnedRunnerProcess();
      await runnerdRecoveryInternals.releaseRunnerProcessOwnership({
        runnerSettled: false, checkpoint: state.checkpoint,
        release: async () => {}, forceKill: async () => {},
      });
    };
    state.execute.mockReset().mockImplementation(async options => {
      const session = await options.backend.openSession({
        identity: { companyId, agentId, issueId: fixture.issueId, runId: fixture.runId,
          sessionId: execution.session.normalizedSessionId },
        workingDirectory: root,
      });
      await options.onSession(session);
      await options.controlPlane.openRun({
        identity: { companyId, agentId, issueId: fixture.issueId, runId: fixture.runId,
          sessionId: execution.session.normalizedSessionId },
        backendKind: "mock", sourceInstanceId: fixture.native.runnerInstanceId,
      });
      const result = { ...CONTROL_PLANE_CONFORMANCE_RESULT,
        completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
          contractRevision: execution.completionContract.contract.revision } };
      await options.controlPlane.completeRun({ result, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, turnId: fixture.native.turnId });
      return {
        result, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, turnId: fixture.native.turnId,
        normalizedSessionId: execution.session.normalizedSessionId, providerSessionId: "owner-session",
        driverKind: "codex_app_server", driverVersion: "fixture", nativeEventCount: 0,
        highestContiguousSourceSeq: 0, usage: null,
      };
    });
    const environmentId = randomUUID();
    const providerLeaseId = randomUUID();
    await fixture.db.insert(environments).values({ id: environmentId, name: `Sandbox ${label}`, driver: "sandbox" });
    await fixture.db.update(heartbeatRuns)
      .set({ runnerProfileJson: { ...fixture.preparedProfile, nativeExecutionInput: execution } })
      .where(eq(heartbeatRuns.id, fixture.runId));
    const owner = await executePaperclipNativeSession({
      db: fixture.db, execution, runnerInstanceId: fixture.native.runnerInstanceId,
      useRunnerd: true, runnerIngressAuthorized: true,
      runnerRemoteBinaryPath: defaultCapabilityRunnerdBinary(), runnerRemoteCodexPath: defaultCapabilityRunnerdBinary(),
      runnerExecutionTarget: {
        kind: "remote", transport: "sandbox", remoteCwd: root, environmentId,
        leaseId: randomUUID(), providerKey: "fixture", effectiveCapabilities: { runnerWebSocketIngress: true },
        sandboxLeaseAcquisition: { outcome: "created", providerLeaseId },
        runner: {
          // A sandbox transport that dies synchronously, like a closed runner
          // stream, so post-close proof helpers can reject at their call site.
          execute: (command: { args?: string[] }) => {
            if (state.sandboxExecuteFault) throw new Error("sandbox transport is gone");
            return Promise.resolve(command.args?.[1] === "uname -s; uname -m"
              ? { exitCode: 0, timedOut: false,
                stdout: `${process.platform === "darwin" ? "Darwin" : "Linux"}\n${process.arch === "arm64" ? "arm64" : "x86_64"}\n`,
                stderr: "" }
              : command.args?.[2] === "paperclip-runner-port-holders"
                ? { exitCode: 0, timedOut: false, stdout: "", stderr: "" }
                : { exitCode: 1, timedOut: false, stdout: "", stderr: "" });
          },
          syncIn: async () => {},
        },
      } as never,
      instructionWorkingCopy: {
        runId: fixture.runId, root, checkpointWarm: async () => true,
        collectStopped: async () => {}, hasChanges: async () => false,
      },
    });
    expect(owner.exitCode).toBe(0);
    await fixture.db.insert(heartbeatRunEvents).values({
      companyId, runId: fixture.runId, agentId, seq: 1_000_000, eventType: "turn.completed",
      sourceInstanceId: fixture.native.runnerInstanceId, sourceEventId: `owner-terminal-${fixture.runId}`,
      sourceSeq: 1_000_000,
    });
    await fixture.db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(Date.now() - 1_000) })
      .where(eq(heartbeatRuns.id, fixture.runId));
    const [finalized] = await fixture.db.update(nativeRunFinalizations)
      .set({ phase: "committed", leaseOwner: null, leaseExpiresAt: null })
      .where(eq(nativeRunFinalizations.runId, fixture.runId)).returning();
    expect(finalized.resultId).not.toBeNull();
    return { fixture, companyId, agentId, environmentId, finalized };
  }

  function lifecycleAgent(companyId: string, agentId: string): LifecycleAgent {
    return {
      id: agentId, companyId, lifecycleState: "pausing", lifecycleVersion: 1,
      lifecycleHolds: ["manual"], lifecycleRequiredPluginIds: null, lifecycleError: null,
      lifecycleOperation: null,
    };
  }

  async function cleanup(environmentId: string) {
    state.runner = null;
    await closeWarmNativeSessionsForEnvironment({ environmentId, reason: "fixture cleanup" });
  }

  it("retires an idle warm owner, letting its exact Runner do the stopping", async () => {
    const { fixture, companyId, agentId, environmentId, finalized } = await idleWarmOwner("LIFE-WARM-RUNNER");
    const agent = lifecycleAgent(companyId, agentId);
    const driver = createLifecycleDriver(fixture.db, {} as never);
    let runner: { pid: number; command: string } | null = null;
    try {
      expect(readNativeSessionIdleWork()).toBe("present");
      // Only this exact company and agent may be reconciled.
      expect(await closeWarmNativeSessionsForAgents({
        companyId, agentIds: [randomUUID()], reason: AGENT_LIFECYCLE_STOP_REASON, db: fixture.db,
      })).toEqual({ closed: 0, busy: 0, failed: 0, failures: [] });
      expect(await closeWarmNativeSessionsForAgents({
        companyId: randomUUID(), agentIds: [agentId], reason: AGENT_LIFECYCLE_STOP_REASON, db: fixture.db,
      })).toEqual({ closed: 0, busy: 0, failed: 0, failures: [] });
      expect(readNativeSessionIdleWork()).toBe("present");

      runner = spawnDummyRunner();
      state.runner = runner;
      const startedAt = await readProcessStartedAt(runner.pid);
      expect(startedAt).not.toBeNull();
      await fixture.db.update(heartbeatRuns)
        .set({ processPid: runner.pid, processGroupId: null, processStartedAt: new Date(startedAt!) })
        .where(eq(heartbeatRuns.id, fixture.runId));

      // The close stops the Runner this fake owner owns, so one pass settles:
      // the post-close process proof, not the close itself, clears the stop.
      expect(await driver.runHost(agent)).toBe("complete");
      expect(readNativeSessionIdleWork()).toBe("none");
      expect(state.closeCalls).toBe(1);
      expect(processAlive(runner.pid)).toBe(false);
      await expect(fixture.db.transaction(tx => assertNativeRunnerCheckpointOwner(tx, {
        companyId, issueId: fixture.issueId, runId: fixture.runId, authorityRunId: fixture.runId,
        bootId: finalized.controllerBootId!, generation: finalized.controllerGeneration, leaseOwner: "",
      }, false))).resolves.toBeUndefined();
    } finally {
      if (runner && processAlive(runner.pid)) process.kill(runner.pid, "SIGKILL");
      await cleanup(environmentId);
    }
    expect(readNativeSessionIdleWork()).toBe("none");
  }, 60_000);

  it("retires a terminal warm owner whose run no longer records a process", async () => {
    const { fixture, companyId, agentId, environmentId } = await idleWarmOwner("LIFE-NO-PID");
    const agent = lifecycleAgent(companyId, agentId);
    const driver = createLifecycleDriver(fixture.db, {} as never);
    try {
      // Native finalization cleared the run's process fields; the in-memory warm
      // owner would otherwise escape the stop with nothing left to reconcile.
      const [run] = await fixture.db.select({ processPid: heartbeatRuns.processPid, processGroupId: heartbeatRuns.processGroupId })
        .from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
      expect(run).toEqual({ processPid: null, processGroupId: null });
      expect(readNativeSessionIdleWork()).toBe("present");
      expect(await driver.runHost(agent)).toBe("complete");
      expect(readNativeSessionIdleWork()).toBe("none");
      expect(state.closeCalls).toBe(1);
    } finally {
      await cleanup(environmentId);
    }
  }, 60_000);

  it("keeps the stop pending while an idle warm owner's close is unconfirmed", async () => {
    const { fixture, companyId, agentId, environmentId } = await idleWarmOwner("LIFE-CLOSE-UNCONFIRMED");
    const agent = lifecycleAgent(companyId, agentId);
    const driver = createLifecycleDriver(fixture.db, {} as never);
    try {
      // Durable proof alone reads clear (no recorded process); the close is the
      // only evidence left, so an unconfirmed one must not settle the stop.
      const [run] = await fixture.db.select({ processPid: heartbeatRuns.processPid }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, fixture.runId));
      expect(run?.processPid).toBeNull();
      state.failCloseOnce = true;
      expect(await driver.runHost(agent)).toEqual({ pending: "native_warm_session_stop_unconfirmed" });
      expect(readNativeSessionIdleWork()).toBe("present");

      expect(await driver.runHost(agent)).toBe("complete");
      expect(readNativeSessionIdleWork()).toBe("none");
      expect(state.closeCalls).toBe(2);
    } finally {
      await cleanup(environmentId);
    }
  }, 60_000);

  it("keeps the stop pending while a cached warm owner's close is in flight", async () => {
    const { fixture, companyId, agentId, environmentId } = await idleWarmOwner("LIFE-CLOSE-IN-FLIGHT");
    const agent = lifecycleAgent(companyId, agentId);
    const driver = createLifecycleDriver(fixture.db, {} as never);
    try {
      // Durable proof reads clear; hold the only close mid-flight.
      state.closeGate = new Promise(resolve => { state.releaseClose = resolve; });
      const first = driver.runHost(agent);
      await state.closeStarted;
      expect(await driver.runHost(agent)).toEqual({ pending: "native_warm_session_busy" });
      expect(state.closeCalls).toBe(1);
      state.releaseClose?.();
      expect(await first).toBe("complete");
      expect(readNativeSessionIdleWork()).toBe("none");
    } finally {
      state.releaseClose?.();
      await cleanup(environmentId);
    }
  }, 60_000);

  it("keeps an owner fenced when the close-failure proof itself throws", async () => {
    const { fixture, companyId, agentId, environmentId } = await idleWarmOwner("LIFE-PROOF-THROWS");
    const agent = lifecycleAgent(companyId, agentId);
    const driver = createLifecycleDriver(fixture.db, {} as never);
    try {
      // The close fails with a diagnostic that reaches sandbox inspection, and
      // that inspection throws synchronously. Unknown is not gone.
      state.sandboxExecuteFault = true;
      state.closeError = attachRemoteRunnerRecoveryDiagnostic(new Error("warm close lost"),
        { stage: "process_verification", reason: "process_runner_id_missing" });
      expect(await driver.runHost(agent)).toEqual({ pending: "native_warm_session_stop_unconfirmed" });
      expect(readNativeSessionIdleWork()).toBe("present");

      state.sandboxExecuteFault = false;
      state.closeError = null;
      expect(await driver.runHost(agent)).toBe("complete");
      expect(readNativeSessionIdleWork()).toBe("none");
    } finally {
      await cleanup(environmentId);
    }
  }, 60_000);

  it("requires the finished run's process proof after its warm owner is retired", async () => {
    const { fixture, companyId, agentId, environmentId } = await idleWarmOwner("LIFE-PROOF-STILL-BLOCKS");
    const agent = lifecycleAgent(companyId, agentId);
    const driver = createLifecycleDriver(fixture.db, {} as never);
    let unrelated: { pid: number; command: string } | null = null;
    try {
      // A process this fake transport does not own: closing the owner cannot
      // stand in for the run's process proof.
      unrelated = spawnDummyRunner();
      const startedAt = await readProcessStartedAt(unrelated.pid);
      expect(startedAt).not.toBeNull();
      await fixture.db.update(heartbeatRuns)
        .set({ processPid: unrelated.pid, processGroupId: null, processStartedAt: new Date(startedAt!) })
        .where(eq(heartbeatRuns.id, fixture.runId));

      expect(await driver.runHost(agent)).toEqual({ pending: "run_process_alive" });
      expect(readNativeSessionIdleWork()).toBe("none");
      expect(processAlive(unrelated.pid)).toBe(true);

      process.kill(unrelated.pid, "SIGKILL");
      await waitForCondition("the unrelated process to exit", () => !processAlive(unrelated.pid!));
      expect(await driver.runHost(agent)).toBe("complete");
    } finally {
      if (unrelated && processAlive(unrelated.pid)) process.kill(unrelated.pid, "SIGKILL");
      await cleanup(environmentId);
    }
  }, 60_000);
});
