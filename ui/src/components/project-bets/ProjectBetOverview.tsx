import { useMemo, useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { PROJECT_HEALTH_VALUES, type ActivityEvent, type Project, type ProjectHealth, type UpdateProject } from "@paperclipai/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Link } from "@/lib/router";
import { activityApi } from "../../api/activity";
import { agentsApi } from "../../api/agents";
import { costsApi } from "../../api/costs";
import { issuesApi } from "../../api/issues";
import { useAttentionViewFeed } from "../../hooks/useAttentionViews";
import { formatActivityVerb } from "../../lib/activity-format";
import { queryKeys } from "../../lib/queryKeys";
import { timeAgo } from "../../lib/timeAgo";
import { cn, formatCents, formatDurationMs, issueUrl } from "../../lib/utils";
import { MarkdownBody } from "../MarkdownBody";
import { BetMark, BetPill, BetSegmented } from "./BetParts";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { InlineEditor } from "../InlineEditor";
import { SummarySlotCard } from "../SummarySlotCard";
import { ProjectOverviewProperties } from "./ProjectOverviewProperties";
import {
  buildProjectActivity,
  isOverBudget,
  issueProgress,
  issueStatusLabel,
  leadAttentionItems,
  projectTaskProgress,
  splitProjectDescription,
  type BetActivityEntry,
  type BetTone,
} from "./project-bets";

const AGENT_TIME_TASK_LIMIT = 40;
const ACTIVITY_PREVIEW = 5;
const UPDATE_HEALTH: Record<ProjectHealth, { label: string; tone: BetTone }> = {
  on_track: { label: "On track", tone: "done" },
  at_risk: { label: "At risk", tone: "held" },
  off_track: { label: "Off track", tone: "failed" },
};

function OverviewSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details open className="group/project-section border-b border-border pb-4 last:border-b-0">
      <summary className="mb-2 flex min-h-8 cursor-pointer list-none items-center justify-between rounded-md text-sm font-semibold hover:text-muted-foreground [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDown className="size-4 text-muted-foreground group-open/project-section:rotate-180" aria-hidden="true" />
      </summary>
      {children}
    </details>
  );
}

