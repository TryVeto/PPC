import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import type { SkillPolicyAction, SkillPolicyDecision, SkillPolicyEvaluationResource } from "@paperclipai/shared";
import { forbidden, unauthorized } from "../errors.js";
import { accessService } from "../services/access.js";
import { companySkillPolicyService, type SkillPolicyPrincipal } from "../services/company-skill-policy.js";
import { assertCompanyAccess } from "./authz.js";

type SkillPolicyDenialResponse = {
  code: "skill_policy_denied";
  reason: SkillPolicyDecision["reason"];
  remediation?: string;
};

type SkillPolicyResourceInput =
  | SkillPolicyEvaluationResource
  | Promise<SkillPolicyEvaluationResource>
  | (() => SkillPolicyEvaluationResource | Promise<SkillPolicyEvaluationResource>);

export function companySkillMutationAuthorizer(db: Db) {
  function toSkillPolicyDenialResponse(
    decision: Pick<SkillPolicyDecision, "reason" | "remediation">,
  ): SkillPolicyDenialResponse {
    return {
      code: "skill_policy_denied",
      reason: decision.reason,
      ...(typeof decision.remediation === "string" ? { remediation: decision.remediation } : {}),
    };
  }

  async function skillPolicyPrincipal(req: Request, companyId: string, database: Db = db): Promise<SkillPolicyPrincipal> {
    if (req.actor.type === "agent" && req.actor.agentId) {
      return companySkillPolicyService(database).resolveAgentPrincipal(companyId, req.actor.agentId);
    }
    if (req.actor.type === "board") {
      return { type: "board", id: req.actor.userId ?? "board", role: "board" };
    }
    throw unauthorized("Authentication required");
  }

  return async function assertCanMutateCompanySkills(
    req: Request,
    companyId: string,
    action: SkillPolicyAction,
    resource: SkillPolicyResourceInput = {},
    database: Db = db,
  ) {
    if (req.actor.type === "none") {
      throw unauthorized("Authentication required");
    }
    if (req.actor.type === "agent" && req.actor.companyId !== companyId) {
      throw forbidden("Agent key cannot access another company", { code: "skill_company_boundary_denied" });
    }
    assertCompanyAccess(req, companyId);
    const platformDecision = await accessService(database).decide({
      actor: req.actor,
      action: "skill_config:update",
      resource: { type: "company", companyId },
    });
    // Legacy missing-grant and suggest-change-consent denials are not platform
    // invariants for skills. The company skill policy is the governance layer;
    // authentication, company boundaries, and safety checks still fail closed.
    if (
      !platformDecision.allowed
      && !["deny_no_grant", "deny_missing_consent", "deny_missing_grant"].includes(platformDecision.reason)
    ) {
      throw forbidden(platformDecision.explanation, {
        code: platformDecision.reason === "deny_company_boundary"
          ? "skill_company_boundary_denied"
          : "skill_actor_restricted",
        reason: "platform_invariant",
      });
    }
    const resolvedResource = typeof resource === "function" ? await resource() : await resource;
    const policyDecision = await companySkillPolicyService(database).evaluate({
      companyId,
      principal: await skillPolicyPrincipal(req, companyId, database),
      action,
      resource: resolvedResource,
    });
    if (!policyDecision.allowed) {
      throw forbidden("Skill action denied by company policy", toSkillPolicyDenialResponse(policyDecision));
    }
  };
}
