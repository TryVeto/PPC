import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Plus, Trash2, Workflow as WorkflowIcon } from "lucide-react";
import { workflowGateKinds, workflowGraphSchema, type WorkflowEdge, type WorkflowGraph, type WorkflowNode } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { workflowsApi, type Workflow } from "@/api/workflows";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { QueryErrorState } from "@/components/QueryView";
import { WorkflowCanvas, workflowEdgeId, workflowGateLabels, workflowNodeLabels, workflowNodePosition } from "@/components/workflows/WorkflowCanvas";
import { buildFeatureWorkflow, buildFeatureWorkflowName } from "@/components/workflows/build-feature-template";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

type Draft = { id?: string; name: string; graph: WorkflowGraph };
type Selection = { id: string; type: "node" | "edge" };
type AgentOption = { id: string; name: string };
const emptyGraph: WorkflowGraph = { nodes: [], edges: [] };
const selectClass = "border-input bg-background h-9 w-full rounded-md border px-2 text-sm focus-visible:outline-ring";

function NodeInspector({ node, agents, onChange, onRemove }: {
  node: WorkflowNode; agents: AgentOption[]; onChange: (node: WorkflowNode) => void; onRemove: () => void;
}) {
  return <div className="space-y-4">
    <div><h3 className="text-sm font-semibold">{workflowNodeLabels[node.type]}</h3><p className="text-xs text-muted-foreground">Phase ID <code>{node.id}</code></p></div>
    <label className="block space-y-1.5 text-sm"><span>Label</span><Input value={node.label} onChange={event => onChange({ ...node, label: event.target.value })} maxLength={100} /></label>
    {node.type === "step" && <>
      <label className="block space-y-1.5 text-sm"><span>Agent</span>
        <select aria-label="Agent" className={selectClass} value={node.agentId} onChange={event => onChange({ ...node, agentId: event.target.value })}>
          <option value="">Choose an agent</option>
          {node.agentId && !agents.some(agent => agent.id === node.agentId) && <option value={node.agentId}>Unavailable agent</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
      </label>
      <label className="block space-y-1.5 text-sm"><span>Instructions</span>
        <Textarea rows={5} value={node.instructions} onChange={event => onChange({ ...node, instructions: event.target.value })} maxLength={4000} />
      </label>
    </>}
    {node.type === "gate" && <>
      <label className="block space-y-1.5 text-sm"><span>Gate kind</span>
        <select aria-label="Gate kind" className={selectClass} value={node.kind} onChange={event => onChange({ ...node, kind: event.target.value as typeof node.kind })}>
          {workflowGateKinds.map(kind => <option key={kind} value={kind}>{workflowGateLabels[kind]}</option>)}
        </select>
      </label>
      <p className="text-xs leading-relaxed text-muted-foreground">{node.kind === "human_approval"
        ? "A board user must accept a confirmation on the case’s primary task."
        : "A board user must confirm the result on the case’s primary task."}</p>
    </>}
    {node.type === "decision" && <label className="block space-y-1.5 text-sm"><span>Question for the decision model</span>
      <Textarea rows={4} value={node.question} onChange={event => onChange({ ...node, question: event.target.value })} maxLength={500} />
    </label>}
    <Button variant="ghost" size="sm" onClick={onRemove} className="text-destructive"><Trash2 className="size-4" /> Remove node</Button>
  </div>;
}

function EdgeInspector({ edge, from, to, onChange, onRemove }: {
  edge: WorkflowEdge; from: WorkflowNode; to: WorkflowNode; onChange: (edge: WorkflowEdge) => void; onRemove: () => void;
}) {
  return <div className="space-y-4">
    <div><h3 className="text-sm font-semibold">Connection</h3><p className="text-xs text-muted-foreground">{from.label} → {to.label}</p></div>
    {from.type === "decision" ? <label className="block space-y-1.5 text-sm"><span>Branch label</span>
      <Input value={edge.branch ?? ""} onChange={event => onChange({ ...edge, branch: event.target.value || undefined })} maxLength={100} />
    </label> : <>
      {from.type === "step" && <label className="block space-y-1.5 text-sm"><span>Routing</span>
        <select aria-label="Routing" className={selectClass} value={edge.kind} onChange={event => onChange({ ...edge, kind: event.target.value as WorkflowEdge["kind"] })}>
          <option value="next">Always follow</option><option value="agent_decides">Agent chooses</option>
        </select>
      </label>}
      <label className="block space-y-1.5 text-sm"><span>Label</span>
        <Input value={edge.label ?? ""} onChange={event => onChange({ ...edge, label: event.target.value || undefined })} maxLength={100} />
      </label>
    </>}
    <Button variant="ghost" size="sm" onClick={onRemove} className="text-destructive"><Trash2 className="size-4" /> Remove connection</Button>
  </div>;
}

export function Workflows() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => { setBreadcrumbs([{ label: "Workflows" }]); }, [setBreadcrumbs]);
  return selectedCompanyId ? <WorkflowEditor key={selectedCompanyId} companyId={selectedCompanyId} /> : null;
}

