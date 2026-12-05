import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

const origin = "https://session-tabs.test";
const now = "2026-12-01T12:00:00Z";
const company = { id: "dfda3579-4032-4cfd-b0e2-5420210dc423", name: "Fieldwork Studio", issuePrefix: "FIELD", status: "active", createdAt: now, updatedAt: now };
const other = { ...company, id: "b922c640-c6e2-4f04-a76e-8be39e0eadc5", issuePrefix: "ELSE", name: "Elsewhere Studio" };
const user = "fixture-sebastian";
const prefix = `/${company.issuePrefix}`;
const channelName = "launch";
const channelUrl = `${prefix}/channels/c/${channelName}`;
const inboxUrl = `${prefix}/inbox/mine`;
const settingsUrl = `${prefix}/company/settings/instance/experimental`;
const featureDist = process.env.SESSION_TABS_UI_DIST ?? path.resolve(import.meta.dirname, "../../server/ui-dist");
const baselineDist = process.env.SESSION_TABS_BASELINE_DIST;
const evidenceDirectory = process.env.SESSION_TABS_EVIDENCE;

const channelNames = [channelName, "research", "planning", "roadmap", "support", "product", "design", "feedback", "docs", "field-notes", "community", "releases"];
const channels = channelNames.map((name) => ({
  id: name, companyId: company.id, name, description: "Coordinate product work.",
  agentsCanReply: true, isPrivate: false, joined: true, memberCount: 4,
  threadCount: 2, unreadThreadCount: 0, lastActivityAt: now, createdAt: now,
}));
const threads = ["Release checklist", "Review launch copy"].map((title, index) => ({
  id: `thread-${index + 1}`, companyId: company.id, channelId: channelName, channelName,
  issueId: `fixture-task-${index + 1}`, title,
  preview: index === 0 ? "Confirm the owners and the release window." : "Check the product name and the links.",
  authorName: "Sebastian", replyCount: 0, unreadCount: 0, saved: false, muted: false,
  participants: [{ kind: "user", id: user, name: "Sebastian" }], activeAgentId: null, lastActivityAt: now, createdAt: now,
}));
const agent = {
  id: "75c18882-abd8-423a-b642-4bde07727004", companyId: company.id, name: "Mira", urlKey: "mira",
  status: "running", role: "engineer", title: "Engineer", icon: null,
  adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {},
};
const sessionRow = {
  id: "131080a2-3eee-4417-a511-0eede0aa4238", identifier: "FIELD-31",
  companyId: company.id, assigneeAgentId: agent.id, status: "todo", priority: "medium",
  title: "Check campaign links", createdAt: now, updatedAt: now, hiddenAt: null,
};
const placeBar = (page: Page) => page.getByRole("tablist", { name: "Open places" });
const place = (page: Page, name: string | RegExp) => placeBar(page).getByRole("tab", { name });
const channelLink = (page: Page, name: string) => page.getByRole("complementary", { name: "Channel list" }).getByRole("link", { name, exact: true });
const activeTab = (page: Page) => placeBar(page).getByRole("tab", { selected: true });

