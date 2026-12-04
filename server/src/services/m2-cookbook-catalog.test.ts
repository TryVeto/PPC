import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createM2CookbookCatalog } from "./m2-cookbook-catalog.js";

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_AUTHOR_NAME: "Cookbook Test",
  GIT_AUTHOR_EMAIL: "cookbook@example.test",
  GIT_COMMITTER_NAME: "Cookbook Test",
  GIT_COMMITTER_EMAIL: "cookbook@example.test",
};

let repo: string;

function git(args: string[], cwd = repo) {
  return execFileSync("git", args, { cwd, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

function revision(version: number, overrides: Record<string, unknown> = {}) {
  return {
    recipeVersion: version,
    manifestVersion: `0.1.${version - 1}`,
    gitCommit: null,
    status: "unreleased",
    designOnly: true,
    ...overrides,
  };
}

function manifest(id: string, revisions: unknown[], overrides: Record<string, unknown> = {}) {
  const current = revisions[revisions.length - 1] as
    | { recipeVersion: number; manifestVersion: string }
    | undefined;
  return {
    standard: "cookbook.recipe/v1",
    id,
    version: current?.manifestVersion ?? "0.1.0",
    title: `Recipe ${id}`,
    status: "dev-rehearsal",
    paperclip: {
      recipeId: id,
      recipeVersion: current?.recipeVersion ?? 1,
      revisions,
    },
    ...overrides,
  };
}

async function writeManifest(id: string, value: unknown) {
  const directory = path.join(repo, "recipes", id);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "recipe.json"), JSON.stringify(value, null, 2));
}

async function commit(message: string) {
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message]);
}

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pc-m2-cookbook-")));
  git(["init", "-q"], repo);
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

