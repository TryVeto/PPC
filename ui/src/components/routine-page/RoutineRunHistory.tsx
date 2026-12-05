import { queryOptions, useQuery } from "@tanstack/react-query";
import { Activity, ChevronRight, Search } from "lucide-react";
import { routinesApi } from "@/api/routines";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { StatusBadge } from "@/components/StatusBadge";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { formatDateTime, formatDurationMs } from "@/lib/utils";

export const LOOP_RUN_HISTORY_LIMIT = 200;

export function loopRunHistoryQuery(routineId: string) {
  return queryOptions({
    queryKey: [...queryKeys.routines.runs(routineId), "audit"],
    queryFn: () => routinesApi.listRuns(routineId, LOOP_RUN_HISTORY_LIMIT),
  });
}

export function RoutineRunHistory({ routineId, issueLinkState }: { routineId: string; issueLinkState?: unknown }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const search = searchParams.get("runSearch") ?? "";
  const query = useQuery(loopRunHistoryQuery(routineId));
  const view = useQueryView(query);

  if (view.kind === "loading" || view.kind === "reconnecting") {
    return <p role="status" className="border-y border-border py-14 text-center text-sm text-muted-foreground">Loading loop runs…</p>;
  }
  if (view.kind === "error") {
    return <QueryErrorState error={view.error} action="load loop runs" onRetry={view.retry} retrying={view.isFetching} />;
  }

  const runs = view.data ?? [];
  if (runs.length === 0) return <EmptyState icon={Activity} message="No loop runs yet." />;

  const searchTerms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visibleRuns = runs.filter((run) => {
    const searchableText = [
      run.linkedIssue?.title, run.linkedIssue?.identifier, run.trigger?.label,
      run.source, run.status, run.failureReason,
    ].join(" ").replaceAll("_", " ").toLowerCase();
    return searchTerms.every((term) => searchableText.includes(term));
  });

  return (
    <section aria-label="Loop runs" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-sm tabular-nums text-muted-foreground">
          {searchTerms.length > 0 && `${visibleRuns.length} of `}
          {runs.length}{runs.length === LOOP_RUN_HISTORY_LIMIT ? " most recent" : " recent"} {runs.length === 1 ? "run" : "runs"}
        </p>
        <ToolbarSearch
          query={search}
          label="Search runs"
          placeholder="Search runs…"
          onQueryChange={(value) => setSearchParams((current) => {
            const next = new URLSearchParams(current);
            if (value) next.set("runSearch", value);
            else next.delete("runSearch");
            return next;
          }, { replace: true })}
        />
      </div>
      {visibleRuns.length === 0 ? <EmptyState icon={Search} message="No runs match your search." /> : (
        <ul className="divide-y divide-border border-y border-border" aria-label="Loop runs">
          {visibleRuns.map((run) => {
            const source = run.source.replaceAll("_", " ");
            const title = run.linkedIssue?.title ?? run.trigger?.label ?? `${source} run`;
            const elapsed = run.completedAt
              ? new Date(run.completedAt).getTime() - new Date(run.triggeredAt).getTime()
              : null;
            return (
              <li key={run.id} className="min-w-0">
                <details className="group">
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-2 py-3 text-sm hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground group-open:rotate-90" aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words font-medium first-letter:uppercase">{title}</span>
                    <StatusBadge status={run.status} />
                    <time className="ml-6 text-xs tabular-nums text-muted-foreground sm:ml-auto" dateTime={new Date(run.triggeredAt).toISOString()}>
                      {formatDateTime(run.triggeredAt)}
                    </time>
                  </summary>
                  <dl className="grid gap-3 px-8 pb-4 pt-1 text-sm sm:grid-cols-2">
                    <div>
                      <dt className="text-xs text-muted-foreground">Triggered by</dt>
                      <dd className="break-words first-letter:uppercase">{run.trigger?.label ? `${source} · ${run.trigger.label}` : source}</dd>
                    </div>
                    {run.completedAt && elapsed !== null && Number.isFinite(elapsed) && elapsed >= 0 && (
                      <div>
                        <dt className="text-xs text-muted-foreground">Elapsed since trigger</dt>
                        <dd className="tabular-nums">{formatDurationMs(elapsed)}</dd>
                      </div>
                    )}
                    {run.linkedIssue && (
                      <div className="min-w-0 sm:col-span-2">
                        <dt className="text-xs text-muted-foreground">Task</dt>
                        <dd>
                          <Link to={`/issues/${run.linkedIssue.identifier ?? run.linkedIssue.id}`} state={issueLinkState} className="break-words underline underline-offset-4">
                            {[run.linkedIssue.identifier, run.linkedIssue.title].filter(Boolean).join(" · ")}
                          </Link>
                        </dd>
                      </div>
                    )}
                    {run.failureReason && (
                      <div className="min-w-0 sm:col-span-2">
                        <dt className="text-xs text-muted-foreground">Failure reason</dt>
                        <dd className="whitespace-pre-wrap break-words">{run.failureReason}</dd>
                      </div>
                    )}
                  </dl>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
