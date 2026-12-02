// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueComment, IssueQueuedCommentQueue } from "@paperclipai/shared";
import { ThemeProvider } from "../../context/ThemeContext";
import { TooltipProvider } from "../ui/tooltip";
import { TaskChatQueuedMessages } from "./TaskChatQueuedMessages";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const createdAt = new Date(Date.now() - 60_000).toISOString();

function queueWith(clientRequestId: string): IssueQueuedCommentQueue {
  return {
    issueId: "issue-1",
    queueId: "queue-1",
    state: "queued",
    targetRunId: "run-1",
    revision: "rev-1",
    protocol: "paperclip_runner_v1",
    steeringDisposition: "available",
    entries: [{
      comment: { id: "comment-1", body: "follow-up", clientRequestId, createdAt, updatedAt: createdAt } as unknown as IssueComment,
      position: 0,
      canEdit: true,
      canDiscard: true,
    }],
  };
}

describe("TaskChatQueuedMessages", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function renderQueue(held: ReadonlySet<string>) {
    const onSteer = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <ThemeProvider><TooltipProvider>
          <TaskChatQueuedMessages
            queue={queueWith("request-1")}
            onEdit={vi.fn()}
            onReorder={vi.fn()}
            onSteer={onSteer}
            onDiscard={vi.fn()}
            autoSteerDelayMs={0}
            heldClientRequestIds={held}
          />
        </TooltipProvider></ThemeProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    return onSteer;
  }

  it("offers Cancel while an Agent Chat message waits and removes the row after delivery", async () => {
    const queue = queueWith("request-1");
    const onDiscard = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn();
    const show = async (current: IssueQueuedCommentQueue) => {
      await act(async () => root.render(<ThemeProvider><TooltipProvider>
        <TaskChatQueuedMessages conversationMode queue={current} onEdit={vi.fn()}
          onReorder={vi.fn()} onSteer={onSteer} onDiscard={onDiscard} autoSteerDelayMs={0} />
      </TooltipProvider></ThemeProvider>));
    };
    await show(queue);
    expect(container.textContent).toContain("Queued, after the current reply");
    expect(container.textContent).not.toMatch(/Send|Steer/);
    await show({ ...queue, targetRunId: null, entries: [] });
    expect(container.textContent).not.toMatch(/follow-up|Cancel|Send/);
    await show(queue);
    const button = [...container.querySelectorAll("button")].find(button => button.textContent === "Cancel");
    await act(async () => { button?.click(); });
    expect(onDiscard).toHaveBeenCalledExactlyOnceWith("comment-1", "rev-1");
    expect(onSteer).not.toHaveBeenCalled();
  });

  it("steers a plain Enter send into the live run", async () => {
    const onSteer = await renderQueue(new Set());
    expect(onSteer).toHaveBeenCalledWith("comment-1", "rev-1");
  });

  it("keeps a Cmd+Enter send waiting in the queue", async () => {
    const onSteer = await renderQueue(new Set(["request-1"]));
    expect(onSteer).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="task-chat-queued-steer-comment-1"]')).not.toBeNull();
  });
});
