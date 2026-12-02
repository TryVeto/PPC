// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnippetTextarea } from "./SnippetTextarea";

vi.mock("@/lib/router", () => ({
  Link: ({ to, ...props }: { to: string } & React.ComponentProps<"a">) => <a href={to} {...props} />,
}));
const snippets = [
  { id: "open", name: "Open tasks", text: "First line\nSecond line" },
  { id: "agent", name: "Agent check", text: "Review agents that are cooking." },
];
vi.mock("@/hooks/usePersonalSnippets", () => ({
  usePersonalSnippets: () => ({ data: { snippets } }),
}));

let container: HTMLDivElement;
let root: Root;
let input: HTMLTextAreaElement;

function Harness() {
  const [value, setValue] = useState("");
  return <SnippetTextarea value={value} onChange={event => setValue(event.target.value)} onInsertSnippet={setValue} />;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Harness />));
  input = container.querySelector("textarea")!;
  input.focus();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function type(value: string, caret = value.length) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
}

function key(key: string) {
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
}

const list = () => document.querySelector('[role="listbox"]');
const names = () => Array.from(list()?.querySelectorAll('[role="option"] span:first-child') ?? [], el => el.textContent);

describe("snippet picker", () => {
  it.each([";", "hello ;", "hello\n;"])("opens at a message boundary for %j", value => {
    type(value);
    expect(names()).toEqual(["Open tasks", "Agent check"]);
    expect(input.getAttribute("aria-activedescendant")).toBe(list()?.querySelector('[aria-selected="true"]')?.id);
  });

  it.each(["a;b", "(;"])("ignores an embedded semicolon in %j", value => {
    type(value);
    expect(list()).toBeNull();
  });

  it("dismisses with Escape, retains the trigger, and stays closed when typing the same token", () => {
    type(";");
    key("Escape");
    expect(input.value).toBe(";");
    expect(list()).toBeNull();
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    type(";open");
    expect(list()).toBeNull();
  });

  it("dismisses on an outside click without changing the message", () => {
    type(";open");
    act(() => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(list()).toBeNull();
    expect(input.value).toBe(";open");
  });

  it.each([["open", "Open tasks"], ["opntsk", "Open tasks"], ["cooking", "Agent check"], ["zzzzz", null]])(
    "filters %j by name or prompt text",
    (query, match) => {
      type(`;${query}`);
      expect(names()).toEqual(match ? [match] : []);
    },
  );

  it.each(["Enter", "Tab"])("replaces only the trigger through the caret on %s", shortcut => {
    type("Hello ;open later", "Hello ;open".length);
    key(shortcut);
    expect(input.value).toBe("Hello First line\nSecond line later");
    expect(input.selectionStart).toBe("Hello First line\nSecond line".length);
    expect(list()).toBeNull();
  });

  it("moves the active option with arrows and inserts the selected text", () => {
    type(";");
    key("ArrowDown");
    expect(list()?.querySelector('[aria-selected="true"]')?.textContent).toContain("Agent check");
    key("ArrowUp");
    expect(list()?.querySelector('[aria-selected="true"]')?.textContent).toContain("Open tasks");
    key("ArrowDown");
    key("Enter");
    expect(input.value).toBe(snippets[1].text);
  });
});
