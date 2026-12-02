// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToastActions, type ToastInput } from "../context/ToastContext";
import { ToastViewport } from "./ToastViewport";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0));
vi.stubGlobal("cancelAnimationFrame", clearTimeout);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function Notify({ toast }: { toast: ToastInput }) {
  const { pushToast } = useToastActions();
  useEffect(() => { pushToast(toast); }, [pushToast, toast]);
  return <ToastViewport />;
}

function renderToast(root: ReturnType<typeof createRoot>, toast: ToastInput) {
  act(() => root.render(<ToastProvider><Notify toast={toast} /></ToastProvider>));
  act(() => { vi.advanceTimersByTime(1); });
}

describe("notification avatars", () => {
  it.each(["user", "agent"] as const)("carries the %s identity through the provider to the viewport", (type) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      renderToast(root, { title: "Alex Example created a task", actor: { type, id: "actor-1", name: "Alex Example" } });
      expect(container.textContent).toContain("Alex Example created a task");
      if (type === "user") expect(container.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe("AE");
      else expect(container.querySelector('[data-slot="agent-avatar"] img')?.getAttribute("src")).toContain("/api/agent-avatars/");
    } finally { act(() => root.unmount()); }
  });
});
describe("toast session replay", () => {
  it("masks both the title and the body", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      renderToast(root, { title: "Default set to ops@globex.com", body: "Globex workspace connected" });
      expect(replayLeaks("ops@globex.com", container)).toEqual({ rendered: true, recorded: false });
      expect(replayLeaks("Globex workspace connected", container)).toEqual({ rendered: true, recorded: false });
    } finally { act(() => root.unmount()); }
  });
});

describe("toast viewport", () => {
  it("runs Undo once and dismisses the notification", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const undo = vi.fn();
    try {
      renderToast(root, { title: "Archived", action: { label: "Undo", onClick: undo } });
      const action = container.querySelector<HTMLButtonElement>("aside button");
      expect(action?.textContent).toBe("Undo");
      act(() => action?.click());
      expect(undo).toHaveBeenCalledTimes(1);
      expect(container.textContent).toBe("");
    } finally { act(() => root.unmount()); }
  });

  it("keeps notifications above mobile navigation", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      renderToast(root, { title: "Saved", body: "Ready" });
      const viewport = container.querySelector("aside");
      expect(viewport?.classList.contains("bottom-(--mobile-nav-overlay-bottom)")).toBe(true);
      expect(viewport?.getAttribute("aria-live")).toBe("polite");
    } finally { act(() => root.unmount()); }
  });

  it("caps long titles without splitting an emoji or shortening the body", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const prefix = "👩‍💻".repeat(119);
    const body = "body ".repeat(120);
    try {
      renderToast(root, { title: `${prefix}extra`, body });
      const title = container.querySelector("aside li p");
      expect(title?.textContent).toBe(`${prefix}…`);
      expect(title?.classList.contains("line-clamp-2")).toBe(true);
      expect(container.textContent).toContain(body);
    } finally { act(() => root.unmount()); }
  });

  it("restarts the lifetime when the caller replaces a toast by id", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      renderToast(root, { id: "save", title: "Saving", ttlMs: 1500 });
      act(() => { vi.advanceTimersByTime(1000); });

      renderToast(root, { id: "save", title: "Saved", dedupe: false, ttlMs: 1500 });
      act(() => { vi.advanceTimersByTime(30); });
      act(() => { vi.advanceTimersByTime(970); });
      expect(container.textContent).toBe("Saved");

      act(() => { vi.advanceTimersByTime(1000); });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(container.textContent).toBe("");
    } finally { act(() => root.unmount()); }
  });
});
