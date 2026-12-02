import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PanelsTopLeft, Plus } from "lucide-react";
import { useAccountIdentity } from "@/api/companies-query";
import { canvasesApi, canvasQueries } from "@/api/canvases";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { formatDate } from "@/lib/utils";
import { Link, useNavigate, useParams } from "@/lib/router";

export function useCanvasCompany() {
  const { companies } = useCompany();
  const { companyPrefix } = useParams();
  return companies.find(company => company.issuePrefix.toUpperCase() === companyPrefix?.toUpperCase())?.id ?? null;
}

export default function Canvases() {
  const companyId = useCanvasCompany();
  const { userId, current } = useAccountIdentity();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => setBreadcrumbs([{ label: "Canvas" }]), [setBreadcrumbs]);
  return companyId && current ? <CanvasList key={`${companyId}:${userId}`} companyId={companyId} userId={userId} /> : null;
}

function CanvasList({ companyId, userId }: { companyId: string; userId: string | null }) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const navigate = useNavigate();
  const client = useQueryClient();
  const key = [...canvasQueries.list(companyId), userId];
  const list = useQuery({ queryKey: key, queryFn: () => canvasesApi.list(companyId) });
  const create = useAccountBoundMutation({
    mutationFn: (name: string) => canvasesApi.create(companyId, name),
    onSuccess: canvas => {
      client.setQueryData([...canvasQueries.get(companyId, canvas.id), userId], canvas);
      void client.invalidateQueries({ queryKey: key });
      navigate(`/canvases/${canvas.id}`);
    },
  });

  const close = () => {
    if (create.isPending) return;
    setCreating(false);
    setTitle("");
    create.reset();
  };

  return <section className="flex flex-col gap-4">
    <header className="flex items-center justify-between gap-3">
      <h1 className="text-xl font-semibold">Canvas</h1>
      <Button type="button" onClick={() => setCreating(true)}><Plus aria-hidden /> New canvas</Button>
    </header>
    {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading canvases…</p>}
    {list.error && <QueryErrorState error={list.error} onRetry={() => void list.refetch()} />}
    {list.data?.length === 0 && <EmptyState icon={PanelsTopLeft} message="Create a canvas to lay out work with your agents." />}
    {!!list.data?.length && <ul className="divide-y divide-border rounded-lg border border-border">
      {list.data.map(canvas => <li key={canvas.id}>
        <Link to={`/canvases/${canvas.id}`} className="flex items-center gap-3 px-3 py-3 hover:bg-accent">
          <PanelsTopLeft className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{canvas.title}</span>
          <time dateTime={canvas.updatedAt} className="shrink-0 font-mono text-xs text-muted-foreground">
            {formatDate(canvas.updatedAt)}
          </time>
        </Link>
      </li>)}
    </ul>}
    {creating && <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent aria-describedby={undefined}>
        <form className="flex flex-col gap-4" onSubmit={event => {
          event.preventDefault();
          if (title.trim() && !create.isPending) create.mutate(title.trim());
        }}>
          <DialogHeader><DialogTitle>New canvas</DialogTitle></DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="new-canvas-title">Title</Label>
            <Input id="new-canvas-title" value={title} maxLength={200} onChange={event => setTitle(event.target.value)} autoFocus />
          </div>
          {create.error && <p role="alert" className="text-sm text-destructive">{create.error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={create.isPending}>Cancel</Button>
            <Button type="submit" disabled={!title.trim() || create.isPending}>Create canvas</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
  </section>;
}
