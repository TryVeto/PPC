import type { WorkflowGraph } from "@paperclipai/shared";

export function workflowGateApprovalTitle(gateId: string) {
  return `Approve workflow gate: ${gateId}`;
}

export function compileWorkflowGraph(graph: WorkflowGraph): string {
  const start = graph.nodes.find(node => !graph.edges.some(edge => edge.to === node.id))!;
  const diagram = ["```mermaid", "stateDiagram-v2", `  [*] --> ${start.id}`];
  for (const node of graph.nodes) {
    diagram.push(`  state "${node.label.replace(/["\r\n<>]/g, " ")}" as ${node.id}`);
    if (node.type === "end") diagram.push(`  ${node.id} --> [*]`);
  }
  for (const edge of graph.edges) {
    const label = edge.branch ?? edge.label ?? (edge.kind === "agent_decides" ? "Agent chooses" : "");
    diagram.push(`  ${edge.from} --> ${edge.to}${label ? `: ${label.replace(/[\r\n<>]/g, " ")}` : ""}`);
  }
  diagram.push("```");
  return [
    "# Workflow", "", ...diagram, "",
    `Start with phase \`${start.id}\` and its assigned agent. Use phase IDs exactly as listed.`,
    "After a step, follow its automatic connection or choose one of its agent-choice connections. Follow control phases to the next step. Call `handoff_case` with that step's phase and agent ID. To reach an end, request `to: done` and complete the task.",
    "For a decision, include the observed evidence in the handoff instructions. The company decision model selects the branch. The handoff service can route to a different reachable step. If it selects an end, follow the returned instruction to request completion.",
    "A gate requires server-verified evidence. If approval is required, ask a board user to confirm the gate on the primary task and wait for acceptance before retrying.", "",
    ...graph.nodes.flatMap(node => {
      const outgoing = graph.edges.filter(edge => edge.from === node.id);
      const detail = node.type === "step" ? [`Agent ID: \`${node.agentId}\``, "", node.instructions]
        : node.type === "gate" ? [`Required gate: \`${node.kind}\`. Request a board confirmation titled "${workflowGateApprovalTitle(node.id)}" on the primary task. Use a human-only resolver and wake the assignee on acceptance. Ask the board user to verify evidence for this visit before accepting.`]
        : node.type === "decision" ? [node.question]
        : ["Complete the case using a terminal handoff."];
      return [`## ${node.label} (\`${node.id}\`)`, "", ...detail, "",
        ...outgoing.map(edge => `- ${edge.branch ?? edge.label ?? (edge.kind === "next" ? "Next" : "Agent chooses")} → \`${edge.to}\``), ""];
    }),
  ].join("\n");
}
