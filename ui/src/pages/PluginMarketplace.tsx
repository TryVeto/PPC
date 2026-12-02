import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, GitBranch, Package, Plug, Plus, RefreshCw, Search } from "lucide-react";
import type { MarketplacePlugin, MarketplaceInstall } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { toolsApi } from "@/api/tools";
import { pluginMarketplaceApi } from "@/api/pluginMarketplace";
import { ImportPreviewSection } from "@/components/ImportPreviewSection";
import { QueryErrorState } from "@/components/QueryView";
import { SkillsNavigationTabs, usePluginMarketplaceSetting } from "@/components/skill-studio/SkillsNavigationTabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link, Navigate } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";

type PackPreview = { sourceId: string; plugin: MarketplacePlugin; pack?: MarketplaceInstall };

export function PluginMarketplace() {
  const { selectedCompanyId } = useCompany();
  const setting = usePluginMarketplaceSetting();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => setBreadcrumbs([{ label: "Skills", href: "/skills" }, { label: "Marketplace" }]), [setBreadcrumbs]);
  if (setting.isPending) return <p className="p-6 text-sm text-muted-foreground" role="status">Loading Marketplace…</p>;
  if (setting.isError) return <QueryErrorState error={setting.error} action="load Marketplace settings" onRetry={() => void setting.refetch()} />;
  if (!setting.data.enablePluginMarketplace) return <Navigate to="/skills" replace />;
  if (!selectedCompanyId) return <p className="p-6 text-sm">Select a company to browse the Marketplace.</p>;
  return <MarketplaceContent key={selectedCompanyId} companyId={selectedCompanyId} />;
}

