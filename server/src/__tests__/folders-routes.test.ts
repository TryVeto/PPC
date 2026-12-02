import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFolderService = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  moveFolder: vi.fn(),
  moveItem: vi.fn(),
  deleteFolder: vi.fn(),
  getFolder: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  folderService: () => mockFolderService,
  logActivity: mockLogActivity,
}));

async function createApp(type: "board" | "agent" = "board") {
  vi.resetModules();
  const [{ errorHandler }, { folderRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/folders.js") as Promise<typeof import("../routes/folders.js")>,
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = type === "agent" ? {
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
    } : {
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", folderRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("folder routes", () => {
  beforeEach(() => {
    for (const mock of Object.values(mockFolderService)) mock.mockReset();
    mockLogActivity.mockReset();
  });

  it("routes item moves to the item move handler before the folder reorder route", async () => {
    mockFolderService.moveItem.mockResolvedValue({
      kind: "routine",
      itemId: "11111111-1111-4111-8111-111111111111",
      folderId: "22222222-2222-4222-8222-222222222222",
    });

    const app = await createApp();
    const res = await request(app)
      .post("/api/companies/company-1/folders/items/move")
      .send({
        kind: "routine",
        itemId: "11111111-1111-4111-8111-111111111111",
        folderId: "22222222-2222-4222-8222-222222222222",
      });

    expect(res.status).toBe(200);
    expect(mockFolderService.moveItem).toHaveBeenCalledWith("company-1", {
      kind: "routine",
      itemId: "11111111-1111-4111-8111-111111111111",
      folderId: "22222222-2222-4222-8222-222222222222",
    });
    expect(mockFolderService.moveFolder).not.toHaveBeenCalled();
  });

  it("denies agent actors access to the agent folder APIs", async () => {
    const folderId = "22222222-2222-4222-8222-222222222222";
    mockFolderService.getFolder.mockResolvedValue({ kind: "agent" });
    const app = await createApp("agent");
    const base = "/api/companies/company-1/folders";

    await request(app).get(`${base}?kind=agent`).expect(403);
    await request(app).post(base).send({ kind: "agent", name: "Research" }).expect(403);
    await request(app).post(`${base}/items/move`).send({
      kind: "agent", itemId: "11111111-1111-4111-8111-111111111111", folderId,
    }).expect(403);
    await request(app).patch(`${base}/${folderId}`).send({ name: "Editorial" }).expect(403);
    await request(app).post(`${base}/${folderId}/move`).send({ position: 0 }).expect(403);
    await request(app).delete(`${base}/${folderId}`).expect(403);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });
});
