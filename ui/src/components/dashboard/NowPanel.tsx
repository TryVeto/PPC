import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompactIssue, HeartbeatRun } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { RunningStatus } from "../StatusBadge";
import { Button } from "@/components/ui/button";
import { useRetryNowMutation } from "@/hooks/useRetryNowMutation";
import { formatMonitorOffset } from "@/lib/issue-monitor";
import { matchesRunFilter } from "./run-log-data";
import { Panel } from "@/components/Panel";
import { QueryView } from "@/components/QueryView";
import { useAttentionViewFeed } from "@/hooks/useAttentionViews";
import { usePublishSharedQueryData, useSharedPollingQuery } from "@/hooks/useSharedPolling";
import { attentionTaskRef } from "@/lib/attention";
import { coordinatorCardTitle } from "@/lib/coordinator-attention";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn, formatCents } from "@/lib/utils";
import { needsYouItems, runLatestLine, workingRuns } from "@/pages/Dashboard";

const LIVE_INTERVAL = 5_000;
const WORKING_LIMIT = 8;
const attentionDateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

export function useDashboardLiveRuns(companyId: string) {
  const queryKey = [...queryKeys.liveRuns(companyId), "home", { distinctTasks: true }] as const;
  const shared = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs:home",
    queryKey,
    refetchInterval: LIVE_INTERVAL,
  });
  const query = useQuery({
    queryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId, { distinctTasks: true }),
    refetchInterval: shared.refetchInterval,
  });
  usePublishSharedQueryData(shared, query.data, query.dataUpdatedAt);
  return query;
}

type LiveRunsQuery = ReturnType<typeof useDashboardLiveRuns>;

export function LiveIndicator({ query }: { query: LiveRunsQuery }) {
  const updatedAt = query.dataUpdatedAt;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!updatedAt) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [updatedAt]);

  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1_000));
  const live = updatedAt > 0 && !query.isError && seconds < 15;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", live ? "bg-(--rf-live)" : "bg-muted-foreground")} />
      {live ? "Live" : query.isError || updatedAt ? "Updates delayed" : "Connecting"}
      {updatedAt > 0 && <span>· updated {seconds}s ago</span>}
    </span>
  );
}

