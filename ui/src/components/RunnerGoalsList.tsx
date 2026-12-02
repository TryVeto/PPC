import { useMemo, useState } from "react";
import type { RunnerGoalGroup, RunnerGoalListItem } from "@paperclipai/shared";
import { EntityRow } from "./EntityRow";
import { IssueGroupHeader } from "./IssueGroupHeader";
import { Input } from "./ui/input";
import { cn, formatDurationMs, formatTokens } from "../lib/utils";

const groups = [
  { id: "needs_you", label: "Needs you", dot: "bg-(--status-task-blocked)" },
  { id: "needs_attention", label: "Needs attention", dot: "bg-(--status-task-todo)" },
  { id: "running", label: "Running", dot: "bg-(--status-task-in_progress)" },
  { id: "paused", label: "Paused", dot: "bg-(--status-task-backlog)" },
  { id: "done", label: "Done", dot: "bg-(--status-task-done)" },
] as const;

export function RunnerGoalsList({ goals }: { goals: RunnerGoalListItem[] }) {
  const [search, setSearch] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const grouped = useMemo(() => {
    const result: Partial<Record<RunnerGoalGroup, RunnerGoalListItem[]>> = {};
    const query = search.trim().toLowerCase();
    for (const goal of goals) {
      if (query && ![goal.objective, goal.lastReason, goal.agent?.name, goal.issue.identifier, goal.issue.title]
        .some((value) => value?.toLowerCase().includes(query))) continue;
      (result[goal.group] ??= []).push(goal);
    }
    return result;
  }, [goals, search]);

  return (
    <div className="flex flex-col gap-4">
      <Input
        type="search"
        aria-label="Search goals"
        placeholder="Search goals"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        className="max-w-sm"
      />
      {goals.length === 0 ? (
        <p className="text-sm text-muted-foreground">Type <code>/goal &lt;what you want done&gt;</code> in any task chat.</p>
      ) : Object.keys(grouped).length === 0 ? (
        <p className="text-sm text-muted-foreground">No goals match your search.</p>
      ) : null}
      {groups.map(({ id, label, dot }) => {
        const rows = grouped[id];
        if (!rows) return null;
        const collapsed = id === "done" && !doneOpen;
        return (
          <section key={id} aria-label={label}>
            <IssueGroupHeader
              label={label}
              trailing={<span className="font-mono text-xs text-muted-foreground">{rows.length}</span>}
              collapsible={id === "done"}
              collapsed={collapsed}
              onToggle={() => setDoneOpen((open) => !open)}
            />
            {!collapsed && rows.map((goal) => (
              <EntityRow
                key={goal.issue.id}
                to={`/issues/${goal.issue.identifier ?? goal.issue.id}`}
                leading={<span aria-hidden="true" className={cn("size-2 rounded-full", dot)} />}
                title={goal.objective}
                titleTextClassName="truncate font-medium"
                subtitle={<>
                  {[goal.lastReason, goal.agent?.name].filter(Boolean).map((part, index) => (
                    <span key={index}>{part} · </span>
                  ))}
                  <span className="font-mono">{goal.issue.identifier ?? goal.issue.id}</span>
                </>}
                trailing={<div className="flex flex-col gap-0.5 text-right font-mono text-xs text-muted-foreground sm:flex-row sm:gap-3">
                  <span>{formatDurationMs(goal.elapsedSeconds * 1000)} · {goal.iterations} {goal.iterations === 1 ? "iteration" : "iterations"}</span>
                  {goal.tokenBudget !== null && <span>{formatTokens(goal.tokensUsed)} / {formatTokens(goal.tokenBudget)} tokens</span>}
                </div>}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}
