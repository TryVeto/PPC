// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { accessApi } from "../api/access";
import { activityApi } from "../api/activity";
import { heartbeatsApi, type LiveRunForIssue } from "../api/heartbeats";
import { CONNECTED_ACTIVE_RUN_REFETCH_MS } from "../lib/live-runs-cache";
import { IssueRunLedger } from "./IssueRunLedger";

const connection = vi.hoisted(() => ({ connected: true }));
vi.mock("../context/LiveUpdatesProvider", () => ({
  useHasCompanyLiveConnection: () => connection.connected,
}));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("./RunnerInspector", () => ({ RunnerInspector: () => null }));
vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children: import("react").ReactNode }) => children,
}));

it.each(["live list", "active lookup"] as const)(
  "backs off the ledger's %s while connected and polls promptly after disconnect",
  async (read) => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    const root = createRoot(container);
    const now = new Date().toISOString();
    const run: LiveRunForIssue = {
      id: "run", agentId: "agent", agentName: "Agent", adapterType: "claude_local",
      status: "running", invocationSource: "assignment", triggerDetail: null,
      startedAt: now, finishedAt: null, createdAt: now, issueId: "issue",
    };
    vi.spyOn(accessApi, "getCurrentBoardAccess").mockRejectedValue(new Error("No access fixture"));
    vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([]);
    const list = vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([run]);
    const active = vi.spyOn(heartbeatsApi, "activeRunForIssue").mockResolvedValue(
      read === "active lookup" ? run : null,
    );
    const selectedRead = read === "live list" ? list : active;
    const render = () => root.render(
      <QueryClientProvider client={client}>
        <IssueRunLedger issueId="issue" companyId="company" issueStatus="in_progress"
          childIssues={[]} agentMap={new Map()} hasLiveRuns={read === "live list"} />
      </QueryClientProvider>,
    );
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      connection.connected = true;
      await act(async () => { render(); });
      await advance(1);
      expect(selectedRead).toHaveBeenCalledTimes(1);
      await advance(3_000);
      expect(selectedRead).toHaveBeenCalledTimes(1);
      await advance(CONNECTED_ACTIVE_RUN_REFETCH_MS - 3_000);
      expect(selectedRead).toHaveBeenCalledTimes(2);
      connection.connected = false;
      await act(async () => { render(); });
      await advance(3_000);
      expect(selectedRead).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => { root.unmount(); });
      client.clear();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  },
);
