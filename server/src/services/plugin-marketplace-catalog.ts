import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";
import { parseGitHubSkillRepositoryUrl, marketplaceSourceInput, type MarketplacePlugin, type MarketplaceSource } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { ghFetch, resolveRawGitHubUrl } from "./github-fetch.js";

type JsonObject = Record<string, unknown>;
type Repository = { repositoryUrl: string; ref: string };
type Revision = { sha: string; updatedAt: string | null; paths: Set<string> };

const marketplaceFiles = [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json"];
const pluginFiles = ["plugin.json", ".codex-plugin/plugin.json", ".claude-plugin/plugin.json"];
const commitPattern = /^[a-f0-9]{40}$/i;
const text = (value: unknown, limit = 255) => typeof value === "string" ? value.trim().slice(0, limit) : "";
const object = (value: unknown): JsonObject | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;

function directory(value: unknown) {
  const input = text(value, 1000).replace(/^\.\//, "").replace(/\/$/, "");
  if (!input || input === ".") return "";
  if (!input.split("/").every(segment => segment && segment !== "." && segment !== ".." && /^[\w .@+-]+$/.test(segment))) {
    throw unprocessable("Invalid plugin path.");
  }
  return input;
}

function pluginSource(value: unknown, marketplace: Repository & { sha: string }) {
  const descriptor = object(value);
  const type = descriptor?.source ?? descriptor?.type;
  if (type === "npm" || (typeof value === "string" && value.startsWith("npm:"))) {
    throw unprocessable("npm sources are not supported yet.");
  }
  if ((typeof value === "string" && !/^(?:\w+:|git@)/.test(value)) || type === "local" || type === "path") {
    return { repositoryUrl: marketplace.repositoryUrl, ref: marketplace.sha, directory: directory(descriptor ? descriptor.path : value) };
  }
  const remote = typeof value === "string" ? value : type === "github" && typeof descriptor?.repo === "string"
    ? `https://github.com/${descriptor.repo}` : descriptor?.url;
  const normalized = text(remote).replace(/^git\+/, "")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/");
  const repo = parseGitHubSkillRepositoryUrl(normalized);
  if (!repo || repo.trackingRef) throw unprocessable("Only GitHub Git sources are supported yet.");
  const sha = text(descriptor?.sha);
  if (sha && !commitPattern.test(sha)) throw unprocessable("Invalid plugin commit SHA.");
  const parsed = marketplaceSourceInput.safeParse({ repositoryUrl: repo.repositoryUrl, ref: sha || text(descriptor?.ref) || "HEAD" });
  if (!parsed.success) throw unprocessable("Invalid plugin Git ref.");
  return { ...parsed.data, directory: directory(descriptor?.path) };
}

async function json(url: string, deadline: AbortSignal) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(12_000)]);
  const response = await ghFetch(url, { redirect: "error", signal });
  if (!response.ok) throw unprocessable(`GitHub returned HTTP ${response.status}.`);
  const reader = response.body?.getReader();
  if (!reader) throw unprocessable("GitHub returned an empty response.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 12_000_000) throw unprocessable("GitHub response exceeds the marketplace size limit.");
      chunks.push(value);
    }
    const result = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (result) return result;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  } finally {
    await reader.cancel();
  }
  throw unprocessable("Malformed JSON manifest.");
}

// The Claude catalog references hundreds of independent repositories. Scan
// pinned external archives without spending a GitHub API request per tree, and
// only read names from regular files. All manifest contents still come from raw GitHub.
async function archivePaths(fullName: string, sha: string, deadline: AbortSignal) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(20_000)]);
  const response = await ghFetch(`https://codeload.github.com/${fullName}/tar.gz/${sha}`, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw unprocessable(`GitHub archive returned HTTP ${response.status}.`);
  const paths = new Set<string>();
  let bytes = 0;
  let updatedAt: string | null = null;
  const sizeLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > 48 * 1024 * 1024) callback(unprocessable("Plugin repository archive exceeds the scan limit."));
      else callback(null, chunk);
    },
  });
  const tar = extract();
  tar.on("entry", (header, stream, next) => {
    updatedAt ??= header.mtime?.toISOString() ?? null;
    const slash = header.name.indexOf("/");
    if (header.type === "file" && slash >= 0) paths.add(header.name.slice(slash + 1));
    stream.on("end", next);
    stream.resume();
  });
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createGunzip(), sizeLimit, tar, { signal });
  return { paths, updatedAt };
}

