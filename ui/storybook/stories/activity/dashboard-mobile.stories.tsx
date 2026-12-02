import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AttentionFeed, AttentionItem } from "@paperclipai/shared";
import { expect, waitFor, within } from "storybook/test";
import { prepareFixtureApi } from "../../support/capability-gaps/api";
import { storybookAuthSession, storybookEmptyCostSummary } from "../../fixtures/paperclipData";
import { Layout } from "@/components/Layout";
import { Layout as ClassicLayout } from "@/components/Layout.production";
import { Route, Routes } from "@/lib/router";
import CombinedDashboard from "@/pages/CombinedDashboard";
import { Home } from "@/pages/Home";
import { PluginLauncherProvider } from "@/plugins/launchers";

const companyId = "company-storybook";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function attentionItem(
  id: string,
  sourceKind: AttentionItem["sourceKind"],
  identifier: string,
  title: string,
  whyNow: string,
  minutes: number,
): AttentionItem {
  const issue = { kind: "issue", id: `issue-${id}`, companyId, title, identifier, status: "in_review", href: `/PAP/issues/${identifier}` };
  return {
    id, companyId, sourceKind, whyNow, severity: "high", rank: 0,
    subject: sourceKind === "approval"
      ? { ...issue, kind: "approval", id: `approval-${id}`, title, identifier: null, href: `/PAP/approvals/approval-${id}` }
      : sourceKind === "decision"
        ? { ...issue, kind: "decision", id: `decision-${id}`, href: `/PAP/decisions?decisionId=decision-${id}` }
        : issue,
    relatedIssue: issue, dismissal: null, obligationKey: null, obligationLeadId: null, detail: null,
    audience: { kind: "user", userId: storybookAuthSession.user!.id, reason: "addressee" },
    decisionVerbs: [], inlineResolvable: false, activityAt: minutesAgo(minutes), createdAt: minutesAgo(minutes), updatedAt: minutesAgo(minutes),
  } as unknown as AttentionItem;
}

const NEEDS_YOU: AttentionItem[] = [
  attentionItem("a1", "approval", "PAP-214", "Hire a QA agent for the release train", "Approval requested by CEO.", 12),
  attentionItem("a2", "failed_run", "PAP-198", "Agent skills installation UX", "Typecheck failed after applying the requested dashboard change.", 40),
  attentionItem("a3", "issue_thread_interaction", "PAP-205", "Pick the onboarding copy", "CodexCoder asked which of two drafts to ship.", 95),
  attentionItem("a4", "decision", "PAP-231", "Choose a release date", "Pick one of two dates.", 1440),
];

function attentionFeed(): AttentionFeed {
  return {
    companyId, generatedAt: new Date().toISOString(), totalCount: NEEDS_YOU.length, deskBadgeCount: NEEDS_YOU.length,
    viewCounts: { mine: NEEDS_YOU.length, unassigned: 0, company: 0, archived: 0, all: NEEDS_YOU.length },
    nextCursor: null, countsBySourceKind: {},
    items: [
      ...NEEDS_YOU,
      {
        ...attentionItem("evidence", "issue_thread_interaction", "PAP-214", "Duplicate approval evidence", "Already represented by the approval.", 16),
        obligationLeadId: "a1",
      },
    ],
  } as AttentionFeed;
}

function RoutedDashboardPage({ classic = false }: { classic?: boolean }) {
  return (
    <PluginLauncherProvider>
      <Routes>
        <Route path="/:companyPrefix" element={classic ? <ClassicLayout /> : <Layout />}>
          <Route path="overview" element={<CombinedDashboard />} />
          <Route path="home" element={<Home />} />
        </Route>
      </Routes>
    </PluginLauncherProvider>
  );
}

const meta = {
  id: "activity-dashboard-mobile",
  title: "Oversight and operation/Dashboards and audit trails/Dashboard (Mobile)",
  component: RoutedDashboardPage,
  beforeEach: () => prepareFixtureApi([
    { path: `/api/companies/${companyId}/attention`, read: ({ url }) =>
      url.searchParams.get("view") === "mine" ? attentionFeed() : { ...attentionFeed(), items: [] } },
    { path: `/api/companies/${companyId}/costs/summary`, read: () => storybookEmptyCostSummary },
    { path: `/api/companies/${companyId}/costs/by-agent`, read: () => [] },
    { path: `/api/companies/${companyId}/costs/by-project`, read: () => [] },
  ]).cleanup,
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/overview"],
    docs: {
      description: {
        component:
          "The production Overview inside the app shell at mobile (390×844) and desktop viewports, including Now, Needs you, and Finished.",
      },
    },
    paperclip: {
      capabilities: ["activity/overview"],
      status: "current",
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Mounts Layout with the shipped Overview route over Storybook API fixtures, with a seeded For you attention feed. Checks that the dashboard panels render and zero horizontal overflow on mobile; live WebSocket updates and server aggregation are not verified.",
    },
  },
} satisfies Meta<typeof RoutedDashboardPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const HomeAttention: Story = {
  parameters: { initialEntries: ["/PAP/home#needs-you"] },
  play: expectCompactNeedsYou,
};

export const ClassicHomeAttention: Story = {
  args: { classic: true },
  parameters: { initialEntries: ["/PAP/home#needs-you"] },
  play: expectCompactNeedsYou,
};

async function expectCompactNeedsYou() {
  const list = document.querySelector<HTMLElement>("#needs-you");
  if (!list) throw new Error("Needs you list is missing");
  await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(NEEDS_YOU.length));
  const rows = within(list).getAllByRole("listitem");
  for (const [index, row] of rows.entries()) {
    const link = within(row).getByRole("link");
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", NEEDS_YOU[index].subject.href ?? "");
    await expect(row.querySelector("time")).toBeVisible();
    await expect(row.querySelector('[data-slot="badge"], [data-slot="avatar"]')).toBeNull();
  }
}

export const DashboardMobile: Story = {
  globals: { viewport: { value: "mobile", isRotated: false } },
  parameters: {
    layout: "fullscreen",
    waitForViewport: true,
    initialEntries: ["/PAP/overview"],
  },
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByRole("heading", { name: "Now" })).toBeVisible();
    await expect(await page.findByRole("heading", { name: "Needs you" })).toBeVisible();
    await expectCompactNeedsYou();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth));
  },
};

export const DashboardDesktop: Story = {
  parameters: {
    layout: "fullscreen",
    initialEntries: ["/PAP/overview"],
  },
  play: async () => {
    const page = within(document.body);
    await expect(await page.findByRole("heading", { name: "Now" })).toBeVisible();
    await expect(await page.findByRole("heading", { name: "Needs you" })).toBeVisible();
    await expectCompactNeedsYou();
    await expect(await page.findByRole("heading", { name: "Finished" })).toBeVisible();
  },
};
