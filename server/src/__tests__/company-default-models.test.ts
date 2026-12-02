import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, principalPermissionGrants } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import {
  agentRuntimeSettingsPatchSchema, aiConnectionPoolMemberSchema, applyDefaultModelToNewAgent, isOutdatedAgentModel,
  pickerAgentModels, updateCompanyDefaultModelSchema,
} from "@paperclipai/shared";
import { defaultModelRoutes } from "../routes/default-models.js";
import { errorHandler } from "../middleware/index.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { assertAgentModelAllowed, companyDefaultModelService } from "../services/company-default-models.js";
import { persistJobTypeDecision } from "../services/heartbeat/job-type-routing.js";
import { companyJobTypeModelService } from "../services/job-type-models.js";
import { codexCandidate } from "../services/model-router.js";
import { codexModelFallbackCandidates } from "../services/native-runtime/codex-model-fallback.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-default-models-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default-models-fixture");
  database = await startEmbeddedPostgresTestDatabase("paperclip-default-models-db-");
  db = createDb(database.connectionString);
}, 90000);
afterAll(async () => { await database?.cleanup(); vi.unstubAllEnvs(); if (home) await rm(home, { recursive: true, force: true }); });

let sequence = 0;
async function fixture() {
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Default model tests", issuePrefix: `DM${++sequence}` });
  await db.insert(companyMemberships).values({ companyId, principalId: "alice", principalType: "user", status: "active", membershipRole: "owner" });
  const connections = aiConnectionService(db);
  const openai = await connections.save(companyId, "alice", { provider: "openai", method: "api_key", name: "OpenAI shared", ownership: "shared", apiKey: "fixture-openai", agentIds: [], allAgents: true }, "fixture-openai");
  const anthropic = await connections.save(companyId, "alice", { provider: "anthropic", method: "api_key", name: "Anthropic shared", ownership: "shared", apiKey: "fixture-anthropic", agentIds: [], allAgents: true }, "fixture-anthropic");
  const service = companyDefaultModelService(db);
  await service.configure(companyId, "alice", { category: "everyday", connectionId: openai.connectionId, grantId: openai.grantId, model: "gpt-6.2-sol" });
  return { companyId, openai, anthropic, service };
}

