import type { Agent } from "@paperclipai/shared";
import type { InlineEntityOption } from "@/components/InlineEntitySelector";
import { assigneeValueFromSelection } from "./assignees";
import { companyDefaultAgent, isPrimaryAgent } from "./agent-chat-targets";
import { isAgentTaskTarget } from "./company-members";
import { sortAgentsByRecency } from "./recent-assignees";

/**
 * The Dashboard's chat composer (experimental, `enableResponsibilities`):
 * which agents it can start a chat with, and which one it starts on.
 */

type ChatAgent = Pick<Agent, "id" | "name" | "status" | "createdAt"> & Partial<Pick<Agent, "role" | "title" | "orgChainHealth" | "agentType" | "isDefault">>;

/** Agents a chat can be started with: primary agents the task composer can assign. */
export function chatTargetAgents<T extends ChatAgent>(agents: readonly T[]): T[] {
  return agents.filter((agent) => isPrimaryAgent(agent) && isAgentTaskTarget(agent));
}

/**
 * The company default, then the earliest available primary agent.
 */
export function defaultChatAgent<T extends ChatAgent>(agents: readonly T[]): T | null {
  const targets = chatTargetAgents(agents);
  const companyDefault = companyDefaultAgent(targets);
  if (companyDefault) return companyDefault;
  let first: T | null = null;
  for (const agent of targets) {
    if (!first) {
      first = agent;
      continue;
    }
    const at = new Date(agent.createdAt).getTime();
    const firstAt = new Date(first.createdAt).getTime();
    if (at < firstAt || (at === firstAt && agent.id < first.id)) first = agent;
  }
  return first;
}

/** The picker's options, in the task composer's order (recently chosen first) and value format ("agent:<id>"). */
export function chatAgentOptions(agents: readonly ChatAgent[], recentAgentIds: readonly string[]): InlineEntityOption[] {
  return sortAgentsByRecency(chatTargetAgents(agents), [...recentAgentIds]).map((agent) => ({
    id: assigneeValueFromSelection({ assigneeAgentId: agent.id }),
    label: agent.name,
    searchText: `${agent.name} ${agent.role ?? ""} ${agent.title ?? ""}`,
  }));
}

/** The agent id in a picker value ("agent:<id>"), or null. */
export function agentIdFromChatValue(value: string | null | undefined): string | null {
  return value?.startsWith("agent:") ? value.slice("agent:".length) || null : null;
}
