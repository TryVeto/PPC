import { describe, expect, it } from "vitest";
import type { Approval } from "@paperclipai/shared";
import type { DecisionListItem } from "@/api/decisions";
import type { InboxThread } from "@/components/inbox-symphony/inbox-threads";
import { groupInboxRequests } from "./inbox-request-groups";
import type { ApprovalQueueEntry } from "./approval-queue";

const createdAt = new Date("2026-12-01T10:00:00Z");
function board(id: string, overrides: Partial<Approval> = {}): ApprovalQueueEntry {
  const item = {
    id, companyId: "studio", status: "pending", type: "request_board_approval",
    payload: { title: "Publish the release", target: { project: "Launch", version: 2 } },
    createdAt, ...overrides,
  } as Approval;
  return { kind: "board", key: id, item, createdAt };
}

function decision(id: string, overrides: Partial<DecisionListItem> = {}): DecisionListItem {
  return {
    id, companyId: "studio", originIssueId: "release-task", title: "Ship this week?", body: "Choose a day.",
    status: "open", options: [{ id: "now", label: "Ship today", effects: [] }],
    continuationPolicy: "none", ...overrides,
  } as DecisionListItem;
}

const thread = (id: string) => ({ id, item: { subject: { id } } }) as InboxThread;

describe("channels-first Inbox request groups", () => {
  it("groups identical actions across requesters and keeps mixed pending records separate", () => {
    const approvals = [
      board("original", { requestedByAgentId: "mira" }),
      board("other-action", { payload: { title: "Publish the release", target: { project: "Launch", version: 3 } } }),
      board("duplicate", { requestedByAgentId: "tess", payload: { target: { version: 2, project: "Launch" }, title: "Publish the release" } }),
      board("other-type", { type: "approve_ceo_strategy" }),
      board("other-company", { companyId: "other-studio" }),
      board("masked-1", { payload: { title: "Apply configuration", env: "***REDACTED***" } }),
      board("masked-2", { payload: { title: "Apply configuration", env: "***REDACTED***" } }),
      board("missing-1", { payload: {} }),
      board("missing-2", { payload: {} }),
    ];
    const decisions = [
      decision("decide-1", { originAgentId: "mira" }),
      decision("decide-2", { originAgentId: "tess" }),
      decision("different-choice", { options: [{ id: "hold", label: "Hold the release", effects: [] }] }),
      decision("different-task", { originIssueId: "another-task" }),
      decision("wake-mira", { continuationPolicy: "wake_origin_agent", originAgentId: "mira" }),
      decision("wake-tess", { continuationPolicy: "wake_origin_agent", originAgentId: "tess" }),
    ];
    const groups = groupInboxRequests(approvals, [...decisions.map((row) => thread(row.id)), thread("unknown")], [], decisions);
    expect(groups.map((group) => group.map((row) => row.key))).toEqual([
      ["original", "duplicate"], ["other-action"], ["other-type"], ["other-company"],
      ["masked-1"], ["masked-2"], ["missing-1"], ["missing-2"],
      ["decision:decide-1", "decision:decide-2"], ["decision:different-choice"], ["decision:different-task"],
      ["decision:wake-mira"], ["decision:wake-tess"], ["decision:unknown"],
    ]);
    expect(groups.flat()).toHaveLength(approvals.length + decisions.length + 1);
  });
});
