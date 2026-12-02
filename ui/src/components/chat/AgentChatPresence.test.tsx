import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { Link, MemoryRouter, type LinkProps } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { LiveRunForIssue } from "@/api/heartbeats";
import { queryKeys } from "@/lib/queryKeys";
import { AgentChatHeader } from "./AgentChatHeader";
import { AgentChatStatusDot } from "./AgentChatStatusDot";

vi.mock("@/lib/router", () => ({
  Link: ({ issuePrefetch: _issuePrefetch, ...props }: LinkProps & { issuePrefetch?: unknown }) => <Link {...props} />,
}));

const agent = { id: "agent-1", name: "Chief of Staff", companyId: "company-1", urlKey: "chief-of-staff" };

describe("agent chat presence", () => {
  it.each([
    ["running", "Idle", "idle"],
    ["idle", "Idle", "idle"],
    ["error", "Error", "error"],
    ["paused", "Paused", "paused"],
  ] as const)("renders an inactive %s agent as %s", (status, label, color) => {
    const markup = renderToStaticMarkup(<AgentChatStatusDot status={status} working={false} />);
    expect(markup).toContain(`aria-label="${label}"`);
    expect(markup).toContain(`bg-(--status-agent-${color})`);
  });

  it("shows a visible, steady running indicator when the agent has live work", () => {
    const markup = renderToStaticMarkup(<AgentChatStatusDot status="idle" working />);
    expect(markup).toContain(">Running</span>");
    expect(markup).toContain("text-(--status-agent-running)");
    expect(markup).not.toContain("animate-");
  });

  function renderHeader(
    chatIssueId: string | null,
    ...runs: Array<Pick<LiveRunForIssue, "agentId" | "status" | "issueId" | "startedAt">>
  ) {
    const client = new QueryClient();
    client.setQueryData(queryKeys.liveRuns(agent.companyId), runs);
    client.setQueryData(queryKeys.issues.detail("task-1"), {
      companyId: agent.companyId, identifier: "VET-305", title: "Review the rollout",
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter><AgentChatHeader agent={agent} chatIssueId={chatIssueId} /></MemoryRouter>
      </QueryClientProvider>,
    );
  }

  const liveRun = { agentId: agent.id, status: "running", startedAt: "2026-12-01T12:00:00Z" };

  it("keeps the agent's name and links to the live task, even during a chat turn", () => {
    const markup = renderHeader("chat-1", { ...liveRun, issueId: "chat-1" }, { ...liveRun, issueId: "task-1" });
    expect(markup).toContain("Chief of Staff");
    expect(markup).toContain('href="/issues/VET-305"');
    expect(markup).toContain("Working on VET-305 · Review the rollout");
  });

  it.each([null, "chat-1"])("says Working when the active run has no visible task (%s)", issueId => {
    const markup = renderHeader("chat-1", { ...liveRun, issueId });
    expect(markup).toContain(">Working</div>");
    expect(markup).not.toContain('href="/issues/');
  });

  it("says Idle for an agent with only queued work, even when a teammate is running", () => {
    const markup = renderHeader(
      "chat-1",
      { ...liveRun, agentId: "teammate", issueId: "task-1" },
      { ...liveRun, status: "queued", startedAt: null, issueId: "task-1" },
    );
    expect(markup).toContain(">Idle</div>");
  });

  it("links to the agent's configuration before the first chat message", () => {
    expect(renderHeader(null)).toMatch(/href="\/agents\/chief-of-staff\/configuration"[^>]*>Edit agent<\/a>/);
  });
});
