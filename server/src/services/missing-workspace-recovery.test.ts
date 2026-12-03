import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isBoundIsolatedTaskDirectory, materializeIsolatedTaskDirectory } from "./isolated-task-directory.js";
import {
  LAST_KNOWN_COMMIT_METADATA_KEY,
  readLastKnownCommit,
  readWorkspaceHeadCommit,
  recoverMissingWorkspaceFolder,
} from "./missing-workspace-recovery.js";

const execFile = promisify(execFileCallback);
const git = (cwd: string, ...args: string[]) => execFile("git", ["-C", cwd, ...args], {
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
}).then(result => result.stdout.trim());

describe("missing workspace folder recovery", () => {
  let scratch: string | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (scratch) await rm(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  async function setup() {
    scratch = await mkdtemp(path.join(os.tmpdir(), "paperclip-missing-ws-"));
    const instanceRoot = path.join(scratch, "instance");
    await mkdir(instanceRoot, { recursive: true });
    return { instanceRoot };
  }

  async function makeRemote() {
    const remote = path.join(scratch!, "remote.git");
    const work = path.join(scratch!, "seed");
    await execFile("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
    await execFile("git", ["init", "--quiet", "--initial-branch=main", work]);
    await writeFile(path.join(work, "README.md"), "base\n");
    await git(work, "add", ".");
    await git(work, "commit", "--quiet", "-m", "base");
    const base = await git(work, "rev-parse", "HEAD");
    await git(work, "checkout", "--quiet", "-b", "task-branch");
    await writeFile(path.join(work, "README.md"), "pushed work\n");
    await git(work, "commit", "--quiet", "-am", "pushed work");
    const pushed = await git(work, "rev-parse", "HEAD");
    await git(work, "push", "--quiet", remote, "main", "task-branch");
    return { remote, base, pushed };
  }

  it("recreates a missing repository-free task folder empty", async () => {
    const { instanceRoot } = await setup();
    const cwd = path.join(instanceRoot, "isolated-workspace-attempts", "co", "issue", "run");
    const result = await recoverMissingWorkspaceFolder({ cwd, instanceRoot });
    expect(result?.kind).toBe("empty_task_folder");
    expect(result?.warning).toContain("recreated empty");
    expect((await stat(cwd)).isDirectory()).toBe(true);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("leaves an existing folder and folders outside the instance root alone", async () => {
    const { instanceRoot } = await setup();
    const existing = path.join(instanceRoot, "isolated-workspaces", "co", "issue");
    await mkdir(existing, { recursive: true });
    await writeFile(path.join(existing, "keep.txt"), "keep");
    expect(await recoverMissingWorkspaceFolder({ cwd: existing, instanceRoot })).toBeNull();
    expect(await readFile(path.join(existing, "keep.txt"), "utf8")).toBe("keep");

    const outside = path.join(scratch!, "operator-folder");
    expect(await recoverMissingWorkspaceFolder({ cwd: outside, instanceRoot })).toBeNull();
    await expect(stat(outside)).rejects.toThrow();
    expect(await recoverMissingWorkspaceFolder({ cwd: path.join(instanceRoot, "a", "..", "..", "x"), instanceRoot })).toBeNull();
    expect(await recoverMissingWorkspaceFolder({ cwd: "relative/path", instanceRoot })).toBeNull();
    expect(await recoverMissingWorkspaceFolder({ cwd: instanceRoot, instanceRoot })).toBeNull();
  });

  it("clones a missing repository-backed folder at its pushed branch", async () => {
    const { instanceRoot } = await setup();
    const { remote, pushed } = await makeRemote();
    const cwd = path.join(instanceRoot, "isolated-workspace-attempts", "co", "issue", "run", "workspace");
    const result = await recoverMissingWorkspaceFolder({ cwd, instanceRoot, repoUrl: remote, branchName: "task-branch" });
    expect(result?.kind).toBe("repository_checkout");
    expect(result?.warning).toContain("branch task-branch from the remote");
    expect(await readWorkspaceHeadCommit(cwd)).toBe(pushed);
    expect(await git(cwd, "symbolic-ref", "--short", "HEAD")).toBe("task-branch");
  });

  it("consults the credential provider when recloning", async () => {
    const { instanceRoot } = await setup();
    const { remote } = await makeRemote();
    const cwd = path.join(instanceRoot, "projects", "co", "p-auth", "repo");
    const resolveGitAuth = vi.fn(async () => ({ configArgs: [], env: {}, source: "company_secret" as const, secretName: null }));
    const result = await recoverMissingWorkspaceFolder({ cwd, instanceRoot, repoUrl: remote, resolveGitAuth });
    expect(result?.kind).toBe("repository_checkout");
    expect(resolveGitAuth).toHaveBeenCalledWith(remote);
  });

  it("falls back to the last recorded commit, then the base ref", async () => {
    const { instanceRoot } = await setup();
    const { remote, base, pushed } = await makeRemote();
    const byCommit = path.join(instanceRoot, "projects", "co", "p1", "repo");
    const recovered = await recoverMissingWorkspaceFolder({
      cwd: byCommit, instanceRoot, repoUrl: remote, branchName: "never-pushed",
      metadata: { [LAST_KNOWN_COMMIT_METADATA_KEY]: base },
    });
    expect(recovered?.warning).toContain("last recorded commit");
    expect(await readWorkspaceHeadCommit(byCommit)).toBe(base);
    expect(await git(byCommit, "symbolic-ref", "--short", "HEAD")).toBe("never-pushed");

    const byBase = path.join(instanceRoot, "projects", "co", "p2", "repo");
    await recoverMissingWorkspaceFolder({ cwd: byBase, instanceRoot, repoUrl: remote, baseRef: "origin/task-branch" });
    expect(await readWorkspaceHeadCommit(byBase)).toBe(pushed);
  });

  it("returns null instead of throwing when the repository cannot be cloned", async () => {
    const { instanceRoot } = await setup();
    const cwd = path.join(instanceRoot, "projects", "co", "p", "repo");
    expect(await recoverMissingWorkspaceFolder({ cwd, instanceRoot, repoUrl: path.join(scratch!, "no-such-repo.git") })).toBeNull();
  });

  it("reads only well-formed recorded commits", () => {
    expect(readLastKnownCommit({ [LAST_KNOWN_COMMIT_METADATA_KEY]: "a".repeat(40) })).toBe("a".repeat(40));
    expect(readLastKnownCommit({ [LAST_KNOWN_COMMIT_METADATA_KEY]: "--upload-pack=x" })).toBeNull();
    expect(readLastKnownCommit(null)).toBeNull();
  });
});

describe("bound task directory missing on this host", () => {
  let root: string | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it("recreates the bound folder empty instead of refusing the binding", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "paperclip-missing-bound-"));
    vi.stubEnv("PAPERCLIP_HOME", root);
    const identity = { companyId: "company-1", issueId: "issue-1" };
    const cwd = await materializeIsolatedTaskDirectory({ ...identity, attemptId: "prior-attempt" });
    await rm(cwd, { recursive: true, force: true });
    const workspace = {
      id: "ws-1", companyId: identity.companyId, sourceIssueId: identity.issueId, status: "active",
      mode: "isolated_workspace", strategyType: "project_primary", providerType: "local_fs",
      cwd, repoUrl: null, branchName: null,
    } as Parameters<typeof isBoundIsolatedTaskDirectory>[0]["workspace"];
    expect(await isBoundIsolatedTaskDirectory({ ...identity, workspaceId: "ws-1", workspace })).toBe(true);
    expect(await readdir(cwd)).toEqual([]);
    expect(await materializeIsolatedTaskDirectory({ ...identity, reuseCwd: cwd })).toBe(cwd);
  });

  it("still refuses another task's folder", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "paperclip-missing-bound-"));
    vi.stubEnv("PAPERCLIP_HOME", root);
    const cwd = await materializeIsolatedTaskDirectory({ companyId: "company-1", issueId: "issue-2", attemptId: "a" });
    await rm(cwd, { recursive: true, force: true });
    await expect(materializeIsolatedTaskDirectory({ companyId: "company-1", issueId: "issue-1", reuseCwd: cwd, recreateMissing: true }))
      .rejects.toThrow("not this task's directory");
    await expect(stat(cwd)).rejects.toThrow();
  });
});
