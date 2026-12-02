import { Router, type Request } from "express";
import { and, eq, sql } from "drizzle-orm";
import { companies, toolApplications, toolCatalogEntries, toolConnections, type Db } from "@paperclipai/db";
import { companyGuardrailsSchema, describeCompanyGuardrails } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { isDestructiveTool } from "../services/company-guardrails.js";
import { toolSourceTemplateKeySql } from "../services/tool-access/source-template-key.js";
import { persistActivity, publishActivity } from "../services/activity-log.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

export function canManageCompanyGuardrails(req: Request, companyId: string) {
  assertBoard(req, ["Guardrails", "/<prefix>/company/settings/guardrails"]);
  assertCompanyAccess(req, companyId);
}

export function companyGuardrailsRoutes(db: Db) {
  const router = Router();
  const path = "/companies/:companyId/guardrails";

  router.get(path, async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const [company] = await db.select({ settings: companies.guardrails }).from(companies).where(eq(companies.id, companyId));
    if (!company) throw notFound("Company not found");
    const instructions = describeCompanyGuardrails(company.settings);
    if (req.actor.type === "agent") {
      res.json({ instructions, canManage: false });
      return;
    }
    assertBoard(req);
    const canManage = req.actor.source === "local_implicit" || req.actor.isInstanceAdmin === true
      || req.actor.memberships?.some(member => member.companyId === companyId && member.status === "active" && member.membershipRole !== "viewer") === true;
    const catalog = canManage ? await db.selectDistinct({
      connector: sql<string>`coalesce(${toolSourceTemplateKeySql}, ${toolApplications.applicationKey},
        case when ${toolConnections.transport} = 'local_stdio' then 'mcp_local_stdio'
          when ${toolConnections.transport} = 'rest_api' then 'provider_rest'
          when ${toolConnections.transport} = 'plugin' then 'paperclip_plugin_connection'
          else 'mcp_remote_http' end)`,
      tool: toolCatalogEntries.toolName,
      risk: sql<"read" | "write" | "destructive">`case when ${toolCatalogEntries.isDestructive} or ${toolCatalogEntries.riskLevel} = 'destructive' then 'destructive' when ${toolCatalogEntries.isReadOnly} then 'read' else 'write' end`,
      annotations: toolCatalogEntries.annotations,
    }).from(toolCatalogEntries)
      .innerJoin(toolConnections, and(eq(toolConnections.id, toolCatalogEntries.connectionId), eq(toolConnections.companyId, companyId)))
      .leftJoin(toolApplications, and(eq(toolApplications.id, toolCatalogEntries.applicationId), eq(toolApplications.companyId, companyId)))
      .where(and(eq(toolCatalogEntries.companyId, companyId), eq(toolCatalogEntries.status, "active"), eq(toolCatalogEntries.entryKind, "tool")))
      : [];
    const filtered = catalog.filter(({ connector, tool, risk, annotations }) => isDestructiveTool({ connector, name: tool, risk, annotations }))
      .map(({ connector, tool }) => ({ connector, tool }));
    const deleteTools = [...new Map(filtered.map(pair => [JSON.stringify(pair), pair])).values()]
      .sort((a, b) => a.connector.localeCompare(b.connector) || a.tool.localeCompare(b.tool));
    res.json({ ...company, instructions, canManage, deleteTools });
  });

  router.put(path, (req, _res, next) => {
    canManageCompanyGuardrails(req, req.params.companyId as string);
    next();
  }, validate(companyGuardrailsSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const settings = companyGuardrailsSchema.parse(req.body);
    const actor = getActorInfo(req);
    const { publication } = await db.transaction(async (tx) => {
      const [company] = await tx.update(companies).set({ guardrails: settings, updatedAt: new Date() })
        .where(eq(companies.id, companyId)).returning({ id: companies.id });
      if (!company) throw notFound("Company not found");
      return persistActivity(tx as unknown as Db, {
        companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: "company.guardrails_updated", entityType: "company", entityId: companyId,
        details: { askPerson: settings.askPerson, monthlySpendUsdCents: settings.monthlySpendUsdCents,
          deletes: settings.deletes, deleteAllowList: settings.deleteAllowList, personSends: settings.personSends,
          insideSends: settings.insideSends, knownSends: settings.knownSends, unknownSends: settings.unknownSends,
          peopleIKnowCount: settings.peopleIKnow.length, signAsAgent: settings.signAsAgent },
      });
    });
    publishActivity(publication);
    res.json({ settings, instructions: describeCompanyGuardrails(settings) });
  });
  return router;
}
