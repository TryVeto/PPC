import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import type { AuthorizationActor } from "./authorization.js";
import { decisionModelService, defineDecisionFeature } from "./decision-models.js";

const branchFeature = defineDecisionFeature("cases.workflow_branch");
type Decision = Extract<WorkflowNode, { type: "decision" }>;
type Gate = Extract<WorkflowNode, { type: "gate" }>;

export class WorkflowBranchRequired extends Error {
  constructor(readonly node: Decision, readonly edges: WorkflowEdge[], readonly issueId: string, readonly evidence: string) {
    super("The company decision model must choose a workflow branch");
  }
}

export async function chooseWorkflowBranch(db: Db, companyId: string, actor: AuthorizationActor, request: WorkflowBranchRequired) {
  const { heartbeatService } = await import("./heartbeat.js");
  const result = await decisionModelService(db, {
    budgetHooks: { cancelWorkForScope: heartbeatService(db).cancelBudgetScopeWork },
  }).decide({ companyId, actor, feature: branchFeature, issueId: request.issueId }, {
    state: { evidence: request.evidence },
    questions: { branch: { type: "choice", instructions: request.node.question,
      criteria: Object.fromEntries(request.edges.map((edge) => [edge.to, edge.branch!])) } },
  });
  const answer = result.status === "succeeded" ? result.answers.branch : null;
  if (answer?.type !== "choice" || !request.edges.some(edge => edge.to === answer.choice)) {
    throw conflict("The company decision model did not choose a workflow branch. Check the decision model settings and retry.", {
      code: "workflow_decision_unavailable",
    });
  }
  return answer.choice;
}

export async function routeWorkflowHandoff(graph: WorkflowGraph, phase: string, destination: string, options: {
  issueId: string; evidence: string; branches: ReadonlyMap<string, string>; checkGate: (gate: Gate) => Promise<void>;
}) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const outgoing = (from: string) => graph.edges.filter(edge => edge.from === from);
  const matches = (node: WorkflowNode) => node.type === "end" ? destination === "done" : node.id === destination;
  const reachable = new Map<string, boolean>();
  function canReach(id: string): boolean {
    const cached = reachable.get(id);
    if (cached !== undefined) return cached;
    const node = nodes.get(id)!;
    const found = node.type === "step" || node.type === "end" ? matches(node) : outgoing(id).some(edge => canReach(edge.to));
    reachable.set(id, found);
    return found;
  }
  if (nodes.get(phase)?.type !== "step") throw conflict("The case is not at an active workflow step");
  const candidates = outgoing(phase).filter(edge => canReach(edge.to));
  if (candidates.length !== 1) throw conflict(candidates.length ? "More than one connection reaches that phase" : "The requested phase is not reachable from this step");
  let node = nodes.get(candidates[0]!.to)!;
  while (node.type === "gate" || node.type === "decision") {
    const edges = outgoing(node.id);
    if (node.type === "gate") {
      await options.checkGate(node);
      node = nodes.get(edges[0]!.to)!;
    } else {
      const choice = options.branches.get(node.id);
      if (!choice) throw new WorkflowBranchRequired(node, edges, options.issueId, options.evidence);
      node = nodes.get(choice)!;
    }
  }
  return node;
}
