import express from "express";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companies, createDb, issues, projects, recipeCases, type Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { HttpError } from "../errors.js";
import {
  m2CookbookRoutes,
  readM2CookbookCases,
  type M2CookbookCase,
  type M2CookbookRouteDeps,
  type M2CookbookStats,
} from "../routes/m2-cookbook.js";
import type { M2CookbookCatalog, M2CookbookRecipe, M2CookbookVersion } from "../services/m2-cookbook-catalog.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "user-1";
const RECIPE_ID = "weekly-digest";

const recipe: M2CookbookRecipe = {
  id: RECIPE_ID,
  name: "Weekly digest",
  description: "A short Friday summary for the operator.",
  version: 4,
  status: "active",
};

const versions: M2CookbookVersion[] = [
  { version: 3, manifestVersion: "0.3.0", gitCommit: "4f0c2a1", status: "released", designOnly: false },
  { version: 4, manifestVersion: "0.4.0", gitCommit: null, status: "unreleased", designOnly: true },
];

function fakeCatalog(overrides: Partial<M2CookbookCatalog> = {}): M2CookbookCatalog {
  return {
    listRecipes: vi.fn(async () => [recipe]),
    getRecipe: vi.fn(async (id: string) => (id === RECIPE_ID ? recipe : null)),
    listVersions: vi.fn(async (id: string) => (id === RECIPE_ID ? versions : null)),
    ...overrides,
  };
}

function boardActor(companyIds: string[] = [COMPANY_ID]) {
  return { type: "board" as const, source: "session" as const, userId: USER_ID, companyIds };
}

type TestActor = ReturnType<typeof boardActor> | Record<string, unknown>;

function appWith(input: {
  actor?: TestActor;
  deps: M2CookbookRouteDeps;
}) {
  const app = express();
  const actor = input.actor ?? boardActor();
  app.use((req, _res, next) => {
    req.actor = actor as never;
    next();
  });
  app.use("/api", m2CookbookRoutes({} as Db, input.deps));
  app.use(errorHandler);
  return app;
}

function configuredEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PAPERCLIP_M2_COOKBOOK_COMPANY_ID: COMPANY_ID,
    PAPERCLIP_M2_COOKBOOK_REPOSITORY: "/srv/cookbook",
    ...overrides,
  };
}

function stats(): M2CookbookStats {
  return {
    costPerAcceptedCents: 214,
    accepted: 7,
    firstPass: 0.57,
    asOf: "2026-12-04T11:30:00.000Z",
    source: "Langfuse",
    window: { runs: 30 },
  };
}

const cases: M2CookbookCase[] = [
  {
    id: "case-1",
    recipeId: RECIPE_ID,
    recipeVersion: 4,
    runId: "33333333-3333-4333-8333-333333333333",
    label: "PAP-123 · Run 4",
    note: "The source list was complete.",
    deliveryStatus: "delivered",
  },
  {
    id: "case-2",
    recipeId: RECIPE_ID,
    recipeVersion: 4,
    runId: "44444444-4444-4444-8444-444444444444",
    label: "PAP-124 · Run 1",
    deliveryStatus: "pending",
  },
];

