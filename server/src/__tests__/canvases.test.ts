import { randomUUID } from "node:crypto";
import { agents, companies, createDb } from "@paperclipai/db";
import type { CanvasElement } from "@paperclipai/shared";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forbidden } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { canvasRoutes } from "../routes/canvases.js";
import { projectToolRoutes } from "../routes/project-tools.js";
import { placeCanvasContent } from "../services/canvas-elements.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const companyId = randomUUID();
const agentId = randomUUID();
const { projectContext } = vi.hoisted(() => ({ projectContext: vi.fn() }));
vi.mock("../services/project-tool-context.js", () => ({ projectToolContext: projectContext }));

describe("company Canvas API and runtime MCP", () => {
  let postgres: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const app = express();
  const collection = `/companies/${companyId}/canvases`;

  beforeAll(async () => {
    postgres = await startEmbeddedPostgresTestDatabase("canvas-test-");
    db = createDb(postgres.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Canvas test", issuePrefix: "CANVAS" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Dana", adapterType: "claude_local" });
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = req.header("x-test-agent") ? { type: "agent", agentId, companyId, runId: randomUUID(), source: "agent_jwt" }
        : { type: "board", userId: "canvas-user", source: "session", companyIds: [companyId] };
      next();
    });
    app.use(canvasRoutes(db));
    app.use(projectToolRoutes(db));
    app.use(errorHandler);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end();
    await postgres?.cleanup();
  });

  it("persists a scene and allows only one save for the same base revision", async () => {
    const created = await request(app).post(collection).send({ title: "Launch plan" }).expect(201);
    const path = `${collection}/${created.body.id}`;
    const scene = { elements: [{ id: "brief", type: "text", text: "Draft", x: 0, y: 0, width: 80, height: 30 }], files: {} };
    const competing = await Promise.all([
      request(app).patch(path).send({ revision: 0, scene, title: "Launch plan A" }),
      request(app).patch(path).send({ revision: 0, scene, title: "Launch plan B" }),
    ]);
    expect(competing.map(result => result.status).sort()).toEqual([200, 409]);
    const saved = await request(app).get(path).expect(200);
    expect(saved.body).toMatchObject({ scene, revision: 1, createdByUserId: "canvas-user" });
    await request(app).get(`/companies/${randomUUID()}/canvases/${created.body.id}`).expect(403);
    const text = await request(app).get(`${path}?format=text`).expect(200);
    expect(text.body.text).toBe("[brief] Text: Draft");
  });

  it("registers, calls, and attributes the Canvas MCP tools to the active agent", async () => {
    const created = await request(app).post(collection).send({ title: "Agent handoff" }).expect(201);
    const canvasId = created.body.id;
    const mcp = (method: string, params: Record<string, unknown> = {}) => request(app).post("/mcp/project-tools")
      .set("x-test-agent", "1").send({ jsonrpc: "2.0", id: 1, method, params }).expect(200);

    projectContext.mockResolvedValue({ run: { companyId, agentId }, issue: { workMode: "standard" } });
    const list = await mcp("tools/list");
    expect(list.body.result.tools.map((tool: { name: string }) => tool.name))
      .toEqual(expect.arrayContaining(["canvas_list", "canvas_get", "canvas_add"]));
    const added = await mcp("tools/call", { name: "canvas_add", arguments: { canvasId, content: { type: "frame", title: "Attempts", notes: ["First attempt"] } } });
    expect(added.body.result.structuredContent).toMatchObject({ revision: 1, text: expect.stringContaining("Frame: Attempts · Dana") });
    const got = await mcp("tools/call", { name: "canvas_get", arguments: { canvasId } });
    expect(got.body.result.content[0].text).toContain("Note: First attempt");
    expect(got.body.result.content[0].text).not.toContain('"scene"');
    const stored = await request(app).get(`${collection}/${canvasId}`).expect(200);
    for (const element of stored.body.scene.elements) expect(element.customData).toMatchObject({ agentId, agentName: "Dana" });

    projectContext.mockImplementation(async (_db, _actor, write: boolean) => {
      if (write) throw forbidden("Canvas creation is unavailable in Ask or Plan mode");
      return { run: { companyId, agentId }, issue: { workMode: "ask" } };
    });
    expect((await mcp("tools/list")).body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain("canvas_add");
    expect((await mcp("tools/call", { name: "canvas_add", arguments: { canvasId } })).body.result.isError).toBe(true);
    await request(app).post(`${collection}/${canvasId}/add`).set("x-test-agent", "1")
      .send({ content: { type: "note", text: "Cannot add this note in Ask mode" } }).expect(403);
    await request(app).post(collection).set("x-test-agent", "1").send({ title: "Cannot create in Ask mode" }).expect(403);
    expect((await request(app).get(`${collection}/${canvasId}`).expect(200)).body.revision).toBe(1);
  });
});

it("places agent additions beside the anchor and outside existing elements", () => {
  const existing: CanvasElement[] = [
    { id: "anchor", type: "rectangle", x: 0, y: 0, width: 200, height: 150 },
    { id: "obstacle", type: "frame", x: 210, y: 30, width: 350, height: 200 },
  ];
  const added = placeCanvasContent(existing, { nearElementId: "anchor", content: { type: "frame", title: "Plan", notes: ["One", "Two"] } }, { agentId, agentName: "Dana" });
  const frame = added.at(-1)!;
  expect(frame).toMatchObject({ type: "frame", x: 236, y: 290 });
  const notes = added.filter(element => element.customData?.canvasRole === "note-background");
  expect(notes).toHaveLength(2);
  expect(notes[0]!.x + notes[0]!.width).toBeLessThan(notes[1]!.x);
  for (const element of added.slice(0, -1)) {
    expect(element.frameId).toBe(frame.id);
    expect(element.y + element.height).toBeLessThan(frame.y + frame.height);
  }
});
