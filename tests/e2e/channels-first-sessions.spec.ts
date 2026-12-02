import path from "node:path";
import { expect, test, type APIResponse } from "@playwright/test";

async function json<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test.use({ viewport: { width: 1440, height: 900 }, trace: "retain-on-failure", serviceWorkers: "block" });

test("mark all sessions read ignores view filters and retries only unread items", async ({ page, request }) => {
  const company = await json<{ id: string; issuePrefix: string }>(await request.post("/api/companies", {
    data: { name: "Session read fixture" },
  }));
  const agent = await json<{ id: string }>(await request.post(`/api/companies/${company.id}/agents`, {
    data: {
      name: "Read fixture agent",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: [path.resolve("tests/e2e/fixtures/inbox-activity.mjs")] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    },
  }));
  async function unreadTask(title: string, status: string) {
    const issue = await json<{ id: string }>(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title, status: "todo", assigneeAgentId: agent.id },
    }));
    await expect.poll(async () => {
      const comments = await json<Array<{ authorAgentId: string | null }>>(await request.get(`/api/issues/${issue.id}/comments`));
      return comments.some((comment) => comment.authorAgentId === agent.id);
    }, { timeout: 15_000 }).toBe(true);
    await json(await request.delete(`/api/issues/${issue.id}/read`));
    if (status !== "todo") await json(await request.patch(`/api/issues/${issue.id}`, { data: { status } }));
    return issue.id;
  }
  const backlog = await unreadTask("Unread backlog session", "backlog");
  const inProgress = await unreadTask("Unread in-progress session", "in_progress");
  const archived = await unreadTask("Archived session", "backlog");
  await json(await request.post(`/api/issues/${archived}/inbox-archive`));
  const unrelated = await unreadTask("Unread task without an agent", "todo");
  await json(await request.patch(`/api/issues/${unrelated}`, { data: { assigneeAgentId: null } }));
  const unreadIds = async () => {
    const rows = await json<Array<{ id: string }>>(await request.get(
      `/api/companies/${company.id}/issues?unreadForUserId=me&inboxArchive=include`,
    ));
    return rows.map(({ id }) => id).sort();
  };
  expect(await unreadIds()).toEqual([backlog, inProgress, archived, unrelated].sort());

  await page.route(`**/api/issues/${inProgress}/read`, (route) => route.fulfill({
    status: 503, json: { error: "Fixture write failure" },
  }), { times: 1 });
  await page.goto(`/${company.issuePrefix}/sessions?filter=backlog`);
  const title = page.getByText("Unread backlog session", { exact: true });
  await expect(title).toHaveClass(/font-semibold/);
  const markAll = page.getByRole("button", { name: "Mark all as read", exact: true });
  const confirmation = page.getByRole("alertdialog", { name: "Mark all sessions as read?" });
  await markAll.click();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  expect(await unreadIds()).toEqual([backlog, inProgress, archived, unrelated].sort());

  await markAll.click();
  await confirmation.getByRole("button", { name: "Mark all as read" }).click();
  await expect(page.getByText("Could not mark all sessions as read", { exact: true })).toBeVisible();
  await expect(title).not.toHaveClass(/font-semibold/);
  expect(await unreadIds()).toEqual([inProgress, unrelated].sort());

  await page.setViewportSize({ width: 390, height: 844 });
  await markAll.click();
  await confirmation.getByRole("button", { name: "Mark all as read" }).click();
  await expect(page.getByText("Sessions marked as read", { exact: true })).toBeVisible();
  expect(await unreadIds()).toEqual([unrelated]);
  await page.reload();
  await expect(title).not.toHaveClass(/font-semibold/);
});

