// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { MDXEditor } from "@mdxeditor/editor";
import { describe, expect, it, vi } from "vitest";
import { useRichSnippetPicker } from "./useRichSnippetPicker";

vi.mock("@/lib/router", () => ({
  Link: ({ to, ...props }: { to: string } & React.ComponentProps<"a">) => <a href={to} {...props} />,
}));
vi.mock("@/hooks/usePersonalSnippets", () => ({
  usePersonalSnippets: () => ({
    data: { snippets: [{ id: "open", name: "Open tasks", text: "First line\nSecond line" }] },
  }),
}));

const outsideCode = () => false;
function Harness({ onChange }: { onChange: (text: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const picker = useRichSnippetPicker(true, ref, outsideCode);
  return (
    <div ref={ref} onKeyDownCapture={picker.onKeyDown}>
      <MDXEditor markdown="Keep ;open here and ;open later" plugins={[picker.plugin]} onChange={onChange} />
      {picker.menu}
    </div>
  );
}

describe("rich snippet insertion", () => {
  it("replaces the token at the caret when the same token occurs later in the draft", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onChange = vi.fn();
    const rangeRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true, value: () => new DOMRect(),
    });
    try {
      await act(async () => root.render(<Harness onChange={onChange} />));
      const input = host.querySelector<HTMLElement>('[contenteditable="true"]')!;
      const text = document.createTreeWalker(input, NodeFilter.SHOW_TEXT).nextNode()!;
      await act(async () => {
        input.tabIndex = 0;
        input.focus();
        expect(document.activeElement).toBe(input);
        const selection = window.getSelection()!;
        selection.collapse(text, "Keep ;open".length);
        // jsdom cannot perform a contenteditable keystroke. The draft already
        // contains the token. Notify the wrapper after setting the DOM caret.
        host.firstElementChild!.dispatchEvent(new InputEvent("input", { bubbles: true }));
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      });
      expect(document.querySelector('[role="option"]')?.textContent ?? "").toContain("Open tasks");
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(input.textContent).toContain("Second line here and ;open later");
      expect(input.textContent).toContain("Keep First line");
      expect(onChange).toHaveBeenLastCalledWith(expect.stringMatching(/^Keep First line[\s\S]+Second line here and ;open later$/), false);
      expect(document.querySelector('[role="listbox"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      if (rangeRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeRect);
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });
});
