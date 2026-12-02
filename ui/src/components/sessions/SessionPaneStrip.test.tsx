// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { useSessions } from "@/hooks/useSessions";
import { SessionPaneStrip } from "./SessionPaneStrip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const notifyMounted = vi.hoisted(() => new Map<string, () => void>());

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));
vi.mock("@/lib/router", async () => vi.importActual("react-router-dom"));
vi.mock("./SessionsBrowser", () => ({
  SessionsSidebarContent: () => null,
}));
vi.mock("./SessionPanes", () => ({
  SessionPaneLoading: () => <span>Loading session</span>,
  SessionTaskDetail: ({ issueRef, onMounted }: { issueRef: string; onMounted: (id: string) => void }) => {
    notifyMounted.set(issueRef, () => onMounted(issueRef));
    return <span data-task-controller={issueRef} />;
  },
}));

it("restores the full strip immediately and mounts the selected controller before background tasks", () => {
  const state = {
    companyId: "company",
    sessions: [],
    visible: [],
    url: { view: "list" },
  } as unknown as ReturnType<typeof useSessions>;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.set(++nextId, frame);
    return nextId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });

  const open = () => [...container.querySelectorAll<HTMLElement>("[data-strip-pane]")].map((pane) => pane.dataset.stripPane);
  const controllers = () => [...container.querySelectorAll<HTMLElement>("[data-task-controller]")].map((pane) => pane.dataset.taskController);
  const paint = () => {
    const pending = [...frames.values()];
    frames.clear();
    act(() => pending.forEach((frame) => frame(performance.now())));
  };

  try {
    act(() => root.render(
      <MemoryRouter initialEntries={["/PAP/sessions/PAP-4?pane=PAP-1&pane=PAP-2&pane=PAP-3&pane=PAP-4"]}>
        <SessionPaneStrip routeRef="PAP-4" state={state} />
      </MemoryRouter>,
    ));
    expect(open()).toEqual(["PAP-1", "PAP-2", "PAP-3", "PAP-4"]);
    expect(controllers()).toEqual(["PAP-4"]);
    expect(container.querySelector('[data-active="true"]')).toBe(document.activeElement);
    paint();
    expect(controllers()).toEqual(["PAP-4"]);

    act(() => notifyMounted.get("PAP-4")!());
    paint();
    expect(controllers()).toEqual(["PAP-1", "PAP-4"]);
    paint();
    expect(controllers()).toEqual(["PAP-1", "PAP-2", "PAP-4"]);
    paint();
    expect(controllers()).toEqual(open());
  } finally {
    act(() => root.unmount());
    container.remove();
    notifyMounted.clear();
    vi.unstubAllGlobals();
  }
});