async function resolveRevision(repository: Repository, deadline: AbortSignal, marketplace = false): Promise<Revision> {
  const fullName = parseGitHubSkillRepositoryUrl(repository.repositoryUrl)!.fullName;
  const api = `https://api.github.com/repos/${fullName}`;
  const commit = marketplace || !commitPattern.test(repository.ref)
    ? await json(`${api}/commits/${encodeURIComponent(repository.ref)}`, deadline) : null;
  const sha = commit ? text(commit.sha) : repository.ref;
  if (!commitPattern.test(sha)) throw unprocessable("Could not resolve an immutable GitHub commit.");
  const date = text(object(object(commit?.commit)?.committer)?.date);
  const updatedAt = date && Number.isFinite(Date.parse(date)) ? date : null;
  if (!marketplace) {
    const archive = await archivePaths(fullName, sha, deadline);
    return { sha, paths: archive.paths, updatedAt: updatedAt ?? archive.updatedAt };
  }
  const tree = await json(`${api}/git/trees/${sha}?recursive=1`, deadline);
  if (tree.truncated || !Array.isArray(tree.tree)) throw unprocessable("GitHub did not return a complete repository tree.");
  const paths = new Set<string>();
  for (const value of tree.tree) {
    const entry = object(value);
    if (entry?.type === "blob" && entry.mode !== "120000" && typeof entry.path === "string") paths.add(entry.path);
  }
  return { sha, updatedAt, paths };
}

function rawJson(repositoryUrl: string, sha: string, deadline: AbortSignal, filename: string) {
  const [owner, repo] = parseGitHubSkillRepositoryUrl(repositoryUrl)!.fullName.split("/");
  return json(resolveRawGitHubUrl("github.com", owner!, repo!, sha, filename.split("/").map(encodeURIComponent).join("/")), deadline);
}

function safeMcpUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2000 || /[{}$\s]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}

function readMcpServers(input: JsonObject, servers: Map<string, string | null>) {
  for (const [name, raw] of Object.entries(object(input.mcpServers) ?? input)) {
    const config = object(raw);
    if (config && name.length <= 160) servers.set(name, config.command ? null : safeMcpUrl(config.url));
  }
}

export async function inspectMarketplacePlugin(
  entry: JsonObject,
  plugin: MarketplacePlugin,
  revision: Revision,
  readManifest: (filename: string) => Promise<JsonObject>,
): Promise<MarketplacePlugin> {
  const prefix = plugin.directory ? `${plugin.directory}/` : "";
  const filenames = [...revision.paths].filter(filename => filename.startsWith(prefix)).map(filename => filename.slice(prefix.length));
  const files = new Set(filenames);
  const manifestFile = pluginFiles.find(filename => files.has(filename));
  const manifest = manifestFile ? await readManifest(prefix + manifestFile) : {};
  const omitted = new Set<string>();
  for (const field of ["hooks", "commands", "scripts", "agents", "rules", "outputStyles"]) {
    if (Object.hasOwn(entry, field) || Object.hasOwn(manifest, field)
      || filenames.some(filename => filename.split("/").some(segment => segment === field || segment === `${field}.json`))) omitted.add(field);
  }
  if (filenames.some(filename => /\.(?:sh|m?js|cjs|ts|py|rb|bash)$/i.test(filename))) omitted.add("scripts");
  const servers = new Map<string, string | null>();
  const configs = new Set(["mcp.json", ".mcp.json"]);
  for (const input of [entry.mcpServers, manifest.mcpServers]) {
    const inline = object(input);
    if (inline) readMcpServers(inline, servers);
    if (typeof input === "string") {
      try {
        const filename = directory(input);
        if (filename.endsWith(".json")) configs.add(filename);
      } catch {
        omitted.add("MCP configuration");
      }
    }
  }
  for (const filename of configs) {
    if (files.has(filename)) readMcpServers(await readManifest(prefix + filename), servers);
  }
  return {
    ...plugin,
    description: text(manifest.description, 4000) || plugin.description,
    category: text(manifest.category) || plugin.category,
    commitSha: revision.sha,
    updatedAt: revision.updatedAt ?? plugin.updatedAt,
    skills: filenames.filter(filename => /^skills\/[^/]+\/SKILL\.md$/.test(filename))
      .map(filename => prefix + filename).sort(),
    mcpServers: [...servers].map(([name, url]) => ({ name, url })),
    omitted: [...omitted],
  };
}

