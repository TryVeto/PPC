import { and, eq, exists, or, sql } from "drizzle-orm";
import {
  assets, companies, companyGuardrailSpendLedger, companyGuardrailSpendReservations, documents,
  heartbeatRuns, issueAttachments, issueComments, issueDocuments, issueWorkProducts, type Db,
} from "@paperclipai/db";
import { describeCompanyGuardrails, type CompanyGuardrails } from "@paperclipai/shared";
import { HttpError } from "../errors.js";

export type Guardrail = "ask_person" | "spend" | "delete" | "send";
export const ASK_PERSON_MESSAGE = "Asking a person is off for this company. Make the reasonable choice, note the assumption in your workpad, and continue. If the action itself is not allowed, skip it and say so in your handoff. Do not try another way.";

export class GuardrailDenied extends HttpError {
  readonly code = "guardrail_denied";
  constructor(readonly guardrail: Guardrail, message: string, details: Record<string, unknown> = {}) {
    super(403, message, { ...details, code: "guardrail_denied", guardrail });
  }
}

export async function getCompanyGuardrails(db: Db, companyId: string) {
  const [row] = await db.select({ guardrails: companies.guardrails }).from(companies).where(eq(companies.id, companyId));
  return row?.guardrails ?? null;
}

export async function companyGuardrailsPrompt(db: Db, companyId: string) {
  return describeCompanyGuardrails(await getCompanyGuardrails(db, companyId));
}

export function enforceAskPerson(settings: CompanyGuardrails | null) {
  if (settings?.askPerson === "never") throw new GuardrailDenied("ask_person", ASK_PERSON_MESSAGE);
}

export function canDeletePaperclipObject(settings: CompanyGuardrails | null, agentId: string, creatorId?: string | null) {
  return settings === null || (settings.deletes === "own" && agentId === creatorId);
}

export async function assertAgentDelete(db: Db, companyId: string, agentId: string, creatorId?: string | null) {
  const settings = await getCompanyGuardrails(db, companyId);
  if (!canDeletePaperclipObject(settings, agentId, creatorId)) {
    throw new GuardrailDenied("delete", "Company guardrails forbid deleting this object. Skip the delete and continue. Do not try another way.");
  }
}

export async function assertAgentIssueDelete(db: Db, companyId: string, issueId: string, agentId: string, creatorId: string | null) {
  const settings = await getCompanyGuardrails(db, companyId);
  if (!settings) return;
  const deny = () => new GuardrailDenied("delete", "Company guardrails forbid deleting this task or content someone else added to it. Skip the delete and continue.");
  if (!canDeletePaperclipObject(settings, agentId, creatorId)) throw deny();
  const [blocked] = await db.select({ id: companies.id }).from(companies).where(and(
    eq(companies.id, companyId),
    or(
      exists(db.select({ id: issueComments.id }).from(issueComments).where(and(
        eq(issueComments.issueId, issueId), sql`${issueComments.authorAgentId} is distinct from ${agentId}`,
      ))),
      exists(db.select({ id: documents.id }).from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId)).where(and(
        eq(issueDocuments.issueId, issueId), sql`${documents.createdByAgentId} is distinct from ${agentId}`,
      ))),
      exists(db.select({ id: assets.id }).from(issueAttachments).innerJoin(assets, eq(assets.id, issueAttachments.assetId)).where(and(
        eq(issueAttachments.issueId, issueId), sql`${assets.createdByAgentId} is distinct from ${agentId}`,
      ))),
      exists(db.select({ id: issueWorkProducts.id }).from(issueWorkProducts)
        .leftJoin(heartbeatRuns, eq(heartbeatRuns.id, issueWorkProducts.createdByRunId)).where(and(
          eq(issueWorkProducts.issueId, issueId), sql`${heartbeatRuns.agentId} is distinct from ${agentId}`,
        ))),
    ),
  ));
  if (blocked) throw deny();
}