function ProjectActivityFeed({ entries, loading, error }: { entries: BetActivityEntry[]; loading: boolean; error: boolean }) {
  return (
    <>
      {error ? <p className="text-sm text-destructive">Couldn’t load all project activity.</p> : null}
      {!entries.length && !error ? (
        <p className="text-sm text-muted-foreground">{loading ? "Loading activity…" : "No project activity yet."}</p>
      ) : null}
      <ol aria-label="Project activity" className="space-y-3">
        {entries.map((entry) => (
          <li key={entry.id} className="flex min-w-0 items-start gap-2.5">
            <BetMark tone={entry.tone} className="mt-1.5 size-2.5" />
            <div className="min-w-0">
              {entry.href ? (
                <Link to={entry.href} className="break-words text-sm underline-offset-4 hover:underline">{entry.text}</Link>
              ) : (
                <p className="break-words text-sm">{entry.text}</p>
              )}
              <time dateTime={entry.at.toISOString()} className="block text-xs tabular-nums text-muted-foreground">{timeAgo(entry.at)}</time>
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

export function ProjectBetOverview({
  project,
  activityOnly,
  title,
  budgetCents,
  onUpdate,
  onOpenActivity,
  onOpenConfiguration,
  onOpenBudget,
}: {
  project: Project;
  activityOnly: boolean;
  title: ReactNode;
  budgetCents: number | null;
  onUpdate: (data: UpdateProject) => Promise<unknown>;
  onOpenActivity: () => void;
  onOpenConfiguration: () => void;
  onOpenBudget: () => void;
}) {
  const { companyId } = project;
  const [progressMode, setProgressMode] = useState<"agent" | "status">("status");

  const issuesQuery = useQuery({
    queryKey: [...queryKeys.issues.listByProject(companyId, project.id), "bet-overview"],
    queryFn: () => issuesApi.listAll(companyId, { projectId: project.id, includeAgentCreatedTasks: true, includeRoutineExecutions: true }),
  });
  const issues = useMemo(() => issuesQuery.data ?? [], [issuesQuery.data]);
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: !activityOnly,
  });
  const costsQuery = useQuery({
    queryKey: [...queryKeys.costs(companyId), "by-project", "all"],
    queryFn: () => costsApi.byProject(companyId),
    enabled: !activityOnly,
    staleTime: 30_000,
  });
  const eventsQuery = useQuery({
    queryKey: [...queryKeys.activity(companyId), "project", project.id],
    queryFn: () => activityApi.list(companyId, { entityType: "project", entityId: project.id, limit: 200 }),
  });
  const attentionFeed = useAttentionViewFeed(companyId, "mine");
  const waiting = useMemo(
    () => leadAttentionItems(attentionFeed.data?.items).filter((item) => item.project?.id === project.id),
    [attentionFeed.data?.items, project.id],
  );

  const topLevelIssues = useMemo(
    () => issues.filter((issue) => !issue.parentId).slice(0, AGENT_TIME_TASK_LIMIT),
    [issues],
  );
  const costSummaries = useQueries({
    queries: activityOnly ? [] : topLevelIssues.map((issue) => ({
      queryKey: queryKeys.issues.costSummary(issue.id),
      queryFn: () => issuesApi.getCostSummary(issue.id),
      staleTime: 60_000,
    })),
  });
  const agentTime = useMemo(() => {
    if (!issuesQuery.data) return null;
    if (costSummaries.some((summary) => !summary.data)) return null;
    const total = costSummaries.reduce((sum, summary) => sum + (summary.data?.runtimeMs ?? 0), 0);
    const partial = issues.filter((issue) => !issue.parentId).length > AGENT_TIME_TASK_LIMIT;
    return { total, partial };
  }, [costSummaries, issues, issuesQuery.data]);

  const spentCents = costsQuery.data
    ? costsQuery.data.find((row) => row.projectId === project.id)?.costCents ?? 0
    : null;
  const overBudget = isOverBudget(spentCents, budgetCents);
  const progress = useMemo(() => issueProgress(issues), [issues]);
  const progressGroups = useMemo(() => projectTaskProgress(issues, progressMode), [issues, progressMode]);
  const agentsById = useMemo(() => new Map(agents?.map((agent) => [agent.id, agent.name])), [agents]);

  const activity = useMemo(() => buildProjectActivity({
    issues,
    events: eventsQuery.data ?? [],
    attention: waiting,
    describeEvent: (event: ActivityEvent) => {
      const actor = event.actorName ?? (event.actorType === "system" ? "Paperclip" : "Someone");
      const verb = formatActivityVerb(event.action, event.details);
      const mentionsProject = verb === "created" || verb === "updated" || /\s(on|to|in|from)$/.test(verb);
      return `${actor} ${verb}${mentionsProject ? " this project" : ""}`;
    },
    issueHref: (issue) => issueUrl(issue),
  }), [eventsQuery.data, issues, waiting]);
  const feedProps = {
    loading: issuesQuery.isLoading || eventsQuery.isLoading,
    error: issuesQuery.isLoadingError || eventsQuery.isLoadingError,
  };

  if (activityOnly) {
    return (
      <section className="max-w-3xl space-y-5">
        {title}
        <h2 className="text-base font-semibold">Activity</h2>
        <ProjectActivityFeed entries={activity} {...feedProps} />
      </section>
    );
  }

  const { summary, rest } = splitProjectDescription(project.description);
  const health = project.health ? UPDATE_HEALTH[project.health] : null;
  const facts = [
    { label: "Budget", value: budgetCents !== null ? formatCents(budgetCents) : (
      <button type="button" onClick={onOpenBudget} className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground">Set a budget</button>
    ) },
    { label: "Spent", value: spentCents === null ? "–" : formatCents(spentCents) },
    {
      label: "Agent time",
      value: agentTime === null ? "–" : `${agentTime.partial ? "At least " : ""}${agentTime.total > 0 ? formatDurationMs(agentTime.total) : "None yet"}`,
    },
  ];

  return (
    <div className="grid min-w-0 gap-8 lg:grid-cols-[minmax(0,1fr)_18rem] lg:gap-10">
      <div className="flex min-w-0 flex-col gap-7">
        <header className="space-y-3">
          {title}
          <InlineEditor
            value={summary}
            onSave={(value) => onUpdate({ description: (value.replace(/[\r\n]+/g, " ") + rest) || null })}
            as="p"
            nullable
            className="block truncate text-base text-muted-foreground"
            placeholder="Add a short summary..."
          />
          <ProjectOverviewProperties project={project} agents={agents ?? []} onUpdate={onUpdate} />
        </header>

        <SummarySlotCard
          companyId={companyId}
          scopeKind="project"
          scopeId={project.id}
          title="Latest update"
          projectUpdate={{
            health: (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" aria-label={health ? `Project health: ${health.label}` : "Set project health"} className="rounded-full focus-visible:outline-2 focus-visible:outline-ring">
                    <BetPill tone={health?.tone ?? "idle"} className="gap-1">
                      {health?.label ?? "Set health"}
                      <ChevronDown className="size-3" aria-hidden="true" />
                    </BetPill>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {PROJECT_HEALTH_VALUES.map((value) => (
                    <DropdownMenuCheckboxItem
                      key={value}
                      checked={project.health === value}
                      onCheckedChange={() => { void onUpdate({ health: value }).catch(() => undefined); }}
                    >
                      <BetPill tone={UPDATE_HEALTH[value].tone}>{UPDATE_HEALTH[value].label}</BetPill>
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ),
          }}
        />

        <section aria-label="Description" className="space-y-3 border-t border-border pt-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Description</h2>
            <Button size="sm" variant="ghost" onClick={onOpenConfiguration}>{project.description?.trim() ? "Edit" : "Add description"}</Button>
          </div>
          {project.description?.trim() ? (
            <MarkdownBody className="text-sm leading-relaxed">{project.description}</MarkdownBody>
          ) : null}
          {project.goals.length ? (
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Goals</h3>
              <ul className="space-y-2">
                {project.goals.map((goal) => (
                  <li key={goal.id} className="flex items-center gap-2">
                    <BetMark tone="idle" className="mt-0 size-3" />
                    <Link to={`/goals/${goal.id}`} className="text-sm underline-offset-4 hover:underline">{goal.title}</Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        {waiting.length ? (
          <section aria-label="Questions for you" className="space-y-3 rounded-lg border border-(--rf-held)/40 bg-(--rf-held-bg) p-4">
            <h2 className="text-sm font-semibold">Questions for you</h2>
            <ul className="space-y-2">
              {waiting.slice(0, 3).map((item) => {
                const href = item.subject.href ?? item.relatedIssue?.href;
                const label = item.subject.title ?? item.whyNow;
                return <li key={item.id} className="text-sm">{href ? <Link className="underline underline-offset-4" to={href}>{label}</Link> : label}</li>;
              })}
            </ul>
            {waiting.length > 3 ? <Button size="sm" variant="ghost" onClick={onOpenActivity}>See all activity</Button> : null}
          </section>
        ) : null}
      </div>

      <aside aria-label="Project sidebar" className="flex min-w-0 flex-col gap-3 border-t border-border pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-5">
        <OverviewSection title="Properties">
          <ProjectOverviewProperties project={project} agents={agents ?? []} rail onUpdate={onUpdate} />
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-t border-border pt-3 text-sm">
            {facts.map(({ label, value }) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className={cn("pr-2 text-right tabular-nums", label === "Spent" && overBudget && "text-(--rf-failed)")}>{value}</dd>
              </div>
            ))}
          </dl>
        </OverviewSection>

        <OverviewSection title="Progress">
          {issuesQuery.isLoading ? <p className="text-sm text-muted-foreground">Counting tasks…</p> : null}
          {issuesQuery.isLoadingError ? <p className="text-sm text-destructive">Couldn’t load project tasks.</p> : null}
          {issuesQuery.data ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
                <span>{progress.total} in scope</span>
                <span>{progress.done} completed</span>
              </div>
              <div
                className="h-1.5 overflow-hidden rounded-full bg-(--rf-hover)"
                role="progressbar"
                aria-label="Tasks completed"
                aria-valuemin={0}
                aria-valuemax={progress.total || 1}
                aria-valuenow={progress.done}
              >
                <div className="h-full rounded-full bg-(--rf-done)" style={{ width: progress.total ? `${100 * progress.done / progress.total}%` : "0%" }} />
              </div>
              {progress.total ? (
                <>
                  <BetSegmented
                    options={[{ value: "status", label: "By status" }, { value: "agent", label: "By agent" }]}
                    value={progressMode}
                    onChange={setProgressMode}
                    label="Progress breakdown"
                  />
                  <ul className="space-y-1.5">
                    {progressGroups.map((group) => (
                      <li key={group.key} className="flex items-center justify-between gap-2 text-sm">
                        <span className="truncate text-muted-foreground">
                          {progressMode === "status" ? issueStatusLabel(group.key) : agentsById.get(group.key) ?? (group.key === "unassigned" ? "Unassigned" : group.key === "people" ? "People" : "Unknown agent")}
                        </span>
                        <span className="shrink-0 tabular-nums">{progressMode === "agent" ? `${group.done} / ` : ""}{group.total}</span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
          ) : null}
        </OverviewSection>

        <OverviewSection title="Activity">
          <ProjectActivityFeed entries={activity.slice(0, ACTIVITY_PREVIEW)} {...feedProps} />
          <Button size="sm" variant="ghost" className="mt-2 -ml-2 text-muted-foreground" onClick={onOpenActivity}>
            See all <ChevronRight aria-hidden="true" />
          </Button>
        </OverviewSection>
      </aside>
    </div>
  );
}
