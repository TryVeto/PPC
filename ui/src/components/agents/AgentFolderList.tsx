import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, FolderInput, FolderPlus, MoreHorizontal } from "lucide-react";
import type { Agent, FolderListItem } from "@paperclipai/shared";
import { foldersApi } from "@/api/folders";
import { DeleteFolderDialog, FolderFormDialog, FolderSwatch } from "@/components/folders/FolderControls";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useToastActions } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

type FolderAction = { type: "edit" | "delete"; folder: FolderListItem } | { type: "create" };

export function AgentFolderList({ companyId, agents, shortcuts = [], filtering = false, renderRow }: {
  companyId: string;
  agents: Agent[];
  shortcuts?: Agent[];
  filtering?: boolean;
  renderRow: (agent: Agent, shortcut?: boolean) => ReactNode;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [action, setAction] = useState<FolderAction | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const listKey = queryKeys.folders.list(companyId, "agent");
  const agentKey = queryKeys.agents.list(companyId);
  const foldersQuery = useQuery({ queryKey: listKey, queryFn: () => foldersApi.list(companyId, "agent") });
  const folders = foldersQuery.data?.folders ?? [];
  const refreshFolders = () => queryClient.invalidateQueries({ queryKey: listKey });
  const refreshMembership = () => Promise.all([
    refreshFolders(),
    queryClient.invalidateQueries({ queryKey: agentKey }),
  ]);
  const reportError = (title: string, error: Error) => pushToast({ title, body: error.message, tone: "error" });
  const save = useMutation({
    mutationFn: ({ folderId, name, color }: { folderId?: string; name: string; color: string | null }) =>
      folderId ? foldersApi.update(companyId, folderId, { name, color }) : foldersApi.create(companyId, { kind: "agent", name, color }),
    onSuccess: async () => { await refreshFolders(); setAction(null); },
    onError: error => reportError("Couldn’t save folder", error),
  });
  const remove = useMutation({
    mutationFn: (folderId: string) => foldersApi.delete(companyId, folderId),
    onSuccess: async () => { await refreshMembership(); setAction(null); },
    onError: error => reportError("Couldn’t delete folder", error),
  });
  const move = useMutation({
    mutationFn: ({ itemId, folderId }: { itemId: string; folderId: string | null }) =>
      foldersApi.moveItem(companyId, { kind: "agent", itemId, folderId }),
    onSuccess: (_, { folderId }) => {
      if (folderId) setCollapsed(current => {
        const next = new Set(current);
        next.delete(folderId);
        return next;
      });
      return refreshMembership();
    },
    onError: error => reportError("Couldn’t move agent", error),
  });

  const folderMembers = new Map(folders.map(folder => [folder.id, [] as Agent[]]));
  const unfiled: Agent[] = [];
  const shortcutIds = new Set(shortcuts.map(agent => agent.id));
  for (const agent of agents) {
    const members = agent.folderId ? folderMembers.get(agent.folderId) : undefined;
    if (!filtering && members) members.push(agent);
    else if (!shortcutIds.has(agent.id)) unfiled.push(agent);
  }

  function row(agent: Agent, shortcut = false) {
    if (folders.length === 0 || agent.status === "terminated" || agent.status === "pending_approval") {
      return <div key={agent.id}>{renderRow(agent, shortcut)}</div>;
    }
    return <div key={agent.id} className="group/agent-folder-action flex min-w-0 items-center">
      <div className="min-w-0 flex-1">{renderRow(agent, shortcut)}</div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={`Move ${agent.name} to folder`} title="Move to folder"
            disabled={move.isPending} className="shrink-0 opacity-0 group-hover/agent-folder-action:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100">
            <FolderInput aria-hidden className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-60 w-56 overflow-y-auto">
          <DropdownMenuItem disabled={!agent.folderId} onSelect={() => move.mutate({ itemId: agent.id, folderId: null })}>
            Unfiled {!agent.folderId && <Check aria-hidden className="ml-auto size-3.5" />}
          </DropdownMenuItem>
          {folders.map(folder => <DropdownMenuItem key={folder.id} disabled={agent.folderId === folder.id}
            onSelect={() => move.mutate({ itemId: agent.id, folderId: folder.id })}>
            <FolderSwatch color={folder.color} />
            <span className="truncate">{folder.name}</span>
            {agent.folderId === folder.id && <Check aria-hidden className="ml-auto size-3.5" />}
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>;
  }

  const edited = action && action.type === "edit" ? action.folder : null;
  const deleting = action && action.type === "delete" ? action.folder : null;
  return <>
    {shortcuts.map(agent => row(agent, true))}
    {!filtering && foldersQuery.data && <div className="flex items-center justify-between gap-2 px-2.5 pt-1">
      <span className="text-xs font-medium text-muted-foreground">Folders</span>
      <Button variant="ghost" size="icon-sm" aria-label="New agent folder" title="New agent folder"
        onClick={() => setAction({ type: "create" })}>
        <FolderPlus aria-hidden className="size-4" />
      </Button>
    </div>}
    {foldersQuery.isError && <div role="alert" className="flex items-center gap-2 px-2.5 text-xs text-muted-foreground">
      <span>Couldn’t load agent folders.</span>
      <Button variant="ghost" size="sm" onClick={() => void foldersQuery.refetch()}>Retry</Button>
    </div>}
    {!filtering && folders.map(folder => {
      const members = folderMembers.get(folder.id) ?? [];
      const open = !collapsed.has(folder.id);
      return <div key={folder.id}>
        <div className="flex min-w-0 items-center">
          <button type="button" aria-expanded={open}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => setCollapsed(current => {
              const next = new Set(current);
              if (next.has(folder.id)) next.delete(folder.id);
              else next.add(folder.id);
              return next;
            })}>
            <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} />
            <FolderSwatch color={folder.color} />
            <span className="min-w-0 flex-1 truncate">{folder.name}</span>
            <span className="text-xs tabular-nums text-muted-foreground">{members.length}</span>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label={`${folder.name} folder options`}>
                <MoreHorizontal aria-hidden className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setAction({ type: "edit", folder })}>Edit folder</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setAction({ type: "delete", folder })}>Delete folder</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {open && <div role="group" aria-label={folder.name} className="pl-4">
          {members.length > 0 ? members.map(agent => row(agent)) : <p className="px-2.5 py-1 text-xs text-muted-foreground">No agents in this folder</p>}
        </div>}
      </div>;
    })}
    {!filtering && folders.length > 0 && unfiled.length > 0 && <p className="px-2.5 pt-2 text-xs font-medium text-muted-foreground">Unfiled</p>}
    {unfiled.map(agent => row(agent))}
    <FolderFormDialog kind="agent" open={action?.type === "create" || action?.type === "edit"} folder={edited}
      pending={save.isPending} onOpenChange={open => { if (!open && !save.isPending) setAction(null); }}
      onSubmit={payload => save.mutate({ ...payload, folderId: edited?.id })} />
    <DeleteFolderDialog open={!!deleting} folder={deleting} itemLabelPlural="agents" pending={remove.isPending}
      onOpenChange={open => { if (!open && !remove.isPending) setAction(null); }}
      onConfirm={() => { if (deleting) remove.mutate(deleting.id); }} />
  </>;
}
