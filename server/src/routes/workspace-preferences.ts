import { Router, type Request } from "express";
import { companies, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { updateSnippetsSchema, updateWorkspacePreferenceSchema, type UpdateWorkspacePreference } from "@paperclipai/shared";
import { forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { snippetService } from "../services/snippets.js";
import { workspacePreferenceService } from "../services/workspace-preferences.js";
import { assertBoard, hasCompanyAccess } from "./authz.js";

export function workspacePreferenceRoutes(db: Db) {
  const router = Router();
  const svc = workspacePreferenceService(db);
  const snippets = snippetService(db);
  const companyPath = "/companies/:companyId/workspace-preferences/me";
  const snippetPath = "/workspace-preferences/me/snippets";
  const snippetSavePath = `${companyPath}/snippets`;
  const paths = ["/workspace-preferences/me", companyPath, snippetPath, snippetSavePath];
  router.use(paths, (req, res, next) => {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("Board user access required");
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });
  router.get("/workspace-preferences/me", async (req, res) => {
    res.json(await svc.get(req.actor.userId!));
  });
  const assertAuditCompany = async (req: Request, companyId: string) => {
    // The company supplies authorized audit context, not ownership of this
    // personal setting. Viewers may change their own interface too.
    if (!hasCompanyAccess(req, companyId)) throw forbidden("User does not have access to this company");
    if (req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin
      && !req.actor.memberships?.some(member => member.companyId === companyId && member.status === "active")) {
      throw forbidden("User does not have active company access");
    }
    if (!await db.query.companies.findFirst({ where: eq(companies.id, companyId) })) throw notFound("Company not found");
  };
  router.put(companyPath, validate(updateWorkspacePreferenceSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertAuditCompany(req, companyId);
    const body = req.body as UpdateWorkspacePreference;
    res.json(await svc.set(companyId, req.actor.userId!, {
      coordinatorWorkspaceEnabled: body.coordinatorWorkspaceEnabled,
      timeZone: body.timeZone,
      timeZoneSetByUser: body.timeZoneSetByUser,
      preferredName: body.preferredName,
      city: body.city,
      country: body.country,
      notes: body.notes,
      enterWhileWorking: body.enterWhileWorking,
    }));
  });
  router.use([snippetPath, snippetSavePath], (req, _res, next) => {
    if (!["session", "cloud_tenant", "local_implicit"].includes(req.actor.source ?? "")) {
      throw forbidden("Sign in to access personal snippets");
    }
    next();
  });
  router.get(snippetPath, async (req, res) => {
    res.json(await snippets.get(req.actor.userId!));
  });
  router.put(snippetSavePath, validate(updateSnippetsSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertAuditCompany(req, companyId);
    res.json(await snippets.set(companyId, req.actor.userId!, req.body));
  });
  return router;
}
