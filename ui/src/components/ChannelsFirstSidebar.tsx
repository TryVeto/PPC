import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { SettingsNav } from "@/components/settings/SettingsNav";
import { SidebarNavItem } from "@/components/SidebarNavItem";
import { SidebarProjects } from "@/components/SidebarProjects";
import { useCompany } from "@/context/CompanyContext";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import type { ChannelsFirstSection } from "@/lib/channels-first-navigation";
import { useLocation } from "@/lib/router";
import { TASK_VIEW_GROUPS, taskViewPath } from "@/lib/task-views";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";

function SectionHeading({ children }: { children: ReactNode }) {
  return <h2 className="px-4 py-2 text-(length:--channels-first-type-micro) font-medium text-muted-foreground">{children}</h2>;
}

function FileFolders() {
  const { selectedCompanyId } = useCompany();
  const { pathname, search } = useLocation();
  const onFiles = /\/artifacts\/?$/.test(pathname);
  const currentProject = new URLSearchParams(search).get("project");
  const projects = useQuery({
    ...companyProjectsQuery(selectedCompanyId ?? ""),
    enabled: !!selectedCompanyId,
  });
  return (
    <>
      <SidebarNavItem to="/artifacts" label="All files" active={onFiles && !currentProject} />
      <SidebarNavItem to="/wiki" label="Wiki" />
      <SectionHeading>Project folders</SectionHeading>
      {projects.data?.map((project) => (
        <SidebarNavItem key={project.id} to={`/artifacts?project=${encodeURIComponent(project.id)}`}
          label={project.name} active={onFiles && currentProject === project.id} />
      ))}
    </>
  );
}

function TaskNavigation() {
  const { enabled: coordinator } = useCoordinatorWorkspaceEnabled();
  const { pathname, search } = useLocation();
  const onTasks = /\/issues\/?$/.test(pathname);
  const view = new URLSearchParams(search).get("view");
  return (
    <>
      <SectionHeading>Saved views</SectionHeading>
      {TASK_VIEW_GROUPS.flatMap((group) => group.views)
        .filter((item) => !item.coordinatorOnly || coordinator)
        .map((item) => <SidebarNavItem key={item.key} to={taskViewPath(item.key)} label={item.label} active={onTasks && item.key === view} />)}
      <SidebarProjects />
    </>
  );
}

function LoopNavigation() {
  const { pathname, search } = useLocation();
  const status = new URLSearchParams(search).get("status");
  const onList = /\/routines\/?$/.test(pathname);
  return (
    <>
      <SidebarNavItem to="/routines?status=active" label="Active" active={onList && status === "active"} />
      <SidebarNavItem to="/routines?status=paused" label="Paused" active={onList && status === "paused"} />
      <SidebarNavItem to="/routines" label="All loops" active={onList && !status} />
    </>
  );
}

export function ChannelsFirstSidebar({ section, contextual }: {
  section: ChannelsFirstSection;
  contextual?: ReactNode;
}) {
  let content: ReactNode;
  switch (section) {
    case "inbox":
      content = <>
        <SidebarNavItem to="/inbox/mine" label="Mine" />
        <SidebarNavItem to="/inbox/progress" label="In progress" />
        <SidebarNavItem to="/inbox/blocked" label="Blocked" />
        <SidebarNavItem to="/inbox/closed" label="Closed" />
      </>;
      break;
    case "tasks": content = <TaskNavigation />; break;
    case "agents":
      content = <>
        <SidebarNavItem to="/agents/all" label="Agent list" />
        <SidebarNavItem to="/org" label="Org chart" />
        <SidebarNavItem to="/skills" label="Skills" />
        {contextual}
      </>;
      break;
    case "loops": content = <LoopNavigation />; break;
    case "files": content = <FileFolders />; break;
    case "settings": content = contextual ?? <SettingsNav />; break;
    case "channels":
      content = contextual ?? <>
        <SidebarNavItem to="/channels" label="Channels" />
        <SidebarNavItem to="/chats" label="Agent chats" />
        <SidebarNavItem to="/rooms" label="Rooms" />
      </>;
      break;
  }

  return (
    <aside aria-label="Section navigation" className="channels-first-inner-sidebar">
      <div className="flex min-h-full flex-col gap-1 py-2">{content}</div>
    </aside>
  );
}
