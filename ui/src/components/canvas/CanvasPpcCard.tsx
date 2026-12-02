import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import type { CanvasCard } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { StatusIcon } from "@/components/StatusIcon";
import { Link } from "@/lib/router";
import { canvasCardLabels, loadCanvasCard } from "./canvas-cards";

export function CanvasPpcCard({ companyId, userId, card, agentName }: {
  companyId: string; userId: string | null; card: CanvasCard; agentName?: string;
}) {
  const query = useQuery({
    queryKey: ["canvas-card", companyId, userId, card.kind, card.id],
    queryFn: () => loadCanvasCard(companyId, card),
    staleTime: 20_000,
    retry: false,
  });
  const label = canvasCardLabels[card.kind];
  const content = <>
    <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
      <span>{label}</span>
      {query.data && <ArrowUpRight className="size-4 shrink-0" aria-hidden />}
    </div>
    <div className="line-clamp-2 text-sm font-medium">
      {query.isPending ? "Loading…" : query.data?.title ?? `${label} unavailable`}
    </div>
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {query.data?.status && (card.kind === "issue" || card.kind === "chat"
        ? <><StatusIcon status={query.data.status} /><span>{query.data.status.replaceAll("_", " ")}</span></>
        : <Badge variant="secondary">{query.data.status.replaceAll("_", " ")}</Badge>)}
      {agentName && <span className="ml-auto truncate" title={agentName}>{agentName}</span>}
    </div>
  </>;
  const className = "flex size-full flex-col justify-between gap-1 overflow-hidden rounded-md border border-border bg-card p-3 text-card-foreground";
  return query.data
    ? <Link to={query.data.href} disableIssueQuicklook className={`${className} hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring`} onPointerDown={event => event.stopPropagation()}>{content}</Link>
    : <div className={className}>{content}</div>;
}
