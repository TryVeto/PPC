import { describe, expect, it } from "vitest";
import { workflowGraphSchema, type WorkflowGraph } from "@paperclipai/shared";
import { compileWorkflowGraph } from "./workflow-compiler.js";

const agentId = "b388d44d-9d61-4304-a9f0-6536394fc3d7";
const graph: WorkflowGraph = {
  nodes: [
    { id: "spec", type: "step", label: "Write the spec", agentId, instructions: "Record the requirements." },
    { id: "build", type: "step", label: "Build", agentId, instructions: "Push a branch." },
    { id: "ci", type: "gate", label: "Check CI", kind: "ci_green" },
    { id: "decide", type: "decision", label: "Review", question: "Was it accepted?" },
    { id: "finish", type: "end", label: "Complete" },
  ],
  edges: [
    { from: "spec", to: "build", kind: "next" },
    { from: "build", to: "ci", kind: "next" },
    { from: "ci", to: "decide", kind: "next" },
    { from: "decide", to: "build", kind: "next", branch: "No" },
    { from: "decide", to: "finish", kind: "next", branch: "Yes" },
  ],
};

describe("workflow graphs", () => {
  it("compiles an executable Cases document with exact phase IDs, instructions and evidence requirements", () => {
    expect(workflowGraphSchema.safeParse(graph).success).toBe(true);
    const prompt = compileWorkflowGraph(graph);
    expect(prompt).toContain("[*] --> spec");
    expect(prompt).toContain(`Agent ID: \`${agentId}\``);
    expect(prompt).toContain("Record the requirements.");
    expect(prompt).toContain("Required gate: `ci_green`");
    expect(prompt).toContain("Approve workflow gate: ci");
    expect(prompt).toContain("Was it accepted?");
    expect(prompt).toContain("decide --> build: No");
    expect(prompt).toContain("decide --> finish: Yes");
    expect(prompt).toContain("finish --> [*]");
    expect(prompt).toContain("`to: done`");
  });

  it.each([
    ["an extra start", { ...graph, nodes: [...graph.nodes, { ...graph.nodes[0]!, id: "orphan" }] }],
    ["an unreachable cycle", { ...graph, nodes: [...graph.nodes, { ...graph.nodes[0]!, id: "orphan" }],
      edges: [...graph.edges, { from: "orphan", to: "orphan", kind: "next" }] }],
    ["an unlabeled decision", { ...graph, edges: graph.edges.map(edge => ({ ...edge, branch: undefined })) }],
    ["an outgoing end", { ...graph, edges: [...graph.edges, { from: "finish", to: "build", kind: "next" }] }],
  ])("rejects %s", (_name, candidate) => {
    expect(workflowGraphSchema.safeParse(candidate).success).toBe(false);
  });
});
