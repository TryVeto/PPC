import { caseHandoffs, issueThreadInteractions, type Db } from "@paperclipai/db";
import type { WorkflowNode } from "@paperclipai/shared";
import { and, desc, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import { conflict } from "../errors.js";
import { workflowGateApprovalTitle } from "./workflow-compiler.js";

type Gate = Extract<WorkflowNode, { type: "gate" }>;

export async function assertWorkflowGate(db: Db, scope: {
  companyId: string; caseId: string; issueId: string; phase: string;
}, gate: Gate) {
  const [entry] = await db.select({ at: caseHandoffs.assignmentAppliedAt }).from(caseHandoffs).where(and(
    eq(caseHandoffs.companyId, scope.companyId), eq(caseHandoffs.caseId, scope.caseId),
    eq(caseHandoffs.issueId, scope.issueId), eq(caseHandoffs.phase, scope.phase), isNotNull(caseHandoffs.assignmentAppliedAt),
  )).orderBy(desc(caseHandoffs.version)).limit(1);
  const title = workflowGateApprovalTitle(gate.id);
  // CI and Tester verdicts currently lack a case/build-bound record. Require
  // the same board confirmation as the explicit human approval gate.
  const [approval] = entry?.at ? await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, scope.companyId), eq(issueThreadInteractions.issueId, scope.issueId),
    eq(issueThreadInteractions.kind, "request_confirmation"), eq(issueThreadInteractions.title, title),
    eq(issueThreadInteractions.status, "accepted"), isNotNull(issueThreadInteractions.resolvedByUserId),
    isNull(issueThreadInteractions.resolvedByAgentId), isNull(issueThreadInteractions.resolvedByRunId),
    gte(issueThreadInteractions.createdAt, entry.at), sql`${issueThreadInteractions.result}->>'outcome' = 'accepted'`,
  )).limit(1) : [];
  if (!approval) throw conflict(`${gate.label} requires board approval. Request a confirmation titled "${title}" on this case's primary task.`, {
    code: "workflow_gate_needs_human_approval", gateId: gate.id, kind: gate.kind,
  });
}
