import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type APIResponse, type Page } from "@playwright/test";

async function json<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

const widths = [1440, 1920] as const;
test.use({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block", trace: "retain-on-failure" });

async function capture(page: Page, mode: string) {
  const evidence = process.env.CHANNELS_FIRST_SCREENSHOTS;
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 1080 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: path.join(evidence, `${mode}-${width}.png`), animations: "disabled" });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test("Channel home keeps conversation and channel work together across panes and viewports", async ({ page, request, context }) => {
  test.setTimeout(120_000);
  const company = await json<{ id: string; issuePrefix: string }>(await request.post("/api/companies", {
    data: { name: "Fieldwork Studio" },
  }));
  const org = `/api/companies/${company.id}`;
  const base = `/${company.issuePrefix}`;
  const screenshotRoot = process.env.CHANNELS_FIRST_SCREENSHOTS;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const work = page.getByRole("complementary", { name: "Channel work" });
  const sidebar = page.getByRole("complementary", { name: "Channel list" });
  const strip = page.getByRole("region", { name: "Channel panes" });
  const pinned = strip.locator("[data-pinned=true]");
  const panes = strip.locator(":scope > [data-strip-pane]");
  const active = strip.locator(":scope > [data-active=true]");
  const tab = (name: string) => work.getByRole("group", { name: "Work views" }).getByRole("button", { name, exact: true });
  const task = (name: string) => work.getByRole("button", { name: new RegExp(name) });
  const selectedPane = (kind: string) => active.filter({ has: page.getByRole("button", { name: `Close ${kind}`, exact: true }) });

  await page.goto(`${base}/company/settings/instance/experimental`);
  const toggle = page.getByRole("switch", { name: "Channels-first layout" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.getByRole("complementary", { name: "Workspace rail" }).getByRole("link", { name: "Channels", exact: true }).click();

  const initialChannels = await json<Array<{ id: string }>>(await request.get(`${org}/channels`));
  // The installed build may seed a default channel for new companies.
  for (const row of initialChannels) await json(await request.delete(`/api/channels/${row.id}`));
  await page.reload();
  await expect(pinned.getByText("No channels yet", { exact: true })).toBeVisible();
  await expect(pinned.getByRole("button", { name: "New channel" })).toBeVisible();
  await expect(work.getByText("Nothing today")).toBeVisible();
  await pinned.getByRole("button", { name: "New channel" }).click();
  await expect(page.getByRole("dialog", { name: "New channel" })).toBeVisible();
  await page.keyboard.press("Escape");
  await capture(page, "empty");

  const general = await json<{ id: string }>(await request.post(`${org}/channels`, { data: {
    name: "general", description: "Product planning and weekly handoffs",
  } }));
  const elsewhere = await json<{ id: string }>(await request.post(`${org}/channels`, { data: { name: "operations" } }));
  const channelPath = `${base}/channels/c/${general.id}`;
  await page.goto(channelPath);
  await expect(pinned.getByText("No messages yet")).toBeVisible();
  await expect(pinned.getByRole("textbox", { name: "Message", exact: true })).toHaveAttribute("placeholder", "Write to #general");

  const agent = await json<{ id: string; urlKey?: string }>(await request.post(`${org}/agents`, {
    data: {
      name: "Mira",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", ""] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    },
  }));
  const room = await json<{ id: string; issueId: string; name: string }>(await request.post(`${org}/rooms`, {
    data: { name: "Design review", topic: "Review onboarding designs", agentIds: [agent.id] },
  }));
  const channelThread = (id: string, title: string, body: string) => request.post(`/api/channels/${id}/threads`, { data: { title, body } })
    .then(json<{ id: string; issueId: string }>);
  const first = await channelThread(general.id, "Draft the release note", "The current outline is ready for review. Let’s use the short version for this week’s release.");
  const second = await channelThread(general.id, "Review onboarding copy", "The revised checklist is ready. Please leave comments on the first-run steps.");
  await channelThread(general.id, "Prepare next week’s handoff", "List the owners, open decisions, and links the support team will need.");
  const unrelated = await channelThread(elsewhere.id, "Rotate billing credentials", "Private to the operations workflow.");

  const update = (id: string, data: Record<string, unknown>) =>
    request.patch(`/api/issues/${id}`, { data }).then(json);
  await update(first.issueId, { status: "in_progress", assigneeAgentId: agent.id });
  await update(second.issueId, { status: "done" });
  const file = async (id: string, title: string, body: string) => {
    const task = await json<{ identifier: string; title: string }>(await request.get(`/api/issues/${id}`));
    const doc = await json<{ id: string; updatedAt: string }>(await request.put(`/api/issues/${id}/documents/brief`, {
      data: { title, body, format: "markdown" },
    }));
    return {
      id: `document:${doc.id}`, title, source: "document", mediaKind: "document", updatedAt: doc.updatedAt,
      issue: { ...task, id }, createdByAgent: { id: agent.id, name: "Mira" },
      href: `${base}/issues/${task.identifier}#document-brief`,
    };
  };
  const files = [
    await file(first.issueId, "Release brief", "# Summary\n\nThe release summary is ready for review."),
    await file(second.issueId, "Onboarding checklist", "# Checklist\n\nConfirm the welcome screen and first-run copy."),
    await file(unrelated.issueId, "Operations notes", "# Operations notes\n\nThis file belongs to Operations."),
  ];
  let failFiles = false;
  // Production Files projects agent-authored documents. Supply that projection
  // deterministically while the real file viewer reads the stored documents.
  await context.route(`**${org}/artifacts?*`, (route) => {
    const taskId = new URL(route.request().url()).searchParams.get("groupIssueId");
    if (taskId === first.issueId && failFiles)
      return route.fulfill({ status: 500, json: { error: "Fixture is warming up" } });
    return route.fulfill({ json: { artifacts: taskId ? files.filter((row) => row.issue.id === taskId) : files, nextCursor: null } });
  });
  await page.reload();
  await expect(sidebar.getByRole("button", { name: "general", exact: true })).toBeVisible();
  await expect(pinned.getByText("The current outline", { exact: false })).toBeVisible();
  await expect(task("Draft the release note")).toBeVisible();
  await expect(task("Review onboarding copy")).toBeVisible();
  await expect(work.getByText("Rotate billing credentials")).toHaveCount(0);
  expect(await work.evaluate((element) => element.getBoundingClientRect().width)).toBe(320);

  await pinned.getByRole("button", { name: "#general", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "#general" });
  await expect(settings.getByRole("heading", { name: "Instructions" })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Agents" })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Loops" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await capture(page, "busy");

  // The same real task/file panels are mounted in the shared strip.
  await task("Draft the release note").click();
  await expect(selectedPane("Task")).toContainText("Draft the release note");
  await tab("Make").click();
  const fileScope = work.getByRole("group", { name: "File scope" });
  await expect(fileScope.getByRole("button", { name: "This task" })).toHaveAttribute("aria-pressed", "true");
  await expect(task("Release brief")).toBeVisible();
  await expect(work.getByText("Onboarding checklist")).toHaveCount(0);
  await expect(work.getByText("Operations notes")).toHaveCount(0);
  await task("Release brief").click();
  await expect(selectedPane("File").getByRole("region", { name: "Release brief" })).toBeVisible();
  await expect(selectedPane("File")).toContainText("The release summary is ready for review.");
  await fileScope.getByRole("button", { name: "This channel" }).click();
  await expect(task("Onboarding checklist")).toBeVisible();
  await expect(work.getByText("Operations notes")).toHaveCount(0);
  await fileScope.getByRole("button", { name: "All" }).click();
  await expect(task("Operations notes")).toBeVisible();

  const runId = "981c7ecb-ac83-4d85-a2e8-b5fb2d2827a1";
  await context.route(`**/api/issues/${first.issueId}/runs?view=recent`, (route) => route.fulfill({ json: [{
    runId, status: "failed", agentId: agent.id, invocationSource: "on_demand",
    createdAt: "2026-12-01T12:00:00Z", startedAt: "2026-12-01T12:00:01Z", finishedAt: "2026-12-01T12:00:19Z",
    errorCode: "workspace_unavailable",
  }] }));
  await tab("Sessions").click();
  await expect(work.getByText("workspace unavailable", { exact: true })).toBeVisible();
  await expect(work.getByText("Rotate billing credentials")).toHaveCount(0);
  await task("Mira").click();
  await expect(selectedPane("Session").getByRole("link", { name: "Open run details" })).toHaveAttribute("href", new RegExp(`/runs/${runId}$`));
  await expect(panes).toHaveCount(4);
  const sessionComment = selectedPane("Session").getByTestId("task-chat-human-bubble").filter({ hasText: "The current outline" });
  await expect(sessionComment).toHaveCSS("background-color", "rgb(42, 44, 51)");
  await expect(sessionComment).toHaveCSS("color", "rgb(236, 237, 239)");
  const fourPaneUrl = page.url();
  const geometry = () => strip.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    const children = [...element.querySelectorAll(":scope > [data-strip-pane]")];
    const last = children.at(-1)!.getBoundingClientRect();
    return {
      pinnedFirst: (children[0] as HTMLElement).dataset.pinned === "true",
      wideEnough: children.every((child) => child.getBoundingClientRect().width >= 420),
      overflow: element.scrollWidth > element.clientWidth,
      lastVisible: last.left >= viewport.left - 1 && last.right <= viewport.right + 1,
      outerScroll: [window.scrollX, document.getElementById("main-content")!.scrollLeft],
      stationary: element.parentElement!.getBoundingClientRect().right === document.getElementById("channel-work-panel")!.getBoundingClientRect().left,
    };
  });
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 1080 });
    await expect.poll(geometry).toEqual({ pinnedFirst: true, wideEnough: true, overflow: true,
      lastVisible: true, outerScroll: [0, 0], stationary: true });
  }
  await capture(page, "four-panes");
  await page.goBack();
  await expect(panes).toHaveCount(3);
  await page.goForward();
  await expect(page).toHaveURL(fourPaneUrl);
  await page.reload();
  await expect(panes).toHaveCount(4);
  await expect.poll(geometry).toMatchObject({ lastVisible: true });
  await active.focus();
  await page.keyboard.press("Meta+[");
  await expect(selectedPane("File")).toBeVisible();
  await page.keyboard.press("Meta+]");
  await expect(selectedPane("Session")).toBeVisible();
  await page.keyboard.press("Meta+.");
  await expect(work).toBeHidden();
  await expect(sidebar).toBeHidden();
  await expect(selectedPane("Session")).toBeVisible();
  await expect(selectedPane("File")).toBeHidden();
  await page.keyboard.press("Meta+.");
  await expect(work).toBeVisible();
  await expect(sidebar).toBeVisible();

  await page.setViewportSize({ width: 1100, height: 850 });
  await expect(sidebar).toBeVisible();
  await expect(work).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(sidebar).toBeHidden();
  await expect(work).toBeHidden();
  await expect(strip.locator(":scope > [data-strip-pane]:visible")).toHaveCount(1);
  await active.getByRole("button", { name: "Back", exact: true }).click();
  await expect(pinned).toBeVisible();
  await expect(strip.locator(":scope > [data-strip-pane]:visible")).toHaveCount(1);
  await expect(pinned.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(channelPath);
  await task("Draft the release note").click();
  await task("Review onboarding copy").click();
  await tab("Make").click();
  await expect(task("Onboarding checklist")).toBeVisible();
  await expect(work.getByText("Release brief")).toHaveCount(0);
  await active.focus();
  await page.keyboard.press("Meta+[");
  await expect(task("Release brief")).toBeVisible();
  await expect(work.getByText("Onboarding checklist")).toHaveCount(0);
  await page.goto(channelPath);
  await pinned.getByRole("textbox", { name: "Thread title" }).fill("New design discussion");
  await pinned.getByRole("textbox", { name: "Message", exact: true }).fill("What should we prototype next?");
  await pinned.getByRole("button", { name: "Post", exact: true }).click();
  await expect(selectedPane("Channel thread")).toContainText("What should we prototype next?");
  await selectedPane("Channel thread").getByRole("button", { name: "Close Channel thread" }).click();
  await expect(pinned.getByText("New design discussion", { exact: true })).toBeVisible();
  await sidebar.getByRole("button", { name: "New channel", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New channel" });
  await create.getByRole("textbox", { name: "Name", exact: true }).fill("launch");
  await create.getByRole("button", { name: "Create channel", exact: true }).click();
  await expect(pinned.getByRole("button", { name: "#launch", exact: true })).toBeVisible();

  const missing = "839367be-eafc-4b4b-9e59-d5bd9baca1fb";
  await page.goto(`${channelPath}?pane=task:${missing}`);
  await expect(active.getByText("Task unavailable", { exact: true })).toBeVisible();
  await active.getByRole("button", { name: "Close Task" }).click();
  await expect(pinned).toHaveAttribute("data-active", "true");

  failFiles = true;
  await page.goto(`${channelPath}?pane=file:missing:${first.issueId}`);
  await expect(active.getByRole("alert")).toContainText("Couldn’t load this file.");
  failFiles = false;
  await active.getByRole("button", { name: "Retry" }).click();
  await expect(active.getByText("File unavailable")).toBeVisible();
  await expect(pinned).toContainText("Draft the release note");

  const denied = "1d9c56fd-90c1-451f-9f3a-44e6a52f8944";
  await context.route(`**/api/channels/${denied}`, (route) => route.fulfill({ status: 403, json: { error: "Forbidden" } }));
  await page.goto(`${base}/channels/c/${denied}?name=planning`);
  await expect(pinned.getByText("You don’t have access to channel planning.")).toBeVisible();

  await context.route("**/api/instance/settings/experimental", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), enableAgentChat: true, enableConferenceRoomChat: true } });
  });
  await page.goto(`/rooms/${room.id}?from=old#anchor`);
  await expect(page).toHaveURL(`${base}/rooms/${room.id}?from=old#anchor`);
  await expect(pinned.getByRole("button", { name: room.name })).toBeVisible();
  await expect(work.getByText("Draft the release note")).toHaveCount(0);
  await page.goto(`${base}/chats/${agent.id}?from=old#anchor`);
  await expect(pinned.getByText("Mira", { exact: true }).first()).toBeVisible();
  await expect(page).toHaveURL(`${base}/chats/${agent.id}?from=old#anchor`);
  await page.goto(`${base}/board-chat`);
  await expect(pinned.getByRole("button", { name: "Conference room", exact: true })).toBeVisible();

  const legacy = await context.newPage();
  await legacy.goto(`${base}/company/settings/instance/experimental`);
  await legacy.getByRole("switch", { name: "Channels-first layout" }).click();
  await expect(strip).toHaveCount(0);
  await expect(page).toHaveURL(`${base}/board-chat`);
  await expect(page.getByRole("separator", { name: "Resize board chat and agent feed" })).toBeVisible();
  await legacy.close();
  expect(errors).toEqual([]);
  if (screenshotRoot) await test.info().attach("Screenshot directory", { body: screenshotRoot, contentType: "text/plain" });
});
