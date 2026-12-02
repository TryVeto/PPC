import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Agent, AgentType } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { NativeSelect } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";

export function AgentTypeSetting({ agent, disabled }: { agent: Agent; disabled?: boolean }) {
  const client = useQueryClient();
  const update = useMutation({
    mutationFn: (agentType: AgentType) => agentsApi.update(agent.id, { agentType }, agent.companyId),
    onSuccess: () => Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.agents.list(agent.companyId) }),
      client.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) }),
      client.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.urlKey) }),
      client.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(agent.id) }),
    ]),
  });
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-wrap items-center gap-3 text-sm font-medium">
        Agent type
        <NativeSelect
          value={update.isPending ? update.variables : agent.agentType ?? "primary"}
          disabled={disabled || update.isPending}
          onChange={event => update.mutate(event.currentTarget.value as AgentType)}
        >
          <option value="primary">Primary</option>
          <option value="subagent">Subagent</option>
        </NativeSelect>
      </label>
      {update.error && <p role="alert" className="text-sm text-destructive">{describeError(update.error).body}</p>}
    </div>
  );
}
