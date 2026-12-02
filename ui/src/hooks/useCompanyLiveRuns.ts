import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { heartbeatsApi, type LiveRunForIssue } from "@/api/heartbeats";
import { isWaitingToStart } from "@/lib/agent-queue-wait";
import { queryKeys } from "@/lib/queryKeys";

/** WorkStatusProvider supplies this query. Chat surfaces observe the same cache. */
export function useCachedCompanyLiveRuns(companyId: string | null) {
  return useQuery({
    queryKey: queryKeys.liveRuns(companyId ?? ""),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!),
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
