import { useQuery } from "@tanstack/react-query";
import { goalsApi } from "../api/goals";
import { queryKeys } from "../lib/queryKeys";

export function useRunnerGoals(companyId: string | null | undefined) {
  return useQuery({
    queryKey: queryKeys.goals.runnerGoals(companyId!),
    queryFn: () => goalsApi.listRunnerGoals(companyId!),
    enabled: !!companyId,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

export function useRunnerGoalsAttentionCount(companyId: string | null | undefined) {
  const { data } = useRunnerGoals(companyId);
  return data?.filter(({ group }) => group === "needs_you" || group === "needs_attention").length ?? 0;
}
