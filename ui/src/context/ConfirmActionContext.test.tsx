// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { ConfirmActionProvider, useConfirmAction } from "./ConfirmActionContext";

it("requires an explicit choice and cancels pending confirmation on account change", async () => {
  const client = new QueryClient();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const action = vi.fn();
  const setAccount = (id: string) => client.setQueryData(queryKeys.auth.session, { user: { id } });
  setAccount("account-one");

  function Trigger() {
    const confirm = useConfirmAction();
    return <button onClick={async () => {
      if (await confirm({ title: "Remove file?", action: "Remove", destructive: true })) action();
    }}>Start</button>;
  }

  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter><ConfirmActionProvider><Trigger /></ConfirmActionProvider></MemoryRouter>
      </QueryClientProvider>,
    ));
    const trigger = container.querySelector("button")!;
    await act(async () => { trigger.focus(); trigger.click(); });
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Remove file?");
    expect(action).not.toHaveBeenCalled();
    const cancel = dialog.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]')!;
    expect(document.activeElement).toBe(cancel);
    await act(async () => cancel.click());
    expect(action).not.toHaveBeenCalled();

    await act(async () => trigger.click());
    await act(async () => { setAccount("account-two"); });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(action).not.toHaveBeenCalled();

    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]')!.click());
    expect(action).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  }
});