export async function refreshMarketplaceCatalog(repository: Repository, previous?: MarketplaceSource): Promise<MarketplaceSource> {
  const deadline = AbortSignal.timeout(90_000);
  const revision = await resolveRevision(repository, deadline, true);
  const marketplace = marketplaceFiles.find(filename => revision.paths.has(filename));
  if (!marketplace) throw unprocessable("No Codex or Claude marketplace manifest was found.");
  const manifest = await rawJson(repository.repositoryUrl, revision.sha, deadline, marketplace);
  if (!Array.isArray(manifest.plugins)) throw unprocessable("Marketplace manifest must contain a plugins array.");
  if (manifest.plugins.length > 500) throw unprocessable("Marketplace contains more than 500 entries.");
  const entries = new Map<string, JsonObject>();
  for (const raw of manifest.plugins) {
    const entry = object(raw);
    const name = text(entry?.name);
    if (entry && name && !entries.has(name)) entries.set(name, entry);
  }
  const pending = [...entries.entries()];
  const cached = new Map((previous?.commitSha === revision.sha ? previous.plugins : [])
    .filter(plugin => !plugin.unavailable).map(plugin => [plugin.name, plugin]));
  const plugins: MarketplacePlugin[] = [];
  const revisions = new Map<string, Promise<Revision>>();
  async function inspectEntries() {
    for (;;) {
      const next = pending.shift();
      if (!next) return;
      const [name, entry] = next;
      let plugin: MarketplacePlugin = {
        name, description: text(entry.description, 4000), category: text(entry.category) || "Uncategorized",
        repositoryUrl: repository.repositoryUrl, directory: "", commitSha: null, updatedAt: revision.updatedAt,
        skills: [], mcpServers: [], omitted: [], unavailable: null,
      };
      try {
        const source = pluginSource(entry.source, { ...repository, sha: revision.sha });
        plugin = { ...plugin, repositoryUrl: source.repositoryUrl, directory: source.directory };
        const latest = cached.get(name);
        if (latest && latest.commitSha === source.ref) {
          plugins.push(latest);
          continue;
        }
        if (deadline.aborted) throw unprocessable("The refresh time limit was reached. Refresh again to load this plugin.");
        let pinned = revision;
        if (source.repositoryUrl !== repository.repositoryUrl || source.ref !== revision.sha) {
          const key = `${source.repositoryUrl}@${source.ref}`;
          let lookup = revisions.get(key);
          if (!lookup) {
            lookup = resolveRevision(source, deadline);
            revisions.set(key, lookup);
          }
          pinned = await lookup;
        }
        plugins.push(await inspectMarketplacePlugin(entry, plugin, pinned, rawJson.bind(null, source.repositoryUrl, pinned.sha, deadline)));
      } catch (error) {
        plugins.push({ ...plugin, unavailable: error instanceof Error ? error.message : "Plugin could not be read." });
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, inspectEntries));
  return { ...repository, plugins: plugins.sort((a, b) => a.name.localeCompare(b.name)), commitSha: revision.sha, refreshedAt: new Date().toISOString() };
}