function MarketplaceContent({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const key = ["plugin-marketplace", companyId] as const;
  const market = useQuery({ queryKey: key, queryFn: () => pluginMarketplaceApi.list(companyId) });
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [ref, setRef] = useState("main");
  const [selection, setSelection] = useState<{ sourceId: string; name: string } | null>(null);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [confirmRemoveSource, setConfirmRemoveSource] = useState<string | null>(null);

  const previews = useMemo<PackPreview[]>(() => {
    if (!market.data) return [];
    const packs = new Map(market.data.installs.map(pack => [JSON.stringify([pack.sourceId, pack.plugin.name]), pack]));
    const list = market.data.sources.flatMap(source => source.plugins.map(plugin => {
      const id = JSON.stringify([source.id, plugin.name]);
      const pack = packs.get(id);
      packs.delete(id);
      return { sourceId: source.id, plugin: pack?.plugin ?? plugin, pack };
    }));
    for (const pack of packs.values()) list.push({ sourceId: pack.sourceId, plugin: pack.plugin, pack });
    return list;
  }, [market.data]);

  const categories = useMemo(() => Array.from(new Set(previews.map(({ plugin }) => plugin.category))).sort(), [previews]);
  const visible = useMemo(() => {
    const term = search.toLowerCase().trim();
    return previews.filter(({ plugin, sourceId }) => (!category || plugin.category === category)
      && (!sourceFilter || sourceId === sourceFilter)
      && (!term || `${plugin.name} ${plugin.description} ${plugin.repositoryUrl}`.toLowerCase().includes(term)));
  }, [previews, search, category, sourceFilter]);
  const detail = selection && previews.find(item => item.sourceId === selection.sourceId && item.plugin.name === selection.name);
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(detail?.pack?.skillKeys.length),
  });
  const connections = useQuery({
    queryKey: queryKeys.tools.connections(companyId),
    queryFn: () => toolsApi.listConnections(companyId),
    enabled: Boolean(detail?.pack?.connections.some(item => item.id)),
  });
  const mutate = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        client.invalidateQueries({ queryKey: queryKeys.companySkills.list(companyId) }),
        client.invalidateQueries({ queryKey: queryKeys.tools.connections(companyId) }),
      ]);
    },
  });
  const assign = useMutation({
    mutationFn: async (pack: MarketplaceInstall) => {
      const results = await Promise.allSettled(agentIds.map(id => agentsApi.syncSkills(id, pack.skillKeys, "add", companyId)));
      const failed = agentIds.filter((_, index) => results[index]?.status === "rejected");
      setAgentIds(failed);
      if (failed.length) {
        const error = results.find(result => result.status === "rejected");
        throw new Error(`Assigned to ${results.length - failed.length} of ${results.length} agents. ${error?.status === "rejected" ? describeError(error.reason).body : ""}`);
      }
      setNotice(`Assigned all pack skills to ${results.length} ${results.length === 1 ? "agent" : "agents"}.`);
    },
  });
  function select(item: PackPreview | null) {
    setSelection(item ? { sourceId: item.sourceId, name: item.plugin.name } : null);
    setAgentIds([]);
    setNotice("");
    setConfirmUninstall(false);
    mutate.reset();
    assign.reset();
  }

  return <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-4 md:p-6">
    <SkillsNavigationTabs activeView="marketplace" />
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold">Plugin Marketplace</h1>
        <p className="text-sm text-muted-foreground">Install skills and stage MCP connections from Claude and Codex plugin packs.</p>
      </div>
      <Button variant="outline" onClick={() => { mutate.reset(); setAddOpen(true); }}><Plus className="size-4" /> Add source</Button>
    </header>
    {market.isPending && <p role="status" className="text-sm text-muted-foreground">Loading marketplace sources…</p>}
    {market.isError && <QueryErrorState error={market.error} action="load Marketplace" onRetry={() => void market.refetch()} />}
    {mutate.error && !addOpen && !detail && !confirmRemoveSource && <p role="alert" className="text-sm text-destructive">{describeError(mutate.error).body}</p>}
    <section aria-label="Marketplace sources" className="grid gap-3 md:grid-cols-2">
      {market.data?.sources.map(source => <div key={source.id} className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <a className="flex min-w-0 items-center gap-2 break-all text-sm font-medium hover:underline" href={source.repositoryUrl} target="_blank" rel="noreferrer">
            <GitBranch className="size-4 shrink-0 text-muted-foreground" />{source.repositoryUrl.replace("https://github.com/", "")}
          </a>
          <Button size="sm" variant="outline" disabled={mutate.isPending} onClick={() => mutate.mutate(() => pluginMarketplaceApi.refresh(companyId, source.id))}>
            <RefreshCw className="size-4" /> {source.commitSha ? "Refresh" : "Load catalog"}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span><span className="font-mono">{source.ref}{source.commitSha && ` · ${source.commitSha.slice(0, 7)}`}</span>
            {source.refreshedAt && ` · refreshed ${timeAgo(source.refreshedAt)}`}</span>
          <button className="underline" onClick={() => { mutate.reset(); setConfirmRemoveSource(source.id); }}>Remove source</button>
        </div>
      </div>)}
    </section>
    {mutate.isPending && !addOpen && !detail && !confirmRemoveSource && <p role="status" className="text-sm text-muted-foreground">Updating marketplace source…</p>}
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-48 flex-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input className="pl-9" aria-label="Search plugins" placeholder="Search plugins" value={search} onChange={event => setSearch(event.target.value)} />
      </div>
      <select className="h-9 rounded-md border border-input bg-background px-3 text-sm" aria-label="Category" value={category} onChange={event => setCategory(event.target.value)}>
        <option value="">All categories</option>
        {categories.map(value => <option key={value}>{value}</option>)}
      </select>
      <select className="h-9 rounded-md border border-input bg-background px-3 text-sm" aria-label="Source" value={sourceFilter} onChange={event => setSourceFilter(event.target.value)}>
        <option value="">All sources</option>
        {market.data?.sources.map(source => <option value={source.id} key={source.id}>{source.repositoryUrl.replace("https://github.com/", "")}</option>)}
      </select>
    </div>
    {market.isSuccess && !visible.length && <p className="text-sm text-muted-foreground">
      {previews.length ? "No plugins match these filters." : "Load a marketplace catalog to browse its plugins."}
    </p>}
    <section aria-label="Plugins" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {visible.map(item => {
        const { plugin, pack } = item;
        return <button key={JSON.stringify([item.sourceId, plugin.name])} type="button" onClick={() => select(item)}
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-4 text-left hover:bg-accent focus-visible:outline-ring">
          <span className="flex w-full items-start justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2 break-all font-medium">
              <Package className="size-4 shrink-0 text-muted-foreground" />{plugin.name}
            </span>
            {pack && <Badge variant="secondary">Installed</Badge>}
          </span>
          <span className="text-xs text-muted-foreground">{plugin.category} · {plugin.repositoryUrl.replace("https://github.com/", "")}</span>
          {plugin.description && <span className="line-clamp-3 text-sm text-muted-foreground">{plugin.description}</span>}
          <span className="mt-auto flex flex-wrap gap-3 pt-2 text-xs text-muted-foreground">
            {plugin.unavailable ? <span>{plugin.unavailable}</span> : <>
              <span className="inline-flex items-center gap-1"><BookOpen className="size-3" /> {plugin.skills.length} {plugin.skills.length === 1 ? "skill" : "skills"}</span>
              <span className="inline-flex items-center gap-1"><Plug className="size-3" /> {plugin.mcpServers.length} {plugin.mcpServers.length === 1 ? "MCP server" : "MCP servers"}</span>
              {plugin.omitted.length > 0 && <span>{plugin.omitted.length} not imported</span>}
            </>}
          </span>
          {plugin.updatedAt && <span className="text-xs text-muted-foreground">Updated {timeAgo(plugin.updatedAt)}</span>}
        </button>;
      })}
    </section>
    <Dialog open={addOpen} onOpenChange={open => { if (!mutate.isPending) setAddOpen(open); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Add marketplace source</DialogTitle><DialogDescription>Choose a GitHub repository and branch, tag, or commit.</DialogDescription></DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={event => {
          event.preventDefault();
          mutate.mutate(async () => {
            await pluginMarketplaceApi.add(companyId, { repositoryUrl, ref });
            setAddOpen(false);
            setRepositoryUrl("");
            setRef("main");
          });
        }}>
          <label className="flex flex-col gap-2 text-sm">GitHub repository<Input type="url" required value={repositoryUrl} onChange={event => setRepositoryUrl(event.target.value)} placeholder="https://github.com/owner/repository" /></label>
          <label className="flex flex-col gap-2 text-sm">Git ref<Input required value={ref} onChange={event => setRef(event.target.value)} /></label>
          {mutate.error && <p role="alert" className="text-sm text-destructive">{describeError(mutate.error).body}</p>}
          <DialogFooter className="sm:justify-between">
            <Button type="button" variant="ghost" disabled={mutate.isPending} onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={mutate.isPending}>{mutate.isPending ? "Loading catalog…" : "Add source"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(confirmRemoveSource)} onOpenChange={open => { if (!open && !mutate.isPending) setConfirmRemoveSource(null); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Remove marketplace source?</DialogTitle><DialogDescription>Uninstall its packs before removing the source.</DialogDescription></DialogHeader>
        {mutate.error && <p role="alert" className="text-sm text-destructive">{describeError(mutate.error).body}</p>}
        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" disabled={mutate.isPending} onClick={() => setConfirmRemoveSource(null)}>Cancel</Button>
          <Button variant="destructive" disabled={mutate.isPending} onClick={() => confirmRemoveSource && mutate.mutate(async () => {
            await pluginMarketplaceApi.removeSource(companyId, confirmRemoveSource);
            setSourceFilter(current => current === confirmRemoveSource ? "" : current);
            setConfirmRemoveSource(null);
          })}>Remove source</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(detail)} onOpenChange={open => { if (!open && !mutate.isPending && !assign.isPending) select(null); }}>
      {detail && <DialogContent className="max-h-dvh overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{detail.plugin.name}</DialogTitle>
          <DialogDescription>{detail.plugin.description || detail.plugin.repositoryUrl}</DialogDescription>
        </DialogHeader>
        {detail.plugin.commitSha && <p className="text-xs text-muted-foreground">Pinned to <a className="font-mono underline" href={`${detail.plugin.repositoryUrl}/commit/${detail.plugin.commitSha}`} target="_blank" rel="noreferrer">{detail.plugin.commitSha.slice(0, 12)}</a></p>}
        {detail.plugin.unavailable && <p role="status" className="text-sm text-muted-foreground">{detail.plugin.unavailable}</p>}
        {detail.plugin.skills.length > 0 && <ImportPreviewSection title="Skills">
          {detail.plugin.skills.map(filename => <li className="break-all px-3 py-2 text-sm" key={filename}>{filename.split("/").at(-2)}</li>)}
        </ImportPreviewSection>}
        {detail.plugin.mcpServers.length > 0 && <ImportPreviewSection title="MCP servers">
          {detail.plugin.mcpServers.map(server => {
            const connectionId = detail.pack?.connections.find(item => item.name === server.name)?.id;
            const current = connections.data?.connections.find(connection => connection.id === connectionId);
            const setup = new URLSearchParams({ resume: connectionId ?? "", link: server.url ?? "", name: server.name });
            return <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm" key={server.name}>
              <span className="break-all">{server.name}</span>
              {connectionId && current?.status !== "archived"
                ? current && current.status !== "draft"
                  ? <Link className="underline" to={`/apps/${connectionId}/permissions`}>View connection</Link>
                  : <Link className="underline" to={`/apps/byo?${setup}`}>Review connection</Link>
                : server.url && !detail.pack ? <span className="text-muted-foreground">Draft for board review</span>
                : <Link className="underline" to="/apps">Needs connecting</Link>}
            </li>;
          })}
        </ImportPreviewSection>}
        {detail.plugin.omitted.length > 0 && <ImportPreviewSection title="Not imported">
          {detail.plugin.omitted.map(item => <li className="px-3 py-2 text-sm" key={item}>{item}</li>)}
        </ImportPreviewSection>}
        {detail.pack && detail.pack.skillKeys.length > 0 && <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-medium">Assign to agents</legend>
          {agents.isPending && <p role="status" className="text-sm text-muted-foreground">Loading agents…</p>}
          {agents.isError && <p role="alert" className="text-sm text-destructive">{describeError(agents.error).body}</p>}
          <div className="flex max-h-32 flex-col gap-2 overflow-y-auto">
            {agents.data?.filter(agent => agent.status !== "terminated").map(agent => <label className="flex items-center gap-2 text-sm" key={agent.id}>
              <input type="checkbox" checked={agentIds.includes(agent.id)} onChange={event => {
                const checked = event.target.checked;
                setNotice("");
                setAgentIds(ids => checked ? [...ids, agent.id] : ids.filter(id => id !== agent.id));
              }} />{agent.name}
            </label>)}
          </div>
          <Button className="self-start" variant="outline" disabled={!agentIds.length || assign.isPending || mutate.isPending}
            onClick={() => detail.pack && assign.mutate(detail.pack)}>Assign all pack skills</Button>
        </fieldset>}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        {confirmUninstall && <p className="text-sm">Remove the skills and connections owned by this pack? Detach any assigned skills first.</p>}
        {(assign.error || mutate.error) && <p role="alert" className="text-sm text-destructive">{describeError(assign.error ?? mutate.error).body}</p>}
        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" disabled={mutate.isPending || assign.isPending} onClick={() => confirmUninstall ? setConfirmUninstall(false) : select(null)}>{confirmUninstall ? "Cancel" : "Close"}</Button>
          {detail.pack
            ? <Button variant="destructive" disabled={mutate.isPending || assign.isPending} onClick={() => {
              if (!confirmUninstall) setConfirmUninstall(true);
              else mutate.mutate(async () => {
                await pluginMarketplaceApi.uninstall(companyId, detail.pack!.id);
                setConfirmUninstall(false);
              });
            }}>{confirmUninstall ? "Confirm uninstall" : "Uninstall"}</Button>
            : <Button disabled={mutate.isPending || !!detail.plugin.unavailable || !detail.plugin.commitSha} onClick={() => mutate.mutate(() =>
              pluginMarketplaceApi.install(companyId, { sourceId: detail.sourceId, name: detail.plugin.name, commitSha: detail.plugin.commitSha! }))}>
              {mutate.isPending ? "Installing…" : "Install pack"}
            </Button>}
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </main>;
}
