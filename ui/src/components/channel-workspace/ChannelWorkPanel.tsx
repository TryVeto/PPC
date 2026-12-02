import { useMemo, useState } from "react";
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, ListTodo, Radio } from "lucide-react";
import { ISSUE_SCOPES, type Agent, type CompactIssue, type CompanyArtifact } from "@paperclipai/shared";
import { activityApi, type RunForIssue } from "@/api/activity";
import { artifactsApi } from "@/api/artifacts";
import { issuesApi } from "@/api/issues";
import { routinesApi } from "@/api/routines";
import { Button } from "@/components/ui/button";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { Link } from "@/lib/router";
import { ChannelLoadError, ChannelSkeleton, ChannelStatus } from "./ChannelStates";
import type { ChannelPane } from "./channel-pane-route";

const noIds: readonly string[] = [];
const taskScopes = ISSUE_SCOPES.join(",");
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const workKeys = {
  tasks: (companyId: string) => ["channel-work", companyId, "tasks"] as const,
  runs: (companyId: string) => ["channel-work", companyId, "runs"] as const,
  files: (companyId: string) => ["channel-work", companyId, "files"] as const,
};

function dateOf(value: string | Date) {
  return value instanceof Date ? value : new Date(value);
}

function scheduledAt(task: CompactIssue) {
  return task.scheduledRetry?.scheduledRetryAt;
}

function isToday(value: string | Date | null | undefined) {
  return Boolean(value && dateOf(value).toDateString() === new Date().toDateString());
}

function taskStatus(task: CompactIssue) {
  if (task.status === "done") return <ChannelStatus tone="done">Done</ChannelStatus>;
  if (task.status === "blocked" || task.status === "in_review") return <ChannelStatus tone="needs-you">Needs you</ChannelStatus>;
  if (task.executionRunId) return <ChannelStatus tone="running">Running</ChannelStatus>;
  return <ChannelStatus>{task.status[0]!.toUpperCase() + task.status.slice(1).replaceAll("_", " ")}</ChannelStatus>;
}

function runTone(status: string) {
  if (status === "running" || status === "queued") return "running";
  if (status === "failed" || status === "timed_out") return "failed";
  if (status === "succeeded") return "done";
  return undefined;
}

