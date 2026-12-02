import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshMarketplaceCatalog } from "../services/plugin-marketplace-catalog.js";

const repositoryUrl = "https://github.com/example/packs";
const sha = "a".repeat(40);
const externalSha = "b".repeat(40);
const rev = { repositoryUrl, ref: "main" };

afterEach(() => vi.unstubAllGlobals());

function github(files: Record<string, unknown>, marketPath = ".agents/plugins/marketplace.json") {
  const paths = Object.keys(files).map(path => ({ path, type: "blob", mode: "100644" }));
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/commits/main")) return Response.json({ sha, commit: { committer: { date: "2026-12-01T00:00:00.000Z" } } });
    if (url.includes(`/git/trees/${sha}`)) return Response.json({ tree: paths });
    if (url === `https://codeload.github.com/example/other/tar.gz/${externalSha}`) {
      const tar = pack();
      const chunks: Buffer[] = [];
      tar.entry({ name: "other/nested/skills/external/SKILL.md" }, "external");
      tar.finalize();
      for await (const chunk of tar) chunks.push(chunk);
      return new Response(new Uint8Array(gzipSync(Buffer.concat(chunks))));
    }
    const filename = url.split(`/${sha}/`)[1];
    if (filename && Object.hasOwn(files, filename)) {
      return files[filename] === null ? new Response("{ broken") : Response.json(files[filename]);
    }
    throw new Error(`Unexpected GitHub request for ${marketPath}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("plugin marketplace manifests", () => {
  it.each(["plugin.json", ".codex-plugin/plugin.json", ".claude-plugin/plugin.json"])("reads %s at the pinned revision", async manifest => {
    const marketPath = manifest.includes("claude") ? ".claude-plugin/marketplace.json" : ".agents/plugins/marketplace.json";
    const fetch = github({
      [marketPath]: { plugins: [{ name: "package", source: { source: "local", path: "./plugins/package" } }] },
      [`plugins/package/${manifest}`]: {
        description: "Manifest description",
        category: "Development",
        hooks: { Stop: [{ command: "never-store-or-run-this" }] },
        scripts: { install: "also-never-store" },
        mcpServers: { remote: { url: "https://example.com/mcp", headers: { Authorization: "never-store-token" } } },
      },
      "plugins/package/.mcp.json": { mcpServers: { cli: { command: "never-store-command", args: ["private"] } } },
      "plugins/package/hooks/hooks.json": { hook: "never-read-file" },
      "plugins/package/commands/go.md": {},
      "plugins/package/skills/one/SKILL.md": {},
      "plugins/package/skills/one/examples/nested/SKILL.md": {},
    }, marketPath);
    const result = await refreshMarketplaceCatalog(rev);
    expect(result.commitSha).toBe(sha);
    expect(result.plugins).toEqual([expect.objectContaining({
      commitSha: sha, name: "package", description: "Manifest description", category: "Development",
      skills: ["plugins/package/skills/one/SKILL.md"],
      mcpServers: [{ name: "remote", url: "https://example.com/mcp" }, { name: "cli", url: null }],
      omitted: ["hooks", "commands", "scripts"],
    })]);
    expect(JSON.stringify(result)).not.toMatch(/never-store|never-read/);
    expect(fetch.mock.calls.map(([url]) => url).filter(url => url.includes("raw.githubusercontent.com")))
      .toEqual([marketPath, `plugins/package/${manifest}`, "plugins/package/.mcp.json"].map(file =>
        `https://raw.githubusercontent.com/example/packs/${sha}/${file}`));
  });

  it("isolates malformed plugins and identifies npm and pinned Git subdirectory entries", async () => {
    github({
      ".agents/plugins/marketplace.json": {
        plugins: [
          { name: "broken", source: "./broken" },
          { name: "npm", source: { source: "npm", package: "test" } },
          { name: "remote", source: { source: "git-subdir", url: "https://github.com/example/other.git", path: "nested", sha: externalSha } },
        ],
      },
      "broken/plugin.json": null,
    });
    const { plugins } = await refreshMarketplaceCatalog(rev);
    expect(plugins[0].unavailable).toMatch(/malformed/i);
    expect(plugins[1].unavailable).toMatch(/not supported yet/i);
    expect(plugins[2]).toMatchObject({ commitSha: externalSha, skills: ["nested/skills/external/SKILL.md"], unavailable: null });
  });

  it("rejects a malformed marketplace without falling back to a different catalog", async () => {
    github({ ".agents/plugins/marketplace.json": null, ".claude-plugin/marketplace.json": { plugins: [] } });
    await expect(refreshMarketplaceCatalog(rev)).rejects.toThrow(/malformed/i);
  });
});
