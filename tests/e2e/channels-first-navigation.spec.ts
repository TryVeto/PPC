import { deriveAgentUrlKey } from "../../packages/shared/src/agent-url-key";
import { deriveProjectUrlKey } from "../../packages/shared/src/project-url-key";
import { expect, test, type APIResponse, type Page } from "@playwright/test";

async function json<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

type RouteCheck = readonly [input: string, target?: string, text?: string];

async function visit(page: Page, input: string, expected: string, text?: string) {
  const response = await page.goto(input);
  expect(response?.ok(), input).toBe(true);
  await expect.poll(() => {
    const { pathname, search, hash } = new URL(page.url());
    return pathname + search + hash;
  }, { message: input }).toBe(expected);
  const main = page.locator("#main-content");
  await expect(main).toBeVisible();
  await expect(main.locator(":scope > [role=status] .paperclip-thinking-icon")).toHaveCount(0);
  await expect(main.getByRole("heading", { name: /Page not found|Organization not found|This page hit an error/ })).toHaveCount(0);
  if (text) await expect(main.getByText(text, { exact: true }).first()).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 900 }, trace: "retain-on-failure", serviceWorkers: "block" });

test("Channels-first switches the shell in place and keeps old navigation addresses usable", async ({ context, page, request }) => {
  // The route matrix opens each legacy address in a fresh document.
  test.setTimeout(360_000);
  const company = await json<{ id: string; issuePrefix: string }>(await request.post("/api/companies", {
    data: { name: "Navigation fixture" },
  }));
  const api = `/api/companies/${company.id}`;
  const base = `/${company.issuePrefix}`;
  const agent = await json<{ id: string; name: string; urlKey?: string }>(await request.post(`${api}/agents`, {
    data: {
      name: "Fixture assistant",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", ""] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    },
  }));
  const project = await json<{ id: string; name: string; urlKey?: string }>(await request.post(`${api}/projects`, { data: { name: "Fixture project" } }));
  const projectRef = project.urlKey ?? deriveProjectUrlKey(project.name, project.id);
  const agentRef = agent.urlKey ?? deriveAgentUrlKey(agent.name, agent.id);
  const task = await json<{ identifier: string }>(await request.post(`${api}/issues`, { data: { title: "Fixture task", status: "backlog" } }));
  const room = await json<{ id: string }>(await request.post(`${api}/rooms`, { data: { name: "Fixture room", agentIds: [agent.id] } }));
  const channel = await json<{ id: string }>(await request.post(`${api}/channels`, { data: { name: "fixture-channel" } }));
  const active = await json<{ id: string }>(await request.post(`${api}/routines`, { data: { title: "Fixture active loop", assigneeAgentId: agent.id } }));
  await json(await request.post(`${api}/routines`, { data: { title: "Fixture paused loop", status: "paused", assigneeAgentId: agent.id } }));

  // Other specs share this test server, so scope this browser's company
  // chooser to the fixture whose unprefixed redirects we assert.
  await context.route("**/api/companies?scope=accessible", async (route) => {
    const response = await route.fetch();
    const companies = (await response.json()) as Array<{ id: string }>;
    await route.fulfill({ response, json: companies.filter(({ id }) => id === company.id) });
  });

  // Enable existing experimental destinations in this browser fixture without altering the instance.
  await context.route("**/api/instance/settings/experimental", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(),
      enableResponsibilities: true,
      enableStatusCards: true,
      enableCases: true,
      enableConferenceRoomChat: true,
      enableIsolatedWorkspaces: true,
    } });
  });
  for (const pattern of [`**${api}/status-cards?*`, `**${api}/cases?*`, `**${api}/cases/types`]) {
    await context.route(pattern, (route) => route.fulfill({ json: [] }));
  }
  await context.route(`**${api}/attention?all=true&view=mine`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), deskBadgeCount: 3 } });
  });

  const shell = page.locator(".paperclip-app-shell");
  const rail = page.getByRole("complementary", { name: "Workspace rail" });
  const chatRail = page.getByRole("navigation", { name: "Chat rail" });
  const toggle = page.getByRole("switch", { name: "Channels-first layout" });
  const settings = "/company/settings/instance/experimental";
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));

  await test.step("Default off and representative legacy routes", async () => {
    await visit(page, base, base + "/home");
    for (const [input, target] of [
      ["/", base + "/home"],
      [base + "/dashboard", base + "/home"],
      [base + "/overview"],
      [base + "/inbox/closed"],
      [base + "/board-chat"],
      [base + `/rooms/${room.id}`],
      [base + `/chats/${agent.id}`],
      [base + "/sessions"],
      [base + "/company/settings"],
    ] as RouteCheck[]) await visit(page, input, target ?? input);
    const experimentalLink = page.getByRole("link", { name: "Experimental", exact: true });
    await experimentalLink.click();
    await expect(page).toHaveURL(base + settings);
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(chatRail).toBeVisible();
    await expect(rail).toHaveCount(0);
    await page.evaluate(() => { document.documentElement.dataset.navigationGate = "same-document"; });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).toHaveAttribute("data-navigation-gate", "same-document");
    await expect(shell).toHaveAttribute("data-channels-first", "true");
    await expect(chatRail).toHaveCount(0);
  });

  await test.step("Rail, page-specific sidebars, shortcuts, history, and responsive collapse", async () => {
    expect(await rail.evaluate((node) => node.getBoundingClientRect().width)).toBe(56);
    const railLinks = rail.getByRole("navigation", { name: "Workspace sections" }).getByRole("link");
    await expect(railLinks).toHaveCount(6);
    await expect(rail.getByRole("link", { name: "Inbox, 3 need you" })).toBeVisible();
    await expect(rail.locator("[data-slot=sidebar-rail-count]")).toHaveText("3");
    await expect(rail.getByRole("link", { name: "Settings", exact: true })).toBeVisible();
    const localNav = page.getByRole("complementary", { name: "Section navigation" });
    for (const label of ["Experimental", "Plugins", "Costs", "Activity", "Commentary", "Timeline"]) {
      await expect(localNav.getByRole("link", { name: label, exact: true })).toHaveCount(1);
    }
    const channelsLink = rail.getByRole("link", { name: "Channels", exact: true });
    await channelsLink.hover();
    await expect(page.locator("[data-slot=tooltip-content] kbd").filter({ hasText: /^H$/ }).first()).toBeVisible();
    await channelsLink.click();
    await expect(page).toHaveURL(base + "/channels");
    const list = page.getByRole("complementary", { name: "Channel list" });
    await expect(list.getByText("fixture-channel", { exact: true })).toBeVisible();
    await list.getByText("fixture-channel", { exact: true }).hover();
    await list.getByRole("button", { name: "Star fixture-channel" }).click();
    await expect(list.getByRole("heading", { name: "Starred", exact: true })).toBeVisible();
    expect(await list.evaluate((node) => node.getBoundingClientRect().width)).toBe(240);
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(modifier + "+\\");
    await expect(list).toHaveCount(0);

    await rail.getByRole("link", { name: /^Inbox/ }).click();
    await expect(page).toHaveURL(base + "/inbox/mine");
    for (const label of ["Mine", "In progress", "Blocked", "Closed"]) {
      await expect(localNav.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
    await page.goBack();
    await expect(page).toHaveURL(base + "/channels");
    await expect(list).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(base + "/inbox/mine");

    await rail.getByRole("link", { name: "Loops", exact: true }).click();
    await localNav.getByRole("link", { name: "Paused", exact: true }).click();
    await expect(page).toHaveURL(base + "/routines?status=paused");
    await expect(page.locator("#main-content").getByText("Fixture paused loop", { exact: true }).first()).toBeVisible();
    await expect(page.locator("#main-content").getByText("Fixture active loop", { exact: true })).toHaveCount(0);
    await localNav.getByRole("link", { name: "Active", exact: true }).click();
    await expect(page.locator("#main-content").getByText("Fixture active loop", { exact: true }).first()).toBeVisible();
    await expect(page.locator("#main-content").getByText("Fixture paused loop", { exact: true })).toHaveCount(0);
    await rail.getByRole("link", { name: "Files", exact: true }).click();
    await localNav.getByRole("link", { name: "Fixture project", exact: true }).click();
    await expect(page).toHaveURL(base + `/artifacts?project=${project.id}`);

    await page.keyboard.press("g");
    await page.keyboard.press("h");
    await expect(page).toHaveURL(base + "/channels");
    await expect(list).toHaveCount(0);
    await rail.getByRole("button", { name: "Show section sidebar" }).click();
    await expect(list.getByRole("heading", { name: "Starred", exact: true })).toBeVisible();
    const evidenceDir = process.env.CHANNELS_FIRST_STAGE_THREE_EVIDENCE;
    if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/stage-3-rail-1440.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await rail.getByRole("link", { name: "Agents", exact: true }).click();
    await expect(localNav).toHaveCount(0);
    await rail.getByRole("button", { name: "Show section sidebar" }).click();
    await expect(localNav.getByRole("link", { name: "Org chart" })).toBeVisible();
    if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/stage-3-rail-phone.png` });
    await rail.getByRole("button", { name: "Hide section sidebar" }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step("Old board destinations and nested deep links in the opt-in shell", async () => {
    const matrix: RouteCheck[] = [
      ["/", base + "/channels"],
      [base, base + "/channels"],
      ["/dashboard?from=old#anchor", base + "/channels?from=old#anchor"],
      ["/overview?from=old#anchor", base + "/inbox/mine?from=old#anchor"],
      [base + "/dashboard-preview?from=old#anchor", base + "/inbox/mine?from=old#anchor"],
      ...([
        "/home", "/dashboard/live", "/timeline", "/companies", "/company/settings",
        "/company/settings/shortcuts", "/company/settings/instance/plugins", "/apps",
        "/apps/advanced", "/skills", "/skills/sources", "/org", "/agents/all",
        "/projects", "/workspaces", "/issues",
        `/issues/${task.identifier}`, "/search", `/chats/${agent.id}`, "/sessions",
        `/sessions/${task.identifier}`, "/routines", "/cases", "/status", "/ideas", "/goals", "/wiki",
        "/retros", "/artifacts", "/approvals", "/approvals/pending", "/activity", "/activity/commentary",
        "/activity/costs", "/activity/timeline", "/board-chat", "/decisions", "/standup",
        "/rooms", `/rooms/${room.id}`, "/channels", `/channels/c/${channel.id}`, "/channels/threads",
        "/inbox/mine", "/inbox/progress", "/inbox/blocked", "/inbox/closed", "/responsibilities",
      ] as const).map((path) => [base + path] as const),
      [base + "/tasks", base + "/issues?view=all"],
      [base + "/issues/active", base + "/issues?view=active"],
      [base + "/agents", base + "/agents/all"],
      [base + "/chats", base + `/chats/${agentRef}`],
      [base + `/agents/${agent.id}`, base + `/agents/${agentRef}/overview`],
      [base + `/projects/${project.id}/issues`, base + `/projects/${projectRef}/issues`],
      [base + "/status-cards?from=old#anchor", base + "/status?from=old#anchor"],
      [`/rooms/${room.id}?from=old#anchor`, base + `/rooms/${room.id}?from=old#anchor`, "Fixture room"],
      [`/chats/${agent.id}?from=old#anchor`, base + `/chats/${agent.id}?from=old#anchor`],
      [base + `/routines/${active.id}`, undefined, "Fixture active loop"],
    ];
    // /issues and /timeline have their own existing canonicalizers.
    for (const [input, target, text] of matrix) {
      const canonical = input === base + "/issues" ? base + "/issues?view=all"
        : input === base + "/timeline" ? base + "/activity/timeline"
        : target ?? input;
      await visit(page, input, canonical, text);
    }
    if (process.env.CHANNELS_FIRST_STAGE_THREE_EVIDENCE) {
      await test.info().attach("route matrix", {
        body: JSON.stringify(matrix, null, 2), contentType: "application/json",
      });
    }
  });

  await test.step("Palette reaches demoted and supported pages", async () => {
    for (const [label, target] of [
      ["Responsibilities", "/responsibilities"], ["Status", "/status"], ["Cases", "/cases"],
      ["Goals", "/goals"], ["Ideas", "/ideas"], ["Workspaces", "/workspaces"],
      ["Sessions", "/sessions"], ["Rooms", "/rooms"], ["Conference Room", "/board-chat"],
      ["Agent chats", `/chats/${agentRef}`], ["Standup", "/standup"], ["Approvals", "/approvals"],
    ]) {
      await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      const input = page.getByRole("combobox", { name: "Search tasks or type a command" });
      await input.fill(label);
      await page.getByRole("option").filter({ has: page.getByText(label, { exact: true }) }).first().click();
      await expect(page).toHaveURL(base + target);
    }
  });

  await visit(page, base + settings, base + settings);
  await page.evaluate(() => { document.documentElement.dataset.navigationGate = "same-document"; });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(rail).toHaveCount(0);
  await expect(chatRail).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-navigation-gate", "same-document");
  await visit(page, base + "/overview", base + "/overview");
  await visit(page, "/", base + "/home");
  await expect(page.getByTestId("home-composer")).toBeVisible();

  await test.step("The browser toggle stays reachable when the instance flags page is hidden", async () => {
    await context.route("**/api/health", async (route) => {
      const response = await route.fetch();
      const health = await response.json();
      await route.fulfill({ response, json: {
        ...health,
        hiddenSettings: [...(health.hiddenSettings ?? []), "instance.experimental"],
      } });
    });
    await visit(page, base + "/company/settings", base + "/company/settings");
    await page.getByRole("link", { name: "Experimental", exact: true }).click();
    await expect(page).toHaveURL(base + "/company/settings/experimental");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await visit(page, base + settings, base + "/company/settings");
  });
  expect(problems).toEqual([]);
});
