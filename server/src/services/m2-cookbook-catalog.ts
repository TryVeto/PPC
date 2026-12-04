import { execFile as execFileCallback } from "node:child_process";
import { devNull } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HttpError } from "../errors.js";

const execFile = promisify(execFileCallback);

/**
 * Reads the operator-configured Cookbook checkout as a catalog.
 *
 * Every method resolves HEAD once and then reads only committed objects, so a
 * dirty working tree, an untracked recipe or a `git replace` entry cannot change
 * what a request sees. Recipe ids are validated against a slug pattern before
 * they are used and the paths read are always discovered from the committed
 * tree, never taken from a request.
 */

const MANIFEST = "cookbook.recipe/v1";
const RECIPE_TREE = "recipes/";
const MANIFEST_PATH = /^recipes\/([a-z0-9][a-z0-9-]{0,63})\/recipe\.json$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const GIT_COMMIT = /^[0-9a-f]{7,64}$/;
const FULL_COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_REPOSITORY_PATH = 4096;
const MAX_RECIPES = 128;
const MAX_VERSIONS = 64;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_TREE_BYTES = 1024 * 1024;
const READ_DEADLINE_MS = 8_000;
const CALL_TIMEOUT_MS = 5_000;
/** PostgreSQL `integer` ceiling, because every pin is stored in an int column. */
const POSTGRES_INT_MAX = 2_147_483_647;

export type M2CookbookRecipeStatus = "active" | "draft" | "proposed" | "archived";
export type M2CookbookVersionStatus = "released" | "unreleased";

export interface M2CookbookRecipe {
  id: string;
  name: string;
  description: string;
  /** The integer Paperclip pin; the manifest semver lives on each version. */
  version: number;
  status: M2CookbookRecipeStatus;
}

export interface M2CookbookVersion {
  version: number;
  manifestVersion: string;
  gitCommit: string | null;
  status: M2CookbookVersionStatus;
  designOnly: boolean;
}

export interface M2CookbookCatalog {
  listRecipes(): Promise<M2CookbookRecipe[]>;
  getRecipe(id: string): Promise<M2CookbookRecipe | null>;
  listVersions(id: string): Promise<M2CookbookVersion[] | null>;
}

type ParsedRecipe = {
  recipe: M2CookbookRecipe;
  versions: M2CookbookVersion[];
};

type ManifestEntry = {
  id: string;
  oid: string;
  /** Blob size from the tree listing, so an oversized manifest never spawns a read. */
  size: number;
};

class GitReadError extends Error {
  constructor(readonly limit = false) {
    super("The cookbook repository could not be read.");
  }
}

const unavailable = () => new HttpError(503, "The cookbook repository is unavailable.");

/**
 * The child environment is built explicitly. A stray `GIT_DIR`, `GIT_WORK_TREE`,
 * `GIT_OBJECT_DIRECTORY` or `GIT_CONFIG_*` in the server process therefore
 * cannot redirect the read, and replacement refs are disabled twice so a local
 * `git replace` cannot change which bytes a commit resolves to.
 */
function readOnlyGitEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ASKPASS: "",
    GIT_ALLOW_PROTOCOL: "",
    LC_ALL: "C",
  };
}