async function fixture(context: BrowserContext, dist: string, tabs: string[] | null, selected = channelUrl, classic = false) {
  let viewer = user;
  const requests = new Set<string>();
  await context.addInitScript(({ tabs, selected, companyId, user, classic }) => {
    if (!classic) window.localStorage.setItem("paperclip:channels-first-layout", "true");
    const seedKey = "session-tabs-fixture-seeded";
    if (!window.sessionStorage.getItem(seedKey)) {
      window.sessionStorage.setItem(seedKey, "true");
      if (tabs) {
        window.localStorage.setItem("paperclip:sessionTabs", "true");
        window.localStorage.setItem(`paperclip:session-tabs:${user}:${companyId}`, JSON.stringify({
          active: selected, tabs: tabs.map((url) => ({ url })),
        }));
      }
    }
  }, { tabs, selected, companyId: company.id, user, classic });
  await context.route("**/*", async (route) => {
    const { origin: target, pathname, searchParams } = new URL(route.request().url());
    if (target !== origin) return route.abort();
    if (!pathname.startsWith("/api/")) {
      const asset = path.join(dist, pathname);
      return route.fulfill({ path: (await stat(asset).catch(() => null))?.isFile() ? asset : path.join(dist, "index.html") });
    }
    requests.add(pathname + (searchParams.size ? "?" + searchParams : ""));
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (pathname === "/api/health") return respond({ status: "ok", deploymentMode: "local_trusted", authReady: true });
    if (pathname === "/api/auth/get-session") return respond({
      session: { id: "fixture-session", userId: viewer },
      user: { id: viewer, email: null, name: "Sebastian", image: null },
      sentryDsn: null,
    });
    if (pathname === "/api/companies") return respond([company, other]);
    if (pathname === "/api/cli-auth/me") return respond({
      userId: viewer, role: "admin", companies: [company, other],
      source: "local_implicit", isInstanceAdmin: true, companyIds: [company.id, other.id], memberships: [],
    });
    if (pathname === "/api/workspace-preferences/me") return respond({ userId: viewer, coordinatorWorkspaceEnabled: !classic });
    if (pathname.startsWith("/api/instance/settings")) return respond(classic ? { enableStreamlinedUi: false } : {});
    const [, , resource, id, action] = pathname.split("/");
    if (resource === "companies") {
      if (action === "issues" && pathname.endsWith("/chat-bootstrap")) return respond({ items: [] });
      const org = id === company.id ? company : other;
      if (!action) return respond(org);
      if (action === "channels") return respond(org === company ? channels : []);
      if (action === "agents") return respond(org === company && !classic ? [agent] : []);
      if (action === "issues" && searchParams.has("touchedByUserId")) return respond(org === company && !classic ? [sessionRow] : []);
      if (action === "dashboard") return respond({ agents: {}, issues: {}, costs: {}, alerts: [] });
      if (action === "attention") return respond({ companyId: org.id, deskBadgeCount: 1, items: [], receipts: [], viewCounts: {} });
      if (action === "channel-threads") {
        if (searchParams.get("view") === "timeline") return respond(searchParams.get("channelId") === channelName
          ? threads.map((thread) => ({ kind: "thread", thread, createdAt: now, unread: false })) : []);
        if (searchParams.get("view") === "inbox") return respond({ threads: [], nextCursor: null });
        return respond([]);
      }
    }
    if (resource === "channels") {
      if (action === "agents") return respond([]);
      const channel = channels.find((item) => item.id === id);
      if (channel) return respond(channel);
      if (id === "restricted") return respond({ error: "Forbidden" }, 403);
      if (id === "retry") return respond({ error: "Unavailable" }, 500);
      return respond({ error: "Not found" }, 404);
    }
    if (resource === "channel-threads" && !action) {
      const thread = threads.find((item) => item.id === id);
      return thread ? respond({
        ...thread, lastReadAt: now, firstUnreadMessageId: null, messages: [{
          id: `message-${id}`, body: thread.preview, authorAgentId: null, authorUserId: user, authorName: "Sebastian", createdAt: now,
        }],
      }) : respond({ error: "Not found" }, 404);
    }
    if (resource === "issues" && [sessionRow.id, sessionRow.identifier, "FIELD-12"].includes(id ?? "")) {
      return respond({ error: "Task not found" }, 404);
    }
    if (resource === "agents" && !action) return respond(agent);
    return respond([]);
  });
  return { switchViewer: () => { viewer = "fixture-other-user"; }, requests };
}

