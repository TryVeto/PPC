import type { CanvasCard } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { artifactsApi } from "@/api/artifacts";
import { goalsApi } from "@/api/goals";
import { issuesApi } from "@/api/issues";
import { projectsApi } from "@/api/projects";
import { routinesApi } from "@/api/routines";
import { wikiApi } from "@/api/wiki";

export const canvasCardLabels: Record<CanvasCard["kind"], string> = {
  issue: "Task", project: "Project", goal: "Goal", routine: "Loop", chat: "Agent chat", artifact: "File", wiki: "Wiki page",
};

type CardDetails = { title: string; status?: string; href: string };
type Option = { id: string; title: string };

export async function loadCanvasCard(companyId: string, { kind, id }: CanvasCard): Promise<CardDetails | null> {
  const segment = encodeURIComponent(id);
  switch (kind) {
    case "issue":
    case "chat": {
      const issue = await issuesApi.getCore(segment);
      if (issue.companyId !== companyId || (kind === "chat" && !issue.conversationAgentId)) return null;
      return { title: issue.title, status: issue.status, href: `/issues/${encodeURIComponent(issue.identifier ?? issue.id)}` };
    }
    case "project": {
      const project = await projectsApi.get(id, companyId);
      return project.companyId === companyId ? { title: project.name, status: project.status, href: `/projects/${project.id}` } : null;
    }
    case "goal": {
      const goal = await goalsApi.get(segment);
      return goal.companyId === companyId ? { title: goal.title, status: goal.status, href: `/goals/${goal.id}` } : null;
    }
    case "routine": {
      const routine = await routinesApi.get(segment);
      return routine.companyId === companyId ? { title: routine.title, status: routine.status, href: `/routines/${routine.id}` } : null;
    }
    case "artifact": {
      const { artifacts } = await artifactsApi.list(companyId, { artifactId: id, limit: 1 });
      const file = artifacts.find(item => item.id === id);
      return file ? { title: file.title, status: file.mediaKind, href: file.href } : null;
    }
    case "wiki": {
      const page = await wikiApi.get(companyId, id);
      return page.companyId === companyId ? { title: page.title ?? page.slug, status: page.archivedAt ? "archived" : undefined, href: `/wiki/${encodeURIComponent(page.slug)}` } : null;
    }
  }
}

export async function listCanvasCardOptions(companyId: string, kind: CanvasCard["kind"], query: string): Promise<Option[]> {
  let options: Option[];
  switch (kind) {
    case "issue":
      options = (await issuesApi.listCompact(companyId, { q: query || undefined, limit: 25 }))
        .map(issue => ({ id: issue.id, title: `${issue.identifier ? `${issue.identifier} · ` : ""}${issue.title}` }));
      break;
    case "project":
      options = (await projectsApi.list(companyId)).map(item => ({ id: item.id, title: item.name }));
      break;
    case "goal":
      options = await goalsApi.list(companyId);
      break;
    case "routine":
      options = await routinesApi.list(companyId);
      break;
    case "chat":
      options = await agentChatsApi.list(companyId, true);
      break;
    case "artifact":
      options = (await artifactsApi.list(companyId, { q: query, limit: 25 })).artifacts;
      break;
    case "wiki":
      options = (await wikiApi.list(companyId)).map(item => ({ id: item.id, title: item.title ?? item.slug }));
      break;
  }
  return (kind === "issue" || kind === "artifact" ? options
    : options.filter(item => item.title.toLowerCase().includes(query.toLowerCase()))).slice(0, 25);
}
