import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, userWorkspacePreferences } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { workspacePreferenceRoutes } from "../routes/workspace-preferences.js";
import { workspacePreferenceService } from "../services/workspace-preferences.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Workspace preference database tests unavailable: ${support.reason}`);

(support.supported ? describe : describe.skip)("personal workspace preferences", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-workspace-preferences-");
    db = createDb(temp.connectionString);
  }, 30_000);
  afterAll(async () => { await temp?.cleanup(); });

  const actor = (companyId: string, userId: string): Express.Request["actor"] => ({
    type: "board", source: "session", userId, companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
  });
  const app = (identity: Express.Request["actor"]) => {
    const result = express(); result.use(express.json());
    result.use((req, _res, next) => { req.actor = identity; next(); });
    result.use("/api", workspacePreferenceRoutes(db)); result.use(errorHandler);
    return result;
  };
  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Workspace preference test", issuePrefix: `P${id.slice(0, 7)}` });
    return id;
  }
  const url = (companyId: string) => `/api/companies/${companyId}/workspace-preferences/me`;

  it("defaults to Coordinator without creating a row", async () => {
    const userId = randomUUID();
    expect(await workspacePreferenceService(db).get(userId)).toEqual({ userId, coordinatorWorkspaceEnabled: true, timeZone: null, timeZoneSetByUser: false, preferredName: null, city: null, country: null, notes: null, enterWhileWorking: "steer", updatedAt: null });
    expect(await db.select().from(userWorkspacePreferences).where(eq(userWorkspacePreferences.userId, userId))).toHaveLength(0);
  });

  it.each([false, true])("uses Coordinator for an old experimental preference (%s) until Classic is explicitly selected", async legacyEnabled => {
    const userId = randomUUID();
    const companyId = await company();
    await db.insert(userWorkspacePreferences).values({ userId, coordinatorWorkspaceEnabled: legacyEnabled });
    expect((await workspacePreferenceService(db).get(userId)).coordinatorWorkspaceEnabled).toBe(true);
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ coordinatorWorkspaceEnabled: false }).expect(200);
    expect((await workspacePreferenceService(db).get(userId)).coordinatorWorkspaceEnabled).toBe(false);
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ coordinatorWorkspaceEnabled: true }).expect(200);
    expect((await workspacePreferenceService(db).get(userId)).coordinatorWorkspaceEnabled).toBe(true);
  });

  it("lets a viewer opt in and out across companies without changing another person's choice", async () => {
    const first = await company(), second = await company(), userId = randomUUID(), otherUser = randomUUID();
    await request(app(actor(first, userId))).put(url(first)).send({ coordinatorWorkspaceEnabled: true }).expect(200);
    const response = await request(app(actor(second, userId))).get("/api/workspace-preferences/me").expect(200);
    expect(response.body).toMatchObject({ userId, coordinatorWorkspaceEnabled: true });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect((await request(app(actor(first, otherUser))).get("/api/workspace-preferences/me").expect(200)).body.coordinatorWorkspaceEnabled).toBe(true);
    await request(app(actor(second, userId))).put(url(second)).send({ coordinatorWorkspaceEnabled: false }).expect(200);
    expect((await workspacePreferenceService(db).get(userId)).coordinatorWorkspaceEnabled).toBe(false);
    const events = await db.select().from(activityLog).where(and(eq(activityLog.actorId, userId), eq(activityLog.action, "workspace_preferences.updated")));
    expect(events).toHaveLength(2);
    expect(events.map(event => event.companyId).sort()).toEqual([first, second].sort());
    expect(events.every(event => event.details === null && event.entityType === "user_preference")).toBe(true);
  });

  it("rejects foreign company audit scopes, inactive membership, anonymous/agent callers and identity injection", async () => {
    const companyId = await company(), foreignId = await company(), userId = randomUUID();
    await request(app(actor(companyId, userId))).put(url(foreignId)).send({ coordinatorWorkspaceEnabled: true }).expect(403);
    await request(app({ ...actor(companyId, userId), memberships: [] })).put(url(companyId)).send({ coordinatorWorkspaceEnabled: true }).expect(403);
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ coordinatorWorkspaceEnabled: true, userId: "someone-else" }).expect(400);
    await request(app({ type: "none", source: "none" })).get("/api/workspace-preferences/me").expect(403);
    await request(app({ type: "agent", source: "agent_key", companyId, agentId: randomUUID() })).get("/api/workspace-preferences/me").expect(403);
    expect((await workspacePreferenceService(db).get(userId)).coordinatorWorkspaceEnabled).toBe(true);
  });

  it("saves the browser time zone without changing the workspace choice, and keeps it when the workspace changes", async () => {
    const companyId = await company(), userId = randomUUID();
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ coordinatorWorkspaceEnabled: false }).expect(200);
    const saved = await request(app(actor(companyId, userId))).put(url(companyId)).send({ timeZone: "America/Chicago" }).expect(200);
    expect(saved.body).toMatchObject({ userId, coordinatorWorkspaceEnabled: false, timeZone: "America/Chicago" });
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ coordinatorWorkspaceEnabled: true }).expect(200);
    expect(await workspacePreferenceService(db).get(userId)).toMatchObject({ coordinatorWorkspaceEnabled: true, timeZone: "America/Chicago" });
    const newUser = randomUUID();
    await request(app(actor(companyId, newUser))).put(url(companyId)).send({ timeZone: "Asia/Kolkata" }).expect(200);
    expect(await workspacePreferenceService(db).get(newUser)).toMatchObject({ coordinatorWorkspaceEnabled: true, timeZone: "Asia/Kolkata" });
    for (const body of [{ timeZone: "Mars/Olympus_Mons" }, { timeZone: "" }, { timeZone: "x".repeat(65) }, { timeZone: 5 }, {}]) {
      await request(app(actor(companyId, userId))).put(url(companyId)).send(body).expect(400);
    }
    expect((await workspacePreferenceService(db).get(userId)).timeZone).toBe("America/Chicago");
    const events = await db.select().from(activityLog).where(and(eq(activityLog.actorId, userId), eq(activityLog.action, "workspace_preferences.updated")));
    expect(events).toHaveLength(3);
  });

  it("saves the personal preferences, keeps a chosen time zone over browser reports, and clears blank text", async () => {
    const companyId = await company(), userId = randomUUID();
    const saved = await request(app(actor(companyId, userId))).put(url(companyId))
      .send({ preferredName: "  Mike ", city: "Austin", country: "United States", notes: "Short answers, please.", enterWhileWorking: "queue" }).expect(200);
    expect(saved.body).toMatchObject({ userId, preferredName: "Mike", city: "Austin", country: "United States", notes: "Short answers, please.", enterWhileWorking: "queue", timeZoneSetByUser: false });
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ timeZone: "Europe/Lisbon", timeZoneSetByUser: true }).expect(200);
    // A browser report (no timeZoneSetByUser) must not undo the person's choice.
    const reported = await request(app(actor(companyId, userId))).put(url(companyId)).send({ timeZone: "America/Chicago" }).expect(200);
    expect(reported.body).toMatchObject({ timeZone: "Europe/Lisbon", timeZoneSetByUser: true });
    // Back to automatic: the browser's zone is saved and reports apply again.
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ timeZone: "America/Chicago", timeZoneSetByUser: false }).expect(200);
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ timeZone: "America/Denver" }).expect(200);
    expect(await workspacePreferenceService(db).get(userId)).toMatchObject({ timeZone: "America/Denver", timeZoneSetByUser: false });
    await request(app(actor(companyId, userId))).put(url(companyId)).send({ city: "   ", notes: null }).expect(200);
    expect(await workspacePreferenceService(db).get(userId)).toMatchObject({ city: null, notes: null, preferredName: "Mike", enterWhileWorking: "queue" });
    for (const body of [{ enterWhileWorking: "always" }, { preferredName: "x".repeat(81) }, { notes: "x".repeat(4001) }, { city: 5 }, { unknown: true }]) {
      await request(app(actor(companyId, userId))).put(url(companyId)).send(body).expect(400);
    }
  });

  it("uses the explicit local board principal without creating a signed-in user's setting", async () => {
    const companyId = await company();
    const local: Express.Request["actor"] = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true };
    await request(app(local)).put(url(companyId)).send({ coordinatorWorkspaceEnabled: true }).expect(200);
    expect((await request(app(local)).get("/api/workspace-preferences/me").expect(200)).body).toMatchObject({ userId: "local-board", coordinatorWorkspaceEnabled: true });
    expect((await workspacePreferenceService(db).get(randomUUID())).coordinatorWorkspaceEnabled).toBe(true);
  });

  it("seeds snippets once per board user and retains deletion across companies", async () => {
    const first = await company(), second = await company(), userId = randomUUID();
    await db.insert(userWorkspacePreferences).values({ userId, timeZone: "America/Chicago" });
    const getUrl = "/api/workspace-preferences/me/snippets";
    const client = request(app(actor(first, userId)));
    const [one, two] = await Promise.all([client.get(getUrl).expect(200), client.get(getUrl).expect(200)]);
    expect(two.body).toEqual(one.body);
    expect(one.body.snippets.map((snippet: { name: string }) => snippet.name)).toEqual(["Open tasks", "Agent check", "Codex it"]);
    expect((await workspacePreferenceService(db).get(userId)).timeZone).toBe("America/Chicago");

    const saveUrl = `${url(first)}/snippets`;
    const stale = { revision: one.body.revision, snippets: [] };
    await client.put(saveUrl).send(stale).expect(200);
    await client.put(saveUrl).send(stale).expect(409);
    const after = await request(app(actor(second, userId))).get(getUrl).expect(200);
    expect(after.body).toMatchObject({ userId, snippets: [] });
    const other = await request(app(actor(first, randomUUID()))).get(getUrl).expect(200);
    expect(other.body.snippets).toHaveLength(3);

    const events = await db.select().from(activityLog).where(and(eq(activityLog.actorId, userId), eq(activityLog.action, "snippets.updated")));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ companyId: first, details: null });
  });

  it("rolls the preference back when the audit cannot be persisted", async () => {
    const userId = randomUUID();
    await expect(workspacePreferenceService(db).set(randomUUID(), userId, { coordinatorWorkspaceEnabled: true })).rejects.toThrow();
    expect(await workspacePreferenceService(db).get(userId)).toEqual({ userId, coordinatorWorkspaceEnabled: true, timeZone: null, timeZoneSetByUser: false, preferredName: null, city: null, country: null, notes: null, enterWhileWorking: "steer", updatedAt: null });
  });
});