async function runGit(
  repository: string,
  args: string[],
  maxBytes: number,
  deadline: number,
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw unavailable();
  try {
    const { stdout } = await execFile("git", ["--no-replace-objects", "-C", repository, ...args], {
      encoding: "utf8",
      timeout: Math.min(CALL_TIMEOUT_MS, remaining),
      killSignal: "SIGKILL",
      maxBuffer: maxBytes,
      env: readOnlyGitEnvironment(),
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    // Only a bounded-output overflow is the manifest's fault; every other
    // failure means the repository itself could not be read.
    const code = (error as { code?: unknown } | null)?.code;
    throw new GitReadError(code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  }
}

function usableRepository(repository: string): boolean {
  return typeof repository === "string" &&
    repository.length > 0 &&
    repository.length <= MAX_REPOSITORY_PATH &&
    !repository.includes("\0") &&
    path.isAbsolute(repository);
}

async function resolveHead(repository: string, deadline: number): Promise<string> {
  const stdout = await runGit(repository, ["rev-parse", "--show-prefix", "--verify", "HEAD^{commit}"], 4096, deadline);
  // Git discovers parent repositories by default; a configured subdirectory
  // is not permission to read the enclosing checkout.
  const [prefix, commit] = stdout.trimEnd().split(/\r?\n/);
  if (prefix !== "" || !commit || !FULL_COMMIT.test(commit)) throw new GitReadError();
  return commit;
}

/** One tree listing yields every manifest path, so no request path reaches Git. */
async function listManifestEntries(
  repository: string,
  commit: string,
  deadline: number,
): Promise<ManifestEntry[]> {
  const stdout = await runGit(
    repository,
    ["ls-tree", "-r", "-l", "-z", "--full-tree", commit, "--", RECIPE_TREE],
    MAX_TREE_BYTES,
    deadline,
  );
  const entries = new Map<string, ManifestEntry>();
  for (const raw of stdout.split("\0")) {
    if (!raw) continue;
    const tab = raw.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, oid, size] = raw.slice(0, tab).trim().split(/\s+/);
    const match = MANIFEST_PATH.exec(raw.slice(tab + 1));
    // A symlink is a blob with mode 120000, so require a regular file.
    if (!match || mode !== "100644" || type !== "blob" || !FULL_COMMIT.test(oid ?? "")) continue;
    const bytes = Number(size);
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw unavailable();
    if (entries.has(match[1])) continue;
    if (entries.size >= MAX_RECIPES) throw unavailable();
    entries.set(match[1], { id: match[1], oid, size: bytes });
  }
  return [...entries.values()];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= POSTGRES_INT_MAX;
}

/** Only allowlisted manifest text reaches the response; files are never read. */
function plainText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

const RECIPE_STATUS: Record<string, M2CookbookRecipeStatus> = {
  active: "active",
  released: "active",
  stable: "active",
  draft: "draft",
  "dev-rehearsal": "draft",
  rehearsal: "draft",
  "synthetic-only": "draft",
  provisional: "draft",
  proposed: "proposed",
  archived: "archived",
  deprecated: "archived",
  retired: "archived",
};

function recipeStatus(value: unknown): M2CookbookRecipeStatus | null {
  if (typeof value !== "string" || !Object.hasOwn(RECIPE_STATUS, value)) return null;
  return RECIPE_STATUS[value];
}

function versionStatus(value: unknown): M2CookbookVersionStatus | null {
  return value === "released" || value === "unreleased" ? value : null;
}

/**
 * A manifest is either a whole valid recipe or nothing. A partial pin set, a
 * duplicate integer version or an unknown status excludes the recipe instead of
 * returning a version the stats read could not match.
 */
function parseRecipe(id: string, text: string): ParsedRecipe | null {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  const manifest = record(value);
  if (!manifest) return null;
  if (manifest.standard !== MANIFEST) return null;
  if (manifest.id !== id) return null;
  if (typeof manifest.version !== "string" || !SEMVER.test(manifest.version)) return null;

  const status = recipeStatus(manifest.status);
  if (!status) return null;
  const name = plainText(manifest.title, 200);
  if (!name) return null;
  const description = plainText(manifest.description, 240);

  const paperclip = record(manifest.paperclip);
  if (!paperclip) return null;
  if (paperclip.recipeId !== id) return null;
  if (!positiveInteger(paperclip.recipeVersion)) return null;
  const revisions = Array.isArray(paperclip.revisions) ? paperclip.revisions : null;
  if (!revisions || revisions.length === 0 || revisions.length > MAX_VERSIONS) return null;

  const versions: M2CookbookVersion[] = [];
  const seen = new Set<number>();
  for (const entry of revisions) {
    const revision = record(entry);
    if (!revision) return null;
    if (!positiveInteger(revision.recipeVersion)) return null;
    if (typeof revision.manifestVersion !== "string" || !SEMVER.test(revision.manifestVersion)) return null;
    const commit = revision.gitCommit;
    if (commit !== null && (typeof commit !== "string" || !GIT_COMMIT.test(commit))) return null;
    const revisionStatus = versionStatus(revision.status);
    if (!revisionStatus) return null;
    if (typeof revision.designOnly !== "boolean") return null;
    if (seen.has(revision.recipeVersion)) return null;
    seen.add(revision.recipeVersion);
    versions.push({
      version: revision.recipeVersion,
      manifestVersion: revision.manifestVersion,
      gitCommit: commit,
      status: revisionStatus,
      designOnly: revision.designOnly,
    });
  }
  // The current pin must be one of the registered revisions.
  if (!seen.has(paperclip.recipeVersion)) return null;

  versions.sort((left, right) =>
    left.version - right.version ||
    left.manifestVersion.localeCompare(right.manifestVersion) ||
    (left.gitCommit ?? "").localeCompare(right.gitCommit ?? ""));

  return {
    recipe: {
      id,
      name,
      description,
      version: paperclip.recipeVersion,
      status,
    },
    versions,
  };
}

async function readRecipe(
  repository: string,
  entry: ManifestEntry,
  deadline: number,
): Promise<ParsedRecipe | null> {
  // An oversized manifest is one invalid recipe, not a repository outage.
  if (entry.size > MAX_MANIFEST_BYTES) return null;
  if (Date.now() >= deadline) throw unavailable();
  let text: string;
  try {
    text = await runGit(repository, ["cat-file", "blob", entry.oid], MAX_MANIFEST_BYTES + 4096, deadline);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // Only the bounded-output guard excludes the recipe; a missing object or a
    // timed-out read is unknown data, so the read fails as 503 instead of
    // being reported as a missing (404) recipe.
    if (error instanceof GitReadError && error.limit) return null;
    throw unavailable();
  }
  if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) return null;
  return parseRecipe(entry.id, text);
}

export function createM2CookbookCatalog(repository: string): M2CookbookCatalog {
  const ready = usableRepository(repository);

  function assertRepository(): void {
    if (!ready) throw unavailable();
  }

  async function snapshot(): Promise<{ deadline: number; entries: ManifestEntry[] }> {
    assertRepository();
    const deadline = Date.now() + READ_DEADLINE_MS;
    let commit: string;
    let entries: ManifestEntry[];
    try {
      commit = await resolveHead(repository, deadline);
      entries = await listManifestEntries(repository, commit, deadline);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw unavailable();
    }
    return { deadline, entries };
  }

  return {
    async listRecipes() {
      const { deadline, entries } = await snapshot();
      const recipes: M2CookbookRecipe[] = [];
      for (const entry of entries) {
        const parsed = await readRecipe(repository, entry, deadline);
        if (parsed) recipes.push(parsed.recipe);
      }
      return recipes.sort((left, right) => left.id.localeCompare(right.id));
    },

    async getRecipe(id) {
      if (!ready) throw unavailable();
      if (typeof id !== "string" || !SLUG.test(id)) return null;
      const { deadline, entries } = await snapshot();
      const entry = entries.find(candidate => candidate.id === id);
      if (!entry) return null;
      const parsed = await readRecipe(repository, entry, deadline);
      return parsed ? parsed.recipe : null;
    },

    async listVersions(id) {
      if (!ready) throw unavailable();
      if (typeof id !== "string" || !SLUG.test(id)) return null;
      const { deadline, entries } = await snapshot();
      const entry = entries.find(candidate => candidate.id === id);
      if (!entry) return null;
      const parsed = await readRecipe(repository, entry, deadline);
      return parsed ? parsed.versions : null;
    },
  };
}
