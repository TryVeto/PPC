import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { useLocation, useNavigate } from "@/lib/router";
import { Tabs } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { agentsApi } from "../api/agents";
import { useAccountSessionQuery } from "../api/companies-query";
import { ApprovalQueueRow, BoardApprovalRow } from "../components/ApprovalQueueRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { PageTabBar } from "../components/PageTabBar";
import { QueryErrorState } from "../components/QueryView";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useApprovalQueue } from "../hooks/useApprovalQueue";
import { queryKeys } from "../lib/queryKeys";

export function Approvals() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const navigate = useNavigate();
  const location = useLocation();
  const tab = location.pathname.endsWith("/all") ? "all" : "pending";
  const session = useAccountSessionQuery();
  const { entries, attention, board, tools, userId, accountReady } = useApprovalQueue(selectedCompanyId);
  useEffect(() => {
    setBreadcrumbs([{ label: "Approvals" }]);
  }, [setBreadcrumbs]);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && accountReady,
  });
  const agentMap = useMemo(() => new Map(agents?.map((agent) => [agent.id, agent])), [agents]);
  const otherBoardRequests = useMemo(() => (board.data ?? [])
    .filter((approval) => approval.status !== "pending" || approval.type === "budget_override_required")
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()), [board.data]);

  if (!selectedCompanyId) {
    return <p className="text-sm text-muted-foreground">Select an organization first.</p>;
  }

  if (!accountReady && session.isError) {
    return <QueryErrorState size="page" error={session.error} action="load approvals" onRetry={() => void session.refetch()} retrying={session.isFetching} />;
  }

  const sources = [
    { label: "approval requests", query: attention },
    { label: "board approvals", query: board },
    { label: "tool reviews", query: tools },
  ];
  const loading = !accountReady || sources.some(({ query }) => query.isLoading);
  const errors = sources.filter(({ query }) => query.isError && query.data === undefined);

  return (
    <div className="space-y-4">
      <Tabs value={tab} onValueChange={(value) => navigate(value === "all" ? "/approvals/all" : "/approvals")}>
        <PageTabBar
          value={tab}
          onValueChange={(value) => navigate(value === "all" ? "/approvals/all" : "/approvals")}
          items={[
            { value: "pending", label: <>Pending{entries.length > 0 && <Badge variant="secondary" className="ml-1.5">{entries.length}</Badge>}</> },
            { value: "all", label: "All" },
          ]}
        />
      </Tabs>

      {loading ? <PageSkeleton variant="approvals" /> : (
        <>
          {errors.map(({ label, query }) => (
            <QueryErrorState key={label} error={query.error} action={`load ${label}`} onRetry={() => void query.refetch()} retrying={query.isFetching} />
          ))}
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
            {entries.map((entry) => (
              <ApprovalQueueRow key={entry.key} entry={entry} companyId={selectedCompanyId} agentMap={agentMap} userId={userId} />
            ))}
          </div>

          {!entries.length && !errors.length && (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
              <ShieldCheck className="size-8 text-muted-foreground" aria-hidden />
              <p className="text-sm text-muted-foreground">Nothing waiting for approval.</p>
            </div>
          )}

          {tab === "all" && otherBoardRequests.length > 0 && (
            <section className="grid grid-cols-[minmax(0,1fr)] gap-3" aria-label="Board approval records">
              <h2 className="text-sm font-medium text-muted-foreground">Board approval records</h2>
              {otherBoardRequests.map((approval) => (
                <BoardApprovalRow key={approval.id} approval={approval} agent={agentMap.get(approval.requestedByAgentId ?? "")} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
