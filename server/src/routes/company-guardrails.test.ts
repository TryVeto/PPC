import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { canManageCompanyGuardrails } from "./company-guardrails.js";

const companyId = "company";
const request = (actor: object) => ({ actor, method: "PUT", path: "/companies/company/guardrails" }) as Request;

describe("company guardrails settings authorization", () => {
  it("rejects agent writes, including CEO agents", () => {
    expect(() => canManageCompanyGuardrails(request({ type: "agent", role: "ceo", agentId: "ceo", companyId }), companyId))
      .toThrow(expect.objectContaining({ status: 403 }));
  });

  it("allows local board and rejects viewers and cross-company writes", () => {
    expect(() => canManageCompanyGuardrails(request({ type: "board", source: "local_implicit" }), companyId)).not.toThrow();
    expect(() => canManageCompanyGuardrails(request({ type: "board", companyIds: [] }), companyId))
      .toThrow(expect.objectContaining({ status: 403 }));
    expect(() => canManageCompanyGuardrails(request({ type: "board", companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "viewer" }] }), companyId))
      .toThrow(expect.objectContaining({ status: 403 }));
  });
});
