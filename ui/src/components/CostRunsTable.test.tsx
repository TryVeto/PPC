// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { CostRunsTable } from "./CostRunsTable";

const { events } = vi.hoisted(() => ({ events: vi.fn() }));
vi.mock("../api/costs", () => ({ costsApi: { events } }));

it("refreshes each loaded page within the current rolling date range", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const companyId = "company";
  const from = "2026-12-01T00:00:00.000Z";
  const firstTo = "2026-12-01T12:00:00.000Z";
  const refreshedTo = "2026-12-01T12:01:00.000Z";
  events.mockImplementation(async (_companyId, _from, _to, { offset }) => ({
    rows: [],
    nextOffset: offset === 0 ? 100 : null,
  }));

  const render = (to: string) => act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <CostRunsTable companyId={companyId} from={from} to={to} />
      </QueryClientProvider>,
    );
  });

  try {
    await render(firstTo);
    const loadMore = await vi.waitFor(() => {
      const button = [...container.querySelectorAll("button")].find(({ textContent }) => textContent === "Load more");
      expect(button?.disabled).toBe(false);
      return button!;
    });
    await act(async () => loadMore.click());
    await vi.waitFor(() => expect(container.contains(loadMore)).toBe(false));
    expect(events.mock.calls).toEqual([
      [companyId, from, firstTo, { offset: 0 }],
      [companyId, from, firstTo, { offset: 100 }],
    ]);

    await render(refreshedTo);
    await act(async () => client.invalidateQueries({ queryKey: queryKeys.costs(companyId) }));
    expect(events.mock.calls.slice(2)).toEqual([
      [companyId, from, refreshedTo, { offset: 0 }],
      [companyId, from, refreshedTo, { offset: 100 }],
    ]);
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});