describe("createM2CookbookCatalog", () => {
  it("rejects a configured subdirectory instead of discovering its parent checkout", async () => {
    await writeManifest("escrow", manifest("escrow", [revision(1)]));
    await commit("cookbook");
    const catalog = createM2CookbookCatalog(path.join(repo, "recipes"));
    await expect(catalog.listRecipes()).rejects.toMatchObject({ status: 503 });
  });

  it("lists only the committed snapshot, ignoring dirty edits and untracked recipes", async () => {
    await writeManifest("escrow-prospect-pack", manifest("escrow-prospect-pack", [
      revision(1, {
        manifestVersion: "0.1.0",
        gitCommit: "65088ca6cd7e1e526b124fb0eb0b0c50d510019e",
        status: "released",
        designOnly: false,
      }),
      revision(2, { manifestVersion: "0.1.1", gitCommit: "f8ac06f", status: "released", designOnly: false }),
      revision(3, { manifestVersion: "0.1.2" }),
    ]));
    await commit("cookbook");

    // The working tree now disagrees with HEAD; neither edit may be visible.
    await fs.writeFile(
      path.join(repo, "recipes", "escrow-prospect-pack", "recipe.json"),
      JSON.stringify(manifest("escrow-prospect-pack", [revision(9, { manifestVersion: "9.9.9" })], {
        title: "Dirty edit",
        status: "active",
      })),
    );
    await writeManifest("untracked", manifest("untracked", [revision(1)]));

    const catalog = createM2CookbookCatalog(repo);
    expect(await catalog.listRecipes()).toEqual([{
      id: "escrow-prospect-pack",
      name: "Recipe escrow-prospect-pack",
      description: "",
      version: 3,
      status: "draft",
    }]);
    expect(await catalog.getRecipe("untracked")).toBeNull();
    expect(await catalog.listVersions("untracked")).toBeNull();
    expect(await catalog.listVersions("escrow-prospect-pack")).toEqual([
      {
        version: 1,
        manifestVersion: "0.1.0",
        gitCommit: "65088ca6cd7e1e526b124fb0eb0b0c50d510019e",
        status: "released",
        designOnly: false,
      },
      {
        version: 2,
        manifestVersion: "0.1.1",
        gitCommit: "f8ac06f",
        status: "released",
        designOnly: false,
      },
      { version: 3, manifestVersion: "0.1.2", gitCommit: null, status: "unreleased", designOnly: true },
    ]);
  });

  it("excludes a manifest without an integer Paperclip pin", async () => {
    await writeManifest("design-handoff", {
      standard: "cookbook.recipe/v1",
      id: "design-handoff",
      version: "0.1.0",
      title: "Design handoff",
      status: "synthetic-only",
    });
    await writeManifest("string-pin", {
      ...manifest("string-pin", [revision(1)]),
      paperclip: { recipeId: "string-pin", recipeVersion: "1", revisions: [revision(1)] },
    });
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    expect(await catalog.listRecipes()).toEqual([]);
    expect(await catalog.getRecipe("design-handoff")).toBeNull();
    expect(await catalog.listVersions("design-handoff")).toBeNull();
    expect(await catalog.getRecipe("string-pin")).toBeNull();
  });

  it("fails closed on an invalid registry entry", async () => {
    await writeManifest("valid", manifest("valid", [revision(1)]));
    await writeManifest("duplicate", manifest("duplicate", [revision(1), revision(1)]));
    await writeManifest("dangling", manifest("dangling", [revision(1)], {
      paperclip: { recipeId: "dangling", recipeVersion: 4, revisions: [revision(1)] },
    }));
    await writeManifest("unknown-status", manifest("unknown-status", [revision(1)], { status: "shipping" }));
    await writeManifest("wrong-standard", manifest("wrong-standard", [revision(1)], {
      standard: "cookbook.recipe/v2",
    }));
    await writeManifest("bad-commit", manifest("bad-commit", [revision(1, { gitCommit: "not-a-sha" })]));
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    expect((await catalog.listRecipes()).map(recipe => recipe.id)).toEqual(["valid"]);
    for (const id of ["duplicate", "dangling", "unknown-status", "wrong-standard", "bad-commit"]) {
      expect(await catalog.getRecipe(id)).toBeNull();
      expect(await catalog.listVersions(id)).toBeNull();
    }
  });

  it("returns registry versions in deterministic order", async () => {
    const revisions = [
      revision(3, { manifestVersion: "0.1.2" }),
      revision(1, { manifestVersion: "0.1.0", gitCommit: "65088ca", status: "released", designOnly: false }),
      revision(2, { manifestVersion: "0.1.1", gitCommit: "f8ac06f", status: "released", designOnly: false }),
    ];
    await writeManifest("ordered", {
      ...manifest("ordered", revisions),
      paperclip: { recipeId: "ordered", recipeVersion: 3, revisions },
    });
    await commit("deterministic registry");

    const catalog = createM2CookbookCatalog(repo);
    expect((await catalog.listVersions("ordered"))?.map(version => version.version)).toEqual([1, 2, 3]);
    expect(await catalog.listVersions("ordered")).toEqual([
      { version: 1, manifestVersion: "0.1.0", gitCommit: "65088ca", status: "released", designOnly: false },
      { version: 2, manifestVersion: "0.1.1", gitCommit: "f8ac06f", status: "released", designOnly: false },
      { version: 3, manifestVersion: "0.1.2", gitCommit: null, status: "unreleased", designOnly: true },
    ]);
  });

  it("re-reads HEAD for each call instead of caching a snapshot", async () => {
    await writeManifest("escrow-prospect-pack", manifest("escrow-prospect-pack", [revision(1)]));
    await commit("first");

    const catalog = createM2CookbookCatalog(repo);
    expect((await catalog.listVersions("escrow-prospect-pack"))?.map(version => version.version)).toEqual([1]);

    await writeManifest("escrow-prospect-pack", manifest("escrow-prospect-pack", [revision(1), revision(2)], {
      version: "0.1.1",
    }));
    await commit("second");
    expect((await catalog.listVersions("escrow-prospect-pack"))?.map(version => version.version)).toEqual([1, 2]);
    expect((await catalog.getRecipe("escrow-prospect-pack"))?.version).toBe(2);
  });

  it("reports the integer pin as the recipe version, never the manifest string", async () => {
    await writeManifest("pinned", manifest("pinned", [
      revision(1),
      revision(2147483647, { manifestVersion: "0.1.1" }),
    ], {
      version: "7.7.7",
      paperclip: { recipeId: "pinned", recipeVersion: 2147483647, revisions: [revision(1), revision(2147483647, { manifestVersion: "0.1.1" })] },
    }));
    await writeManifest("pin-overflow", manifest("pin-overflow", [revision(1)], {
      paperclip: { recipeId: "pin-overflow", recipeVersion: 2147483648, revisions: [revision(1), revision(2147483648)] },
    }));
    await writeManifest("revision-overflow", manifest("revision-overflow", [revision(1), revision(2147483648)], {
      paperclip: { recipeId: "revision-overflow", recipeVersion: 1, revisions: [revision(1), revision(2147483648)] },
    }));
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    const recipe = await catalog.getRecipe("pinned");
    expect(recipe?.version).toBe(2147483647);
    expect(typeof recipe?.version).toBe("number");
    expect(recipe?.version).not.toBe("7.7.7");
    expect((await catalog.listVersions("pinned"))?.map(version => version.version)).toEqual([1, 2147483647]);
    expect(await catalog.getRecipe("pin-overflow")).toBeNull();
    expect(await catalog.listVersions("revision-overflow")).toBeNull();
  });

  it("returns 503 when a committed manifest object cannot be read", async () => {
    await writeManifest("pinned", manifest("pinned", [revision(1)]));
    await commit("registry");
    const blob = execFileSync("git", ["rev-parse", "HEAD:recipes/pinned/recipe.json"], {
      cwd: repo,
      env: gitEnv,
    }).toString().trim();
    await fs.rm(path.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

    const catalog = createM2CookbookCatalog(repo);
    await expect(catalog.getRecipe("pinned")).rejects.toMatchObject({ status: 503 });
    await expect(catalog.listVersions("pinned")).rejects.toMatchObject({ status: 503 });
    await expect(catalog.listRecipes()).rejects.toMatchObject({ status: 503 });
  });

  it("excludes an oversized manifest instead of failing the whole catalog", async () => {
    await writeManifest("valid", manifest("valid", [revision(1)]));
    await writeManifest("oversized", manifest("oversized", [revision(1)], {
      description: "x".repeat(300 * 1024),
    }));
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    expect((await catalog.listRecipes()).map(recipe => recipe.id)).toEqual(["valid"]);
    expect(await catalog.getRecipe("oversized")).toBeNull();
    expect(await catalog.listVersions("oversized")).toBeNull();
  });

  it("rejects an unavailable repository with 503", async () => {
    await fs.mkdir(path.join(repo, "empty"));
    for (const repository of [
      path.join(repo, "missing"),
      path.join(repo, "empty"),
      "cookbook",
      "",
    ]) {
      const catalog = createM2CookbookCatalog(repository);
      await expect(catalog.listRecipes()).rejects.toMatchObject({ status: 503 });
      await expect(catalog.getRecipe("escrow-prospect-pack")).rejects.toMatchObject({ status: 503 });
      await expect(catalog.listVersions("escrow-prospect-pack")).rejects.toMatchObject({ status: 503 });
    }
  });

  it("rejects an unsafe recipe id without reading a request path", async () => {
    await writeManifest("escrow-prospect-pack", manifest("escrow-prospect-pack", [revision(1)]));
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    for (const id of ["../recipes/escrow-prospect-pack", "Escrow", "escrow-prospect-pack/../x", "", "a".repeat(65)]) {
      expect(await catalog.getRecipe(id)).toBeNull();
      expect(await catalog.listVersions(id)).toBeNull();
    }
  });

  it("exposes only an allowlisted manifest description", async () => {
    await writeManifest("described", manifest("described", [revision(1)], {
      description: "  A\n\nshort   description. ",
      readme: "../private/notes.md",
    }));
    await writeManifest("undescribed", manifest("undescribed", [revision(1)], {
      readme: "../private/notes.md",
    }));
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    expect((await catalog.getRecipe("described"))?.description).toBe("A short description.");
    expect((await catalog.getRecipe("undescribed"))?.description).toBe("");
  });

  it("ignores a symlinked manifest", async () => {
    await writeManifest("real", manifest("real", [revision(1)]));
    const directory = path.join(repo, "recipes", "linked");
    await fs.mkdir(directory, { recursive: true });
    await fs.symlink("../real/recipe.json", path.join(directory, "recipe.json"));
    await commit("registry");

    const catalog = createM2CookbookCatalog(repo);
    expect((await catalog.listRecipes()).map(recipe => recipe.id)).toEqual(["real"]);
    expect(await catalog.getRecipe("linked")).toBeNull();
  });
});
