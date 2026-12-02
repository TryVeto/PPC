import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { heartbeatsApi, type LiveRunForIssue } from "@/api/heartbeats";
import { isWaitingToStart } from "@/lib/agent-queue-wait";
import { queryKeys } from "@/lib/queryKeys";
import { usePublishSharedQueryData, useSharedPollingQuery } from "./useSharedPolling";

function companyLiveRunsQuery(companyId: string | null) {
  return {
    queryKey: queryKeys.liveRuns(companyId ?? ""),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!),
  };
}

export function useCompanyLiveRuns(companyId: string | null) {
  const query = companyLiveRunsQuery(companyId);
  const shared = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs",
    queryKey: query.queryKey,
    enabled: !!companyId,
    // LiveUpdatesProvider keeps this cache current and reconciles on reconnect.
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data, dataUpdatedAt } = useQuery({
    ...query,
    enabled: shared.enabled,
    refetchInterval: shared.refetchInterval,
  });
  usePublishSharedQueryData(shared, data, dataUpdatedAt);
}

export function useCachedCompanyLiveRuns(companyId: string | null) {
  return useQuery({
    ...companyLiveRunsQuery(companyId),
    enabled: false,
  }).data;
}

export function isWorkingRun(run: Pick<LiveRunForIssue, "status" | "startedAt">) {
  return run.status === "running" || (run.status === "queued" && !isWaitingToStart(run));
}

export function useWorkingAgentIds(companyId: string | null) {
  const runs = useCachedCompanyLiveRuns(companyId);
  return useMemo(() => new Set((runs ?? []).filter(isWorkingRun).map(run => run.agentId)), [runs]);
}