async function ready(page: Page, width: number, url = channelUrl) {
  await page.setViewportSize({ width, height: width === 1920 ? 1080 : 900 });
  await page.clock.setFixedTime(new Date(now));
  await page.goto(origin + url);
  await expect(page.getByRole("complementary", { name: "Workspace rail" })).toBeVisible();
  if (url.startsWith(channelUrl)) await expect(page.getByText(threads[0]!.title, { exact: true }).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function capture(page: Page, name: string) {
  const image = await page.screenshot({ animations: "disabled" });
  if (evidenceDirectory) {
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(path.join(evidenceDirectory, `${name}.png`), image);
  }
  return image;
}

async function checkBar(page: Page, count: number) {
  await expect(placeBar(page).getByRole("tab")).toHaveCount(count);
  await expect(activeTab(page)).toHaveCount(1);
  const bar = page.locator("[data-session-tabs]");
  expect(await bar.evaluate((element) => {
    const frame = element.getBoundingClientRect();
    const rail = document.querySelector("[data-sidebar-rail]")!.getBoundingClientRect();
    return { height: frame.height, aligned: frame.left === rail.right, across: frame.right === innerWidth };
  })).toEqual({ height: 36, aligned: true, across: true });
}

for (const width of [1440, 1920]) {
  for (const scenario of ["one", "five", "three-panes", "twelve"] as const) {
    test(`${width} ${scenario}`, async ({ page, context }) => {
      const panes = `${channelUrl}?pane=thread:thread-1&pane=thread:thread-2&active=thread:thread-2`;
      const url = scenario === "three-panes" ? panes
        : scenario === "twelve" ? `${prefix}/channels/c/${channelNames.at(-1)}` : channelUrl;
      const tabs = scenario === "five"
        ? [channelUrl, inboxUrl, `${prefix}/chats/mira`, `${prefix}/issues`, `${prefix}/sessions`]
        : scenario === "twelve" ? channelNames.map((name) => `${prefix}/channels/c/${name}`) : [url];
      await fixture(context, featureDist, tabs, url);
      if (scenario === "three-panes") await context.addInitScript(() => {
        for (const kind of ["conversation", "task"]) window.localStorage.setItem(`paperclip:pane-width:${kind}`, "420");
      });
      await ready(page, width, url);
      await checkBar(page, tabs.length);
      await expect(page.getByRole("complementary", { name: "Channel list" })).toBeVisible();
      if (scenario === "five") {
        await expect(placeBar(page).getByRole("img", { name: "Needs you" })).toHaveCount(1);
        await expect(placeBar(page).getByRole("img", { name: "Running" })).toHaveCount(1);
      }
      if (scenario === "three-panes") {
        if (width === 1440) await page.getByRole("button", { name: "Work pane", exact: true }).click();
        await expect(page.locator("[data-strip-pane]")).toHaveCount(3);
        await expect(page.getByRole("heading", { name: threads[1]!.title, exact: true })).toBeVisible();
      }
      if (scenario === "twelve") {
        await expect.poll(() => placeBar(page).evaluate((list) => {
          const selected = list.querySelector('[data-selected="true"]')!.getBoundingClientRect();
          const frame = list.getBoundingClientRect();
          return { overflow: list.scrollWidth > list.clientWidth, activeVisible: selected.left >= frame.left && selected.right <= frame.right + 1 };
        })).toEqual({ overflow: true, activeVisible: true });
      }
      await capture(page, `on-${width}-${scenario}`);
    });
  }
}

test("flag off matches the tested master at 1440", async ({ browser }) => {
  test.skip(!baselineDist, "Set SESSION_TABS_BASELINE_DIST to the checked-out master build.");
  const baseline = await browser.newContext({ serviceWorkers: "block" });
  const feature = await browser.newContext({ serviceWorkers: "block" });
  try {
    const beforeApi = await fixture(baseline, baselineDist!, null);
    const afterApi = await fixture(feature, featureDist, null);
    const before = await baseline.newPage();
    const after = await feature.newPage();
    await ready(before, 1440);
    const beforeImage = await capture(before, "master-1440");
    await ready(after, 1440);
    await expect(placeBar(after)).toHaveCount(0);
    const afterImage = await capture(after, "off-1440");
    const largestChannelDifference = await after.evaluate(async (screenshots) => {
      const images = await Promise.all(screenshots.map(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        return image;
      }));
      const master = images[0]!;
      const feature = images[1]!;
      if (master.width !== feature.width || master.height !== feature.height) return 255;
      const canvas = document.createElement("canvas");
      canvas.width = master.width;
      canvas.height = master.height;
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const pixels = (image: HTMLImageElement) => {
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const masterPixels = pixels(master);
      const featurePixels = pixels(feature);
      return masterPixels.reduce((max, value, index) => Math.max(max, Math.abs(value - featurePixels[index]!)), 0);
    }, [beforeImage.toString("base64"), afterImage.toString("base64")]);
    expect(largestChannelDifference, "The flag-off view matches master within Chromium's icon antialiasing variation").toBeLessThanOrEqual(5);
    const shell = (page: Page) => page.locator(".paperclip-app-shell").evaluate((node) => node.outerHTML);
    const normalize = (html: string) => html
      .replace(/ data-focus-chrome=""/g, "")
      .replace(/ aria-keyshortcuts="Meta\+\. Control\+\." title="Work pane \([^"]+\)"/g, ' title="Work pane"')
      .replace(/:(?:r|R)[\w-]+:|_r_[\w-]+_|#[\w-]+\.svg/g, "<id>")
      // The existing compact rail stringifies its class callback. Keep its
      // active marker while ignoring production minifier variable names.
      .replace(/class="(\(\{isActive:[^"]+)"/g, (_, callback) =>
        `class="<rail callback>${callback.endsWith(" active") ? " active" : ""}"`);
    expect(normalize(await shell(after))).toBe(normalize(await shell(before)));
    expect([...afterApi.requests].sort()).toEqual([...beforeApi.requests].sort());
    await after.goto(origin + settingsUrl);
    await expect(after.getByRole("switch", { name: "Tabs for open channels, tasks and sessions" })).toHaveAttribute("aria-checked", "false");
  } finally {
    await feature.close();
    await baseline.close();
  }
});

