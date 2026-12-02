import type { Agent } from "@paperclipai/shared";
import { useQuery } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { isWorkingRun, useCachedCompanyLiveRuns } from "@/hooks/useCompanyLiveRuns";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { agentUrl } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export function AgentChatHeader({ agent, chatIssueId }: {
  agent: Pick<Agent, "id" | "companyId" | "name" | "urlKey">;
  chatIssueId: string | null;
}) {
  const runs = useCachedCompanyLiveRuns(agent.companyId);
  const workingRuns = runs?.filter(run => run.agentId === agent.id && isWorkingRun(run));
  const taskId = workingRuns?.find(run => run.issueId && run.issueId !== chatIssueId)?.issueId;
  const { data: task } = useQuery({
    queryKey: queryKeys.issues.detail(taskId ?? ""),
    queryFn: ({ signal }) => issuesApi.get(taskId!, { signal }),
    enabled: !!taskId,
    staleTime: 30_000,
  });
  const taskRef = task?.companyId === agent.companyId && !task.conversationAgentId ? task.identifier : null;

  return (
    <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="truncate text-sm font-semibold">{agent.name}</h1>
        <div className="truncate text-xs text-muted-foreground">
          {task && taskRef ? (
            <Link to={`/issues/${encodeURIComponent(taskRef)}`} issuePrefetch={task}
              className="hover:text-foreground hover:underline focus-visible:underline">
              Working on {taskRef} · {task.title}
            </Link>
          ) : workingRuns?.length ? "Working" : "Idle"}
        </div>
      </div>
      <Button asChild size="sm" variant="ghost">
        <Link to={`${agentUrl(agent)}/configuration`}>Edit agent</Link>
      </Button>
    </header>
  );
}
