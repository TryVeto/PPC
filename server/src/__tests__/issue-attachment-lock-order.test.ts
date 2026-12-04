import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import request, { type Response as SupertestResponse } from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageService } from "../storage/types.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

/** A one-shot signal whose payload is irrelevant. */
function createGate() {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  return {
    promise,
    resolve: () => resolve(undefined),
    reject,
  };
}
type Gate = ReturnType<typeof createGate>;

function errorCodes(error: unknown) {
  const codes: string[] = [];
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") codes.push(code);
  }
  return codes;
}

function settledLabel(result: PromiseSettledResult<unknown>) {
  if (result.status === "fulfilled") return "fulfilled";
  return `rejected(${errorCodes(result.reason).join(",") || String(result.reason)})`;
}

type ActivityRow = { pid: number | string; query: string; blockers: number[] | null };
type BlockingCycle = { first: ActivityRow; second: ActivityRow };

describePostgres("native attachment upload lock order", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let storageDirectory: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-attachment-lock-");
    db = createDb(database.connectionString);
    storageDirectory = await mkdtemp(join(tmpdir(), "paperclip-attachment-lock-"));
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    if (storageDirectory) await rm(storageDirectory, { recursive: true, force: true });
  });

  async function seedNativeCheckout(options: { runStatus?: "running" | "failed" } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const runStatus = options.runStatus ?? "running";
    const prefix = `ATL${companyId.slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Attachment lock order",
      issuePrefix: prefix,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Attachment uploader",
      role: "engineer",
      status: "active",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: runStatus,
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "manual",
      startedAt: new Date(),
      ...(runStatus === "failed"
        ? { finishedAt: new Date(), errorCode: "process_lost" }
        : {}),
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Upload the escrow artifact",
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionLockedAt: new Date(),
      executionAgentNameKey: "attachment uploader",
    });
    return { companyId, agentId, runId, issueId };
  }

  async function waiterCount(applicationName: string) {
    const rows = await db.execute<{ count: number }>(sql`
      select count(*)::int as count
      from pg_stat_activity
      where datname = current_database()
        and application_name = ${applicationName}
        and wait_event_type = 'Lock'
    `);
    return Number(rows[0]?.count ?? 0);
  }

  async function readBlockingCycle(): Promise<BlockingCycle | null> {
    const rows = await db.execute<ActivityRow>(sql`
      select pid, query, pg_blocking_pids(pid) as blockers
      from pg_stat_activity
      where datname = current_database()
        and cardinality(pg_blocking_pids(pid)) > 0
    `);
    const byPid = new Map(rows.map((row) => [Number(row.pid), row]));
    for (const row of rows) {
      for (const blocker of row.blockers ?? []) {
        const other = byPid.get(Number(blocker));
        if (other && (other.blockers ?? []).map(Number).includes(Number(row.pid))) {
          return { first: row, second: other };
        }
      }
    }
    return null;
  }

  /**
   * The reported failure was POST .../attachments -> assertCheckoutOwner ->
   * clearExecutionRunIfTerminal: the request held `issues FOR UPDATE` and then
   * asked for the execution run `FOR UPDATE`. The competing production writer
   * is releaseRunClaimedJustBeforeSuppression (heartbeat/queue.ts), which takes
   * the run row `FOR UPDATE` first and then updates the issue. That function is
   * internal to createHeartbeatQueue and is not reachable from
   * heartbeatService(), so this test models its exact statements. It is a
   * modeled equivalent of the caller's SQL, not a call into the production
   * function.
   */
  it("uploads a native attachment while a suppression release holds the run row", async () => {
    const f = await seedNativeCheckout();
    const routeDb = createDb(database.connectionString, {
      maxConnections: 1,
      applicationName: "paperclip-route-attachment",
    });
    const baseStorage = createStorageService(
      createLocalDiskStorageProvider(join(storageDirectory, "storage")),
    );
    const storageEntered = createGate();
    const storageContinue = createGate();
    const state = {
      storageStarted: false,
      routeWaited: false,
      cycle: null as BlockingCycle | null,
    };
    const storage: StorageService = {
      ...baseStorage,
      putFile: async (input) => {
        state.storageStarted = true;
        storageEntered.resolve();
        await storageContinue.promise;
        return baseStorage.putFile(input);
      },
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "agent",
        source: "agent_key",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      };
      next();
    });
    app.use("/api", issueRoutes(routeDb, storage, {}));
    const routeErrors: unknown[] = [];
    const captureRouteError: ErrorRequestHandler = (error, _req, _res, next) => {
      routeErrors.push(error);
      next(error);
    };
    app.use(captureRouteError);
    app.use(errorHandler);

    const releaseDb = createDb(database.connectionString, {
      maxConnections: 1,
      applicationName: "paperclip-suppression-release",
    });
    const holderDb = createDb(database.connectionString, {
      maxConnections: 1,
      applicationName: "paperclip-issue-holder",
    });

    let issueGate: Gate | null = null;
    let releaseGate: Gate | null = null;
    let holder: Promise<unknown> | null = null;
    let route: Promise<SupertestResponse> | null = null;
    let competitor: Promise<unknown> | null = null;
    let polling = false;
    let cyclePoller: Promise<void> | null = null;

    // The upload pool keeps PostgreSQL's default deadlock_timeout so the
    // attachment request is the side PostgreSQL aborts, as in the reported
    // failure. The suppression release gets a longer timeout so the evidence
    // names the attachment path's wait.
    const dbName = (await db.execute<{ name: string }>(sql`select current_database() as name`))[0]!.name;
    const quotedDbName = `"${dbName.replaceAll('"', '""')}"`;
    try {
      await routeDb.execute(sql`select 1`);
      await holderDb.execute(sql`select 1`);
      await db.execute(sql.raw(`alter database ${quotedDbName} set deadlock_timeout = '10s'`));
      await releaseDb.execute(sql`select 1`);
      await db.execute(sql.raw(`alter database ${quotedDbName} reset deadlock_timeout`));

      issueGate = createGate();
      releaseGate = createGate();
      const issueHeld = issueGate;
      const releaseIssue = releaseGate;
      holder = holderDb.transaction(async (tx) => {
        await tx
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.id, f.issueId))
          .for("update");
        issueHeld.resolve();
        await releaseIssue.promise;
      });
      await issueHeld.promise;

      const body = Buffer.from(`native attachment ${randomUUID()}\n`, "utf8");
      route = request(app)
        .post(`/api/companies/${f.companyId}/issues/${f.issueId}/attachments`)
        .set("X-Paperclip-Run-Id", f.runId)
        .attach("file", body, { filename: "native.txt", contentType: "text/plain" })
        .then((response) => response);

      // Pre-fix the request waits on the issue row inside assertCheckoutOwner.
      // Post-fix its lock-free fast path reaches storage (or completes) first.
      await expect
        .poll(async () => {
          if (state.storageStarted) return true;
          if ((await waiterCount("paperclip-route-attachment")) > 0) {
            state.routeWaited = true;
            return true;
          }
          return false;
        }, { timeout: 10_000, interval: 20 })
        .toBe(true);

      polling = true;
      cyclePoller = (async () => {
        while (polling) {
          try {
            const found = await readBlockingCycle();
            if (found) {
              state.cycle = found;
              return;
            }
          } catch {
            if (!polling) return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })();

      // Exact statements from releaseRunClaimedJustBeforeSuppression
      // (server/src/services/heartbeat/queue.ts): heartbeat_runs FOR UPDATE,
      // then UPDATE issues. This is a modeled equivalent, not the production
      // caller.
      competitor = releaseDb.transaction(async (tx) => {
        await tx.execute(sql`set local deadlock_timeout = '10s'`);
        const [candidate] = await tx
          .select({
            companyId: heartbeatRuns.companyId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, f.runId), eq(heartbeatRuns.status, "running")))
          .for("update");
        if (!candidate) return null;
        const now = new Date();
        const [released] = await tx
          .update(heartbeatRuns)
          .set({
            status: "queued",
            startedAt: null,
            responsibleUserId: null,
            updatedAt: now,
          })
          .where(and(eq(heartbeatRuns.id, f.runId), eq(heartbeatRuns.status, "running")))
          .returning();
        if (!released) return null;
        const context = (released.contextSnapshot ?? {}) as Record<string, unknown>;
        if (typeof context.issueId === "string") {
          await tx
            .update(issues)
            .set({
              executionRunId: null,
              executionAgentNameKey: null,
              executionLockedAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(issues.id, context.issueId),
                eq(issues.companyId, released.companyId),
                eq(issues.executionRunId, released.id),
              ),
            );
        }
        return released;
      });
      void competitor.catch(() => undefined);

      await expect
        .poll(async () => (await waiterCount("paperclip-suppression-release")) > 0, {
          timeout: 10_000,
          interval: 20,
        })
        .toBe(true);

      releaseIssue.resolve();
      await holder;

      if (state.storageStarted) {
        // The upload is past ownership and waiting for storage. Let the
        // suppression release take the issue and commit; it no longer holds
        // the run when the upload registers the attachment.
        await competitor;
        storageContinue.resolve();
      } else {
        // Pre-fix path: the request is in the run/issue cycle. Releasing the
        // storage gate is a no-op because it never reached storage.
        storageContinue.resolve();
        await Promise.allSettled([route, competitor]);
      }

      const response = await route;
      polling = false;
      await cyclePoller;

      const cycle = state.cycle;
      const codes = routeErrors.flatMap(errorCodes);
      if (codes.includes("40P01")) {
        expect(
          cycle,
          "PostgreSQL reported 40P01 but the test did not observe the run <-> issue wait cycle",
        ).not.toBeNull();
        const statements = [cycle!.first.query, cycle!.second.query].join("\n");
        expect(statements).toContain("heartbeat_runs");
        expect(statements).toContain("issues");
      }
      expect(
        response.status,
        `attachment upload=${response.status} ${JSON.stringify(response.body)}` +
          (state.routeWaited ? " (route waited on the issue row)" : "") +
          (codes.length ? ` codes=${codes.join(",")}` : "") +
          (cycle ? `\ncycle: ${cycle.first.query.trim()} <-> ${cycle.second.query.trim()}` : ""),
      ).toBe(201);
      expect(codes).not.toContain("40P01");
      expect(response.body).toMatchObject({
        issueId: f.issueId,
        originalFilename: "native.txt",
        originatingRunId: f.runId,
        createdByAgentId: f.agentId,
        sha256: createHash("sha256").update(body).digest("hex"),
      });

      const content = await request(app)
        .get(`/api/attachments/${response.body.id}/content`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
          res.on("error", callback);
        });
      expect(content.status).toBe(200);
      expect(content.body.equals(body)).toBe(true);

      const [persistedRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, f.runId));
      expect(persistedRun).toMatchObject({
        runtimeMode: "native",
        nativeIssueId: f.issueId,
      });
    } finally {
      releaseGate?.resolve();
      await holder?.catch(() => undefined);
      polling = false;
      await cyclePoller?.catch(() => undefined);
      storageContinue.resolve();
      const pending = [route, competitor].filter(
        (promise): promise is Promise<unknown> => Boolean(promise),
      );
      if (pending.length) {
        await new Promise<void>((resolve) => {
          // test-budget:allow-sleep: bounded cleanup deadline for transactions this test started; cleared as soon as they settle.
          const deadline = setTimeout(resolve, 15_000);
          void Promise.allSettled(pending).finally(() => {
            clearTimeout(deadline);
            resolve();
          });
        });
      }
      await releaseDb?.$client.end({ timeout: 5 });
      await routeDb?.$client.end({ timeout: 5 });
      await holderDb?.$client.end({ timeout: 5 });
    }
  }, 30_000);

  it("leaves a terminal claim alone while a same-run restoration holds the run", async () => {
    const f = await seedNativeCheckout({ runStatus: "failed" });
    const runLocked = createGate();
    const releaseRestore = createGate();
    const restoration = db.transaction(async (tx) => {
      await tx
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, f.runId))
        .for("update");
      await tx
        .update(heartbeatRuns)
        .set({ status: "running", finishedAt: null, error: null, errorCode: null })
        .where(eq(heartbeatRuns.id, f.runId));
      runLocked.resolve();
      await releaseRestore.promise;
    });
    await runLocked.promise;

    // SKIP LOCKED must return the clear without waiting for the restoration,
    // and without removing a claim the restoration is about to keep.
    try {
      let settled = false;
      const cleared = issueService(db)
        .clearExecutionRunIfTerminal(f.issueId)
        .finally(() => {
          settled = true;
        });
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 2_000, interval: 10 });
      expect(await cleared).toBe(false);

      const [whileRestoring] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, f.issueId));
      expect(whileRestoring.executionRunId).toBe(f.runId);

      releaseRestore.resolve();
      await restoration;

      const [after] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(after.executionRunId).toBe(f.runId);
      const [run] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, f.runId));
      expect(run).toMatchObject({
        status: "running",
        runtimeMode: "native",
        nativeIssueId: f.issueId,
      });
    } finally {
      releaseRestore.resolve();
      await restoration.catch(() => undefined);
    }
  }, 30_000);

  it("accepts 20 consecutive native multipart uploads without retry and reads back exact bytes", async () => {
    const f = await seedNativeCheckout();
    const storage = createStorageService(
      createLocalDiskStorageProvider(join(storageDirectory, "storage-20")),
    );
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "agent",
        source: "agent_key",
        companyId: f.companyId,
        agentId: f.agentId,
        runId: f.runId,
      };
      next();
    });
    app.use("/api", issueRoutes(db, storage, {}));
    app.use(errorHandler);

    const uploaded: Array<{ filename: string; sha256: string }> = [];
    for (let index = 0; index < 20; index += 1) {
      const bytes = Buffer.from(
        `M1 native attachment ${index} ${randomUUID()}\n`,
        "utf8",
      );
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const filename = `m1-native-${index}.txt`;
      const response = await request(app)
        .post(`/api/companies/${f.companyId}/issues/${f.issueId}/attachments`)
        .set("X-Paperclip-Run-Id", f.runId)
        .attach("file", bytes, { filename, contentType: "text/plain" });

      expect(response.status, `${filename}: ${JSON.stringify(response.body)}`).toBe(201);
      expect(response.body).toMatchObject({
        issueId: f.issueId,
        originalFilename: filename,
        originatingRunId: f.runId,
        createdByAgentId: f.agentId,
        sha256,
      });
      uploaded.push({ filename, sha256 });

      const content = await request(app)
        .get(`/api/attachments/${response.body.id}/content`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
          res.on("error", callback);
        });
      expect(content.status, `${filename} readback`).toBe(200);
      expect(createHash("sha256").update(content.body).digest("hex")).toBe(sha256);
      expect(content.body.equals(bytes), `${filename} exact bytes`).toBe(true);
    }

    const listed = await request(app).get(`/api/issues/${f.issueId}/attachments`);
    expect(listed.status).toBe(200);
    expect(listed.body).toHaveLength(20);
    expect(new Set(listed.body.map((row: { sha256: string }) => row.sha256)).size).toBe(20);
    expect(
      listed.body.map((row: { originalFilename: string }) => row.originalFilename).sort(),
    ).toEqual(uploaded.map((row) => row.filename).sort());

    const [persistedRun] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.runId));
    expect(persistedRun).toMatchObject({
      runtimeMode: "native",
      nativeIssueId: f.issueId,
    });
  }, 30_000);
});