test("keyboard priorities, navigation history, reordering and scoped restoration", async ({ page, context }) => {
  const { switchViewer } = await fixture(context, featureDist, [channelUrl]);
  await ready(page, 1440);
  await checkBar(page, 1);

  await channelLink(page, "research").click({ modifiers: ["Meta"] });
  await checkBar(page, 2);
  await expect(activeTab(page)).toContainText("#research");
  await channelLink(page, "planning").click({ button: "middle" });
  await checkBar(page, 3);
  await expect(activeTab(page)).toContainText("#planning");
  await channelLink(page, "launch").click();
  await expect(activeTab(page)).toContainText("#launch");
  await checkBar(page, 3);

  const twoThreads = page.getByRole("region", { name: "Channel panes" });
  await page.getByText(threads[0]!.title, { exact: true }).first().click();
  await expect(twoThreads.locator("[data-strip-pane]")).toHaveCount(2);
  const newPaneUrl = page.url();
  await page.keyboard.press("Meta+2");
  await expect(activeTab(page)).toContainText("#research");
  await expect(activeTab(page)).toBeFocused();
  const index = await page.evaluate(() => window.history.state.idx);
  await page.goBack();
  await expect.poll(() => page.evaluate(() => window.history.state.idx)).toBe(index);
  await expect(page).toHaveURL(origin + prefix + "/channels/c/research");
  await page.keyboard.press("Control+Shift+Tab");
  await expect(activeTab(page)).toContainText("#launch");
  await expect(page).toHaveURL(newPaneUrl);

  await page.goBack();
  await expect(twoThreads.locator("[data-strip-pane]")).toHaveCount(1);
  await page.goForward();
  await expect(twoThreads.locator("[data-strip-pane]")).toHaveCount(2);
  await twoThreads.locator('[data-strip-pane="thread:thread-1"]').focus();
  await page.keyboard.press("Meta+w");
  await expect(twoThreads.locator("[data-strip-pane]")).toHaveCount(1);
  await checkBar(page, 3);
  await page.keyboard.press("Meta+w");
  await checkBar(page, 2);
  await page.keyboard.press("Meta+Shift+t");
  await checkBar(page, 3);
  await expect(activeTab(page)).toContainText("#launch");

  await channelLink(page, "docs").click();
  await expect(activeTab(page)).toContainText("#docs");
  await checkBar(page, 3);
  await page.getByRole("group", { name: "Navigation history" }).getByRole("button", { name: "Back", exact: true }).click();
  await expect(activeTab(page)).toContainText("#launch");

  await page.keyboard.press("Meta+t");
  let picker = page.getByRole("dialog", { name: "New tab" });
  await expect(picker.getByRole("combobox", { name: "Find a place" })).toBeFocused();
  await picker.getByRole("combobox").fill("Inbox");
  await picker.getByRole("option", { name: /^Inbox/ }).first().click();
  await checkBar(page, 4);
  await expect(activeTab(page)).toContainText("Inbox");

  await page.getByRole("button", { name: "New tab" }).click();
  picker = page.getByRole("dialog", { name: "New tab" });
  await picker.getByRole("combobox").fill("research");
  await picker.getByRole("option", { name: /#research/ }).click();
  await checkBar(page, 4);
  await expect(activeTab(page)).toContainText("#research");

  await place(page, /#research/).dragTo(place(page, /Inbox/));
  await expect(placeBar(page).getByRole("tab").last()).toContainText("#research");
  await expect(activeTab(page)).toContainText("#research");
  await page.reload();
  await checkBar(page, 4);
  await expect(placeBar(page).getByRole("tab").last()).toContainText("#research");
  await expect(activeTab(page)).toContainText("#research");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(placeBar(page)).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Workspace rail" })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await checkBar(page, 4);

  await page.goto(`${origin}/ELSE/channels`);
  await checkBar(page, 1);
  await page.goto(origin + prefix + "/channels");
  await checkBar(page, 4);
  await expect(activeTab(page)).toContainText("#research");
  switchViewer();
  await page.reload();
  await checkBar(page, 1);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("paperclip:session-tabs:")).length)).toBe(3);
});

