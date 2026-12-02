import type { RequestHandler } from "express";
import { and, eq, sql } from "drizzle-orm";
import { documents, heartbeatRuns, issueComments, issueDocuments, issues, issueWorkProducts, type Db } from "@paperclipai/db";
import { canDeletePaperclipObject, getCompanyGuardrails, GuardrailDenied } from "../services/company-guardrails.js";

export function agentDeleteGuardrails(db: Db): RequestHandler {
  return async (req, _res, next) => {
    if (req.method !== "DELETE" || req.actor.type !== "agent") return next();
    // Removing a per-viewer read marker is an inbox preference.
    if (/^\/issues\/[^/]+\/read\/?$/.test(req.path)) return next();
    const { companyId, agentId } = req.actor;
    if (!companyId || !agentId) {
      throw new GuardrailDenied("delete", "Company guardrails could not identify this agent. Skip the delete and continue.");
    }
    const settings = await getCompanyGuardrails(db, companyId);
    if (!settings) return next();

    let owner: string | null | undefined;
    if (settings.deletes === "own") {
      const task = /^\/issues\/([^/]+)(?:\/(comments|documents)\/([^/]+))?\/?$/.exec(req.path);
      const product = /^\/work-products\/([^/]+)\/?$/.exec(req.path);
      if (task) {
        const key = decodeURIComponent(task[1]!);
        const [issue] = await db.select({ id: issues.id, agentId: issues.createdByAgentId }).from(issues).where(and(
          eq(issues.companyId, companyId), sql`(${issues.id}::text = ${key} or lower(${issues.identifier}) = lower(${key}))`,
        )).limit(1);
        if (issue && task[2] === "comments") {
          const [comment] = await db.select({ agentId: issueComments.authorAgentId }).from(issueComments).where(and(
            eq(issueComments.issueId, issue.id), sql`${issueComments.id}::text = ${decodeURIComponent(task[3]!)}`,
          ));
          owner = comment?.agentId;
        } else if (issue && task[2] === "documents") {
          const [document] = await db.select({ agentId: documents.createdByAgentId }).from(issueDocuments)
            .innerJoin(documents, eq(documents.id, issueDocuments.documentId)).where(and(
              eq(issueDocuments.issueId, issue.id), eq(documents.companyId, companyId),
              eq(issueDocuments.key, decodeURIComponent(task[3]!).trim().toLowerCase()),
            ));
          owner = document?.agentId;
        } else if (issue) {
          owner = issue.agentId;
        }
      } else if (product) {
        const [work] = await db.select({ agentId: heartbeatRuns.agentId }).from(issueWorkProducts)
          .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, issueWorkProducts.createdByRunId)).where(and(
            eq(issueWorkProducts.companyId, companyId), eq(heartbeatRuns.companyId, companyId),
            sql`${issueWorkProducts.id}::text = ${decodeURIComponent(product[1]!)}`,
          ));
        owner = work?.agentId;
      }
    }
    if (!canDeletePaperclipObject(settings, agentId, owner)) {
      throw new GuardrailDenied("delete", "Company guardrails forbid deleting this object. Skip the delete and continue. Do not try another way.");
    }
    next();
  };
}
