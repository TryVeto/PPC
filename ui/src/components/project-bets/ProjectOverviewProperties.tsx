import { Fragment, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { CalendarDays, Link2, Target, UserRound, UsersRound } from "lucide-react";
import { PROJECT_STATUSES, type Agent, type Project, type UpdateProject } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { authApi } from "@/api/auth";
import { goalsApi } from "@/api/goals";
import { linearBridgeApi } from "@/api/linearBridge";
import { projectsApi } from "@/api/projects";
import { canManageProjectPrivacy } from "@/lib/issuePrivacy";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { ProjectLinearSettings } from "../LinearBridge";
import { ProjectAccessMembers } from "../ProjectAccessMembers";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BetMark } from "./BetParts";
import { formatTargetDate, issueStatusLabel, plural } from "./project-bets";

export function ProjectOverviewProperties({ project, agents, rail, onUpdate }: {
  project: Project;
  agents: readonly Agent[];
  rail?: boolean;
  onUpdate: (data: UpdateProject) => Promise<unknown>;
}) {
  const { id, companyId } = project;
  const { data: session } = useQuery({ queryKey: queryKeys.auth.session, queryFn: authApi.getSession });
  const { data: boardAccess } = useQuery({ queryKey: queryKeys.access.currentBoardAccess, queryFn: accessApi.getCurrentBoardAccess });
  const members = useQuery({
    queryKey: queryKeys.projects.accessMembers(id),
    queryFn: () => projectsApi.listAccessMembers(id, companyId),
  });
  const goals = useQuery({
    queryKey: queryKeys.goals.list(companyId),
    queryFn: () => goalsApi.list(companyId),
  });
  const linear = useQuery({
    queryKey: queryKeys.linearBridge.link(companyId, id),
    queryFn: () => linearBridgeApi.getLink(companyId, id),
  });
  const canManageMembers = canManageProjectPrivacy(project, session?.user?.id ?? session?.session?.userId ?? null, boardAccess);
  const lead = agents.find((agent) => agent.id === project.leadAgentId);
  const link = linear.data?.link;
  const statusLabel = issueStatusLabel(project.status);
  const update = (data: UpdateProject) => { void onUpdate(data).catch(() => undefined); };

  function chip(label: string, value: ReactNode, icon: ReactNode, empty = false) {
    return (
      <button
        type="button"
        aria-label={typeof value === "string" ? `${label}: ${value}` : label}
        title={typeof value === "string" ? value : undefined}
        className={cn(
          "inline-flex min-h-8 min-w-0 max-w-52 items-center gap-1.5 rounded-md px-2 text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring [&>svg]:size-3.5 [&>svg]:shrink-0",
          !rail && "border border-border",
          empty && "text-muted-foreground",
        )}
      >
        {icon}
        <span className="truncate">{value}</span>
      </button>
    );
  }

  const properties = [
    {
      label: "Status",
      control: (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {chip("Status", statusLabel, <BetMark tone={project.status === "completed" ? "done" : project.status === "in_progress" ? "live" : "idle"} className="mt-0 size-3" />)}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {PROJECT_STATUSES.map((status) => (
              <DropdownMenuCheckboxItem key={status} checked={project.status === status} onCheckedChange={() => update({ status })}>
                {issueStatusLabel(status)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
    {
      label: "Lead",
      control: (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {chip("Lead", lead?.name ?? (project.leadAgentId ? "Assigned lead" : "Add lead"), <UserRound aria-hidden="true" />, !project.leadAgentId)}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
            {agents.filter((agent) => agent.status !== "terminated" || agent.id === project.leadAgentId).map((agent) => (
              <DropdownMenuCheckboxItem key={agent.id} checked={project.leadAgentId === agent.id} onCheckedChange={() => update({ leadAgentId: agent.id })}>
                {agent.name}
              </DropdownMenuCheckboxItem>
            ))}
            {project.leadAgentId ? <DropdownMenuItem onSelect={() => update({ leadAgentId: null })}>Clear lead</DropdownMenuItem> : null}
            {agents.length === 0 && !project.leadAgentId ? <DropdownMenuItem disabled>No agents available</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
    {
      label: "Members",
      control: (
        <ProjectAccessMembers
          project={project}
          canManage={canManageMembers}
          trigger={chip("Members", members.data?.length ? plural(members.data.length, "member") : canManageMembers ? "Add members" : "View members", <UsersRound aria-hidden="true" />, !members.data?.length)}
        />
      ),
    },
    {
      label: "Target date",
      control: (
        <Popover>
          <PopoverTrigger asChild>
            {chip("Target date", formatTargetDate(project.targetDate) ?? "Target", <CalendarDays aria-hidden="true" />, !project.targetDate)}
          </PopoverTrigger>
          <PopoverContent align="start" className="flex w-56 flex-col gap-2">
            <label className="text-sm font-medium">
              Target date
              <Input className="mt-2 text-base" type="date" value={project.targetDate?.slice(0, 10) ?? ""} onChange={(event) => update({ targetDate: event.target.value || null })} />
            </label>
            {project.targetDate ? <Button variant="ghost" size="sm" onClick={() => update({ targetDate: null })}>Clear date</Button> : null}
          </PopoverContent>
        </Popover>
      ),
    },
    {
      label: "Goal",
      control: (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {chip("Goal", project.goals.length > 1 ? `${project.goals.length} goals` : project.goals[0]?.title ?? "Add goal", <Target aria-hidden="true" />, !project.goals.length)}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
            {goals.data?.map((goal) => (
              <DropdownMenuCheckboxItem key={goal.id} checked={project.goalIds.includes(goal.id)} onCheckedChange={(checked) => update({
                goalIds: checked ? [...project.goalIds, goal.id] : project.goalIds.filter((goalId) => goalId !== goal.id),
              })}>
                {goal.title}
              </DropdownMenuCheckboxItem>
            ))}
            {!goals.data?.length ? (
              <DropdownMenuItem disabled>{goals.isError ? "Couldn’t load goals" : goals.isPending ? "Loading goals…" : "No goals available"}</DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
    {
      label: "Linear link",
      control: (
        <Dialog>
          <DialogTrigger asChild>
            {chip("Linear link", link?.linearProjectName ?? "Link Linear", <Link2 aria-hidden="true" />, !link)}
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Linear link</DialogTitle>
              <DialogDescription>Link a Linear project and sync its tasks.</DialogDescription>
            </DialogHeader>
            <ProjectLinearSettings companyId={companyId} projectId={id} />
          </DialogContent>
        </Dialog>
      ),
    },
  ];

  return rail ? (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 text-sm">
      {properties.map(({ label, control }) => (
        <Fragment key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="flex min-w-0 justify-end">{control}</dd>
        </Fragment>
      ))}
    </dl>
  ) : (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Project properties">
      {properties.map(({ label, control }) => <Fragment key={label}>{control}</Fragment>)}
    </div>
  );
}