function WorkflowEditor({ companyId }: { companyId: string }) {
  const cache = useQueryClient();
  const [canvasVersion, setCanvasVersion] = useState(0);
  const [offset, setOffset] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState("");
  const list = useQuery({ queryKey: [...queryKeys.workflows.list(companyId), offset], queryFn: () => workflowsApi.list(companyId, offset) });
  const opened = useQuery({ queryKey: queryKeys.workflows.detail(openId ?? ""), queryFn: () => workflowsApi.get(openId!), enabled: !!openId });
  const agentsQuery = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const agents = useMemo(() => (agentsQuery.data ?? []).filter(agent => !["terminated", "pending_approval"].includes(agent.status)), [agentsQuery.data]);
  const agentNames = useMemo(() => new Map(agents.map(agent => [agent.id, agent.name])), [agents]);
  const save = useMutation({
    mutationFn: ({ id, name, graph }: Draft) => id ? workflowsApi.update(id, { name, graph }) : workflowsApi.create(companyId, { name, graph }),
    onSuccess: saved => {
      setOpenId(saved.id);
      setDraft({ id: saved.id, name: saved.name, graph: saved.graph ?? emptyGraph });
      setDirty(false);
      setMessage("Saved");
      void cache.invalidateQueries({ queryKey: queryKeys.workflows.list(companyId) });
      void cache.invalidateQueries({ queryKey: queryKeys.workflows.detail(saved.id) });
    },
  });
  const fromWorkflow = (workflow: Workflow): Draft => ({ id: workflow.id, name: workflow.name, graph: workflow.graph ?? emptyGraph });
  const current = draft ?? (opened.data ? fromWorkflow(opened.data) : null);
  const node = selection?.type === "node" ? current?.graph.nodes.find(item => item.id === selection.id) : undefined;
  const edge = selection?.type === "edge" ? current?.graph.edges.find(item => workflowEdgeId(item.from, item.to) === selection.id) : undefined;
  const update = (next: Draft) => { setDraft(next); setDirty(true); setMessage(""); save.reset(); };
  const switchTo = (id: string | null, next: Draft | null) => {
    if (save.isPending || (dirty && !window.confirm("Discard your unsaved workflow changes?"))) return;
    setOpenId(id); setDraft(next); setSelection(null); setCanvasVersion(version => version + 1); setDirty(Boolean(next)); setMessage(""); save.reset();
  };
  const openTemplate = () => {
    const find = (name: string) => agents.find(agent => agent.name.toLowerCase() === name)?.id ?? "";
    switchTo(null, { name: buildFeatureWorkflowName,
      graph: buildFeatureWorkflow({ productLead: find("product lead"), engineer: find("engineer"), tester: find("tester") }) });
  };
  const addNode = (type: WorkflowNode["type"]) => {
    if (!current) return;
    const index = current.graph.nodes.length;
    const base = { id: `${type}_${crypto.randomUUID().slice(0, 8)}`, label: workflowNodeLabels[type],
      position: { x: (index % 4) * 218, y: Math.floor(index / 4) * 138 } };
    const added: WorkflowNode = type === "step" ? { ...base, type, agentId: "", instructions: "" }
      : type === "decision" ? { ...base, type, question: "" } : type === "gate" ? { ...base, type, kind: "human_approval" } : { ...base, type };
    update({ ...current, graph: { ...current.graph, nodes: [...current.graph.nodes, added] } });
    setSelection({ type: "node", id: added.id });
  };
  const saveCurrent = () => {
    if (!current || !current.name.trim()) { setMessage("Enter a workflow name."); return; }
    const missing = current.graph.nodes.find(item => item.type === "step" && (!item.agentId || !item.instructions.trim()));
    if (missing) { setMessage(`Choose an agent and enter instructions for “${missing.label}”.`); setSelection({ type: "node", id: missing.id }); return; }
    const validated = workflowGraphSchema.safeParse(current.graph);
    if (!validated.success) { setMessage(validated.error.issues[0]?.message ?? "Check the workflow graph."); return; }
    setMessage("");
    save.mutate({ ...current, name: current.name.trim(), graph: validated.data });
  };

  return <div className="mx-auto max-w-screen-2xl space-y-4" data-testid="workflows-page">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight">Workflows</h1>
      <Button size="sm" onClick={() => switchTo(null, { name: "", graph: emptyGraph })}><Plus className="size-4" /> New workflow</Button>
    </header>
    <div className="grid min-w-0 overflow-hidden rounded-lg border lg:grid-cols-[12rem_minmax(0,1fr)]">
      <aside className="border-b bg-card p-2 lg:border-r lg:border-b-0" aria-label="Workflow list">
        {list.isPending && <p className="p-2 text-sm text-muted-foreground">Loading workflows…</p>}
        {list.isError && <QueryErrorState size="inline" error={list.error} action="load workflows" onRetry={() => void list.refetch()} />}
        {(list.data ?? []).map(workflow => <Button key={workflow.id} variant="ghost" size="sm"
          className={cn("w-full justify-start", openId === workflow.id && "bg-accent text-accent-foreground")}
          aria-current={openId === workflow.id ? "true" : undefined} onClick={() => switchTo(workflow.id, null)}>
          <WorkflowIcon className="size-4 shrink-0" /><span className="truncate">{workflow.name}</span>
        </Button>)}
        <Button variant="ghost" size="sm" className="h-auto w-full justify-start py-1.5" onClick={openTemplate} disabled={agentsQuery.isPending}>
          <Plus className="size-4 shrink-0" />
          <span className="min-w-0 text-left"><span className="block truncate">{buildFeatureWorkflowName}</span>
            <span className="block text-xs font-normal text-muted-foreground">Template</span></span>
        </Button>
        {(offset > 0 || list.data?.length === 50) && <nav className="mt-2 flex justify-between" aria-label="Workflow pages">
          <Button variant="ghost" size="icon" aria-label="Previous page" disabled={!offset} onClick={() => setOffset(offset - 50)}><ChevronLeft /></Button>
          <Button variant="ghost" size="icon" aria-label="Next page" disabled={list.data?.length !== 50} onClick={() => setOffset(offset + 50)}><ChevronRight /></Button>
        </nav>}
      </aside>
      {!current ? <div className="grid min-h-96 place-content-center p-6 text-center">
        {opened.isError ? <QueryErrorState size="inline" error={opened.error} action="open this workflow" onRetry={() => void opened.refetch()} />
          : <p className="text-sm text-muted-foreground">{openId ? "Opening workflow…" : "Choose a saved workflow or start with a template."}</p>}
      </div> : <section className="min-w-0" aria-label="Workflow editor">
        <div className="flex flex-wrap items-center gap-2 border-b p-3">
          <Input className="mr-auto w-64" aria-label="Workflow name" placeholder="Workflow name" value={current.name} maxLength={200}
            disabled={save.isPending} onChange={event => update({ ...current, name: event.target.value })} />
          {save.isError && <span role="alert" className="text-sm text-destructive">{save.error.message}</span>}
          {message && <span role={message === "Saved" ? "status" : "alert"} className={cn("text-sm", message === "Saved" ? "text-muted-foreground" : "text-destructive")}>{message}</span>}
          <Button size="sm" disabled={save.isPending || !dirty} onClick={saveCurrent}>{save.isPending ? "Saving…" : "Save"}</Button>
        </div>
        <div className="grid min-w-0 xl:grid-cols-[minmax(0,1fr)_15rem]">
          <div className="relative h-[34rem] min-w-0">
            <div className="absolute top-3 left-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-wrap gap-1 rounded-md border bg-background p-1 shadow-sm" aria-label="Add a node">
              {Object.entries(workflowNodeLabels).map(([type, label]) => <Button key={type} variant="ghost" size="sm"
                disabled={save.isPending || current.graph.nodes.length >= 40} onClick={() => addNode(type as WorkflowNode["type"])}><Plus className="size-3.5" />{label}</Button>)}
            </div>
            {!current.graph.nodes.length && <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center px-4 text-center text-sm text-muted-foreground">
              <p>{opened.data && !opened.data.graph ? "This workflow uses Markdown. Add phases to replace its prompt with a graph." : "Add a step to start drawing your workflow."}</p>
            </div>}
            <WorkflowCanvas key={canvasVersion} graph={current.graph} agentNames={agentNames}
              selection={selection} onSelect={setSelection} onNodesChange={changes => {
                if (save.isPending) return;
                const positions = new Map(changes.flatMap(change => change.type === "position" && change.position ? [[change.id, change.position] as const] : []));
                if (!positions.size) return;
                update({ ...current, graph: { ...current.graph, nodes: current.graph.nodes.map((item, index) => positions.has(item.id)
                  ? { ...item, position: positions.get(item.id) ?? workflowNodePosition(item, index) } : item) } });
              }} onConnect={({ source, target }) => {
                if (save.isPending || source === target || current.graph.edges.some(item => item.from === source && item.to === target) || current.graph.edges.length >= 120) return;
                if (current.graph.nodes.find(item => item.id === source)?.type === "end") return;
                update({ ...current, graph: { ...current.graph, edges: [...current.graph.edges, { from: source, to: target, kind: "next" }] } });
                setSelection({ type: "edge", id: workflowEdgeId(source, target) });
              }} />
          </div>
          <aside className="min-w-0 border-t bg-card p-4 xl:border-t-0 xl:border-l" aria-label="Workflow properties">
            {agentsQuery.isError && <QueryErrorState size="inline" error={agentsQuery.error} action="load agents" onRetry={() => void agentsQuery.refetch()} />}
            <fieldset className="min-w-0" disabled={save.isPending}>
              {node ? <NodeInspector node={node} agents={agents} onChange={next => update({ ...current, graph: { ...current.graph,
                nodes: current.graph.nodes.map(item => item.id === next.id ? next : item) } })}
                onRemove={() => {
                  update({ ...current, graph: { nodes: current.graph.nodes.filter(item => item.id !== node.id),
                    edges: current.graph.edges.filter(item => item.from !== node.id && item.to !== node.id) } });
                  setSelection(null);
                }} /> : edge ? <EdgeInspector edge={edge} from={current.graph.nodes.find(item => item.id === edge.from)!}
                  to={current.graph.nodes.find(item => item.id === edge.to)!}
                  onChange={next => update({ ...current, graph: { ...current.graph, edges: current.graph.edges.map(item => item === edge ? next : item) } })}
                  onRemove={() => {
                    update({ ...current, graph: { ...current.graph, edges: current.graph.edges.filter(item => item !== edge) } });
                    setSelection(null);
                  }} /> : <p className="text-sm text-muted-foreground">Select a node or connection to edit it. Drag from a filled port to an outlined port to connect two nodes.</p>}
            </fieldset>
          </aside>
        </div>
      </section>}
    </div>
  </div>;
}