describe("m2 cookbook routes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("hides every route when the Cookbook company is unset or different", async () => {
    const unset = appWith({
      deps: { env: { PAPERCLIP_M2_COOKBOOK_REPOSITORY: "/srv/cookbook" }, catalog: () => fakeCatalog() },
    });
    await request(unset).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(404);

    const different = appWith({
      deps: {
        env: configuredEnv({ PAPERCLIP_M2_COOKBOOK_COMPANY_ID: OTHER_COMPANY_ID }),
        catalog: () => fakeCatalog(),
      },
    });
    await request(different).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(404);
  });

  it("rejects an agent and a board user outside the company before reading the catalog", async () => {
    const listRecipes = vi.fn(async () => [recipe]);
    const catalog = () => fakeCatalog({ listRecipes });
    const agent = appWith({
      actor: { type: "agent", agentId: COMPANY_ID, companyId: COMPANY_ID, runId: "run-1", source: "agent_key" },
      deps: { env: configuredEnv(), catalog },
    });
    await request(agent).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(403);

    const foreign = appWith({ actor: boardActor([OTHER_COMPANY_ID]), deps: { env: configuredEnv(), catalog } });
    await request(foreign).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(403);

    expect(listRecipes).not.toHaveBeenCalled();
  });

  it("answers 404 when the checkout is unset and 503 when it is not absolute", async () => {
    const unset = appWith({
      deps: {
        env: configuredEnv({ PAPERCLIP_M2_COOKBOOK_REPOSITORY: undefined }),
        catalog: () => fakeCatalog(),
      },
    });
    await request(unset).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(404);

    const relative = appWith({
      deps: {
        env: configuredEnv({ PAPERCLIP_M2_COOKBOOK_REPOSITORY: "relative/cookbook" }),
        catalog: () => fakeCatalog(),
      },
    });
    const response = await request(relative).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(503);
    expect(response.body.error).toBe("The cookbook repository is unavailable.");
  });

  it("serves recipes and revisions as unwrapped arrays with no-store", async () => {
    const app = appWith({ deps: { env: configuredEnv(), catalog: () => fakeCatalog() } });

    const list = await request(app).get(`/api/companies/${COMPANY_ID}/cookbook/recipes`).expect(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body).toEqual([recipe]);
    expect(list.body[0].version).toBe(4);

    const detail = await request(app).get(`/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}`).expect(200);
    expect(detail.headers["cache-control"]).toBe("no-store");
    expect(detail.body).toEqual(recipe);

    const revisions = await request(app)
      .get(`/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}/versions`)
      .expect(200);
    expect(revisions.body).toEqual(versions);
  });

  it("does not override cache policy on other mounted API routes", async () => {
    const app = appWith({ deps: { env: configuredEnv(), catalog: () => fakeCatalog() } });
    app.get("/api/other-resource", (_req, res) => { res.json({ ok: true }); });
    const response = await request(app).get("/api/other-resource").expect(200);
    expect(response.headers["cache-control"]).toBeUndefined();
  });

  it("404s a missing recipe and a missing revision list", async () => {
    const app = appWith({ deps: { env: configuredEnv(), catalog: () => fakeCatalog() } });
    for (const suffix of ["", "/versions", "/cases"]) {
      await request(app).get(`/api/companies/${COMPANY_ID}/cookbook/recipes/absent${suffix}`).expect(404);
    }
  });

  it("projects cases without dataset, output reference, lease or held-out fields", async () => {
    const readCases = vi.fn(async () => cases);
    const app = appWith({
      deps: { env: configuredEnv(), catalog: () => fakeCatalog(), readCases },
    });

    const response = await request(app)
      .get(`/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}/cases`)
      .expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual(cases);
    expect(response.body[0]).not.toHaveProperty("input");
    expect(response.body[0]).not.toHaveProperty("datasetName");
    expect(response.body[0]).not.toHaveProperty("outputRef");
    expect(response.body[0]).not.toHaveProperty("leaseToken");
    expect(response.body[0]).not.toHaveProperty("heldOut");
    expect(response.body[1]).not.toHaveProperty("note");
    expect(new Set(response.body.map((entry: M2CookbookCase) => entry.deliveryStatus)))
      .toEqual(new Set(["delivered", "pending"]));
    expect(readCases).toHaveBeenCalledWith(expect.anything(), { companyId: COMPANY_ID, recipeId: RECIPE_ID });
  });

  it("validates the stats version and never calls the provider for a missing revision", async () => {
    const readStats = vi.fn(async () => stats());
    const app = appWith({
      deps: { env: configuredEnv(), catalog: () => fakeCatalog(), readStats },
    });
    const url = `/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}/stats`;

    for (const query of ["?version=", "?version=abc", "?version=0", "?version=-1", "?version=1.5", "?version=1&version=2", "?version=2147483648"]) {
      await request(app).get(`${url}${query}`).expect(400);
    }
    await request(app).get(`${url}?version=9`).expect(404);
    expect(readStats).not.toHaveBeenCalled();
  });

  it("uses the current pin when version is omitted and one revision listing when supplied", async () => {
    const getRecipe = vi.fn(async () => recipe);
    const listVersions = vi.fn(async () => versions);
    const readStats = vi.fn(async () => stats());
    const app = appWith({
      deps: {
        env: configuredEnv(),
        catalog: () => fakeCatalog({ getRecipe, listVersions }),
        readStats,
      },
    });
    const url = `/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}/stats`;

    await request(app).get(url).expect(200);
    expect(getRecipe).toHaveBeenCalledTimes(1);
    expect(listVersions).not.toHaveBeenCalled();
    expect(readStats).toHaveBeenCalledWith(
      expect.anything(),
      { companyId: COMPANY_ID, recipeId: RECIPE_ID, version: 4 },
      { env: expect.anything() },
    );

    getRecipe.mockClear();
    listVersions.mockClear();
    await request(app).get(`${url}?version=3`).expect(200);
    expect(getRecipe).not.toHaveBeenCalled();
    expect(listVersions).toHaveBeenCalledTimes(1);
    expect(readStats).toHaveBeenLastCalledWith(
      expect.anything(),
      { companyId: COMPANY_ID, recipeId: RECIPE_ID, version: 3 },
      { env: expect.anything() },
    );
  });

  it("returns the bounded stats shape and passes the configured env through", async () => {
    const readStats = vi.fn(async () => stats());
    const deps: M2CookbookRouteDeps = {
      env: configuredEnv(),
      catalog: () => fakeCatalog(),
      readStats,
    };
    const app = appWith({ deps });

    const response = await request(app)
      .get(`/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}/stats?version=4`)
      .expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual(stats());
    expect(readStats).toHaveBeenCalledWith(
      expect.anything(),
      { companyId: COMPANY_ID, recipeId: RECIPE_ID, version: 4 },
      { env: deps.env },
    );
  });

  it("isolates a provider outage as a sanitized 503 and fabricates no stats", async () => {
    const app = appWith({
      deps: {
        env: configuredEnv(),
        catalog: () => fakeCatalog(),
        readStats: async () => {
          throw new HttpError(503, "Cookbook statistics are unavailable.");
        },
      },
    });

    const response = await request(app)
      .get(`/api/companies/${COMPANY_ID}/cookbook/recipes/${RECIPE_ID}/stats?version=4`)
      .expect(503);
    expect(response.body).toEqual({ error: "Cookbook statistics are unavailable." });
    expect(response.body).not.toHaveProperty("costPerAcceptedCents");
  });
});

