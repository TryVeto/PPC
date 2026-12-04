import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect, it } from "vitest";
import { activityLog, agents, authUsers, companyMemberships, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { deriveIssueUserContext, issueService } from "../services/issues.js";
import { describeEmbeddedPostgres, resetCompanyIssueFixtures, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

// list() adds the user's read fields when a user filter is present. The
// declared return type collapses that union to the base row.
type IssueRowForUser = Awaited<ReturnType<ReturnType<typeof issueService>["list"]>>[number] & ReturnType<typeof deriveIssueUserContext>;

describeEmbeddedPostgres("human assignee unread comments", () => {
  const ctx = useEmbeddedPostgres("paperclip-assignee-unread-", {
    resetEach: async db => {
      await db.delete(activityLog);
      await db.delete(issues);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
      await db.delete(authUsers);
    },
  });

  it.each([false, true])("keeps another human's real comment unread through recency updates (prior read: %s)", async priorRead => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Assigned human task");
    const otherCompany = await seedCompanyWithBoardAccess(ctx.db, "Unrelated company");
    const svc = issueService(ctx.db), app = routeApp(ctx.db, actor, issueRoutes);
    const issue = await svc.create(companyId, {
      title: "Human inbox comment", status: "in_progress", createdByUserId: userId, assigneeUserId: userId,
    });
    if (priorRead) await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
    const comment = await svc.addComment(issue.id, "Another human supplied an update", { userId: `author-${randomUUID()}` });
    const [afterComment] = await ctx.db.select().from(issues).where(eq(issues.id, issue.id));
    // Exercise the real insert and recency update. No historical timestamps or
    // mocked comment state hide the ordering that used to clear unread status.
    expect(afterComment!.updatedAt.getTime()).toBeGreaterThanOrEqual(new Date(comment.createdAt).getTime());
    const path = `/api/companies/${companyId}/issues`;
    const expectUnread = async (unread: boolean) => {
      for (const projection of ["", "&view=rows", "&view=index"]) {
        const result = await request(app).get(`${path}?q=${encodeURIComponent(issue.title)}&touchedByUserId=me&limit=100${projection}`).expect(200);
        expect(result.body).toHaveLength(1);
        expect(result.body[0].isUnreadForMe).toBe(unread);
        const filtered = await request(app).get(`${path}?q=${encodeURIComponent(issue.title)}&unreadForUserId=me&limit=100${projection}`).expect(200);
        expect(filtered.body.map((row: { id: string }) => row.id)).toEqual(unread ? [issue.id] : []);
      }
      expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(unread ? 1 : 0);
      expect(await svc.unreadInboxIssueIds(companyId, userId, sql<boolean>`true`)).toEqual(unread ? [issue.id] : []);
    };
    await expectUnread(true);
    // Legacy compact responses have a short TTL. Check their SQL projection
    // once; immediate mutation readback belongs to ordinary/rows/index.
    const compact = await request(app).get(`${path}?q=${encodeURIComponent(issue.title)}&touchedByUserId=me&view=compact`).expect(200);
    expect(compact.body[0].isUnreadForMe).toBe(true);
    const derived = deriveIssueUserContext(afterComment!, userId, {
      myLastCommentAt: null, myLastReadAt: null, lastExternalCommentAt: comment.createdAt,
    });
    expect(derived.isUnreadForMe).toBe(true);
    await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
    await expectUnread(false);
    await request(app).delete(`/api/issues/${issue.id}/read`).expect(200);
    await expectUnread(true);
    await svc.addComment(issue.id, "I have read this update", { userId });
    await expectUnread(false);
    await request(app).get(`/api/companies/${otherCompany.companyId}/issues?unreadForUserId=me`).expect(403);
    expect(await svc.countUnreadTouchedByUser(otherCompany.companyId, userId)).toBe(0);
  });

  it("shows existing comments as unread when a task is subsequently assigned to a human", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "New assignment");
    const svc = issueService(ctx.db), app = routeApp(ctx.db, actor, issueRoutes);
    const issue = await svc.create(companyId, { title: "Assigned after discussion", status: "backlog" });
    await svc.addComment(issue.id, "Context written before assignment", { userId: `author-${randomUUID()}` });
    await request(app).patch(`/api/issues/${issue.id}`).send({ assigneeUserId: userId, status: "in_progress" }).expect(200);
    const result = await request(app).get(`/api/companies/${companyId}/issues?q=${encodeURIComponent(issue.title)}&unreadForUserId=me`).expect(200);
    expect(result.body.map((row: { id: string }) => row.id)).toEqual([issue.id]);
    expect(result.body[0].isUnreadForMe).toBe(true);
    await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);
    expect(await svc.countUnreadTouchedByUser(companyId, userId)).toBe(0);
  });

  it("serves cached critic score and sent-back counts from list and detail without the internal claim time", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Cached M2 score");
    const svc = issueService(ctx.db), app = routeApp(ctx.db, actor, issueRoutes);
    const issue = await svc.create(companyId, {
      title: "Scored task", status: "in_progress", createdByUserId: userId, assigneeUserId: userId,
    });
    const scoreAsOf = new Date("2026-12-04T09:00:00.000Z");
    const scoreSyncedAt = new Date("2026-12-04T09:05:00.000Z");
    await ctx.db.update(issues).set({
      score: 7.5,
      scoreAsOf,
      scoreSyncedAt,
      scoreSyncCheckedAt: new Date("2026-12-04T09:06:00.000Z"),
      sentBackCount: 2,
    }).where(eq(issues.id, issue.id));

    const path = `/api/companies/${companyId}/issues`;
    for (const projection of ["", "&view=index", "&view=rows", "&view=compact"]) {
      const result = await request(app)
        .get(`${path}?q=${encodeURIComponent(issue.title)}&limit=100${projection}`)
        .expect(200);
      expect(result.body).toHaveLength(1);
      const row = result.body[0];
      expect(row.score).toBe(7.5);
      expect(row.sentBackCount).toBe(2);
      expect(new Date(row.scoreAsOf).toISOString()).toBe(scoreAsOf.toISOString());
      expect(new Date(row.scoreSyncedAt).toISOString()).toBe(scoreSyncedAt.toISOString());
      expect(row).not.toHaveProperty("scoreSyncCheckedAt");
    }

    const detail = await request(app).get(`/api/issues/${issue.id}`).expect(200);
    expect(detail.body.score).toBe(7.5);
    expect(detail.body.sentBackCount).toBe(2);
    expect(new Date(detail.body.scoreAsOf).toISOString()).toBe(scoreAsOf.toISOString());
    expect(new Date(detail.body.scoreSyncedAt).toISOString()).toBe(scoreSyncedAt.toISOString());
    expect(detail.body.unreadCount).toBe(0);
    expect(detail.body).not.toHaveProperty("scoreSyncCheckedAt");

    const core = await request(app).get(`/api/issues/${issue.id}?view=core`).expect(200);
    expect(core.body.score).toBe(7.5);
    expect(core.body.sentBackCount).toBe(2);
    expect(core.body.unreadCount).toBe(0);
    expect(core.body).not.toHaveProperty("scoreSyncCheckedAt");

    // A public mutation response serializes through the same boundary.
    const updated = await request(app)
      .patch(`/api/issues/${issue.id}`)
      .send({ title: "Scored task renamed" })
      .expect(200);
    expect(updated.body.score).toBe(7.5);
    expect(updated.body).not.toHaveProperty("scoreSyncCheckedAt");
  });

  it("projects the viewer's unreadCount without borrowing another user's unread filter", async () => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Viewer read state");
    const svc = issueService(ctx.db), app = routeApp(ctx.db, actor, issueRoutes);
    const otherUserId = `assignee-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: otherUserId,
      status: "active",
      membershipRole: "member",
      updatedAt: new Date(),
    });
    const issue = await svc.create(companyId, {
      title: "Viewer-scoped unread", status: "in_progress",
      createdByUserId: userId, assigneeUserId: otherUserId,
    });
    await svc.addComment(issue.id, "Another person supplied an update", {
      userId: `author-${randomUUID()}`,
    });
    const path = `/api/companies/${companyId}/issues`;
    const list = (query: string) => request(app)
      .get(`${path}?q=${encodeURIComponent(issue.title)}&limit=100&${query}`)
      .expect(200);

    const beforeRead = await list("includeReadState=true");
    expect(beforeRead.body).toHaveLength(1);
    expect(beforeRead.body[0].unreadCount).toBe(1);
    const beforeReadCompact = await list("view=compact&includeReadState=true");
    expect(beforeReadCompact.body[0].unreadCount).toBe(1);

    await request(app).post(`/api/issues/${issue.id}/read`).send({}).expect(200);

    // The row stays unread for the filter user, but read for the signed-in viewer.
    const otherUnread = await list(`unreadForUserId=${otherUserId}&includeReadState=true`);
    expect(otherUnread.body.map((row: { id: string }) => row.id)).toEqual([issue.id]);
    expect(otherUnread.body[0].unreadCount).toBe(0);

    const afterReadCompact = await list("view=compact&includeReadState=true");
    expect(afterReadCompact.body[0].unreadCount).toBe(0);

    const withoutReadState = await list("");
    expect(withoutReadState.body[0]).not.toHaveProperty("unreadCount");

    const detail = await request(app).get(`/api/issues/${issue.id}`).expect(200);
    expect(detail.body.unreadCount).toBe(0);
    const core = await request(app).get(`/api/issues/${issue.id}?view=core`).expect(200);
    expect(core.body.unreadCount).toBe(0);
  });

  it("excludes deleted external comments but retains the historical touch from a deleted own reply", async () => {
    const { companyId, userId } = await seedCompanyWithBoardAccess(ctx.db, "Deleted comment controls");
    const svc = issueService(ctx.db);
    const issue = await svc.create(companyId, {
      title: "Deleted inbox activity", status: "in_progress", assigneeUserId: userId,
    });
    const authorId = `author-${randomUUID()}`;
    const first = await svc.addComment(issue.id, "Keep this live update", { userId: authorId });
    const second = await svc.addComment(issue.id, "Remove this later update", { userId: authorId });
    const observation = async () => {
      const [row] = await svc.list(companyId, { touchedByUserId: userId }) as IssueRowForUser[];
      return { row, count: await svc.countUnreadTouchedByUser(companyId, userId) };
    };
    await svc.tombstoneComment(second.id, { actorType: "user", userId });
    expect((await observation()).count).toBe(1);
    expect((await observation()).row!.lastExternalCommentAt).toEqual(new Date(first.createdAt));
    await svc.tombstoneComment(first.id, { actorType: "user", userId });
    const removed = await observation();
    expect(removed.count).toBe(0);
    expect(removed.row!.isUnreadForMe).toBe(false);
    expect(removed.row!.lastExternalCommentAt).toBeNull();
    await svc.addComment(issue.id, "New live activity", { userId: authorId });
    expect((await observation()).count).toBe(1);
    const ownReply = await svc.addComment(issue.id, "I saw the live update", { userId });
    expect((await observation()).count).toBe(0);
    await svc.tombstoneComment(ownReply.id, { actorType: "user", userId });
    const seen = await observation();
    expect(seen.count).toBe(0);
    expect(seen.row!.isUnreadForMe).toBe(false);
    expect(seen.row!.myLastTouchAt).toEqual(new Date(ownReply.createdAt));
  });

});
