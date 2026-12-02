import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { marketplaceSourceInput, normalizeSkillPolicySourceLocator } from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { companySkillMutationAuthorizer } from "./company-skill-mutation-authz.js";
import { normalizeSkillPolicySourceType } from "../services/company-skill-policy.js";
import { skillAccessRequestContext } from "../services/skill-access.js";
import type { MarketplaceSkillAuthorization } from "../services/company-skills.js";
import { accessService } from "../services/access.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { pluginMarketplaceService } from "../services/plugin-marketplace.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

export function pluginMarketplaceRoutes(db: Db) {
  const router = Router({ mergeParams: true });
  const market = pluginMarketplaceService(db);
  const access = accessService(db);
  const authorize = companySkillMutationAuthorizer(db);
  const company = (req: Request) => req.params.companyId as string;
  function actor(req: Request) {
    const info = getActorInfo(req);
    if (info.actorType !== "user") throw forbidden("Board access required.");
    return info;
  }
  function authorizeSkill(req: Request): MarketplaceSkillAuthorization {
    return (transaction, action, skill) => authorize(req, company(req), action, {
      skillId: skill.id,
      skillKey: skill.key,
      sourceType: normalizeSkillPolicySourceType(skill.sourceType),
      ...(skill.sourceLocator ? { sourceLocator: normalizeSkillPolicySourceLocator(skill.sourceLocator) } : {}),
    }, transaction);
  }
  router.use(skillAccessRequestContext);
  router.use(async (req, _res, next) => {
    assertBoard(req);
    if (!z.uuid().safeParse(company(req)).success) throw badRequest("Invalid company ID.");
    assertCompanyAccess(req, company(req));
    if (!(await instanceSettingsService(db).getExperimentalReadOnly()).enablePluginMarketplace) {
      throw notFound("The Plugin Marketplace experimental setting is off.");
    }
    if (req.method !== "GET" && req.actor.type === "board"
      && req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin) {
      const membership = req.actor.memberships?.find(item => item.companyId === company(req));
      if (membership?.status !== "active" || membership.membershipRole === "viewer"
        || !["owner", "admin"].includes(membership.membershipRole ?? "")
        && (!req.actor.userId || !await access.hasPermission(company(req), "user", req.actor.userId, "tools:manage_connections"))) {
        throw forbidden("Only company connection managers can change Marketplace packs and sources.");
      }
    }
    next();
  });
  router.get("/", async (req, res) => res.json(await market.read(company(req))));
  router.post("/sources", validate(marketplaceSourceInput), async (req, res) => {
    res.status(201).json(await market.add(company(req), actor(req), req.body));
  });
  router.post("/sources/:id/refresh", async (req, res) => {
    res.json(await market.refresh(company(req), actor(req), req.params.id as string));
  });
  router.delete("/sources/:id", async (req, res) => {
    await market.removeSource(company(req), actor(req), req.params.id as string);
    res.status(204).end();
  });
  router.post("/installs", validate(z.object({
    sourceId: z.string().min(1).max(100), name: z.string().min(1).max(255), commitSha: z.string().regex(/^[a-f\d]{40}$/i),
  })), async (req, res) => {
    res.status(201).json(await market.install(company(req), actor(req), req.body.sourceId, req.body.name, req.body.commitSha, authorizeSkill(req)));
  });
  router.delete("/installs/:id", async (req, res) => {
    await market.uninstall(company(req), actor(req), req.params.id as string, authorizeSkill(req));
    res.status(204).end();
  });
  return router;
}