describeEmbeddedPostgres("m2 cookbook case eligibility", { concurrent: false }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-m2-cookbook-routes-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterAll(async () => {
    await db.delete(recipeCases);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(companies);
    await db.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedIssue(input: {
    companyId: string;
    id?: string;
    scope?: "board" | "channel" | "agent" | "chat";
    visibility?: string;
    status?: string;
    projectId?: string | null;
    privacyRootIssueId?: string | null;
    privacyParentIssueId?: string | null;
    hiddenAt?: Date | null;
  }) {
    const id = input.id ?? randomUUID();
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      title: "Reviewed task",
      scope: input.scope ?? "board",
      visibility: input.visibility ?? "open",
      status: input.status ?? "in_review",
      projectId: input.projectId ?? null,
      privacyRootIssueId: input.privacyRootIssueId ?? null,
      privacyParentIssueId: input.privacyParentIssueId ?? null,
      hiddenAt: input.hiddenAt ?? null,
    });
    return id;
  }

  async function seedCase(input: {
    companyId: string;
    issueId: string;
    recipeId?: string;
    deliveredAt?: Date | null;
    note?: string | null;
  }) {
    const id = randomUUID();
    await db.insert(recipeCases).values({
      id,
      companyId: input.companyId,
      runId: randomUUID(),
      issueId: input.issueId,
      issueKey: `PAP-${id.slice(0, 8)}`,
      runNumber: 1,
      agentId: randomUUID(),
      actorId: "operator",
      recipeId: input.recipeId ?? RECIPE_ID,
      recipeVersion: 4,
      datasetName: "paperclip-cases/weekly-digest",
      input: { title: "Reviewed task", description: null },
      outputRef: "trace:secret",
      note: input.note ?? null,
      deliveredAt: input.deliveredAt ?? null,
    });
    return id;
  }

  it("returns only the newest readable cases and never leaks capture internals", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Cookbook", issuePrefix: `C${randomUUID().slice(0, 6)}` },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${randomUUID().slice(0, 6)}` },
    ]);

    const [openProject] = await db.insert(projects).values({
      companyId,
      name: "Open project",
      visibility: "open",
    }).returning({ id: projects.id });
    const [privateProject] = await db.insert(projects).values({
      companyId,
      name: "Private project",
      visibility: "private",
    }).returning({ id: projects.id });

    const plain = await seedIssue({ companyId });
    const project = await seedIssue({ companyId, projectId: openProject!.id });
    const privateTask = await seedIssue({ companyId, visibility: "private" });
    const privacyRoot = await seedIssue({ companyId });
    const rooted = await seedIssue({ companyId, privacyRootIssueId: privacyRoot });
    const parented = await seedIssue({ companyId, privacyParentIssueId: privacyRoot });
    const privateProjectTask = await seedIssue({ companyId, projectId: privateProject!.id });
    const hidden = await seedIssue({ companyId, hiddenAt: new Date() });
    const otherCompany = await seedIssue({ companyId: otherCompanyId });

    const keptDelivered = await seedCase({
      companyId,
      issueId: plain,
      deliveredAt: new Date(),
      note: "The source list was complete.",
    });
    const keptPending = await seedCase({ companyId, issueId: project });
    await seedCase({ companyId, issueId: privateTask });
    await seedCase({ companyId, issueId: rooted });
    await seedCase({ companyId, issueId: parented });
    await seedCase({ companyId, issueId: privateProjectTask });
    await seedCase({ companyId, issueId: hidden });
    await seedCase({ companyId, issueId: otherCompany });
    await seedCase({ companyId, issueId: plain, recipeId: "another-recipe" });
    // A case whose task no longer exists is deleted with the join, not returned.
    await seedCase({ companyId, issueId: randomUUID() });

    const result = await readM2CookbookCases(db, { companyId, recipeId: RECIPE_ID });

    expect(result.map((entry) => entry.id).sort()).toEqual([keptDelivered, keptPending].sort());
    expect(result.find((entry) => entry.id === keptDelivered)).toMatchObject({
      deliveryStatus: "delivered",
      note: "The source list was complete.",
      recipeVersion: 4,
      label: expect.stringContaining("Run 1"),
    });
    expect(result.find((entry) => entry.id === keptPending)).toMatchObject({ deliveryStatus: "pending" });
    expect(result.find((entry) => entry.id === keptPending)).not.toHaveProperty("note");
    for (const entry of result) {
      const keys = entry.note === undefined
        ? ["deliveryStatus", "id", "label", "recipeId", "recipeVersion", "runId"]
        : ["deliveryStatus", "id", "label", "note", "recipeId", "recipeVersion", "runId"];
      expect(Object.keys(entry).sort()).toEqual(keys.sort());
    }
  });
});