function duration(run: RunForIssue) {
  if (!run.startedAt) return "—";
  const seconds = Math.max(0, Math.floor(((run.finishedAt ? Date.parse(run.finishedAt) : Date.now()) - Date.parse(run.startedAt)) / 1000));
  if (!Number.isFinite(seconds)) return "—";
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

export function artifactPage(companyId: string, issueId?: string, cursor?: string) {
  return artifactsApi.list(companyId, {
    groupBy: issueId ? "task" : undefined, groupIssueId: issueId, limit: 50, cursor,
  });
}

const views = [
  { label: "Tasks", Icon: ListTodo },
  { label: "Make", Icon: FileText },
  { label: "Sessions", Icon: Radio },
] as const;
type View = typeof views[number]["label"];

function Filters<T extends string>({ values, current, set, label }: {
  values: readonly T[]; current: T; set: (value: T) => void; label: string;
}) {
  return <div role="group" aria-label={label} className="channel-work-filters">
    {values.map((value) => <button key={value} type="button" aria-pressed={current === value} onClick={() => set(value)}>{value}</button>)}
  </div>;
}

function WorkNotice({ children }: { children: React.ReactNode }) {
  return <p className="channel-notice">{children}</p>;
}

function FileRows({ files, open }: { files: CompanyArtifact[]; open: (pane: ChannelPane) => void }) {
  return <ul>{files.map((file) => <li key={file.id}>
    <button type="button" className="channel-work-row" onClick={() => open({ kind: "file", ref: file.id, detail: file.issue.id })}>
      <span className="channel-work-title"><FileText size={14} aria-hidden /> <span title={file.title}>{file.title}</span></span>
      <span className="channel-work-meta">
        <span className="capitalize">{file.mediaKind}</span>
        <span className="truncate" title={file.issue.title}>{file.issue.title}</span>
        <time dateTime={file.updatedAt}>{shortDate.format(dateOf(file.updatedAt))}</time>
      </span>
    </button>
  </li>)}</ul>;
}

function MakeView({ companyId, channelTasks, channelLoading, activePane, open }: {
  companyId: string; channelTasks: CompactIssue[]; channelLoading: boolean; activePane?: ChannelPane; open: (pane: ChannelPane) => void;
}) {
  const [scope, setScope] = useState<"This task" | "This channel" | "All" | "Archived" | null>(null);
  const taskRef = activePane?.kind === "task" ? activePane.ref : undefined;
  const resolvedScope = scope ?? (taskRef ? "This task" : "This channel");
  const knownTask = channelTasks.find((task) => task.id === taskRef || task.identifier === taskRef);
  const focused = useQuery({
    queryKey: ["channel-work", companyId, "focused-task", taskRef],
    queryFn: ({ signal }) => issuesApi.getCore(encodeURIComponent(taskRef!), { signal }),
    enabled: resolvedScope === "This task" && Boolean(taskRef) && !knownTask,
  });
  const focusId = knownTask?.id ?? (focused.data?.companyId === companyId ? focused.data.id : undefined);
  const archiveTasks = useQuery({
    queryKey: [...workKeys.tasks(companyId), "archived"],
    queryFn: ({ signal }) => issuesApi.listAll(companyId, { inboxArchive: "archived", scope: taskScopes }, { signal }),
    enabled: resolvedScope === "Archived",
  });
  const scopedIds = resolvedScope === "This task" ? (focusId ? [focusId] : noIds)
    : resolvedScope === "This channel" ? channelTasks.map((task) => task.id)
    : resolvedScope === "Archived" ? archiveTasks.data?.map((task) => task.id) ?? noIds : noIds;
  const scopes: readonly (string | undefined)[] = resolvedScope === "All" ? [undefined] : scopedIds;
  const acceptedTaskIds = new Set(scopedIds);
  const filesByTask = useQueries({
    queries: scopes.map((id) => ({
      queryKey: [...workKeys.files(companyId), id, "first"],
      queryFn: () => artifactPage(companyId, id),
    })),
  });
  const [expanded, setExpanded] = useState(false);
  const rest = useInfiniteQuery({
    queryKey: [...workKeys.files(companyId), "remaining", scopes],
    queryFn: async ({ pageParam }) => Promise.all(pageParam.map(({ id, cursor }) => artifactPage(companyId, id, cursor))),
    initialPageParam: filesByTask.flatMap((query, index) => query.data?.nextCursor
      ? [{ id: scopes[index], cursor: query.data.nextCursor }] : []),
    getNextPageParam: (page, _previous, params) => {
      const next = page.flatMap((response, index) => response.nextCursor ? [{ id: params[index]?.id, cursor: response.nextCursor }] : []);
      return next.length ? next : undefined;
    },
    enabled: expanded && filesByTask.some((query) => query.data?.nextCursor) && filesByTask.every((query) => !query.isPending),
  });
  const files = [...new Map([
    ...filesByTask.flatMap((query) => query.data?.artifacts ?? []),
    ...rest.data?.pages.flatMap((page) => page.flatMap((response) => response.artifacts)) ?? [],
  ].filter((file) => resolvedScope === "All" || acceptedTaskIds.has(file.issue.id)).map((file) => [file.id, file])).values()]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const failed = (resolvedScope === "This task" && focused.isError ? focused
    : resolvedScope === "Archived" && archiveTasks.isError ? archiveTasks
    : filesByTask.find((query) => query.isError)) ?? (rest.isError ? rest : undefined);
  const loading = (resolvedScope === "This channel" && channelLoading) || (resolvedScope === "Archived" && archiveTasks.isPending)
    || (resolvedScope === "This task" && taskRef && !knownTask && focused.isPending)
    || filesByTask.some((query) => query.isPending);

  return <>
    <Filters label="File scope" values={["This task", "This channel", "All", "Archived"] as const}
      current={resolvedScope} set={(value) => { setExpanded(false); setScope(value); }} />
    {resolvedScope === "This task" && !taskRef && <WorkNotice>Select a task pane</WorkNotice>}
    {loading && <ChannelSkeleton label="Loading files" />}
    {failed && <ChannelLoadError label="files" error={failed.error} retry={() => void failed.refetch()} />}
    {!loading && !failed && files.length === 0 && (resolvedScope !== "This task" || taskRef) &&
      <WorkNotice>{resolvedScope === "Archived" ? "No archived files" : "No files yet"}</WorkNotice>}
    <FileRows files={files} open={open} />
    {(!rest.isSuccess && filesByTask.some((query) => query.data?.nextCursor) || rest.hasNextPage) &&
      <Button variant="ghost" size="sm" disabled={rest.isFetching} onClick={() => {
        if (rest.isSuccess) void rest.fetchNextPage();
        else setExpanded(true);
      }}>Load more files</Button>}
  </>;
}

export function ChannelWorkPanel({ companyId, rootIds, agents, activePane, open, viewerId }: {
  companyId: string; rootIds: readonly string[]; agents: Map<string, Agent>; activePane?: ChannelPane;
  open: (pane: ChannelPane) => void; viewerId: string | null;
}) {
  const client = useQueryClient();
  const [view, setView] = useState<View>("Tasks");
  const [taskScope, setTaskScope] = useState<"Today" | "All" | "Scheduled">("Today");
  const roots = useMemo(() => [...new Set(rootIds)].sort(), [rootIds]);
  const tasks = useQuery({
    queryKey: [...workKeys.tasks(companyId), roots],
    queryFn: async ({ signal }) => {
      const batches = Array.from({ length: Math.ceil(roots.length / 100) }, (_, index) => roots.slice(index * 100, index * 100 + 100));
      const rows = await Promise.all(batches.flatMap((ids) => [
        issuesApi.listCompactAll(companyId, { ids, inboxArchive: "include", includeRoutineExecutions: true }, { signal }),
        issuesApi.listCompactAll(companyId, { parentIds: ids, scope: taskScopes, inboxArchive: "include", includeRoutineExecutions: true }, { signal }),
      ]));
      const rootSet = new Set(roots);
      return [...new Map(rows.flat().filter((task) => task.companyId === companyId &&
        (rootSet.has(task.id) || (task.parentId && rootSet.has(task.parentId)))).map((task) => [task.id, task])).values()]
        .sort((a, b) => dateOf(b.updatedAt).getTime() - dateOf(a.updatedAt).getTime());
    },
    enabled: roots.length > 0,
  });
  const rows = tasks.data ?? [];
  const taskIds = useMemo(() => new Set(tasks.data?.map((task) => task.id)), [tasks.data]);
  useCompanyLiveEvent((event) => {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const relevant = taskIds.has(String(payload.issueId ?? payload.entityId)) || roots.includes(String(payload.parentId));
    if (event.type === "activity.logged" && (relevant || payload.action === "issue.created")) {
      void client.invalidateQueries({ queryKey: workKeys.tasks(companyId) });
      if (relevant) void client.invalidateQueries({ queryKey: workKeys.files(companyId) });
    }
    if (event.type === "heartbeat.run.status" && relevant) {
      void client.invalidateQueries({ queryKey: workKeys.runs(companyId) });
      void client.invalidateQueries({ queryKey: workKeys.tasks(companyId) });
    }
  });
  const loops = useChannelLoops(companyId, rows.map((task) => task.id), view === "Tasks" && taskScope === "Scheduled");
  const linkedRoutines = loops.linked;
  const today = rows.filter((task) => isToday(scheduledAt(task)) || isToday(task.lastActivityAt ?? task.updatedAt) ||
    task.executionRunId || task.status === "in_progress");
  const listedTasks = taskScope === "Today" ? today : taskScope === "Scheduled" ? rows.filter(scheduledAt) : rows;
  const runs = useQueries({
    queries: view === "Sessions" ? rows.map((task) => ({
      queryKey: [...workKeys.runs(companyId), task.id],
      queryFn: () => activityApi.recentRunsForIssue(task.id),
    })) : [],
  });
  const runRows = [...new Map(runs.flatMap((query, index) =>
    (query.data ?? []).map((run) => [run.runId, { run, task: rows[index]! }] as const))).values()]
    .sort((a, b) => Number(runTone(b.run.status) === "running") - Number(runTone(a.run.status) === "running") ||
      Date.parse(b.run.createdAt) - Date.parse(a.run.createdAt));

  return <>
    <div className="channel-work-tabs" role="group" aria-label="Work views">
      {views.map(({ label, Icon }) => <button key={label} type="button" aria-pressed={view === label} onClick={() => setView(label)}>
        <Icon size={14} aria-hidden />{label}
      </button>)}
    </div>
    <div className="channel-work-scroll">
      {tasks.isError && <ChannelLoadError label="channel tasks" error={tasks.error} retry={() => void tasks.refetch()} />}
      {view === "Tasks" && <>
        <Filters label="Task scope" values={["Today", "All", "Scheduled"] as const} current={taskScope} set={setTaskScope} />
        {roots.length > 0 && tasks.isPending && <ChannelSkeleton label="Loading tasks" />}
        {!tasks.isError && !(roots.length > 0 && tasks.isPending) && !listedTasks.length && (taskScope !== "Scheduled" || (!loops.isPending && !loops.isError && !linkedRoutines.length)) &&
          <WorkNotice>{taskScope === "Today" ? "Nothing today" : taskScope === "Scheduled" ? "Nothing scheduled" : "No tasks yet"}</WorkNotice>}
        <ul>{listedTasks.map((task) => <li key={task.id}>
          <button type="button" className="channel-work-row" onClick={() => open({ kind: "task", ref: task.identifier ?? task.id })}>
            <span className="channel-work-title"><span title={task.title}>{task.title}</span></span>
            <span className="channel-work-meta">
              <span className="truncate">{task.assigneeAgentId ? agents.get(task.assigneeAgentId)?.name ?? "Agent"
                : task.assigneeUserId ? task.assigneeUserId === viewerId ? "You" : "Company member" : "Unassigned"}</span>
              {taskStatus(task)}
              {taskScope === "Scheduled" && scheduledAt(task) && <time>{shortDate.format(dateOf(scheduledAt(task)!))}</time>}
            </span>
          </button>
        </li>)}</ul>
        {taskScope === "Scheduled" && loops.isPending && <ChannelSkeleton label="Loading loops" />}
        {taskScope === "Scheduled" && loops.isError &&
          <ChannelLoadError label="channel loops" error={loops.error} retry={loops.retry} />}
        {taskScope === "Scheduled" && linkedRoutines.map((routine) => {
          const next = routine.triggers.flatMap((trigger) => trigger.enabled && trigger.nextRunAt ? [dateOf(trigger.nextRunAt)] : [])
            .sort((a, b) => a.getTime() - b.getTime())[0];
          return <Link key={routine.id} className="channel-work-row" to={`/routines/${routine.id}`}>
            <span className="channel-work-title"><span>{routine.title}</span></span>
            <span className="channel-work-meta"><span>Loop</span>{next && <time dateTime={next.toISOString()}>{shortDate.format(next)}</time>}</span>
          </Link>;
        })}
      </>}
      {view === "Make" && <MakeView companyId={companyId} channelTasks={rows} channelLoading={roots.length > 0 && tasks.isPending}
        activePane={activePane} open={open} />}
      {view === "Sessions" && <>
        {(roots.length > 0 && tasks.isPending || runs.some((query) => query.isPending)) && <ChannelSkeleton label="Loading sessions" />}
        {runs.filter((query) => query.isError).length > 0 &&
          <ChannelLoadError label="some sessions" error={undefined} retry={() => runs.forEach((query) => { if (query.isError) void query.refetch(); })} />}
        {!tasks.isError && !(roots.length > 0 && tasks.isPending) && runs.every((query) => query.isSuccess) && runRows.length === 0 &&
          <WorkNotice>No sessions yet</WorkNotice>}
        <ul>{runRows.map(({ run, task }) => {
          const tone = runTone(run.status);
          return <li key={run.runId}>
            <button type="button" className="channel-work-row"
              onClick={() => open({ kind: "session", ref: task.identifier ?? task.id, detail: `?run=${encodeURIComponent(run.runId)}&agent=${encodeURIComponent(run.agentId)}` })}>
              <span className="channel-work-title"><span>{agents.get(run.agentId)?.name ?? "Agent"}</span></span>
              <span className="channel-work-meta"><span className="truncate" title={task.title}>{task.title}</span>
                <ChannelStatus tone={tone}>{run.status === "succeeded" ? "Done" : run.status === "queued" ? "Queued" : tone === "failed" ? "Failed" : run.status}</ChannelStatus>
                <span>{duration(run)}</span>
              </span>
              {tone === "failed" && <span className="channel-work-meta line-clamp-2">
                {run.error || run.errorCode?.replace(/[_-]+/g, " ") || "The run didn’t finish."}
              </span>}
            </button>
          </li>;
        })}</ul>
      </>}
    </div>
  </>;
}

export function useChannelLoops(companyId: string, taskIds: readonly string[], enabled: boolean) {
  const ids = useMemo(() => [...new Set(taskIds)].sort(), [taskIds]);
  const routines = useQuery({
    queryKey: ["channel-work", companyId, "routines"],
    queryFn: () => routinesApi.list(companyId),
    enabled: enabled && ids.length > 0,
  });
  const tasks = useQuery({
    queryKey: [...workKeys.tasks(companyId), "loop-origins", ids],
    queryFn: async ({ signal }) => {
      const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => ids.slice(index * 100, index * 100 + 100));
      return (await Promise.all(batches.map((batch) =>
        issuesApi.listCompact(companyId, { ids: batch, projection: "index", originKind: "routine_execution", includeRoutineExecutions: true, limit: 100 }, { signal })))).flat();
    },
    enabled: enabled && ids.length > 0,
  });
  const origins = new Set(tasks.data?.map((task) => task.originId));
  const matching = new Set(ids);
  const failure = routines.isError ? routines : tasks.isError ? tasks : null;
  return {
    linked: routines.data?.filter((routine) => origins.has(routine.id) ||
      (routine.activeIssue && matching.has(routine.activeIssue.id))) ?? [],
    isPending: enabled && ids.length > 0 && (tasks.isPending || routines.isPending),
    isError: Boolean(failure),
    error: failure?.error,
    retry: () => { if (failure) void failure.refetch(); },
  };
}
