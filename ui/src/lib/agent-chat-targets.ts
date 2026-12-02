import type { Agent } from "@paperclipai/shared";

export function isPrimaryAgent(agent: Pick<Agent, "agentType">): boolean {
  return agent.agentType !== "subagent";
}

export function companyDefaultAgent<T extends Pick<Agent, "agentType" | "isDefault" | "status">>(agents: readonly T[]): T | undefined {
  return agents.find(agent => agent.isDefault && isPrimaryAgent(agent)
    && agent.status !== "terminated" && agent.status !== "pending_approval");
}
