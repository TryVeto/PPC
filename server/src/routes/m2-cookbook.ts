import path from "node:path";
import { Router } from "express";
import { and, desc, eq } from "drizzle-orm";
import { issues, recipeCases, type Db } from "@paperclipai/db";
import { issueRecipeVersionSchema } from "@paperclipai/shared/validators/issue";
import { badRequest, HttpError, notFound } from "../errors.js";
import {
  createM2CookbookCatalog,
  type M2CookbookCatalog,
} from "../services/m2-cookbook-catalog.js";
import { m2RecipeCaseLabel } from "../services/m2-recipe-case-outbox.js";
import {
  m2CookbookReadableIssueSql,
  readM2CookbookStats,
  type M2CookbookStats,
} from "../services/m2-cookbook-stats.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const COMPANY_ENV = "PAPERCLIP_M2_COOKBOOK_COMPANY_ID";
const REPOSITORY_ENV = "PAPERCLIP_M2_COOKBOOK_REPOSITORY";
const CASE_LIMIT = 100;

export type { M2CookbookStats } from "../services/m2-cookbook-stats.js";

export type M2CookbookCase = {
  id: string;
  recipeId: string;
  recipeVersion: number;
  runId: string;
  label: string;
  note?: string;
  deliveryStatus: "pending" | "delivered";
};

export type M2CookbookStatsReader = (
  db: Db,
  input: { companyId: string; recipeId: string; version: number },
  options?: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => Date },
) => Promise<M2CookbookStats>;

export type M2CookbookCaseReader = (
  db: Db,
  input: { companyId: string; recipeId: string },
) => Promise<M2CookbookCase[]>;

export type M2CookbookRouteDeps = {
  env?: NodeJS.ProcessEnv;
  /** Build the catalog for the operator-configured checkout. */
  catalog?: (repository: string) => M2CookbookCatalog;
  readStats?: M2CookbookStatsReader;
  readCases?: M2CookbookCaseReader;
};

/** A configured value, trimmed, or undefined when unset or blank. */
function nonempty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Board-only Cookbook reads for one explicitly configured company.
 *
 * The company setting is a gate, not a default: a missing or different value
 * hides every route as a 404 so an unrelated deployment can never serve a
 * company's recipes. The checkout setting is an operator path, never a request
 * value; an unset path answers 404 and a non-absolute or unreadable path 503.
 */
