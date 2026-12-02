// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaneStrip } from "./PaneStrip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("PaneStrip shortcuts", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const onClose = vi.fn();
  const onSelect = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(
      <PaneStrip
        label="Sessions"
        mobile={false}
        activeId="first"
        panes={[
          { id: "first", label: "First", kind: "session", content: <textarea aria-label="Message" /> },
          { id: "second", label: "Second", kind: "session", content: null },
        ]}
        onSelect={onSelect}
        onClose={onClose}
      />,
    ));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function press(target: Element, key: string, options: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true, ...options });
    act(() => target.dispatchEvent(event));
    return event.defaultPrevented;
  }

  it("keeps pane traversal at the edge instead of falling through to global history", () => {
    const first = container.querySelector('[data-strip-pane="first"]')!;
    expect(press(first, "[")).toBe(true);
    expect(press(first, "]", { repeat: true })).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    expect(press(first, "]")).toBe(true);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("second");
  });

  it("allows normal input and shortcuts outside the strip", () => {
    expect(press(container.querySelector("textarea")!, "w")).toBe(false);
    expect(press(document.body, "]")).toBe(false);
    expect(press(container.querySelector('[data-strip-pane="first"]')!, "w", { ctrlKey: true })).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("closes the pane that contains the focused control", () => {
    const closeSecond = container.querySelector('[aria-label="Close Second"]')!;
    expect(press(closeSecond, "w")).toBe(true);
    expect(onClose).toHaveBeenCalledExactlyOnceWith("second");
  });
});