test("unavailable places can close with a last-tab fallback and other errors stay distinct", async ({ page, context }) => {
  const deleted = `${prefix}/channels/c/deleted`;
  await fixture(context, featureDist, [deleted], deleted);
  await ready(page, 1440, deleted);
  await expect(page.getByText("#deleted no longer exists", { exact: true })).toBeVisible();
  await page.getByRole("status").filter({ hasText: "no longer exists" }).getByRole("button", { name: "Close" }).click();
  await expect(page).toHaveURL(origin + prefix + "/channels");
  await checkBar(page, 1);

  await page.goto(`${origin}${prefix}/channels/c/restricted`);
  await expect(page.getByText(/don’t have access to channel restricted/)).toBeVisible();
  await expect(page.getByText(/no longer exists/)).toHaveCount(0);
  await page.goto(`${origin}${prefix}/channels/c/retry`);
  await expect(page.getByText(/Couldn’t load channel retry/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
});

test("a modified click on a session opens just that session in a separate place", async ({ page, context }) => {
  const source = `${prefix}/sessions/FIELD-12?pane=FIELD-12`;
  await fixture(context, featureDist, [channelUrl, source], source);
  await ready(page, 1440, source);
  const row = page.getByLabel("Sessions list", { exact: true }).getByRole("link", { name: /Check campaign links/ });
  await expect(row).toBeVisible();
  await row.click({ modifiers: ["Meta"] });
  await checkBar(page, 3);
  await expect(page).toHaveURL(origin + prefix + "/sessions/FIELD-31");
  await expect(activeTab(page)).toContainText("Check campaign links");
  await expect(page.getByRole("region", { name: "Session panes" }).locator("[data-strip-pane]")).toHaveCount(1);
  await expect(page.getByText("Check campaign links no longer exists", { exact: true })).toBeVisible();
  await place(page, "FIELD-12").click();
  await expect(page).toHaveURL(origin + source);
});

test("Sessions use Command+T for scrolling panes and focus mode keeps the active draft mounted", async ({ page, context }) => {
  const source = `${prefix}/sessions/FIELD-12?pane=FIELD-31&pane=FIELD-12`;
  await fixture(context, featureDist, [channelUrl, source], source);
  await ready(page, 950, source);
  const strip = page.getByRole("region", { name: "Session panes" });
  const panes = strip.locator("[data-strip-pane]");
  await expect(panes).toHaveCount(2);
  await page.keyboard.press("Meta+t");
  await expect(panes).toHaveCount(3);
  await expect(page.getByRole("dialog", { name: "New tab" })).toHaveCount(0);
  await checkBar(page, 2);
  await expect.poll(() => strip.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollLeft > 0)).toBe(true);
  await strip.evaluate((el) => { el.scrollLeft = 0; });
  await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBe(0);
  const sessionList = page.getByLabel("Sessions list", { exact: true });
  const draft = strip.locator('[data-active="true"]');
  const input = draft.getByRole("textbox");
  await input.fill("Keep this draft");
  await page.keyboard.press("Meta+.");
  await expect(page.getByRole("complementary", { name: "Workspace rail" })).toBeVisible();
  await expect(sessionList).toBeHidden();
  await expect(placeBar(page)).toBeHidden();
  await expect(strip.locator('[data-active="false"]').first()).toBeHidden();
  await expect(input).toHaveValue("Keep this draft");
  if (evidenceDirectory) await capture(page, "session-focus");
  await page.keyboard.press("Meta+.");
  await expect(sessionList).toBeVisible();
  await expect(placeBar(page)).toBeVisible();
  await expect(panes).toHaveCount(3);
  await expect(input).toHaveValue("Keep this draft");
  if (evidenceDirectory) await capture(page, "session-panes-restored");
});

test("focus mode leaves the classic workspace rail and restores the previous chrome", async ({ page, context }) => {
  await fixture(context, featureDist, null, `${prefix}/sessions`, true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}${prefix}/sessions`);
  const breadcrumb = page.locator(".app-breadcrumb");
  const rail = page.locator("[data-sidebar-rail]");
  await expect(breadcrumb).toBeVisible();
  await expect(rail).toHaveCount(0);
  await page.keyboard.press("Meta+.");
  await expect(rail).toBeVisible();
  await expect(breadcrumb).toBeHidden();
  await expect(page.locator("#main-content")).toBeVisible();
  await rail.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(rail).toHaveCount(0);
  await expect(breadcrumb).toBeVisible();
});

test("focus mode restores the channel's work pane preference", async ({ page, context }) => {
  await fixture(context, featureDist, [channelUrl]);
  await ready(page, 1440);
  const sidebar = page.getByRole("complementary", { name: "Channel list" });
  const work = page.getByRole("complementary", { name: "Channel work" });
  await expect(work).toBeVisible();
  await page.keyboard.press("Meta+.");
  await expect(sidebar).toBeHidden();
  await expect(work).toBeHidden();
  await expect(page.getByRole("region", { name: "Channel panes" })).toBeVisible();
  await page.keyboard.press("Meta+.");
  await expect(sidebar).toBeVisible();
  await expect(work).toBeVisible();
  await page.getByRole("button", { name: "Work pane", exact: true }).click();
  await page.keyboard.press("Meta+.");
  await page.keyboard.press("Meta+.");
  await expect(work).toBeHidden();
});
