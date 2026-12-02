export interface WorkpadComment {
  id: string;
  body: string;
  authorAgentId: string | null;
  updatedAt: Date;
}

const checkbox = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\](?=\s|$)/gm;
const statusLine = /^(?:status\b|blocked(?:[*_]+)?:|waiting\b|todo\b|in progress\b|in review\b|rework\b|done\b|completed\b|cancell?ed\b)/i;

export function isBlockedWorkpad(firstLine: string) {
  return /^blocked(?:[*_]+)?:/i.test(firstLine.replace(/^[\s#*_>`+-]+/, ""));
}

// Prefer the newest matching assignee comment, then the newest matching agent
// comment. A workpad has a Markdown task item or a recognizable opening status.
export function findWorkpad(comments: readonly WorkpadComment[], assigneeAgentId: string | null) {
  const candidates = comments.filter(comment => comment.authorAgentId).sort((a, b) =>
    Number(b.authorAgentId === assigneeAgentId) - Number(a.authorAgentId === assigneeAgentId)
    || b.updatedAt.getTime() - a.updatedAt.getTime()
    || b.id.localeCompare(a.id));
  for (const comment of candidates) {
    const firstLine = comment.body.split(/\r?\n/, 1)[0]!.replace(/^[\s#*_>`+-]+/, "");
    const checks = [...comment.body.matchAll(checkbox)].map(match => match[1] !== " ");
    if (checks.length || statusLine.test(firstLine)) {
      return { id: comment.id, firstLine, checks };
    }
  }
  return null;
}

export interface RoutingPullRequest {
  name: string;
  state: string | null;
  mergeable?: boolean;
  checksPassing?: boolean;
}

interface StatusChange {
  from: string | null;
  to: string | null;
  actorType: string;
  at: Date;
}

type Decision =
  | { action: "start"; contextNote?: string; rework?: boolean; waitingOnSebastian?: boolean }
  | { action: "skip"; reason: string; waitingOnSebastian?: boolean }
  | { action: "short_circuit"; nextStatus: "done" | "in_review"; reason: string; pullRequest: string };

export function routeIssueState(input: {
  status: string;
  workpad: ReturnType<typeof findWorkpad>;
  wakeSource: "human_message" | "other";
  pullRequests?: readonly RoutingPullRequest[];
  linearStateName?: string | null;
  latestStatusChange?: StatusChange;
  lastReviewAt?: Date;
  lastRunFinishedAt?: Date;
}): Decision {
  const { status, workpad } = input;
  const blocked = workpad ? isBlockedWorkpad(workpad.firstLine) : false;
  if (status === "done" || status === "cancelled") {
    return { action: "skip", reason: `Issue is already ${status}.` };
  }
  if (status === "in_review") {
    const waitingOnSebastian = blocked;
    if (input.wakeSource === "human_message") {
      return { action: "start", waitingOnSebastian,
        contextNote: `${blocked ? "This issue is waiting on Sebastian. " : ""}Keep this issue In Review and do not merge anything unless the human's message asks you to do so.` };
    }
    return { action: "skip", waitingOnSebastian,
      reason: blocked ? "Issue is waiting on Sebastian." : "Issue is In Review and is waiting for a human response or status change." };
  }
  if (status !== "todo" && status !== "in_progress") return { action: "start" };
  if (!blocked && workpad?.checks.length && workpad.checks.every(Boolean)) {
    const prs = input.pullRequests ?? [];
    const merged = prs.find(pr => pr.state === "merged");
    const finished = merged ?? prs.find(pr => pr.state === "open" && pr.mergeable === true && pr.checksPassing === true);
    if (finished) return {
      action: "short_circuit", nextStatus: merged ? "done" : "in_review", pullRequest: finished.name,
      reason: `Run skipped because the work was already finished (${finished.name}).`,
    };
  }
  const change = input.latestStatusChange;
  const rework = /rework/i.test(input.linearStateName ?? "") || Boolean(
    change?.actorType === "user" && change.from === "in_review" && (change.to === "todo" || change.to === "in_progress")
    && (!input.lastRunFinishedAt || input.lastRunFinishedAt < change.at),
  );
  const resume = workpad ? `Read workpad comment ${workpad.id} and the branch's commits first. Do not redo committed work.` : "";
  if (rework) {
    const since = input.lastReviewAt ? ` (${input.lastReviewAt.toISOString()})` : "";
    return { action: "start", rework: true,
      contextNote: [resume, `Read and address review comments written since the issue last entered In Review${since}. Continue on the same branch and workspace. Do not create a new branch or workspace.`].filter(Boolean).join(" ") };
  }
  return status === "in_progress" && resume ? { action: "start", contextNote: resume } : { action: "start" };
}
