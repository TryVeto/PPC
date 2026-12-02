import { randomUUID } from "node:crypto";
import { agents, companies, costEvents, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";

export async function seedCostEventList(db: Db) {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const foreignAgentId = randomUUID();
  const projectId = randomUUID();
  const issueId = randomUUID();
  const privateIssueId = randomUUID();
  const runId = randomUUID();
  const expensiveId = randomUUID();
  const pendingId = randomUUID();
  const secondId = randomUUID();
  const unpricedId = randomUUID();
  const early = new Date("2026-04-01T00:00:00Z");
  const late = new Date("2026-04-03T00:00:00Z");
  await db.insert(companies).values([
    { id: companyId, name: "Paperclip", issuePrefix: "COST" },
    { id: otherCompanyId, name: "Other", issuePrefix: "OTHER" },
  ]);
  await db.insert(agents).values([
    { id: agentId, companyId, name: "Cost Agent" },
    { id: otherAgentId, companyId, name: "Other Agent" },
    { id: foreignAgentId, companyId: otherCompanyId, name: "Foreign Agent" },
  ]);
  await db.insert(projects).values({ id: projectId, companyId, name: "Launch" });
  await db.insert(issues).values([
    { id: issueId, companyId, projectId, title: "Public task", issueNumber: 1, identifier: "COST-1" },
    { id: privateIssueId, companyId, title: "Private task", issueNumber: 2, identifier: "COST-2", visibility: "private" },
  ]);
  await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, costAccountingPending: true });

  const base = {
    companyId, agentId, provider: "anthropic", model: "model-a", costStatus: "estimated",
    inputTokens: 30, cachedInputTokens: 10, outputTokens: 5, occurredAt: early, costCents: 20,
  };
  await db.insert(costEvents).values([
    { ...base, id: expensiveId, issueId, projectId, costCents: 120.25 },
    { ...base, id: secondId, occurredAt: late, issueId: privateIssueId },
    { ...base, id: pendingId, occurredAt: late, heartbeatRunId: runId, costCents: 500 },
    { ...base, id: unpricedId, costStatus: "unpriced", costCents: 0 },
    { ...base, agentId: otherAgentId, costCents: 200 },
    { ...base, provider: "openai", costCents: 200 },
    { ...base, model: "model-b", costCents: 200 },
    { ...base, occurredAt: new Date("2026-03-31T00:00:00Z"), costCents: 200 },
    { ...base, occurredAt: new Date("2026-04-04T00:00:00Z"), costCents: 200 },
    { ...base, companyId: otherCompanyId, agentId: foreignAgentId, costCents: 200 },
  ]);
  return { companyId, otherCompanyId, agentId, projectId, issueId, runId, expensiveId, pendingId, secondId, unpricedId, early };
}