export function NowPanel({ companyId, liveRuns, issueById, history }: {
  companyId: string;
  liveRuns: LiveRunsQuery;
  issueById: ReadonlyMap<string, CompactIssue>;
  history: HeartbeatRun[] | undefined;
}) {
  const runById = useMemo(() => new Map(history?.map((run) => [run.id, run])), [history]);
  const scheduled = useMemo(() => (history ?? []).filter((run) =>
    run.status === "scheduled_retry" && run.issueId && run.scheduledRetryAt && run.retryOfRunId,
  ).slice(0, WORKING_LIMIT), [history]);
  const working = useMemo(() => workingRuns(liveRuns.data ?? []), [liveRuns.data]);
  const shown = useMemo(() => working.slice(0, WORKING_LIMIT), [working]);
  const issueIds = useMemo(
    () => [...new Set(shown.flatMap((run) => run.issueId ? [run.issueId] : []))],
    [shown],
  );
  // One batched read for every task shown, instead of one request per task.
  const costs = useQuery({
    queryKey: [...queryKeys.costs(companyId), "by-issue", issueIds],
    queryFn: ({ signal }) => costsApi.byIssue(companyId, issueIds, signal),
    enabled: issueIds.length > 0,
    staleTime: 15_000,
    refetchInterval: 15_000,
  });
  const costsById = new Map((costs.data ?? []).map((summary) => [summary.issueId, summary]));

  return (
    <Panel title="Now" className="bg-card" right={working.length > WORKING_LIMIT && (
      <Link to="/dashboard/live" className="text-xs text-muted-foreground hover:underline">All {working.length} runs</Link>
    )}>
      <div className="border-t border-border">
        <QueryView query={liveRuns} action="load live runs">
          {() => shown.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Nothing running. Agents pick up the next task on their next heartbeat.</p>
          ) : (
            <ul className="divide-y divide-border">
              {shown.map((run) => {
                const issue = run.issueId ? issueById.get(run.issueId) : undefined;
                const spend = run.issueId ? costsById.get(run.issueId)?.costCents : undefined;
                const running = run.status === "running";
                const latest = runLatestLine(run);

                return (
                  <li key={run.id}>
                    <Link to={issue ? `/issues/${issue.identifier ?? issue.id}` : `/agents/${run.agentId}/runs/${run.id}`}
                      className="flex items-start gap-2.5 px-4 py-3 text-sm text-inherit no-underline transition-colors hover:bg-accent/50"
                    >
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="break-words font-medium">{issue?.title ?? run.triggerDetail ?? "Agent run"}</span>
                        <span className="flex flex-wrap items-baseline gap-x-1.5 text-xs tabular-nums text-muted-foreground">
                          {running ? <RunningStatus /> : <span className="text-(--rf-held)">Queued</span>}
                          <span>{run.agentName} · {timeAgo(run.startedAt ?? run.createdAt)}
                            {spend !== undefined && ` · ${formatCents(spend)} so far`}
                          </span>
                        </span>
                        {latest && <span className="line-clamp-2 break-words text-xs text-muted-foreground" title={latest}>Latest: {latest}</span>}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </QueryView>
      </div>
      {scheduled.length > 0 && (
        <ul className="divide-y divide-border border-t border-border">
          {scheduled.map((run) => (
            <ScheduledRetry key={run.id} run={run} issue={issueById.get(run.issueId!)} previous={runById.get(run.retryOfRunId!)} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ScheduledRetry({ run, issue, previous }: { run: HeartbeatRun; issue: CompactIssue | undefined; previous: HeartbeatRun | undefined }) {
  const issueDetail = useQuery({
    queryKey: queryKeys.issues.detail(run.issueId!),
    queryFn: ({ signal }) => issuesApi.get(run.issueId!, { signal }),
    refetchInterval: 15_000,
  });
  const queryClient = useQueryClient();
  const retry = useRetryNowMutation(run.issueId);
  const schedule = issueDetail.data?.scheduledRetry;
  const canRetry = schedule?.status === "scheduled_retry" && schedule.runId === run.id;
  const promoted = retry.data?.outcome === "promoted" || retry.data?.outcome === "already_promoted";
  const title = issue?.title ?? issueDetail.data?.title ?? "Scheduled task";
  const reason = previous && matchesRunFilter(previous.status, "Failed") ? previous.error ?? previous.errorCode : null;
  const failureReason = reason ?? (canRetry ? schedule.error ?? schedule.errorCode : null);
  const due = run.scheduledRetryAt!;
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
      <div className="min-w-0 flex-1">
        <Link to={`/issues/${issue?.identifier ?? run.issueId}`} className="block break-words text-sm font-medium hover:underline">{title}</Link>
        <p className="text-xs text-muted-foreground">
          Retry{(run.scheduledRetryAttempt ?? 0) > 0 ? ` #${run.scheduledRetryAttempt! + 1}` : ""} due{" "}
          <time dateTime={new Date(due).toISOString()} title={new Date(due).toLocaleString()}>{formatMonitorOffset(due)}</time>
        </p>
        {failureReason && <p className="break-words text-xs text-(--rf-failed)">{failureReason}</p>}
      </div>
      {canRetry && (
        <Button type="button" variant="outline" size="sm" disabled={retry.isPending || promoted}
          onClick={() => retry.mutate(undefined, { onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId) });
            void queryClient.invalidateQueries({ queryKey: queryKeys.liveRuns(run.companyId) });
          } })}>
          {retry.isPending ? "Retrying…" : promoted ? "Promoted" : "Retry now"}
        </Button>
      )}
    </li>
  );
}

export function NeedsYouPanel({ companyId }: { companyId: string }) {
  const attentionFeed = useAttentionViewFeed(companyId, "mine", { refetchInterval: 60_000 });
  const needsYou = useMemo(() => needsYouItems(attentionFeed.data?.items), [attentionFeed.data?.items]);
  const { hash, key } = useLocation();
  useEffect(() => {
    if (hash !== "#needs-you") return;
    const section = document.getElementById("needs-you");
    section?.focus({ preventScroll: true });
    section?.scrollIntoView?.({ block: "start" });
  }, [hash, key]);
  return (
    <div id="needs-you" tabIndex={-1} className="scroll-mt-4 focus-visible:outline-ring">
      <Panel title="Needs you" className="border-(--rf-held)/30 bg-card" right={
      <Link to="/inbox/closed" className="inline-flex min-h-10 shrink-0 items-center text-xs text-muted-foreground hover:underline">History</Link>
    }>
      <div className="border-t border-border">
        <QueryView query={attentionFeed} action="load items that need you">
          {() => needsYou.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Nothing needs you.</p>
          ) : (
            <ul className="divide-y divide-border">
              {needsYou.map((item) => {
                const task = attentionTaskRef(item);
                const title = coordinatorCardTitle(item);
                const date = new Date(item.activityAt);
                const dateLabel = Number.isFinite(date.valueOf()) ? attentionDateFormat.format(date) : null;
                const href = item.subject.href ?? task?.href ?? "/decisions";
                return (
                  <li key={item.id}>
                    <Link to={href}
                      disableIssueQuicklook
                      className="flex min-h-10 min-w-0 items-center justify-between gap-3 px-4 py-2 text-sm text-inherit no-underline transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"
                    >
                      <span className="truncate font-medium" title={title}>{title}</span>
                      {dateLabel
                        ? <time className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground" dateTime={item.activityAt} title={date.toLocaleString()}>{dateLabel}</time>
                        : <span aria-label="Date unavailable" className="shrink-0 text-xs text-muted-foreground">—</span>}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </QueryView>
      </div>
      </Panel>
    </div>
  );
}