describe("company default models", () => {
  it("applies the everyday default to a hire that names no model", async () => {
    const f = await fixture();
    const hire = await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {} });
    expect(hire.adapterConfig).toMatchObject({ provider: "codex", model: "gpt-6.2-sol" });
    expect(hire.runtimeConfig).toEqual({
      aiConnection: { provider: "openai", method: "api_key", mode: "shared",
        connectionId: f.openai.connectionId, grantId: f.openai.grantId },
    });
    const legacy = await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {} });
    expect(legacy.adapterConfig).toEqual({ model: "gpt-6.2-sol" });
  });

  it("lets an explicit model win over the default", async () => {
    const f = await fixture();
    const input = { adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-opus-5-5" }, runtimeConfig: {} };
    expect(await f.service.applyToNewAgent(f.companyId, "everyday", input)).toBe(input);
    // A different harness the caller picked is never switched either.
    const claude = { adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {} };
    expect(await f.service.applyToNewAgent(f.companyId, "everyday", claude)).toBe(claude);
  });

  it("saves and applies default thinking without replacing an explicit effort", async () => {
    const f = await fixture();
    const other = await fixture();
    const { agentRoutes } = await import("../routes/agents.js");
    const companyIds = [f.companyId, other.companyId];
    await db.insert(authUsers).values({
      id: "alice", email: "alice@example.test", name: "Alice", createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(principalPermissionGrants).values(companyIds.map(companyId => ({
      companyId, principalType: "user", principalId: "alice", permissionKey: "agents:create",
    })));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board", userId: "alice", source: "session", companyIds,
        memberships: companyIds.map(companyId => ({ companyId, status: "active", membershipRole: "owner" })),
      };
      next();
    });
    app.use("/api", defaultModelRoutes(db));
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    const url = `/api/companies/${f.companyId}/default-models`;
    const everyday = { category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "gpt-6.2-sol" };
    expect((await request(app).put(url).send({ ...everyday, effort: "high" })).status).toBe(200);
    expect((await request(app).get(url)).body.defaults).toContainEqual(expect.objectContaining({ ...everyday, effort: "high" }));

    async function createAgent(companyId: string, name: string, adapterConfig: Record<string, unknown> = {}) {
      const result = await request(app).post(`/api/companies/${companyId}/agents`).send({
        setupId: randomUUID(), name, role: "engineer", adapterType: "codex_local", runner: "legacy", adapterConfig,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      const [saved] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, result.body.id)));
      return saved!;
    }
    const inherited = await createAgent(f.companyId, "Inherits thinking");
    expect(inherited.adapterConfig).toMatchObject({ model: everyday.model, modelReasoningEffort: "high" });
    expect(inherited.runtimeConfig).toMatchObject({ aiConnection: { connectionId: everyday.connectionId } });
    const overridden = await createAgent(f.companyId, "Overrides thinking", { modelReasoningEffort: "low" });
    expect(overridden.adapterConfig).toMatchObject({ model: everyday.model, modelReasoningEffort: "low" });
    const isolated = await createAgent(other.companyId, "Other company agent");
    expect(isolated.adapterConfig).not.toHaveProperty("modelReasoningEffort");
    expect(isolated.runtimeConfig).toMatchObject({ aiConnection: { connectionId: other.openai.connectionId } });
    expect(await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "paperclip_runner", adapterConfig: {} })).toMatchObject({
      adapterConfig: { model: everyday.model, modelReasoningEffort: "high" },
    });
    expect(await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "codex_local", adapterConfig: { modelReasoningEffort: "low" } })).toMatchObject({
      adapterConfig: { model: everyday.model, modelReasoningEffort: "low" },
    });
    expect((await request(app).put(url).send({ ...everyday, effort: null })).body).toMatchObject({ effort: null });
    const [unchanged] = await db.select().from(agents).where(eq(agents.id, inherited.id));
    expect(unchanged?.adapterConfig).toMatchObject({ modelReasoningEffort: "high" });
    const afterClear = await f.service.applyToNewAgent(f.companyId, "everyday", { adapterType: "codex_local", adapterConfig: {} });
    expect(afterClear.adapterConfig).toEqual({ model: everyday.model });

    const light = { category: "light", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-sonnet-5-5", effort: "low" };
    expect((await request(app).put(url).send({ ...light, model: "claude-haiku-5-5" })).status).toBe(400);
    expect((await request(app).put(url).send(light)).status).toBe(200);
    expect(await f.service.applyToNewAgent(f.companyId, "light", { adapterType: "claude_local", adapterConfig: {} })).toMatchObject({
      adapterConfig: { model: light.model, effort: "low" },
    });
  });

  it("gives built-in helpers the light default", async () => {
    const f = await fixture();
    await f.service.configure(f.companyId, "alice", { category: "light", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-haiku-5-5" });
    const helper = await f.service.applyToNewAgent(f.companyId, "light", { adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {} });
    expect(helper.adapterConfig).toEqual({ model: "claude-haiku-5-5" });
    expect(helper.runtimeConfig).toMatchObject({
      aiConnection: { provider: "anthropic", mode: "shared", connectionId: f.anthropic.connectionId },
    });
    // Without a saved row the light default is still Haiku 5.5.
    const empty = await fixture();
    expect((await empty.service.defaults(empty.companyId)).find(row => row.category === "light")).toMatchObject({ model: "claude-haiku-5-5", configured: false });
  });

  it("rejects gpt-6.1-sol everywhere", async () => {
    const f = await fixture();
    expect(() => assertAgentModelAllowed({ model: "gpt-6.1-sol" })).toThrow(/not allowed/);
    expect(() => assertAgentModelAllowed({ model: "openai/gpt-6.1-sol" })).toThrow(/not allowed/);
    expect(() => assertAgentModelAllowed({ model: "gpt-6.2-sol" })).not.toThrow();
    expect(updateCompanyDefaultModelSchema.safeParse({ category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "gpt-6.1-sol" }).success).toBe(false);
    await expect(f.service.configure(f.companyId, "alice", { category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "gpt-6.1-sol" })).rejects.toThrow();
    expect(agentRuntimeSettingsPatchSchema.safeParse({ harness: "codex_local", model: "gpt-6.1-sol", expected: { model: null, aiConnection: null } }).success).toBe(false);
    expect(aiConnectionPoolMemberSchema.safeParse({ id: randomUUID(), binding: { provider: "openai", method: "api_key", mode: "shared", connectionId: f.openai.connectionId, grantId: f.openai.grantId },
      profile: { provider: "codex", model: "gpt-6.1-sol" } }).success).toBe(false);
    expect(codexCandidate("gpt-6.1-sol", "medium")).toBeNull();
    expect(codexModelFallbackCandidates("gpt-6.2-sol")).not.toContain("gpt-6.1-sol");
  });

  it("offers only the newest GPT and Claude models in a picker", () => {
    const offered = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "claude-fable-5-2", "claude-haiku-4-5", "claude-opus-5", "grok-4.7", "openai/gpt-6.2-sol", "openai/gpt-5.6-sol"]
      .map((id) => ({ id, label: id }));
    expect(pickerAgentModels(offered).map((model) => model.id)).toEqual([
      "gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "grok-4.7", "openai/gpt-6.2-sol",
    ]);
    // The model an agent is on now stays, marked, so the picker still shows it.
    expect(pickerAgentModels(offered, "claude-haiku-4-5").find((model) => model.id === "claude-haiku-4-5")?.label).toBe("claude-haiku-4-5 (outdated)");
    expect(pickerAgentModels(offered, "gpt-6.1-sol").find((model) => model.id === "gpt-6.1-sol")?.label).toBe("gpt-6.1-sol (not allowed)");
    expect(pickerAgentModels(offered, "claude-haiku-4-5").some((model) => model.id === "claude-opus-5")).toBe(false);
  });

  it("flags outdated models and the agents still on them", async () => {
    const f = await fixture();
    expect(isOutdatedAgentModel("claude-haiku-4-5")).toBe(true);
    expect(isOutdatedAgentModel("gpt-6-sol")).toBe(true);
    expect(isOutdatedAgentModel("anthropic/claude-sonnet-5")).toBe(true);
    for (const model of ["gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "grok-4.7", ""]) {
      expect(isOutdatedAgentModel(model)).toBe(false);
    }
    await db.insert(agents).values([
      { companyId: f.companyId, name: "Old helper", adapterType: "claude_local", adapterConfig: { model: "claude-haiku-4-5" } },
      { companyId: f.companyId, name: "Current", adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: "gpt-6.2-sol" },
        runtimeConfig: { aiConnection: { provider: "openai", method: "api_key", mode: "shared", connectionId: f.openai.connectionId, grantId: f.openai.grantId } } },
    ]);
    const view = await f.service.view(f.companyId, "alice", true);
    expect(view.agents.find(agent => agent.name === "Old helper")).toMatchObject({ outdated: true, category: null });
    expect(view.agents.find(agent => agent.name === "Current")).toMatchObject({ outdated: false, category: "everyday" });
    expect(view.connections.map(connection => [connection.name, connection.models])).toEqual(expect.arrayContaining([
      ["OpenAI shared", ["gpt-6.2-sol"]],
      ["Anthropic shared", ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]],
    ]));
  });

  it("leaves existing agents unchanged when a default changes", async () => {
    const f = await fixture();
    const [existing] = await db.insert(agents).values({ companyId: f.companyId, name: "Veteran", adapterType: "codex_local", adapterConfig: { model: "gpt-6-sol" } }).returning();
    await f.service.configure(f.companyId, "alice", { category: "everyday", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-sonnet-5-5" });
    await f.service.configure(f.companyId, "alice", { category: "light", connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId, model: "claude-haiku-5-5" });
    const [after] = await db.select().from(agents).where(eq(agents.id, existing!.id));
    expect(after!.adapterType).toBe("codex_local");
    expect(after!.adapterConfig).toEqual({ model: "gpt-6-sol" });
    expect(after!.runtimeConfig).toEqual(existing!.runtimeConfig);
    expect(after!.updatedAt).toEqual(existing!.updatedAt);
  });

  it("refuses a model the chosen connection cannot run", async () => {
    const f = await fixture();
    await expect(f.service.configure(f.companyId, "alice", { category: "everyday", connectionId: f.openai.connectionId, grantId: f.openai.grantId, model: "claude-opus-5-5" }))
      .rejects.toThrow(/does not run on/);
    expect(applyDefaultModelToNewAgent({ adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: { aiConnection: { provider: "anthropic" } } },
      { category: "everyday", model: "gpt-6.2-sol", binding: null })).toBeNull();
  });
});

