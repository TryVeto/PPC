import { z } from "zod";

const recipientPolicy = z.enum(["allow", "never"]);

export const companyGuardrailsSchema = z.object({
  askPerson: z.enum(["allowed", "never"]),
  monthlySpendUsdCents: z.number().int().min(0).max(2_147_483_647).nullable(),
  deletes: z.enum(["never", "own"]),
  deleteAllowList: z.array(z.object({
    connector: z.string().trim().min(1).max(200),
    tool: z.string().trim().min(1).max(300),
  }).strict()).max(200),
  personSends: z.enum(["never", "drafts_only"]),
  insideSends: recipientPolicy,
  knownSends: recipientPolicy,
  unknownSends: recipientPolicy,
  peopleIKnow: z.array(z.string().trim().toLowerCase().regex(/^(?:[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@|@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/)).max(500),
  signAsAgent: z.boolean(),
}).strict();

export type CompanyGuardrails = z.infer<typeof companyGuardrailsSchema>;

/** Initial values shown to the board. Enforcement starts when the board saves. */
export const initialCompanyGuardrails: CompanyGuardrails = {
  askPerson: "allowed",
  monthlySpendUsdCents: 0,
  deletes: "own",
  deleteAllowList: [],
  personSends: "never",
  insideSends: "allow",
  knownSends: "never",
  unknownSends: "allow",
  peopleIKnow: [],
  signAsAgent: true,
};

export function describeCompanyGuardrails(settings: CompanyGuardrails | null): string {
  if (!settings) return "Company guardrails\nNo company guardrails have been saved. Follow existing tool permissions and approvals.";
  const amount = settings.monthlySpendUsdCents;
  const send = (value: "allow" | "never") => value === "allow" ? "allowed" : "never";
  return [
    "Company guardrails",
    `Asking a person: ${settings.askPerson}.`,
    amount === null ? "Spending money: follow existing tool approvals." : amount === 0
      ? "Spending money: $0 USD. All spend calls are refused."
      : `Spending money: up to $${(amount / 100).toFixed(2)} USD per UTC calendar month.`,
    `Deletes: ${settings.deletes === "own" ? "only Paperclip objects you created" : "never"}.${settings.deleteAllowList.length ? " The company has exceptions for specific external tools." : ""}`,
    `Sends from a person's accounts: never. Drafts are fine. From your own account, inside the company: ${send(settings.insideSends)}. People the owner knows: ${send(settings.knownSends)}. Unknown recipients: ${send(settings.unknownSends)}.`,
    settings.signAsAgent ? "Sign your own email as yourself, an AI agent at Veto." : "",
    "If a guardrail denies an action, skip it, continue the work, and mention it in your handoff.",
  ].filter(Boolean).join("\n");
}
