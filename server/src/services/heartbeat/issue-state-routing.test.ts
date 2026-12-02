import { describe, expect, it } from "vitest";
import { findWorkpad, routeIssueState } from "./issue-state-routing.js";

function comment(id: string, body: string, authorAgentId: string | null = "assignee", timestamp = 1) {
  return { id, body, authorAgentId, updatedAt: new Date(timestamp) };
}

const complete = findWorkpad([comment("workpad", "In Progress\n- [x] done")], "assignee");
const merged = { name: "org/repo#1", state: "merged" };
const clean = { name: "org/repo#2", state: "open", mergeable: true, checksPassing: true };

describe("workpad selection", () => {
  it("prefers the latest qualifying assignee comment and parses nested task items", () => {
    expect(findWorkpad([
      comment("old", "Status: planned"),
      comment("new", "  # In Progress\n- [ ] plan\n  * [x] write\n    1. [X] test", "assignee", 2),
      comment("plain", "A follow-up", "assignee", 3),
      comment("other", "Done: other", "other", 4),
      comment("human", "Status: human", null, 5),
    ], "assignee")).toEqual({ id: "new", firstLine: "In Progress", checks: [false, true, true] });
  });

  it("falls back to another agent's status-only workpad", () => {
    expect(findWorkpad([comment("other", "**Blocked:** input needed", "other")], "assignee"))
      .toMatchObject({ id: "other", checks: [] });
    expect(findWorkpad([comment("human", "- [x] checked", null)], "assignee")).toBeNull();
  });
});

describe("routine issue-state routing", () => {
  const decide = (status: string, rest: Partial<Parameters<typeof routeIssueState>[0]> = {}) =>
    routeIssueState({ status, workpad: complete, wakeSource: "other", ...rest });

  it.each(["todo", "backlog", "blocked", "monitoring"])("starts a %s issue", status => {
    expect(decide(status)).toEqual({ action: "start" });
  });

  it("starts in-progress work with a workpad and commits reminder when available", () => {
    expect(decide("in_progress")).toMatchObject({ action: "start", contextNote: expect.stringMatching(/workpad comment workpad.*commits/) });
    expect(decide("in_progress", { workpad: null })).toEqual({ action: "start" });
  });

  it.each(["done", "cancelled"])("skips %s even for a human message", status => {
    expect(decide(status, { wakeSource: "human_message" }).action).toBe("skip");
  });

  it("starts only human messages in review and provides the review constraint", () => {
    expect(decide("in_review").action).toBe("skip");
    expect(decide("in_review", { wakeSource: "human_message" })).toMatchObject({
      action: "start", contextNote: expect.stringMatching(/Keep this issue In Review.*unless the human/),
    });
  });

  it("classifies a decorated Blocked workpad and ignores even a merged PR", () => {
    const workpad = findWorkpad([comment("blocked", "  # **bLoCkEd**: need a decision\n- [x] implementation")], "assignee");
    expect(decide("in_review", { workpad, pullRequests: [merged] })).toMatchObject({
      action: "skip", waitingOnSebastian: true, reason: expect.stringContaining("waiting on Sebastian"),
    });
    expect(decide("in_review", { workpad, wakeSource: "human_message" })).toMatchObject({ action: "start", waitingOnSebastian: true });
    expect(decide("in_progress", { workpad, pullRequests: [merged] }).action).toBe("start");
  });

  it("detects Linear rework and human review returns until a run finishes", () => {
    const at = new Date("2026-12-01T10:00:00Z");
    const lastReviewAt = new Date("2026-12-01T09:00:00Z");
    const latestStatusChange = { from: "in_review", to: "todo", actorType: "user", at };
    expect(decide("in_progress", { linearStateName: "Needs REWORK" })).toMatchObject({ action: "start", rework: true });
    expect(decide("todo", { latestStatusChange, lastReviewAt })).toMatchObject({
      action: "start", rework: true, contextNote: expect.stringMatching(/2026-12-01T09:00:00.*same branch and workspace/),
    });
    expect(decide("in_progress", { latestStatusChange })).toMatchObject({ action: "start", rework: true });
    expect(decide("todo", { latestStatusChange, lastRunFinishedAt: new Date(at.getTime() + 1) })).toEqual({ action: "start" });
    expect(decide("todo", { latestStatusChange: { ...latestStatusChange, actorType: "agent" } })).toEqual({ action: "start" });
  });

  it("short-circuits merged and open-clean work, including rework", () => {
    expect(decide("todo", { pullRequests: [clean, merged] })).toMatchObject({ action: "short_circuit", nextStatus: "done", pullRequest: merged.name });
    expect(decide("in_progress", { linearStateName: "Rework", pullRequests: [clean] })).toMatchObject({
      action: "short_circuit", nextStatus: "in_review", pullRequest: clean.name,
    });
  });

  it.each([
    { pullRequests: [{ ...clean, mergeable: undefined }] },
    { pullRequests: [{ ...clean, checksPassing: undefined }] },
    { pullRequests: [{ ...clean, checksPassing: false }] },
    { pullRequests: [{ ...clean, state: "draft" }] },
    { pullRequests: [] },
    { pullRequests: [merged], workpad: { id: "w", firstLine: "Status: open", checks: [] } },
    { pullRequests: [merged], workpad: { id: "w", firstLine: "Status: open", checks: [true, false] } },
  ])("starts when completion proof is missing (%j)", rest => {
    expect(decide("in_progress", rest).action).toBe("start");
  });
});