export function cookbookRoutes(db: Db, deps: M2CookbookRouteDeps = {}) {
  const router = Router();
  const env = deps.env ?? process.env;
  const buildCatalog = deps.catalog ?? createM2CookbookCatalog;
  const readStats = deps.readStats ?? readM2CookbookStats;
  const readCases = deps.readCases ?? readM2CookbookCases;

  // A case note is operator-only. Every Cookbook response, success or failure,
  // stays out of shared caches.
  router.use("/companies/:companyId/cookbook", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  function authorize(req: Parameters<typeof assertBoard>[0], companyId: string) {
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    const configured = nonempty(env[COMPANY_ENV]);
    if (!configured || configured !== companyId) throw notFound("Cookbook is not available.");
  }

  function repository(): string {
    const root = nonempty(env[REPOSITORY_ENV]);
    if (!root) throw notFound("Cookbook is not available.");
    if (!path.isAbsolute(root)) {
      throw new HttpError(503, "The cookbook repository is unavailable.");
    }
    return root;
  }

  function catalog(): M2CookbookCatalog {
    return buildCatalog(repository());
  }

  router.get("/companies/:companyId/cookbook/recipes", async (req, res) => {
    const { companyId } = req.params as { companyId: string };
    authorize(req, companyId);
    res.json(await catalog().listRecipes());
  });

  router.get("/companies/:companyId/cookbook/recipes/:recipeId", async (req, res) => {
    const { companyId, recipeId } = req.params as { companyId: string; recipeId: string };
    authorize(req, companyId);
    const recipe = await catalog().getRecipe(recipeId);
    if (!recipe) throw notFound("Recipe not found.");
    res.json(recipe);
  });

  router.get("/companies/:companyId/cookbook/recipes/:recipeId/versions", async (req, res) => {
    const { companyId, recipeId } = req.params as { companyId: string; recipeId: string };
    authorize(req, companyId);
    const versions = await catalog().listVersions(recipeId);
    if (!versions) throw notFound("Recipe not found.");
    res.json(versions);
  });

  router.get("/companies/:companyId/cookbook/recipes/:recipeId/cases", async (req, res) => {
    const { companyId, recipeId } = req.params as { companyId: string; recipeId: string };
    authorize(req, companyId);
    const recipe = await catalog().getRecipe(recipeId);
    if (!recipe) throw notFound("Recipe not found.");
    res.json(await readCases(db, { companyId, recipeId }));
  });

  router.get("/companies/:companyId/cookbook/recipes/:recipeId/stats", async (req, res) => {
    const { companyId, recipeId } = req.params as { companyId: string; recipeId: string };
    authorize(req, companyId);
    const rawVersion = req.query.version;
    let version: number;
    if (rawVersion === undefined) {
      // Omitted selects the recipe's current catalog pin from one manifest read.
      const recipe = await catalog().getRecipe(recipeId);
      if (!recipe) throw notFound("Recipe not found.");
      version = recipe.version;
    } else {
      if (typeof rawVersion !== "string" || !/^[1-9]\d{0,9}$/.test(rawVersion)) {
        throw badRequest("version must be a positive integer.");
      }
      const parsedVersion = issueRecipeVersionSchema.safeParse(Number(rawVersion));
      if (!parsedVersion.success) throw badRequest("version must be a positive integer.");
      version = parsedVersion.data;
      // A supplied revision must be registered on this recipe, from one
      // revision listing rather than a second manifest read.
      const versions = await catalog().listVersions(recipeId);
      if (!versions || !versions.some((entry) => entry.version === version)) {
        throw notFound("Recipe or version not found.");
      }
    }

    res.json(await readStats(db, { companyId, recipeId, version }, { env }));
  });

  return router;
}

/** The M2-prefixed alias used by the engine test suite. */
export const m2CookbookRoutes = cookbookRoutes;

/**
 * Durable cases for one recipe, narrowed to the tasks a case may still be read
 * for: the same company, the board, open visibility, no privacy root or parent,
 * no personal conversation, and no project or an open same-company project. A
 * hidden task drops with the task it describes.
 */
export async function readM2CookbookCases(
  db: Db,
  input: { companyId: string; recipeId: string },
): Promise<M2CookbookCase[]> {
  const rows = await db.select({
    id: recipeCases.id,
    recipeId: recipeCases.recipeId,
    recipeVersion: recipeCases.recipeVersion,
    runId: recipeCases.runId,
    issueKey: recipeCases.issueKey,
    runNumber: recipeCases.runNumber,
    note: recipeCases.note,
    deliveredAt: recipeCases.deliveredAt,
  }).from(recipeCases)
    .innerJoin(issues, and(
      eq(issues.id, recipeCases.issueId),
      eq(issues.companyId, recipeCases.companyId),
    ))
    .where(and(
      eq(recipeCases.companyId, input.companyId),
      eq(recipeCases.recipeId, input.recipeId),
      eq(issues.companyId, input.companyId),
      m2CookbookReadableIssueSql(),
    ))
    .orderBy(desc(recipeCases.createdAt), desc(recipeCases.id))
    .limit(CASE_LIMIT);

  return rows.map((row) => ({
    id: row.id,
    recipeId: row.recipeId,
    recipeVersion: row.recipeVersion,
    runId: row.runId,
    label: m2RecipeCaseLabel({ issueKey: row.issueKey, runNumber: row.runNumber }),
    ...(row.note ? { note: row.note } : {}),
    deliveryStatus: row.deliveredAt ? "delivered" : "pending",
  }));
}