describe("job type model settings API", () => {
  it("reuses a persisted routing answer on redispatch and scopes it to the task and agent", async () => {
    const { companyId, anthropic } = await fixture();
    const [agent, otherAgent] = await db.insert(agents).values([
      { companyId, name: "Router", adapterType: "paperclip_runner" },
      { companyId, name: "Other router", adapterType: "paperclip_runner" },
    ]).returning({ id: agents.id });
    const issueId = randomUUID();
    const taskKey = `issue:${issueId}`;
    const input = {
      companyId, agentId: agent!.id, issueId, taskKey, task: { title: "Build a card" },
      adapterType: "paperclip_runner", responsibleUserId: "alice", humanModelOverride: false,
      hasSession: false, recovering: false, persisted: null,
    };
    const target = { connectionId: anthropic.connectionId, grantId: anthropic.grantId, model: "claude-sonnet-5-5" };
    const job = { ...target, name: "Frontend", useWhen: "Build a user interface" };
    const decide = vi.fn(async () => ({
      status: "succeeded" as const, invocationId: randomUUID(),
      answers: { jobType: { type: "choice" as const, choice: "job_1", confidence: 0.95 } },
      usage: { inputTokens: 1, outputTokens: 1, costCents: "0.1", costStatus: "reported" as const },
    }));
    const service = companyJobTypeModelService(db, { decide });
    await service.configure(companyId, "alice", { enabled: true, jobTypes: [job] });
    const first = await service.route(input);
    expect(first?.record).toMatchObject({ source: "fresh", job });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent!.id, nativeIssueId: issueId, status: "succeeded",
    }).returning({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId });
    await persistJobTypeDecision(db, run!, first!.record);

    expect(await service.route(input)).toMatchObject({ record: { source: "cached", job } });
    expect(await service.route({ ...input, taskKey: issueId, hasSession: true })).toMatchObject({ record: { source: "cached", taskKey: issueId, job } });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(await service.route({ ...input, agentId: otherAgent!.id })).toMatchObject({ record: { source: "fresh" } });
    expect(await service.route({ ...input, issueId: randomUUID() })).toMatchObject({ record: { source: "fresh" } });
    expect(decide).toHaveBeenCalledTimes(3);
  });

  it("validates, saves and reads the ordered settings with the default-model permission rules", async () => {
    const f = await fixture();
    const app = express();
    app.use(express.json());
    let membershipRole: "owner" | "viewer" = "owner";
    app.use((req, _res, next) => {
      req.actor = {
        type: "board", userId: "alice", source: "session", companyIds: [f.companyId],
        memberships: [{ companyId: f.companyId, status: "active", membershipRole }],
      };
      next();
    });
    app.use("/api", defaultModelRoutes(db));
    app.use(errorHandler);
    const url = `/api/companies/${f.companyId}/job-type-models`;
    const job = {
      name: "Designing frontends", useWhen: "Building pages",
      connectionId: f.anthropic.connectionId, grantId: f.anthropic.grantId,
      model: "claude-sonnet-5-5", effort: "low",
    };
    const fallback = { connectionId: job.connectionId, grantId: job.grantId, model: "claude-haiku-5-5" };
    const valid = { enabled: true, jobTypes: [job, { ...job, name: "Writing docs" }], confidenceBar: 0.9, fallback, holdFallback: null };
    await f.service.configure(f.companyId, "alice", { category: "light", ...fallback });
    expect((await request(app).get(url)).body).toMatchObject({
      enabled: false, jobTypes: [], canManage: true, availability: { available: false },
      lightDefault: { model: fallback.model, connectionName: "Anthropic shared", hasConnection: true },
    });
    expect((await request(app).put(url).send({ ...valid, jobTypes: [{ ...job, effort: "ultra" }] })).status).toBe(400);
    expect((await request(app).put(url).send({ ...valid, jobTypes: [{ ...job, model: "gpt-6.2-sol" }] })).status).toBe(422);
    expect((await request(app).put(url).send({ ...valid, jobTypes: [{ ...job, grantId: randomUUID() }] })).status).toBe(403);
    expect((await request(app).put(url).send({ ...valid, confidenceBar: 1.1 })).status).toBe(400);
    expect((await request(app).put(url).send({ ...valid, holdFallback: { ...fallback, effort: "low" } })).status).toBe(400);
    expect((await request(app).put(url).send({ ...valid, fallback: { ...fallback, model: "gpt-6.2-sol" } })).status).toBe(422);
    expect((await request(app).put(url).send({ ...valid, holdFallback: { ...fallback, grantId: randomUUID() } })).status).toBe(403);
    expect((await request(app).put(url).send(valid)).body).toEqual(valid);
    expect((await request(app).get(url)).body).toMatchObject(valid);
    expect((await request(app).get(`/api/companies/${randomUUID()}/job-type-models`)).status).toBe(403);

    membershipRole = "viewer";
    await db.update(companyMemberships).set({ membershipRole }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, "alice"),
    ));
    expect((await request(app).get(url)).body).toMatchObject({ ...valid, canManage: false, connections: [] });
    expect((await request(app).put(url).send({ enabled: false, jobTypes: [] })).status).toBe(403);
  });
});
