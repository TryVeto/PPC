import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { LiveEvent } from "@paperclipai/shared";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { startIssueAutoLabeler } from "../services/issue-auto-labels.js";

type Result = Awaited<ReturnType<NonNullable<Parameters<typeof startIssueAutoLabeler>[1]["service"]>["labelIssue"]>>;

describe("issue auto-labeler lifecycle", () => {
  let coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
  let canRun = true;
  let listener: ((event: LiveEvent) => void) | null = null;
  let labeler: ReturnType<typeof startIssueAutoLabeler> | null = null;
  const errors: unknown[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    canRun = true; listener = null; errors.length = 0;
    const owner = installDatabaseWorkSignals({ execute: vi.fn(async () => []), transaction: vi.fn(async () => undefined) });
    coordinator = createDeliveryWorkCoordinator({ owner, canRun: () => true, canReconcile: () => true, onError: error => errors.push(error) });
  });
  afterEach(async () => {
    await labeler?.stop(); labeler = null;
    await coordinator.stop();
    vi.useRealTimers();
  });

  function start(labelIssue: (companyId: string, issueId: string) => Promise<Result>, recent: Array<{ id: string; companyId: string }> = []) {
    const service = {
      labelIssue: vi.fn(labelIssue),
      recentUnlabeledIssues: vi.fn(async () => recent),
    };
    labeler = startIssueAutoLabeler({} as Db, {
      coordinator,
      canRun: () => canRun,
      concurrency: 1,
      service: service as never,
      subscribe: fn => { listener = fn; return () => { listener = null; }; },
    });
    return service;
  }
  const created = (companyId: string, issueId: string) => listener!({
    id: 1, companyId, type: "activity.logged", createdAt: new Date().toISOString(),
    payload: { action: "issue.created", entityId: issueId },
  } as unknown as LiveEvent);

  it("waits for new tasks on a registered deadline and goes quiet afterwards", async () => {
    const service = start(async () => ({ status: "labeled", labelIds: ["bug"] }));
    await labeler!.ready;
    expect(service.recentUnlabeledIssues).toHaveBeenCalledOnce();
    expect(coordinator.nextWakeAt()).toBeNull();
    expect(labeler!.idleWork()).toBe("none");

    created("company", "task-1");
    await vi.advanceTimersByTimeAsync(0);
    // The settle delay is a deadline on the shared scheduler, and idle admission sees the task.
    expect(coordinator.nextWakeAt()).toBe(Date.now() + 5_000);
    expect(labeler!.idleWork()).toBe("present");
    expect(service.labelIssue).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(service.labelIssue).toHaveBeenCalledExactlyOnceWith("company", "task-1", expect.anything());
    expect(coordinator.nextWakeAt()).toBeNull();
    expect(labeler!.idleWork()).toBe("none");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(service.labelIssue).toHaveBeenCalledOnce();
    expect(service.recentUnlabeledIssues).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
  });

  it("keeps a company's tasks through a temporary outage and retries them at the deadline", async () => {
    let outage = true;
    const service = start(async () => outage
      ? { status: "unavailable", labelIds: [], reason: "connection_unavailable" }
      : { status: "labeled", labelIds: ["bug"] });
    await labeler!.ready;
    created("company", "task-1");
    created("company", "task-2");
    await vi.advanceTimersByTimeAsync(5_000);
    // One unavailable answer pauses the company; the second task isn't sent or dropped.
    expect(service.labelIssue).toHaveBeenCalledOnce();
    expect(labeler!.size()).toBe(2);
    expect(coordinator.nextWakeAt()).toBe(Date.now() + 5 * 60_000);

    outage = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(service.labelIssue.mock.calls.map(call => call[1])).toEqual(["task-1", "task-1", "task-2"]);
    expect(labeler!.size()).toBe(0);
    expect(coordinator.nextWakeAt()).toBeNull();
    expect(labeler!.idleWork()).toBe("none");
  });

  it("lets a backfill request retry right away during an outage", async () => {
    let outage = true;
    const service = start(async () => outage
      ? { status: "unavailable", labelIds: [], reason: "budget_blocked" }
      : { status: "none", labelIds: [] });
    await labeler!.ready;
    created("company", "task-1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(service.labelIssue).toHaveBeenCalledOnce();

    outage = false;
    expect(labeler!.enqueue("company", "task-1", { retryNow: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.labelIssue).toHaveBeenCalledTimes(2);
    expect(labeler!.size()).toBe(0);
    expect(coordinator.nextWakeAt()).toBeNull();
  });

  it("leaves tasks to backfill when a setting keeps Jev off, without retrying", async () => {
    const service = start(async () => ({ status: "unavailable", labelIds: [], reason: "not_configured" }));
    await labeler!.ready;
    created("company", "task-1");
    created("company", "task-2");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(service.labelIssue).toHaveBeenCalledOnce();
    expect(labeler!.size()).toBe(0);
    expect(coordinator.nextWakeAt()).toBeNull();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(service.labelIssue).toHaveBeenCalledOnce();
  });

  it("holds new tasks through an idle drain and labels them after it ends", async () => {
    const service = start(async () => ({ status: "labeled", labelIds: ["bug"] }), [{ id: "old", companyId: "company" }]);
    await labeler!.ready;
    expect(service.labelIssue).toHaveBeenCalledExactlyOnceWith("company", "old", expect.anything());

    canRun = false;
    created("company", "task-1");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(service.labelIssue).toHaveBeenCalledOnce();
    expect(labeler!.idleWork()).toBe("present");

    canRun = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.labelIssue).toHaveBeenLastCalledWith("company", "task-1", expect.anything());
    expect(labeler!.idleWork()).toBe("none");
    expect(coordinator.nextWakeAt()).toBeNull();
  });

  it("stops listening and drops its deadlines on shutdown", async () => {
    const service = start(async () => ({ status: "labeled", labelIds: [] }));
    await labeler!.ready;
    created("company", "task-1");
    await vi.advanceTimersByTimeAsync(0);
    await labeler!.stop();
    expect(listener).toBeNull();
    expect(coordinator.nextWakeAt()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.labelIssue).not.toHaveBeenCalled();
    labeler = null;
  });
});
