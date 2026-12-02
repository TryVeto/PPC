import type { WorkStatus } from "@/context/WorkStatusContext";
import { cn } from "@/lib/utils";
import { Badge } from "./ui/badge";
import { RunningStatus } from "./StatusBadge";

export function WorkStatusIndicator({ status, dot = false }: { status: WorkStatus; dot?: boolean }) {
  const { needsAttention, working } = status;
  const label = needsAttention > 0 ? `${needsAttention} need attention` : working ? "Running" : "Idle";
  if (needsAttention > 0 && !dot) {
    return <Badge role="img" aria-label={label} title={label}
      className="bg-(--status-agent-error) px-1.5 py-0 font-mono text-(length:--text-micro) tabular-nums text-background">
      {needsAttention}
    </Badge>;
  }
  if (working && needsAttention === 0 && !dot) return <RunningStatus />;
  return <span role="img" aria-label={label} title={label} className={cn("size-2 shrink-0 rounded-full",
    needsAttention > 0 ? "bg-(--status-agent-error)" : working ? "bg-(--status-agent-running)" : "bg-(--status-agent-idle)")} />;
}
