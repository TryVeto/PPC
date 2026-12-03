// @vitest-environment jsdom

import type { AttentionItem, ExternalInboxActionKind, ExternalInboxSource } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InboxExternalSection,
  externalItemMatchesSearch,
  externalSenderName,
  isExternalInboxItem,
} from "./InboxExternalItems";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function external(
  id: string,
  source: ExternalInboxSource,
  title: string,
  from: string,
  snippet: string,
  actions: ExternalInboxActionKind[],
  activityAt: string,
): AttentionItem {
  return {
    id,
    companyId: "company-1",
    sourceKind: "external_item",
    subject: { kind: "external", id, companyId: "company-1", title, identifier: null, status: "open", href: null },
    activityAt,
    closeModes: ["archive", "snooze"],
    detail: { kind: "external", source, account: "me@example.com", from, snippet, url: `https://example.com/${id}`, actions, images: [] },
  } as unknown as AttentionItem;
}

const ITEMS = [
  external("gmail-1", "gmail", "Wire instructions for 14 Elm", "Ana Ruiz <ana@example.com>", "Can you confirm the account by Friday?", ["reply", "archive"], "2026-12-01T10:00:00Z"),
  external("cal-1", "calendar", "Closing walkthrough", "Ben Ode", "Tue 2pm, Suite 400", ["accept", "decline"], "2026-12-01T12:00:00Z"),
  external("lin-1", "linear", "ORG-1378 Inbox shows outside items", "Cara Lin", "Assigned to you", ["comment"], "2026-12-01T11:00:00Z"),
];

let container: HTMLDivElement | null = null;
afterEach(() => {
  vi.unstubAllGlobals();
  container?.remove();
  container = null;
});

function render() {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <InboxExternalSection items={ITEMS} companyId="company-1" onArchive={() => {}} onSnooze={() => {}} />
      </QueryClientProvider>,
    );
  });
  return container;
}

describe("InboxExternalSection", () => {
  it("shows one dense row per outside item, newest first, with source, sender, title and snippet", () => {
    const view = render();
    const rows = Array.from(view.querySelectorAll("[data-external-item]"));
    expect(rows.map(row => row.getAttribute("data-external-source"))).toEqual(["calendar", "linear", "gmail"]);
    const gmail = rows[2]!.textContent ?? "";
    expect(gmail).toContain("Gmail");
    expect(gmail).toContain("Ana Ruiz");
    expect(gmail).not.toContain("ana@example.com");
    expect(gmail).toContain("Wire instructions for 14 Elm");
    expect(gmail).toContain("Can you confirm the account by Friday?");
    expect(view.textContent).toContain("From your accounts");
  });

  it("opens the shared external actions under a row when it is clicked", () => {
    const view = render();
    const gmailRow = view.querySelector('[data-external-source="gmail"]')!;
    const toggle = gmailRow.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const link = gmailRow.querySelector('a[href="https://example.com/gmail-1"]');
    expect(link?.textContent).toContain("Open in Gmail");
    const buttons = Array.from(gmailRow.querySelectorAll("button"), button => button.textContent?.trim());
    expect(buttons).toEqual(expect.arrayContaining(["Archive", "Reply"]));
  });

  it("sends a Gmail reply once with Command+Enter from the focused draft", async () => {
    const fetchMock = vi.fn<typeof fetch>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const view = render();
    const row = view.querySelector('[data-external-source="gmail"]')!;
    act(() => row.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const reply = Array.from(row.querySelectorAll("button")).find(button => button.textContent === "Reply")!;
    act(() => reply.click());

    const draft = row.querySelector("textarea")!;
    expect(document.activeElement).toBe(draft);
    const pressEnter = (options: KeyboardEventInit = {}) =>
      draft.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...options }));
    act(() => pressEnter({ metaKey: true }));
    expect(fetchMock).not.toHaveBeenCalled();

    const body = " Thanks for the update. ";
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(draft, body);
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => pressEnter());
    act(() => pressEnter({ metaKey: true, isComposing: true }));
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      pressEnter({ metaKey: true });
      pressEnter({ metaKey: true, repeat: true });
    });
    act(() => pressEnter({ metaKey: true }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/companies/company-1/external-inbox/items/gmail-1/actions",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "reply", body }) }),
    );
  });
});

describe("external item helpers", () => {
  it("keeps only external items and searches title, sender, snippet and source", () => {
    expect(ITEMS.every(isExternalInboxItem)).toBe(true);
    expect(isExternalInboxItem({ ...ITEMS[0]!, sourceKind: "approval" })).toBe(false);
    expect(externalItemMatchesSearch(ITEMS[0]!, "friday")).toBe(true);
    expect(externalItemMatchesSearch(ITEMS[1]!, "calendar")).toBe(true);
    expect(externalItemMatchesSearch(ITEMS[2]!, "wire")).toBe(false);
  });

  it("reads a display name out of a mail address", () => {
    expect(externalSenderName("\"Ana Ruiz\" <ana@example.com>")).toBe("Ana Ruiz");
    expect(externalSenderName("ana@example.com")).toBe("ana@example.com");
    expect(externalSenderName("  ")).toBeNull();
  });
});
