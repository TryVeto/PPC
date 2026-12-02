import { useMemo, useState } from "react";
import {
  Background, Controls, Handle, MarkerType, Position, ReactFlow,
  type Connection, type Edge, type Node, type NodeChange, type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { CircleStop, GitFork, ShieldCheck, UserRound } from "lucide-react";
import type { WorkflowGateKind, WorkflowGraph, WorkflowNode } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import "./workflow-canvas.css";

export const workflowNodeLabels = { step: "Step", gate: "Gate", decision: "Decision", end: "End" } as const;
export const workflowGateLabels: Record<WorkflowGateKind, string> = {
  ci_green: "CI green", tester_pass: "Tester pass", human_approval: "Human approval",
};
const icons = { step: UserRound, gate: ShieldCheck, decision: GitFork, end: CircleStop };
const ports = [Position.Top, Position.Right, Position.Bottom, Position.Left];

export function workflowEdgeId(from: string, to: string) { return `${from}:${to}`; }
export function workflowNodePosition(node: WorkflowNode, index: number) {
  return node.position ?? { x: (index % 4) * 218, y: Math.floor(index / 4) * 138 };
}

type CanvasNode = Node<{ phase: WorkflowNode; detail: string; current: boolean; readOnly: boolean }, "phase">;

function PhaseNode({ data, selected }: NodeProps<CanvasNode>) {
  const { phase, current, detail, readOnly } = data;
  const Icon = icons[phase.type];
  return <div className={cn("workflow-phase w-44 rounded-lg border bg-card px-3 py-2.5 text-card-foreground shadow-sm",
    selected || current ? "border-ring" : "border-border", current && "ring-2 ring-ring")}>
    {ports.map(port => <Handle key={port} id={`in-${port}`} type="target" position={port} isConnectable={!readOnly} />)}
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span>{workflowNodeLabels[phase.type]}</span>
      {current && <span className="ml-auto font-medium text-foreground">Current</span>}
    </div>
    <div className="mt-1 truncate text-sm font-semibold" title={phase.label}>{phase.label}</div>
    {detail && <div className="truncate text-xs text-muted-foreground" title={detail}>{detail}</div>}
    {phase.type !== "end" && ports.map(port => <Handle key={port} id={`out-${port}`} type="source" position={port} isConnectable={!readOnly} />)}
  </div>;
}

const nodeTypes = { phase: PhaseNode };

export function WorkflowCanvas({ graph, agentNames, phase, selection, onSelect, onNodesChange, onConnect }: {
  graph: WorkflowGraph;
  agentNames: ReadonlyMap<string, string>;
  phase?: string | null;
  selection?: { type: "node" | "edge"; id: string } | null;
  onSelect?: (selection: { type: "node" | "edge"; id: string } | null) => void;
  onNodesChange?: (changes: NodeChange<CanvasNode>[]) => void;
  onConnect?: (connection: Connection) => void;
}) {
  const readOnly = !onSelect;
  const [measurements, setMeasurements] = useState<Record<string, CanvasNode["measured"]>>({});
  const handleNodesChange = (changes: NodeChange<CanvasNode>[]) => {
    const dimensions = changes.flatMap(change => change.type === "dimensions" && change.dimensions
      ? [[change.id, change.dimensions] as const] : []);
    if (dimensions.length) setMeasurements(previous => {
      const updated = dimensions.filter(([id, size]) => previous[id]?.width !== size.width || previous[id]?.height !== size.height);
      if (!updated.length) return previous;
      // React Flow needs its measurements on controlled nodes when their positions change.
      return Object.fromEntries([...graph.nodes.map(node => [node.id, previous[node.id]] as const), ...updated]);
    });
    onNodesChange?.(changes);
  };
  const nodes = useMemo<CanvasNode[]>(() => graph.nodes.map((node, index) => ({
    id: node.id, type: "phase", position: workflowNodePosition(node, index), measured: measurements[node.id],
    selected: selection?.type === "node" && selection.id === node.id,
    ariaLabel: `${node.label}, ${workflowNodeLabels[node.type]}`,
    data: { phase: node, readOnly, current: phase === node.id,
      detail: node.type === "step" ? (agentNames.get(node.agentId) ?? "Choose an agent")
        : node.type === "gate" ? (node.label === workflowGateLabels[node.kind] ? "Board confirmation" : workflowGateLabels[node.kind]) : node.type === "decision" ? node.question : "" },
  })), [graph.nodes, phase, selection, readOnly, agentNames, measurements]);
  const edges = useMemo<Edge[]>(() => {
    const positions = new Map(graph.nodes.map((node, index) => [node.id, workflowNodePosition(node, index)]));
    return graph.edges.flatMap(edge => {
      const from = positions.get(edge.from);
      const to = positions.get(edge.to);
      if (!from || !to) return [];
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const vertical = Math.abs(dy) > 70 && Math.abs(dx) < 90;
      const source = vertical ? (dy > 0 ? Position.Bottom : Position.Top) : (dx >= 0 ? Position.Right : Position.Left);
      const target = vertical ? (dy > 0 ? Position.Top : Position.Bottom)
        : (dy < -70 ? Position.Bottom : (dx >= 0 ? Position.Left : Position.Right));
      const id = workflowEdgeId(edge.from, edge.to);
      return [{ id, source: edge.from, target: edge.to, sourceHandle: `out-${source}`, targetHandle: `in-${target}`,
        type: "smoothstep", markerEnd: { type: MarkerType.ArrowClosed, color: "var(--muted-foreground)" },
        label: edge.branch ?? edge.label ?? (edge.kind === "agent_decides" ? "Agent chooses" : undefined),
        selected: selection?.type === "edge" && selection.id === id,
        style: { strokeDasharray: edge.kind === "agent_decides" ? "5 4" : undefined },
      }];
    });
  }, [graph.edges, graph.nodes, selection]);

  return <div className={cn("workflow-canvas h-full w-full bg-muted/30", readOnly && "workflow-canvas-readonly")} aria-label={readOnly ? "Case workflow diagram" : "Workflow diagram editor"}>
    <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.18, maxZoom: 1 }}
      minZoom={0.15} maxZoom={2} nodesDraggable={!readOnly} nodesConnectable={!readOnly} elementsSelectable={!readOnly}
      deleteKeyCode={null} onNodesChange={handleNodesChange} onConnect={onConnect}
      onNodeClick={(_event, node) => onSelect?.({ type: "node", id: node.id })}
      onEdgeClick={(_event, edge) => onSelect?.({ type: "edge", id: edge.id })}
      onPaneClick={() => onSelect?.(null)}>
      <Background color="var(--border)" gap={18} />
      <Controls showInteractive={false} />
    </ReactFlow>
  </div>;
}
