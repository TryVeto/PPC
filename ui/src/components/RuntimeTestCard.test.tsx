// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeTestCard } from "./RuntimeTestCard";

describe("RuntimeTestCard", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const onTest = vi.fn();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    onTest.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(props: Partial<ComponentProps<typeof RuntimeTestCard>> = {}) {
    act(() => root.render(<RuntimeTestCard state="idle" result={null} onTest={onTest} {...props} />));
  }

  it("starts the same check from the play icon and the text button", () => {
    render();

    const play = container.querySelector<HTMLButtonElement>('button[aria-label="Run test"]');
    expect(play).not.toBeNull();
    play?.click();
    expect(onTest).toHaveBeenCalledTimes(1);

    const textButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Run test");
    textButton?.click();
    expect(onTest).toHaveBeenCalledTimes(2);
  });

  it.each([
    { state: "running" },
    { disabled: true },
  ] as const)("disables both controls when the test is unavailable (%j)", (props) => {
    render(props);

    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      button.click();
    }
    expect(onTest).not.toHaveBeenCalled();
  });
});
