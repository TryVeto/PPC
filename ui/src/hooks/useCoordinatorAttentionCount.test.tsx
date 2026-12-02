// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attentionApi } from "@/api/attention";
import { coordinatorAttentionQueryKey } from "@/lib/coordinator-attention";
import { useCoordinatorAttentionCount } from "./useCoordinatorAttentionCount";

const location = vi.hoisted(() => ({ pathname: "/", search: "" }));
vi.mock("@/lib/router", () => ({ useLocation: () => location }));
vi.mock("./useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "user-1" }) }));
vi.mock("@/api/attention", () => ({ attentionApi: { list: vi.fn(), summary: vi.fn(), taskIndex: vi.fn() } }));

let root: Root | undefined;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.mocked(attentionApi.list).mockResolvedValue({ items: [], deskBadgeCount: 2, generatedAt: "2026-12-01T00:00:00.000Z" } as never);
  vi.mocked(attentionApi.summary).mockResolvedValue({ deskBadgeCount: 5, generatedAt: "2026-12-01T00:01:00.000Z" } as never);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
  root = undefined;
  vi.clearAllMocks();
});

/** A page that reads the full "For you" feed, as Inbox's thread list does. */
function FeedPage() {
  useQuery({
    queryKey: coordinatorAttentionQueryKey("company-1", "user-1", "mine"),
    queryFn: () => attentionApi.list("company-1", { all: true, view: "mine" }),
  });
  return null;
}

function NavCount() {
  return <span>{useCoordinatorAttentionCount("company-1")}</span>;
}

function render(feed: boolean, nav = true) {
  act(() => root?.render(
    <QueryClientProvider client={client}>{feed ? <FeedPage /> : null}{nav ? <NavCount /> : null}</QueryClientProvider>,
  ));
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

describe("useCoordinatorAttentionCount", () => {
  it.each(["/ABC/inbox/recent", "/ABC/inbox/all", "/ABC/projects/project-1/overview"])(
    "keeps the count-only read on %s, which does not read the feed",
    async (pathname) => {
      location.pathname = pathname;
      render(false);
      await settle();
      expect(attentionApi.summary).toHaveBeenCalledTimes(1);
      expect(attentionApi.list).not.toHaveBeenCalled();
      expect(container.textContent).toBe("5");
    },
  );

  it("reuses a feed the page reads, and resumes the count-only read when it stops", async () => {
    location.pathname = "/ABC/inbox/mine";
    render(true, false);
    await settle();
    render(true);
    await settle();
    expect(attentionApi.summary).not.toHaveBeenCalled();
    expect(container.textContent).toBe("2");

    render(false);
    await settle();
    expect(attentionApi.summary).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("5");
  });

  it("skips the count-only read on Decisions, which always reads the feed", async () => {
    location.pathname = "/ABC/decisions";
    render(false);
    await settle();
    expect(attentionApi.summary).not.toHaveBeenCalled();
  });
});
