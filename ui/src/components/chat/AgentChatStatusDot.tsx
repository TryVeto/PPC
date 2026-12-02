import type { AgentStatus } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { RunningStatus } from "../StatusBadge";

const appearances = {
  idle: { label: "Idle", className: "bg-(--status-agent-idle)" },
  paused: { label: "Paused", className: "bg-(--status-agent-paused)" },
  error: { label: "Error", className: "bg-(--status-agent-error)" },
  terminated: { label: "Terminated", className: "bg-(--status-agent-idle)" },
  pending_approval: { label: "Awaiting approval", className: "bg-(--status-agent-idle)" },
};

export function AgentChatStatusDot({ status, working }: { status: AgentStatus; working: boolean }) {
  if (working) return <RunningStatus />;
  const appearance = appearances[status === "active" || status === "running" ? "idle" : status];
  return <span role="img" aria-label={appearance.label} title={appearance.label}
    className={cn("inline-block size-2 shrink-0 rounded-full", appearance.className)} />;
}
