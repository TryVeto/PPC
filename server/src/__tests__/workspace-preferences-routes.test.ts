import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { workspacePreferenceRoutes } from "../routes/workspace-preferences.js";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), findCompany: vi.fn() }));
vi.mock("../services/workspace-preferences.js", () => ({ workspacePreferenceService: () => mocks }));
const snippetMocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("../services/snippets.js", () => ({ snippetService: () => snippetMocks }));
const companyId = "11111111-1111-4111-8111-111111111111";
const url = `/api/companies/${companyId}/workspace-preferences/me`;
const viewer: Express.Request["actor"] = {
  type: "board", source: "session", userId: "alice", companyIds: [companyId],
  memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
};
const app = (identity: Express.Request["actor"] = viewer) => {
  const result = express(); result.use(express.json());
  result.use((req, _res, next) => { req.actor = identity; next(); });
  result.use("/api", workspacePreferenceRoutes({ query: { companies: { findFirst: mocks.findCompany } } } as never));
  result.use(errorHandler); return result;
};
describe("workspace preference authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findCompany.mockResolvedValue({ id: companyId });
    mocks.get.mockImplementation(async userId => ({ userId, coordinatorWorkspaceEnabled: false, timeZone: null, updatedAt: null }));
    mocks.set.mockImplementation(async (_companyId, userId, update) => ({ userId, coordinatorWorkspaceEnabled: update.coordinatorWorkspaceEnabled ?? true, timeZone: update.timeZone ?? null, updatedAt: null }));
  });
  it("reads only the caller and allows a non-admin viewer to save their own choice", async () => {
    const response = await request(app()).get("/api/workspace-preferences/me").expect(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(mocks.get).toHaveBeenCalledWith("alice");
    await request(app()).put(url).send({ coordinatorWorkspaceEnabled: true }).expect(200);
    expect(mocks.set).toHaveBeenCalledWith(companyId, "alice", { coordinatorWorkspaceEnabled: true, timeZone: undefined });
    await request(app()).put(url).send({ timeZone: "America/Chicago" }).expect(200);
    expect(mocks.set).toHaveBeenLastCalledWith(companyId, "alice", { coordinatorWorkspaceEnabled: undefined, timeZone: "America/Chicago" });
  });
  it.each([
    { type: "none", source: "none" },
    { type: "agent", source: "agent_key", companyId, agentId: "agent" },
    { type: "board", source: "session", companyIds: [companyId] },
  ])("rejects callers without a human principal: $type", async identity => {
    await request(app(identity as Express.Request["actor"])).get("/api/workspace-preferences/me").expect(403);
    await request(app(identity as Express.Request["actor"])).put(url).send({ coordinatorWorkspaceEnabled: true }).expect(403);
    expect(mocks.get).not.toHaveBeenCalled(); expect(mocks.set).not.toHaveBeenCalled();
  });
  it("does not accept someone else's identity or silently coerce the preference", async () => {
    for (const body of [{ coordinatorWorkspaceEnabled: true, userId: "bob" }, { coordinatorWorkspaceEnabled: "true" }, {}, { timeZone: "Not/A_Zone" }]) {
      await request(app()).put(url).send(body).expect(400);
    }
    expect(mocks.set).not.toHaveBeenCalled();
  });
  it("rejects foreign or inactive audit context, including instance admins without company access", async () => {
    for (const identity of [{ ...viewer, companyIds: [] }, { ...viewer, memberships: [] }, { ...viewer, companyIds: [], isInstanceAdmin: true }]) {
      await request(app(identity)).put(url).send({ coordinatorWorkspaceEnabled: true }).expect(403);
    }
    mocks.findCompany.mockResolvedValue(null);
    await request(app()).put(url).send({ coordinatorWorkspaceEnabled: true }).expect(404);
    expect(mocks.set).not.toHaveBeenCalled();
  });
  it("accepts the existing local implicit principal", async () => {
    await request(app({ type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true }))
      .put(url).send({ coordinatorWorkspaceEnabled: false }).expect(200);
    expect(mocks.set).toHaveBeenCalledWith(companyId, "local-board", { coordinatorWorkspaceEnabled: false, timeZone: undefined });
  });
  it("reports a failed save rather than claiming the shell changed", async () => {
    mocks.set.mockRejectedValue(new Error("Database unavailable"));
    await request(app()).put(url).send({ coordinatorWorkspaceEnabled: true }).expect(500);
  });
});

describe("personal snippet routes", () => {
  const getUrl = "/api/workspace-preferences/me/snippets";
  const saveUrl = `${url}/snippets`;
  const revision = randomUUID();
  const snippet = { id: randomUUID(), name: "Support", text: "Check the ticket.\nReply with status." };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findCompany.mockResolvedValue({ id: companyId });
    snippetMocks.get.mockResolvedValue({ userId: "alice", revision, snippets: [snippet] });
    snippetMocks.set.mockImplementation(async (_company, userId, update) => ({ userId, ...update }));
  });

  it("uses the signed-in board user and keeps reads private", async () => {
    const response = await request(app()).get(getUrl).expect(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(snippetMocks.get).toHaveBeenCalledWith("alice");
    await request(app()).put(saveUrl).send({ revision, snippets: [snippet] }).expect(200);
    expect(snippetMocks.set).toHaveBeenCalledWith(companyId, "alice", { revision, snippets: [snippet] });
  });

  it.each([
    { type: "none", source: "none" },
    { type: "agent", source: "agent_key", companyId, agentId: "agent", userId: "alice" },
    { ...viewer, source: "board_key" },
    { ...viewer, source: "mcp_oauth" },
    { type: "board", source: "session", companyIds: [companyId] },
  ])("blocks reads and writes without a board user: $type", async identity => {
    const target = app(identity as Express.Request["actor"]);
    await request(target).get(getUrl).expect(403);
    await request(target).put(saveUrl).send({ revision, snippets: [snippet] }).expect(403);
    expect(snippetMocks.get).not.toHaveBeenCalled();
    expect(snippetMocks.set).not.toHaveBeenCalled();
  });

  it("requires active access to the company that receives the audit entry", async () => {
    await request(app({ ...viewer, memberships: [] })).put(saveUrl).send({ revision, snippets: [] }).expect(403);
    expect(snippetMocks.set).not.toHaveBeenCalled();
  });

  it("validates the list and both fields before saving", async () => {
    const target = app();
    for (const body of [
      { revision, snippets: [{ ...snippet, name: "" }] },
      { revision, snippets: [{ ...snippet, name: "a".repeat(61) }] },
      { revision, snippets: [{ ...snippet, text: "" }] },
      { revision, snippets: [{ ...snippet, text: "a".repeat(8001) }] },
      { revision, snippets: Array.from({ length: 101 }, () => ({ ...snippet, id: randomUUID() })) },
      { revision, snippets: [snippet, snippet] },
      { revision, snippets: [snippet], userId: "bob" },
    ]) await request(target).put(saveUrl).send(body).expect(400);
    expect(snippetMocks.set).not.toHaveBeenCalled();
    await request(target).put(saveUrl).send({ revision, snippets: [{ ...snippet, name: "a".repeat(60), text: "a".repeat(8000) }] }).expect(200);
  });
});
