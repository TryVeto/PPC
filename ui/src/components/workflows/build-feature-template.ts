import type { WorkflowGraph } from "@paperclipai/shared";

export const buildFeatureWorkflowName = "Build a feature";

export function buildFeatureWorkflow(agents: { productLead: string; engineer: string; tester: string }): WorkflowGraph {
  return {
    nodes: [
      { id: "spec", type: "step", label: "Write the spec", agentId: agents.productLead, position: { x: 0, y: 0 },
        instructions: "Write the feature spec and acceptance criteria on the task. Hand off to the Engineer." },
      { id: "build", type: "step", label: "Build on a branch", agentId: agents.engineer, position: { x: 225, y: 0 },
        instructions: "Implement the spec on a branch and open or update its pull request. Record the PR and exact head commit on the task. If the Tester returned the task, fix the failing checks on the branch and submit the new head." },
      { id: "ci_green", type: "gate", label: "CI green", kind: "ci_green", position: { x: 450, y: 0 } },
      { id: "test", type: "step", label: "Test the same build", agentId: agents.tester, position: { x: 675, y: 0 },
        instructions: "Test the exact PR head recorded by the Engineer against the acceptance criteria. Record the head, checks, pass/fail verdict and any reproduction steps. Include the verdict and evidence in your handoff instructions for the decision model." },
      { id: "test_result", type: "decision", label: "Did it pass?", question: "Did the Tester explicitly pass the same PR head built by the Engineer? Choose No if the verdict is a fail, missing, or for a different head.", position: { x: 675, y: 140 } },
      { id: "merge", type: "step", label: "Merge the PR", agentId: agents.engineer, position: { x: 675, y: 280 },
        instructions: "Confirm that the PR head still matches the tested commit and branch protection permits merging. Merge the PR and record its result on the task. Then request terminal handoff and complete the task." },
      { id: "complete", type: "end", label: "Complete", position: { x: 450, y: 280 } },
    ],
    edges: [
      { from: "spec", to: "build", kind: "next" },
      { from: "build", to: "ci_green", kind: "next" },
      { from: "ci_green", to: "test", kind: "next" },
      { from: "test", to: "test_result", kind: "next" },
      { from: "test_result", to: "build", kind: "next", branch: "No" },
      { from: "test_result", to: "merge", kind: "next", branch: "Yes" },
      { from: "merge", to: "complete", kind: "next" },
    ],
  };
}
