import { execFile as execFileCallback } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { logger } from "../middleware/logger.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import type { GitRemoteAuthProvider } from "./git-credentials.js";
import { materializeManagedProjectWorkspace } from "./managed-repository-checkout.js";
import { sanitizeRuntimeServiceBaseEnv } from "./runtime-service-env.js";

const execFile = promisify(execFileCallback);

/**
 * Execution workspace metadata key holding the checkout's HEAD commit, recorded
 * every time a run prepares the workspace. It lets a later run rebuild a
 * repository-backed task folder that no longer exists on this host (for example
 * after the instance moved to another machine without its task folders).
 */
export const LAST_KNOWN_COMMIT_METADATA_KEY = "lastKnownCommit";

const GIT_TIMEOUT_MS = 30_000;
const COMMIT_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function gitEnv() {
  return { ...sanitizeRuntimeServiceBaseEnv(process.env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C" };
}

async function git(cwd: string, args: string[]) {
  return execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, env: gitEnv() });
}

/** HEAD commit of a git checkout, or null when the folder is not a readable checkout. */
export async function readWorkspaceHeadCommit(cwd: string | null | undefined): Promise<string | null> {
  if (!cwd) return null;
  try {
    const { stdout } = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const commit = stdout.trim();
    return COMMIT_PATTERN.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

export function readLastKnownCommit(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.[LAST_KNOWN_COMMIT_METADATA_KEY];
  return typeof value === "string" && COMMIT_PATTERN.test(value) ? value : null;
}

/**
 * Only folders this instance owns may be recreated: anything under the instance
 * root. An operator-configured path elsewhere stays the operator's to restore.
 */
async function isInsideInstanceRoot(cwd: string, instanceRoot: string): Promise<boolean> {
  if (!path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) return false;
  const root = await realpath(instanceRoot).catch(() => path.resolve(instanceRoot));
  const relative = path.relative(root, cwd);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    && !relative.split(path.sep).some(segment => segment === "" || segment === "." || segment === "..");
}

async function pathIsMissing(cwd: string): Promise<boolean> {
  return lstat(cwd).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return true;
    throw error;
  });
}

async function tryCheckout(cwd: string, input: { branchName: string | null; lastKnownCommit: string | null; baseRef: string | null }) {
  const hasRef = (ref: string) => git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref]).then(() => true, () => false);
  if (input.branchName && await hasRef(`refs/remotes/origin/${input.branchName}^{commit}`)) {
    await git(cwd, ["-c", "core.hooksPath=/dev/null", "checkout", "-B", input.branchName, `refs/remotes/origin/${input.branchName}`]);
    return `branch ${input.branchName} from the remote`;
  }
  if (input.lastKnownCommit && await hasRef(`${input.lastKnownCommit}^{commit}`)) {
    if (input.branchName) {
      await git(cwd, ["-c", "core.hooksPath=/dev/null", "checkout", "-B", input.branchName, input.lastKnownCommit]);
      return `branch ${input.branchName} at its last recorded commit ${input.lastKnownCommit.slice(0, 12)}`;
    }
    await git(cwd, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", input.lastKnownCommit]);
    return `its last recorded commit ${input.lastKnownCommit.slice(0, 12)}`;
  }
  if (input.baseRef && await hasRef(`${input.baseRef}^{commit}`)) {
    await git(cwd, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", input.baseRef]);
    return `base ref ${input.baseRef}`;
  }
  return "the repository's default branch";
}

export type MissingWorkspaceRecovery = { cwd: string; warning: string; kind: "empty_task_folder" | "repository_checkout" };

/**
 * Rebuilds a persisted local workspace folder that no longer exists on this host.
 * A repository-free task folder comes back empty; a repository-backed folder is
 * cloned again and checked out at its pushed branch, its last recorded commit, or
 * its base ref, in that order. Returns null when the folder exists, sits outside
 * the instance root, or cannot be rebuilt; callers then keep their old behavior.
 */
export async function recoverMissingWorkspaceFolder(input: {
  cwd: string | null | undefined;
  repoUrl?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  metadata?: Record<string, unknown> | null;
  resolveGitAuth?: GitRemoteAuthProvider | null;
  instanceRoot?: string;
  context?: Record<string, unknown>;
}): Promise<MissingWorkspaceRecovery | null> {
  const cwd = input.cwd ?? "";
  if (!cwd) return null;
  const instanceRoot = input.instanceRoot ?? resolvePaperclipInstanceRoot();
  if (!await isInsideInstanceRoot(cwd, instanceRoot)) return null;
  if (!await pathIsMissing(cwd)) return null;

  if (!input.repoUrl) {
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const warning = `Task folder "${cwd}" was missing on this host, so it was recreated empty. Files from earlier runs were not available here.`;
    logger.warn({ ...input.context, cwd, event: "missing_workspace_recreated" }, warning);
    return { cwd, warning, kind: "empty_task_folder" };
  }

  const lastKnownCommit = readLastKnownCommit(input.metadata);
  try {
    await mkdir(path.dirname(cwd), { recursive: true, mode: 0o700 });
    await materializeManagedProjectWorkspace(cwd, { repoUrl: input.repoUrl, resolveGitAuth: input.resolveGitAuth ?? null });
    const restoredTo = await tryCheckout(cwd, {
      branchName: input.branchName ?? null, lastKnownCommit, baseRef: input.baseRef ?? null,
    });
    const warning = `Workspace folder "${cwd}" was missing on this host, so it was cloned again from ${input.repoUrl} at ${restoredTo}. Uncommitted or unpushed changes from earlier runs were not available here.`;
    logger.warn({ ...input.context, cwd, repoUrl: input.repoUrl, lastKnownCommit, event: "missing_workspace_recloned" }, warning);
    return { cwd, warning, kind: "repository_checkout" };
  } catch (error) {
    logger.warn({ ...input.context, cwd, repoUrl: input.repoUrl, err: error instanceof Error ? error.message : String(error),
      event: "missing_workspace_reclone_failed" }, "Could not rebuild a missing workspace folder");
    return null;
  }
}