test("Sessions use an opt-in, URL-backed strip with independent panes", async ({ page, context, request }) => {
  test.setTimeout(120_000);
  const company = await json<{ id: string; issuePrefix: string }>(await request.post("/api/companies", {
    data: { name: "Sessions fixture" },
  }));
  // The release gate also creates other organizations on this test server.
  await context.route("**/api/companies?scope=accessible", async (route) => {
    const response = await route.fetch();
    const companies = (await response.json()) as Array<{ id: string }>;
    await route.fulfill({ response, json: companies.filter(({ id }) => id === company.id) });
  });
  const agent = await json<{ id: string }>(await request.post(`/api/companies/${company.id}/agents`, {
    data: {
      name: "Fixture assistant",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", ""] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    },
  }));
  const rows: Array<{ id: string; identifier: string; title: string }> = [];
  for (let index = 1; index <= 6; index++) {
    rows.push(await json(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title: `Design session ${index}`, status: "backlog", assigneeAgentId: agent.id },
    })));
  }
  const [first, second, third, fourth, fifth, retryRow] = rows;
  const base = `/${company.issuePrefix}/sessions`;
  const strip = page.getByRole("region", { name: "Session panes" });
  const panes = strip.locator("[data-strip-pane]");
  const pane = (row: (typeof rows)[number]) => strip.getByRole("region", { name: `Session ${row.identifier}`, exact: true });
  const rowLink = (row: (typeof rows)[number]) =>
    page.getByRole("link").and(page.locator('a[href*="/sessions/"]'))
      .filter({ has: page.getByText(row.title, { exact: true }) });
  const selected = () => strip.locator("[data-active=true]");

  await page.goto(base);
  await rowLink(first).click();
  await expect(page).toHaveURL(new RegExp(`sessions/${first.identifier}$`));
  await expect(page.locator("[data-sessions-sidebar]")).toBeVisible();
  await expect(strip).toHaveCount(0);

  // Toggle in a second tab and verify the current deep link responds without a reload.
  async function openSettings() {
    const settings = await context.newPage();
    await settings.goto(`/${company.issuePrefix}/company/settings/instance/experimental`);
    return { settings, toggle: settings.getByRole("switch", { name: "Channels-first layout" }) };
  }
  const { settings, toggle } = await openSettings();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await page.evaluate(() => { document.documentElement.dataset.gateDocument = "original"; });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(pane(first)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-gate-document", "original");
  await expect.poll(() => strip.evaluate((element) =>
    Math.abs(element.getBoundingClientRect().width - element.firstElementChild!.getBoundingClientRect().width),
  )).toBeLessThan(1);
  await settings.close();
  await page.bringToFront();

  for (const [index, row] of [second, third, fourth].entries()) {
    await rowLink(row).click();
    await expect(panes).toHaveCount(index + 2);
    await expect(selected()).toHaveAttribute("data-strip-pane", row.identifier);
  }
  await expect(panes).toHaveCount(4);
  expect(new URL(page.url()).searchParams.getAll("pane")).toEqual(rows.slice(0, 4).map((row) => row.identifier));
  await expect(selected()).toHaveAttribute("data-strip-pane", fourth.identifier);
  await expect(pane(fourth).getByText(fourth.title, { exact: true }).first()).toBeVisible();
  await expect.poll(() => strip.evaluate((element) => {
    const children = Array.from(element.querySelectorAll("[data-strip-pane]"));
    const viewport = element.getBoundingClientRect();
    const newest = children.at(-1)!.getBoundingClientRect();
    const main = document.getElementById("main-content")!;
    return {
      wideEnough: children.every((child) => child.getBoundingClientRect().width >= 420),
      overflow: element.scrollWidth > element.clientWidth,
      newestVisible: newest.left >= viewport.left - 1 && newest.right <= viewport.right + 1,
      outerScroll: [main.scrollLeft, window.scrollX],
    };
  })).toEqual({ wideEnough: true, overflow: true, newestVisible: true, outerScroll: [0, 0] });
  if (process.env.CHANNELS_FIRST_STAGE_TWO_EVIDENCE) {
    await page.screenshot({ path: `${process.env.CHANNELS_FIRST_STAGE_TWO_EVIDENCE}/stage-2-sessions-1440.png` });
  }

  await test.step("Restore ordered panes through back, forward, and a cold reload", async () => {
    const fourPaneUrl = page.url();
    await page.goBack();
    await expect(panes).toHaveCount(3);
    await expect(selected()).toHaveAttribute("data-strip-pane", third.identifier);
    await page.goForward();
    await expect(page).toHaveURL(fourPaneUrl);
    await expect(panes).toHaveCount(4);
    await expect(selected()).toHaveAttribute("data-strip-pane", fourth.identifier);
    await page.reload();
    await expect(page).toHaveURL(fourPaneUrl);
    await expect(panes).toHaveCount(4);
    await expect(selected()).toHaveAttribute("data-strip-pane", fourth.identifier);
    for (const row of [fourth, first, second, third]) {
      await expect(pane(row).getByText(row.title, { exact: true }).first()).toBeVisible();
    }
  });

  await rowLink(second).click();
  await expect(panes).toHaveCount(4);
  await expect(selected()).toHaveAttribute("data-strip-pane", second.identifier);
  await expect(pane(second)).toBeFocused();
  const secondPaneUrl = page.url();
  // Clicking the same row returns focus to the existing pane.
  await rowLink(second).focus();
  await rowLink(second).press("Enter");
  await expect(page).toHaveURL(secondPaneUrl);
  await expect(panes).toHaveCount(4);
  await expect(pane(second)).toBeFocused();
  await page.keyboard.press("Meta+]");
  await expect(selected()).toHaveAttribute("data-strip-pane", third.identifier);
  await page.keyboard.press("Meta+[");
  await expect(selected()).toHaveAttribute("data-strip-pane", second.identifier);
  await page.keyboard.press("Meta+[");
  await expect(selected()).toHaveAttribute("data-strip-pane", first.identifier);
  const firstPaneUrl = page.url();
  await page.keyboard.press("Meta+[");
  await expect(page).toHaveURL(firstPaneUrl);
  await page.keyboard.press("Meta+]");
  await expect(selected()).toHaveAttribute("data-strip-pane", second.identifier);

  const resize = pane(second).getByRole("separator", { name: `Resize Session ${second.identifier}` });
  await resize.focus();
  await page.keyboard.press("Home");
  await expect(resize).toHaveAttribute("aria-valuenow", "420");
  await expect.poll(async () => (await pane(second).boundingBox())?.width).toBe(420);
  const grip = (await resize.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 100, grip.y + grip.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(resize).toHaveAttribute("aria-valuenow", "520");
  await rowLink(fifth).click();
  await expect(panes).toHaveCount(5);
  await expect(pane(fifth).getByRole("separator")).toHaveAttribute("aria-valuenow", "520");

  await page.keyboard.press("Meta+w");
  await expect(panes).toHaveCount(4);
  await expect(selected()).toHaveAttribute("data-strip-pane", fourth.identifier);
  await pane(fourth).getByRole("button", { name: `Close Session ${fourth.identifier}` }).click();
  await expect(panes).toHaveCount(3);
  await expect(selected()).toHaveAttribute("data-strip-pane", third.identifier);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(strip.locator(":scope > [data-strip-pane]:visible")).toHaveCount(1);
  const phoneBounds = (await pane(third).boundingBox())!;
  expect(phoneBounds.width).toBeLessThanOrEqual(390);
  await pane(third).getByRole("button", { name: "Back", exact: true }).click();
  await expect(rowLink(first)).toBeVisible();
  await expect(strip).toHaveCount(0);
  await rowLink(first).click();
  await expect(panes).toHaveCount(3);
  await expect(strip.locator(":scope > [data-strip-pane]:visible")).toHaveCount(1);
  await expect(selected()).toHaveAttribute("data-strip-pane", first.identifier);

  await page.setViewportSize({ width: 1440, height: 900 });
  const phoneReturnUrl = page.url();
  const missingId = `${company.issuePrefix}-999999`;
  await page.goto(`${base}/${missingId}?pane=${first.identifier}&pane=${missingId}`);
  await expect(strip.getByText("Session unavailable", { exact: true })).toBeVisible();
  await expect(pane(first).getByTestId("issue-detail-header")).toBeAttached();
  await strip.getByRole("button", { name: `Close Session ${missingId}` }).click();
  await expect(panes).toHaveCount(1);

  const retryPath = new RegExp(`/api/issues/${retryRow.identifier}(?:\\?.*)?$`);
  await page.route(retryPath, (route) => route.fulfill({ status: 422, json: { error: "Fixture load failure" } }));
  await rowLink(retryRow).click();
  const retry = pane(retryRow).getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(pane(first).getByTestId("issue-detail-header")).toBeAttached();
  await page.unroute(retryPath);
  const recovered = page.waitForResponse((response) => retryPath.test(response.url()) && response.ok());
  await retry.click();
  await recovered;
  await expect(retry).toHaveCount(0);
  await expect(pane(retryRow).getByTestId("issue-detail-header")).toBeVisible();
  await page.goto(phoneReturnUrl);
  await expect(pane(first)).toBeVisible();

  await page.evaluate(() => { document.documentElement.dataset.gateDocument = "restored"; });
  const { settings: finalSettings, toggle: finalToggle } = await openSettings();
  await expect(finalToggle).toHaveAttribute("aria-checked", "true");
  await finalToggle.click();
  await expect(finalToggle).toHaveAttribute("aria-checked", "false");
  await finalSettings.close();
  await page.bringToFront();
  await expect(strip).toHaveCount(0);
  await expect(page.locator("[data-sessions-sidebar]")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-gate-document", "restored");
  await expect(page).toHaveURL(new RegExp(`sessions/${first.identifier}\\?`));
  await rowLink(second).click();
  await expect(page).toHaveURL(new RegExp(`sessions/${second.identifier}\\?`));
  await expect(page.locator("#main-content").getByText(second.title, { exact: true }).first()).toBeVisible();
  await page.goto(`/sessions/${first.identifier}`);
  await expect(page).toHaveURL(new RegExp(`${base}/${first.identifier}$`));
  await expect(page.locator("#main-content").getByText(first.title, { exact: true }).first()).toBeVisible();
});
