import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { Approval, AttentionFeed, AttentionItem } from "@paperclipai/shared";
import type { DecisionListItem } from "../../ui/src/api/decisions";

const origin = "https://channels-first.test";
const dist = process.env.CHANNELS_FIRST_UI_DIST ?? path.resolve(import.meta.dirname, "../../server/ui-dist");
test.use({ viewport: { width: 1920, height: 1080 }, serviceWorkers: "block", trace: "retain-on-failure" });

test("regular Inbox uses task review verdicts and preserves the task fallback", async ({ page, context }) => {
  const userId = "fixture-board";
  const now = "2026-12-01T12:00:00Z";
  const company = { id: "dcda3579-4032-4cfd-b0e2-5420210dc423", name: "Review fixture", issuePrefix: "REV",
    status: "active", createdAt: now, updatedAt: now };
  const inbox = `${origin}/REV/inbox/mine`;
  const cases = [
    { title: "Release brief", policy: "human_only", owner: userId, obligationKey: null },
    { title: "Draft handoff", policy: "anyone", owner: userId, obligationKey: null },
    { title: "Task with a linked approval", policy: "anyone", owner: userId, obligationKey: "approval:linked" },
    { title: "Task with a restricted policy", policy: "not_creator", owner: userId, obligationKey: null },
    { title: "Task assigned to someone else", policy: "anyone", owner: "other-reviewer", obligationKey: null },
  ];
  const rows = cases.map(({ title, policy, owner, obligationKey }, index) => {
    const issueId = `a41dd13a-b210-464b-9be3-9c2b021aca1${index}`;
    const identifier = `REV-${index + 1}`;
    return {
      id: `review-${index}`, companyId: company.id, sourceKind: "review", inlineResolvable: false, severity: "medium",
      createdAt: now, activityAt: now, updatedAt: now, closeModes: ["archive", "snooze"], obligationKey,
      audience: { kind: "user", userId: owner, reason: index === 1 ? "assignee" : "reviewer" },
      subject: { id: issueId, companyId: company.id, title, kind: "issue", identifier,
        status: "in_review", href: `/REV/issues/${identifier}`, metadata: { reviewPolicy: policy, assigneeUserId: owner } },
      whyNow: "The task is ready for review.",
    } satisfies Partial<AttentionItem>;
  });
  const writes: Array<{ id: string; body: unknown }> = [];
  const completed = new Set<string>();
  await context.route("**/*", async (route) => {
    const request = route.request();
    const { origin: requestOrigin, pathname, searchParams } = new URL(request.url());
    if (requestOrigin !== origin) return route.abort();
    if (!pathname.startsWith("/api/")) {
      const file = path.join(dist, pathname);
      return route.fulfill({ path: (await stat(file).catch(() => null))?.isFile() ? file : path.join(dist, "index.html") });
    }
    const respond = (json: unknown) => route.fulfill({ json });
    if (pathname === "/api/health") return respond({ status: "ok", deploymentMode: "local_trusted", authReady: true });
    if (pathname === "/api/auth/get-session") return respond({ session: { id: "fixture-session", userId },
      user: { id: userId, email: null, name: "Reviewer", image: null }, sentryDsn: null });
    if (pathname === "/api/companies") return respond([company]);
    if (pathname === `/api/companies/${company.id}`) return respond(company);
    if (pathname === "/api/cli-auth/me") return respond({ userId, role: "admin", companies: [company] });
    if (pathname === "/api/workspace-preferences/me") return respond({ userId, coordinatorWorkspaceEnabled: true });
    if (pathname.startsWith("/api/instance/settings")) return respond({});
    if (pathname.endsWith("/attention")) {
      const items = searchParams.get("view") === "archived" ? [] : rows.filter((row) => !completed.has(row.id));
      return respond({ companyId: company.id, items, receipts: [], totalCount: items.length, deskBadgeCount: items.length });
    }
    if (pathname.endsWith("/inbox/mine")) return respond({ userId, issues: [] });
    if (request.method() === "PATCH") {
      const row = rows.find((entry) => pathname === `/api/issues/${entry.subject.id}`);
      if (!row) return route.fulfill({ status: 404, json: { error: "Unexpected task" } });
      const body = request.postDataJSON();
      writes.push({ id: row.id, body });
      if (writes.length === 1) return route.fulfill({ status: 403, json: { code: "review_policy_denied", error: "Review verdict denied" } });
      completed.add(row.id);
      return respond({
        ...row.subject,
        status: body.status,
        comment: { id: "04e465b2-2b15-4263-8338-0db3db25af19", issueId: row.subject.id, body: body.comment },
      });
    }
    if (request.method() !== "GET") return route.fulfill({ status: 405, json: { error: "Unexpected write" } });
    return respond([]);
  });

  await page.goto(inbox);
  await expect(page.getByRole("region", { name: "Pending requests" })).toHaveCount(0);
  const openReview = (title: string) => page.getByText(`Review “${title}”`, { exact: true }).click({ timeout: 10_000 });
  await openReview(cases[0]!.title);
  await expect(page.getByRole("button", { name: "Request changes", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByTestId("inbox-thread-view").getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByText("This thread is closed")).toBeVisible();

  await page.getByRole("button", { name: "Back to the Inbox" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await openReview(cases[1]!.title);
  await page.getByRole("textbox", { name: "Review note" }).fill("  Include the validation results.  ");
  await page.getByRole("button", { name: "Request changes", exact: true }).click();
  await expect(page.getByText("This thread is closed")).toBeVisible();
  expect(writes).toEqual([
    { id: "review-0", body: { status: "done", comment: "Approved." } },
    { id: "review-0", body: { status: "done", comment: "Approved." } },
    { id: "review-1", body: { status: "in_progress", comment: "Include the validation results." } },
  ]);

  for (const entry of cases.slice(2)) {
    await page.getByRole("button", { name: /^Back to (?:the )?inbox$/i }).click();
    await openReview(entry.title);
    await expect(page.getByRole("button", { name: "Open task", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Request changes", exact: true })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Open task", exact: true }).first().press("Enter");
  await expect(page).toHaveURL(/\/REV\/issues\/REV-5$/);
  expect(writes).toHaveLength(3);
});

test("channels-first Inbox groups matching requests and keeps legacy totals and resolution flows", async ({ page, context }) => {
  const userId = "fixture-board";
  const now = "2026-12-01T12:00:00Z";
  const company = {
    id: "dfda3579-4032-4cfd-b0e2-5420210dc423", name: "Fieldwork Studio", issuePrefix: "FIELD",
    status: "active", createdAt: now, updatedAt: now,
  };
  const otherCompany = { ...company, id: "b922c640-c6e2-4f04-a76e-8be39e0eadc5", issuePrefix: "ELSE", name: "Elsewhere Studio" };
  const org = `/api/companies/${company.id}`;
  const prefix = `/${company.issuePrefix}`;
  const task = {
    id: "74960ee8-c68e-4d40-ad67-ef0eac69c865", companyId: company.id, identifier: "FIELD-1",
    title: "Unblock launch checklist", status: "blocked", priority: "medium", createdAt: now, updatedAt: now,
    blockedInboxAttention: {
      reason: "pending_user_decision", severity: "high", stoppedSinceAt: now,
      owner: { type: "user", userId, agentId: null, label: "Sebastian" },
      action: { label: "Review decision", detail: null },
    },
  };
  const title = "Publish the December release note";
  const requests = [
    [title, "Publish to the help center", company.id],
    [title, "Publish to the help center", company.id],
    [title, "Publish to the internal wiki", company.id],
    ["Share the onboarding checklist", "Send it to the support team", company.id],
    ["Outside this company", "Send to Operations", otherCompany.id],
  ].map(([subject, recommendedAction, companyId], index) => ({
    id: `721cae90-f28a-4ff9-a6c9-e97cbcae000${index}`, companyId, type: "request_board_approval",
    status: "pending", requestedByUserId: index === 3 ? "fixture-teammate" : userId, requestedByAgentId: null,
    payload: { title: subject, summary: "Confirm the proposed publishing destination.", recommendedAction },
    createdAt: now, updatedAt: now,
  })) as unknown as Approval[];
  const [first, duplicate, unique] = requests as [Approval, Approval, Approval];

  const decisionTitle = "Choose the release window";
  const decisions = ["mira", "tess", "luca"].map((agent, index) => ({
    id: `47265da4-7d45-47ef-8de0-1ba15dd0500${index}`, companyId: company.id, originAgentId: agent,
    originIssueId: task.id, title: decisionTitle, body: "Choose when the release note should go live.",
    options: [{ id: "publish", label: index === 2 ? "Publish next week" : "Publish this week", effects: [] }],
    inputs: null, status: "open", executions: [], targetSnapshots: {}, targetChanged: {}, continuationPolicy: "none",
    createdAt: now, updatedAt: now, expiresAt: "2099-12-31T00:00:00Z",
  })) as DecisionListItem[];
  const pending = new Set(decisions.map(({ id }) => id));
  let answeredDecision: string | null = null;
  const decisionItem = (decision: DecisionListItem): AttentionItem => ({
    id: decision.id, companyId: company.id, sourceKind: "decision", whyNow: "A release decision needs an answer.",
    subject: {
      id: decision.id, companyId: company.id, kind: "decision", status: "open", title: decisionTitle,
      href: `${prefix}/decisions?decisionId=${decision.id}`, identifier: null,
    },
    decisionVerbs: [{ id: "decide", label: "Review", description: null }],
    requester: { kind: "agent", id: decision.originAgentId, name: decision.originAgentId },
    activityAt: now, createdAt: now, updatedAt: now, severity: "medium", inlineResolvable: true,
    closeModes: [], dismissal: null, obligationLeadId: null, obligationKey: null,
    stale: null, audience: { kind: "user", userId, reason: "requester" },
  }) as AttentionItem;
  const pendingApprovals = (companyId: string) =>
    requests.filter((row) => row.companyId === companyId && row.status === "pending");
  const approvalItem = (approval: Approval): AttentionItem => ({
    ...decisionItem(decisions[0]!),
    id: approval.id, sourceKind: "approval", whyNow: "Approval is pending a board decision.",
    subject: {
      id: approval.id, companyId: approval.companyId, kind: "approval", status: "pending", identifier: null,
      title: String(approval.payload.title), href: `${prefix}/approvals/${approval.id}`,
      metadata: { type: approval.type, requestedByUserId: userId },
    },
    requester: { kind: "user", id: approval.requestedByUserId, name: approval.requestedByUserId === userId ? "Sebastian" : "Teammate" },
    audience: { kind: "user", userId: approval.requestedByUserId, reason: "requester" },
    decisionVerbs: [
      { id: "approve", label: "Approve", description: null },
      { id: "reject", label: "Reject", description: null },
    ],
  }) as AttentionItem;
  const question: AttentionItem = {
    ...decisionItem(decisions[0]!),
    id: "question-1", sourceKind: "issue_thread_interaction", inlineResolvable: false, severity: "high",
    subject: {
      id: "question-1", companyId: company.id, kind: "interaction", status: "pending", identifier: null,
      title: "Confirm the rollout owner", href: null, metadata: { kind: "ask_user_questions" },
    },
    whyNow: "Mira needs an owner before sending the rollout checklist.",
  };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const { origin: requestOrigin, pathname, searchParams } = new URL(req.url());
    if (requestOrigin !== origin) return route.abort();
    if (!pathname.startsWith("/api/")) {
      const asset = path.join(dist, pathname);
      if (pathname.startsWith("/assets/") || (await stat(asset).catch(() => null))?.isFile()) {
        return route.fulfill({ path: asset });
      }
      return route.fulfill({ path: path.join(dist, "index.html") });
    }
    const respond = (json: unknown) => route.fulfill({ json });
    if (pathname === "/api/health") return respond({ status: "ok", deploymentMode: "local_trusted", authReady: true });
    if (pathname === "/api/auth/get-session") return respond({
      session: { id: "fixture-session", userId },
      user: { id: userId, email: null, name: "Sebastian", image: null },
      sentryDsn: null,
    });
    if (pathname === "/api/companies") return respond([company, otherCompany]);
    if (pathname === org) return respond(company);
    if (pathname === "/api/cli-auth/me") return respond({ userId, role: "admin", companies: [company, otherCompany] });
    if (pathname === "/api/workspace-preferences/me") return respond({ userId, coordinatorWorkspaceEnabled: true });
    if (pathname.startsWith("/api/instance/settings")) return respond({});
    if (pathname.endsWith("/attention")) {
      const view = searchParams.get("view");
      const companyId = pathname.split("/")[3]!;
      const all = [
        ...pendingApprovals(companyId).map(approvalItem),
        ...(companyId === company.id ? [...decisions.filter(({ id }) => pending.has(id)).map(decisionItem), question] : []),
      ];
      const mine = all.filter((item) => item.audience.userId === userId);
      const items = view === "archived" ? [] : view === "mine" ? mine : all;
      return respond({
        companyId, generatedAt: now, items, receipts: [], totalCount: items.length, deskBadgeCount: mine.length,
        viewCounts: { mine: mine.length, unassigned: 0, company: 0, all: all.length, archived: 0 }, nextCursor: null,
      } satisfies Partial<AttentionFeed>);
    }
    if (pathname.endsWith("/inbox/mine")) return respond({ userId, issues: [] });
    if (pathname.endsWith("/user-directory")) return respond({ users: [] });
    if (pathname.endsWith("/issues") && searchParams.get("attention") === "blocked") return respond([task]);
    if (pathname.endsWith("/dashboard")) return respond({ agents: {}, issues: {}, costs: {}, alerts: [] });
    if (pathname.endsWith("/tools/action-requests")) return respond({ actionRequests: [] });
    if (pathname.endsWith("/approvals")) {
      const [, , , companyId] = pathname.split("/");
      return respond(requests.filter((row) => row.companyId === companyId));
    }
    const [, , resource, id, action] = pathname.split("/");
    if (resource === "approvals") {
      const approval = requests.find((row) => row.id === id);
      if (approval && req.method() === "POST" && (action === "approve" || action === "reject")) {
        approval.status = action === "approve" ? "approved" : "rejected";
      }
      return respond(action && req.method() === "GET" ? [] : approval ?? null);
    }
    if (pathname === `${org}/decisions`) return respond(decisions.filter(({ id }) => pending.has(id)));
    if (resource === "decisions") {
      const decision = decisions.find((row) => row.id === id);
      if (decision && action === "decide" && req.method() === "POST") {
        expect(req.postDataJSON()).toMatchObject({ optionId: "publish" });
        answeredDecision = decision.id;
        pending.delete(decision.id);
        return respond({ ...decision, status: "decided", chosenOptionId: "publish", decidedAt: now });
      }
      return respond(decision ?? null);
    }
    if (req.method() !== "GET") return route.fulfill({ status: 405, json: { error: "Unexpected fixture write" } });
    return respond([]);
  });

  const preferences = `${origin}${prefix}/company/settings/instance/experimental`;
  const toggle = page.getByRole("switch", { name: "Channels-first layout" });
  await page.goto(preferences);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await page.goto(`${origin}${prefix}/approvals/pending`);
  const legacyCount = page.getByRole("tab", { name: /Pending\s*4/ });
  await expect(legacyCount).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Workspace rail" })).toHaveCount(0);

  await page.goto(preferences);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.goto(`${origin}${prefix}/overview?source=stage5#keep`);
  await expect(page).toHaveURL(new RegExp(`${prefix}/inbox/mine\\?source=stage5#keep$`));
  const summary = page.locator('[aria-label="Inbox summary"]');
  const rail = page.getByRole("complementary", { name: "Workspace rail" });
  const badge = rail.locator('[data-slot="sidebar-rail-count"]');
  const region = page.getByRole("region", { name: "Pending requests" });
  await expect(summary).toContainText("4 pending approvals");
  const initialNeedsYou = pendingApprovals(company.id).filter((approval) => approval.requestedByUserId === userId).length + decisions.length + 1;
  await expect(badge).toHaveText(String(initialNeedsYou));
  const badgeInsideRail = await badge.evaluate((element) => {
    const badge = element.getBoundingClientRect();
    const link = element.closest("a")!.getBoundingClientRect();
    return badge.left >= link.left && badge.right <= link.right && badge.top >= link.top && badge.bottom <= link.bottom;
  });
  expect(badgeInsideRail).toBe(true);
  await expect(summary).toContainText(`${initialNeedsYou} need you`);
  await expect(region.getByText("Outside this company")).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Threads" })).toContainText("Confirm the rollout owner");
  await expect(page.getByRole("list", { name: "Threads" })).not.toContainText(title);
  await expect(page.getByRole("button", { name: /Confirm the rollout owner/ })).toHaveCSS("background-color", "rgb(27, 28, 33)");
  await expect(rail.locator("[data-sidebar-account]")).toHaveCSS("background-color", "rgb(27, 28, 33)");
  await expect(region.getByText("2 approvals", { exact: true })).toHaveCount(1);
  await expect(region.getByText("2 decisions", { exact: true })).toHaveCount(1);
  const matchingApprovals = region.locator("details").filter({ has: page.getByText("2 approvals", { exact: true }) });
  const matchingDecisions = region.locator("details").filter({ has: page.getByText("2 decisions", { exact: true }) });
  await expect(region.locator("summary").filter({ hasText: title })).toHaveCount(2);
  await expect(region.getByRole("link", { name: new RegExp(decisionTitle) })).toHaveCount(1);

  const screenshotRoot = process.env.CHANNELS_FIRST_SCREENSHOTS;
  if (screenshotRoot) {
    await mkdir(screenshotRoot, { recursive: true });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: path.join(screenshotRoot, "inbox-1920.png"), animations: "disabled" });
  }

  const inboxSide = page.getByRole("complementary", { name: "Section navigation" });
  await inboxSide.getByRole("link", { name: "In progress" }).click();
  await expect(page).toHaveURL(new RegExp(`${prefix}/inbox/progress$`));
  await expect(page.getByRole("tab", { name: /In progress/ })).toHaveAttribute("aria-selected", "true");
  await inboxSide.getByRole("link", { name: "Blocked" }).click();
  await expect(page.getByTestId("blocked-inbox")).toContainText("Unblock launch checklist");
  await inboxSide.getByRole("link", { name: "Closed" }).click();
  await expect(page.getByRole("tab", { name: /Closed/ })).toHaveAttribute("aria-selected", "true");
  await inboxSide.getByRole("link", { name: "Mine" }).click();

  await matchingDecisions.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(matchingDecisions.getByRole("link")).toHaveCount(2);
  await matchingDecisions.getByRole("link", { name: /mira/i }).click();
  await expect(page).toHaveURL(new RegExp(`${prefix}/inbox/mine/.+`));
  await expect(page.getByText("Publish this week", { exact: true })).toBeVisible();
  await page.getByText("Publish this week", { exact: true }).click();
  await expect.poll(() => answeredDecision).toBe(decisions[0]!.id);
  await page.goto(`${origin}${prefix}/inbox/mine`);
  await expect(region.getByText("2 decisions", { exact: true })).toHaveCount(0);
  await expect(badge).toHaveText(String(initialNeedsYou - 1));

  await matchingApprovals.locator("summary").click();
  const approve = matchingApprovals.getByRole("button", { name: "Approve", exact: true });
  await expect(approve).toHaveCount(2);
  await expect(matchingApprovals.getByRole("link", { name: "Open Inbox thread" })).toHaveCount(2);
  const action = page.waitForResponse((response) =>
    response.request().method() === "POST" && [first.id, duplicate.id].some((id) => response.url().endsWith(`/api/approvals/${id}/approve`)));
  await approve.first().click();
  expect((await action).ok()).toBe(true);
  await expect(summary).toContainText("3 pending approvals");
  await expect(badge).toHaveText(String(initialNeedsYou - 2));
  await expect(region.getByText("2 approvals", { exact: true })).toHaveCount(0);

  // The old detail URL works in both modes, and changing the local preference
  // restores Overview and the original pending tab on the same records.
  const uniqueRequest = region.locator("details").filter({ hasText: "Publish to the internal wiki" });
  await uniqueRequest.locator("summary").click();
  await uniqueRequest.getByRole("link", { name: "View request" }).click();
  await expect(page).toHaveURL(new RegExp(`${prefix}/approvals/${unique.id}$`));
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
  await page.goBack();
  await expect(summary).toContainText("3 pending approvals");
  await page.goto(preferences);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await page.goto(`${origin}${prefix}/overview`);
  await expect(page).toHaveURL(new RegExp(`${prefix}/overview$`));
  await expect(page.getByRole("heading", { name: "Paperclip hit an error" })).toHaveCount(0);
  await expect(rail).toHaveCount(0);
  await page.goto(`${origin}${prefix}/approvals/pending`);
  await expect(page.getByRole("tab", { name: /Pending\s*3/ })).toBeVisible();
  await page.goto(`${origin}${prefix}/approvals/${unique.id}`);
  await expect(page.getByRole("button", { name: "Reject", exact: true })).toBeVisible();
  const reject = page.waitForResponse((response) => response.url().endsWith(`/api/approvals/${unique.id}/reject`) && response.request().method() === "POST");
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  expect((await reject).ok()).toBe(true);
  await expect(page.getByText(/^rejected$/i).first()).toBeVisible();
  await page.goto(`${origin}${prefix}/approvals/pending`);
  await expect(page.getByRole("tab", { name: /Pending\s*2/ })).toBeVisible();

  if (process.env.CHANNELS_FIRST_TEST_DEV_LAB === "1") {
    await test.step("Task Chat Lab works in legacy mode and redirects to Sessions in channels-first mode", async () => {
      const lab = "/dev/task-chat-lab?from=fixture#replay";
      await page.goto(origin + lab);
      await expect(page).toHaveURL(origin + prefix + lab);
      const heading = page.getByRole("heading", { name: "Task Chat Lab" });
      await expect(heading).toBeVisible();
      await page.getByRole("navigation", { name: "States" }).getByRole("button", { name: "Session start", exact: true }).click();
      await expect(page.getByTestId("task-chat-stage")).toBeVisible();

      await page.goto(preferences);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      await page.goto(origin + prefix + lab);
      await expect(page).toHaveURL(origin + prefix + "/sessions?from=fixture#replay");
      await expect(heading).toHaveCount(0);

      await page.goto(preferences);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await page.goto(origin + prefix + lab);
      await expect(heading).toBeVisible();
    });
  }
});