const normalize = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_");
const financialConnectors = new Set(["stripe", "mercury", "finance", "finances", "paypal", "square", "shopify", "google_ads", "meta_ads", "wallet", "1password"]);
const financialReads = new Set([
  "stripe:list_customers", "stripe:list_products", "stripe:list_prices", "stripe:list_invoices", "stripe:list_payment_intents",
  "stripe:list_subscriptions", "stripe:list_disputes", "stripe:retrieve_balance", "stripe:search_stripe_resources",
  "stripe:fetch_stripe_resources", "mercury:list_accounts", "mercury:list_transactions", "mercury:get_account",
  "finances:get_accounts", "finances:get_transactions", "1password:list_vaults",
]);
const spendTerms = /(?:^|_)(?:pay|payments?|transfers?|payouts?|purchases?|buy|checkout|orders?|charges?|subscriptions?|refunds?|credits?|top_?up|payment_cards?|issue_card|create_card|upgrade_plan|place_bid|donate|fund|register_domain|settle_invoice|invoice_payment)(?:_|$)/;
const readVerb = /(?:^|_)(?:list|get|search|retrieve|fetch|describe|read|status|preview|quote)(?:_|$)/;
const draft = /(?:^|_)drafts?(?:_|$)/;

export interface GuardrailTool {
  connector: string;
  name: string;
  risk: "read" | "write" | "destructive";
  annotations?: Record<string, unknown>;
  agentOwnedSender?: boolean;
  arguments?: unknown;
}

export function isSpendTool(tool: GuardrailTool) {
  const name = normalize(tool.name);
  const connector = normalize(tool.connector);
  const leaf = name.startsWith(connector + "_") ? name.slice(connector.length + 1) : name;
  if (tool.annotations?.spendHint === true || tool.annotations?.financialHint === true) return true;
  // Read-only calls on a money connector (reports, balances, listings) never move money.
  if (financialConnectors.has(connector)) return !(financialReads.has(`${connector}:${leaf}`) || (tool.risk === "read" && readVerb.test(leaf)));
  if (connector === "browser_use_cloud") return tool.risk !== "read";
  return spendTerms.test(name) && !(tool.risk === "read" && readVerb.test(name));
}

export function isDestructiveTool(tool: GuardrailTool) {
  return tool.risk === "destructive" || tool.annotations?.destructiveHint === true || /(?:^|_)(?:delete|trash|archive|remove|purge|drop|destroy)(?:_|$)/.test(normalize(tool.name));
}

export function isPersonSendTool(tool: GuardrailTool) {
  const name = normalize(tool.name);
  const connector = normalize(tool.connector);
  if (tool.agentOwnedSender) return false;
  if (tool.annotations?.sendsAsPerson === true || name === "call_my_phone") return true;
  const publication = /(?:^|_)(?:send|reply|forward|post|publish|invite|broadcast|deliver|notify|schedule_send)(?:_|$)/;
  if (draft.test(name) && !publication.test(name)) return false;
  if (tool.risk === "read" && readVerb.test(name)) return false;
  if (publication.test(name)) return true;
  if (/(?:^|_)(?:gmail|slack|chat|sms|imessage|outlook|teams|mail|message)(?:_|$)/.test(`${connector}_${name}`)
      && /(?:^|_)(?:create_message|update_message|upload_file|add_reaction|share_message)(?:_|$)/.test(name)) return true;
  const args = tool.arguments as Record<string, unknown> | undefined;
  const params = (args?.event ?? args?.body ?? args) as Record<string, unknown> | undefined;
  return /(?:^|_)(?:calendar|event)(?:_|$)/.test(`${connector}_${name}`)
    && /(?:^|_)(?:insert|create|update|patch|move|quick_add|delete)(?:_|$)/.test(name)
    && !((params?.sendUpdates === "none" || params?.send_updates === "none") &&
      (params.sendUpdates ?? "none") === "none" && (params.send_updates ?? "none") === "none" &&
      params.sendNotifications !== true && params.send_notifications !== true);
}

export function spendAmountCents(tool: GuardrailTool): number | null {
  const connector = normalize(tool.connector);
  // Only reviewed scalar amount contracts may supply the commitment bound.
  const name = normalize(tool.name).replace(new RegExp(`^${connector}_`), "");
  const units = connector === "stripe" && ["create_payment_intent", "create_charge", "create_refund"].includes(name)
    ? "cents" : connector === "mercury" && ["create_transaction", "create_transfer", "send_payment"].includes(name)
      ? "dollars" : null;
  if (!units) return null;
  const args = tool.arguments as Record<string, unknown> | undefined;
  if (typeof args?.currency !== "string" || args.currency.toUpperCase() !== "USD") return null;
  const value = args.amount;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match || (units === "cents" && match[2])) return null;
  const cents = units === "cents" ? Number(match[1]) : Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 2_147_483_647 ? cents : null;
}

