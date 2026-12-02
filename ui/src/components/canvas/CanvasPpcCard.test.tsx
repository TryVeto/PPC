// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { CanvasPpcCard } from "./CanvasPpcCard";

const { issue } = vi.hoisted(() => ({ issue: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: { getCore: issue } }));
vi.mock("@/lib/router", async () => {
  const { Link } = await import("react-router-dom");
  return { Link: ({ disableIssueQuicklook: _unused, ...props }: React.ComponentProps<typeof Link> & { disableIssueQuicklook?: boolean }) => <Link {...props} /> };
});

it("renders the live PPC task title, status, author and task link", async () => {
  issue.mockResolvedValue({ id: "task-id", identifier: "PPC-15", companyId: "company-1", title: "Review launch copy", status: "in_progress" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new QueryClient();
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter>
      <CanvasPpcCard companyId="company-1" userId="user-1" card={{ kind: "issue", id: "task-id" }} agentName="Dana" />
    </MemoryRouter></QueryClientProvider>));
    await vi.waitFor(() => expect(host.querySelector("a")?.getAttribute("href")).toBe("/issues/PPC-15"));
    expect(issue).toHaveBeenCalledWith("task-id");
    expect(host.textContent).toContain("Review launch copy");
    expect(host.textContent).toContain("in progress");
    expect(host.textContent).toContain("Dana");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});
