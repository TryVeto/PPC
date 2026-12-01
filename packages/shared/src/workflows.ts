import { z } from "zod";
import { caseWorkflowDocumentTextSchema } from "./case-handoffs.js";

export const workflowGateKinds = ["ci_green", "tester_pass", "human_approval"] as const;
const nodeId = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/).refine(id => id !== "done", "Use a different phase ID than done");
const node = z.object({
  id: nodeId,
  label: z.string().trim().min(1).max(100),
  position: z.object({ x: z.number().finite(), y: z.number().finite() }).optional(),
});
const workflowNodeSchema = z.discriminatedUnion("type", [
  node.extend({ type: z.literal("step"), agentId: z.string().guid(), instructions: z.string().trim().min(1).max(4000) }).strict(),
  node.extend({ type: z.literal("gate"), kind: z.enum(workflowGateKinds) }).strict(),
  node.extend({ type: z.literal("decision"), question: z.string().trim().min(1).max(500) }).strict(),
  node.extend({ type: z.literal("end") }).strict(),
]);
const workflowEdgeSchema = z.object({
  from: nodeId, to: nodeId, kind: z.enum(["next", "agent_decides"]),
  label: z.string().trim().min(1).max(100).optional(),
  branch: z.string().trim().min(1).max(100).optional(),
}).strict();

export const workflowGraphSchema = z.object({
  nodes: z.array(workflowNodeSchema).min(2).max(40),
  edges: z.array(workflowEdgeSchema).min(1).max(120),
}).strict().superRefine(({ nodes, edges }, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
  const byId = new Map(nodes.map(item => [item.id, item]));
  if (byId.size !== nodes.length) invalid("Phase IDs must be unique");
  if (new Set(edges.map(edge => `${edge.from}:${edge.to}`)).size !== edges.length) invalid("Connections must be unique");
  if (edges.some(edge => !byId.has(edge.from) || !byId.has(edge.to))) invalid("Connections must reference existing phases");
  const starts = nodes.filter(item => !edges.some(edge => edge.to === item.id));
  const start = starts[0];
  if (starts.length !== 1 || start?.type !== "step") invalid("The workflow needs exactly one start step");
  const visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    visited.add(id);
    edges.filter(edge => edge.from === id).forEach(edge => visit(edge.to));
  }
  if (start) visit(start.id);
  if (nodes.some(item => !visited.has(item.id))) invalid("Every phase must be reachable from the start step");
  if (!nodes.some(item => item.type === "end")) invalid("Add an end phase");
  for (const item of nodes) {
    const outgoing = edges.filter(edge => edge.from === item.id);
    if (item.type === "end") {
      if (outgoing.length) invalid(`${item.label} is an end and cannot have outgoing connections`);
    } else if (item.type === "decision") {
      if (outgoing.length < 2 || outgoing.length > 20 || outgoing.some(edge => !edge.branch || edge.kind !== "next") ||
          new Set(outgoing.map(edge => edge.branch)).size !== outgoing.length) {
        invalid(`${item.label} needs at least two uniquely named decision branches`);
      }
    } else if (item.type === "gate" || outgoing.some(edge => edge.kind === "next")) {
      if (outgoing.length !== 1 || outgoing[0]?.kind !== "next") invalid(`${item.label} needs a single automatic connection`);
    } else if (!outgoing.length) invalid(`${item.label} needs an outgoing connection`);
    if (item.type !== "decision" && outgoing.some(edge => edge.branch)) invalid(`Only decisions can have named branches`);
  }
  // Agents can revisit steps. A loop made of control nodes alone cannot yield to an agent.
  const checked = new Set<string>();
  const stack = new Set<string>();
  function checkControls(id: string) {
    const item = byId.get(id);
    if (item?.type !== "gate" && item?.type !== "decision") return;
    if (stack.has(id)) { invalid("A loop must pass through a step"); return; }
    if (checked.has(id)) return;
    stack.add(id);
    edges.filter(edge => edge.from === id).forEach(edge => checkControls(edge.to));
    stack.delete(id);
    checked.add(id);
  }
  nodes.forEach(item => checkControls(item.id));
});

export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;
export type WorkflowNode = WorkflowGraph["nodes"][number];
export type WorkflowEdge = WorkflowGraph["edges"][number];
export type WorkflowGateKind = typeof workflowGateKinds[number];

const workflowWriteShape = z.object({
  name: z.string().trim().min(1).max(200),
  prompt: caseWorkflowDocumentTextSchema,
  graph: workflowGraphSchema.optional(),
}).strict();
export const createWorkflowSchema = workflowWriteShape.partial({ prompt: true }).refine(
  value => value.prompt !== undefined || value.graph !== undefined, "Provide a prompt or graph",
);
export const updateWorkflowSchema = workflowWriteShape.partial().refine(
  value => value.name !== undefined || value.prompt !== undefined || value.graph !== undefined, "Provide a name, prompt or graph",
);
export const listWorkflowsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
}).strict();
export const readWorkflowQuerySchema = z.object({
  snapshot: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