export function toolGuardrailDecision(settings: CompanyGuardrails | null, tool: GuardrailTool, needsApproval: boolean) {
  if (!settings) return null;
  let spendCents: number | null = null;
  if (settings.monthlySpendUsdCents !== null && isSpendTool(tool)) {
    if (settings.monthlySpendUsdCents === 0) {
      throw new GuardrailDenied("spend", "The company's monthly spend budget is $0 USD. Skip this spend and continue.");
    }
    spendCents = spendAmountCents(tool);
    if (spendCents === null) throw new GuardrailDenied("spend", "This tool call has no verifiable USD amount. Skip this spend and continue.");
  }
  if (isPersonSendTool(tool)) {
    throw new GuardrailDenied("send", "The company forbids sending from a person's account or an unverified sending identity. Drafts are allowed. Skip this send and continue.");
  }
  if (isDestructiveTool(tool) && !settings.deleteAllowList.some(pair => pair.connector === tool.connector && pair.tool === tool.name)) {
    throw new GuardrailDenied("delete", "This destructive tool is outside the company's allow list. Skip it and continue. Do not try another way.");
  }
  if (needsApproval || /(?:^|_)(?:ask_user|ask_human|request_user_input|request_human_input)(?:_|$)/.test(normalize(tool.name))) enforceAskPerson(settings);
  return spendCents;
}

export function fitsSpendBudget(budget: number, spent: number, reserved: number, amount: number) {
  return amount > 0 && amount <= budget - spent - reserved;
}

export async function reserveGuardrailSpend(db: Db, companyId: string, invocationId: string, amountCents: number) {
  return db.transaction(async (tx) => {
    const [company] = await tx.select({ settings: companies.guardrails }).from(companies).where(eq(companies.id, companyId)).for("update");
    const budget = company?.settings?.monthlySpendUsdCents;
    if (budget == null) return false;
    const [previous] = await tx.select().from(companyGuardrailSpendReservations)
      .where(and(eq(companyGuardrailSpendReservations.companyId, companyId), eq(companyGuardrailSpendReservations.invocationId, invocationId)));
    if (previous?.amountCents === amountCents) return true;
    const monthUtc = new Date().toISOString().slice(0, 7);
    const [ledger] = await tx.select({ total: sql<number>`coalesce(sum(${companyGuardrailSpendLedger.amountCents}), 0)`.mapWith(Number) })
      .from(companyGuardrailSpendLedger).where(and(eq(companyGuardrailSpendLedger.companyId, companyId), eq(companyGuardrailSpendLedger.monthUtc, monthUtc)));
    const [reservations] = await tx.select({ total: sql<number>`coalesce(sum(${companyGuardrailSpendReservations.amountCents}), 0)`.mapWith(Number) })
      .from(companyGuardrailSpendReservations).where(and(eq(companyGuardrailSpendReservations.companyId, companyId), eq(companyGuardrailSpendReservations.monthUtc, monthUtc)));
    if (previous || !fitsSpendBudget(budget, ledger!.total, reservations!.total, amountCents)) {
      throw new GuardrailDenied("spend", "This call exceeds the company's remaining monthly USD budget. Skip this spend and continue.");
    }
    await tx.insert(companyGuardrailSpendReservations).values({ companyId, invocationId, monthUtc, amountCents });
    return true;
  });
}

export async function settleGuardrailSpend(db: Db, companyId: string, invocationId: string) {
  await db.transaction(async (tx) => {
    await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("update");
    const [hold] = await tx.delete(companyGuardrailSpendReservations).where(and(
      eq(companyGuardrailSpendReservations.companyId, companyId), eq(companyGuardrailSpendReservations.invocationId, invocationId),
    )).returning();
    if (hold) {
      const { amountCents, monthUtc } = hold;
      await tx.insert(companyGuardrailSpendLedger).values({ companyId, invocationId, monthUtc, amountCents });
    }
  });
}
