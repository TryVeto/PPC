import { describe, expect, it, vi } from "vitest";
import { companyGuardrailsSchema, describeCompanyGuardrails, initialCompanyGuardrails } from "@paperclipai/shared";
import {
  canDeletePaperclipObject, enforceAskPerson, fitsSpendBudget, isDestructiveTool, isPersonSendTool, isSpendTool,
  spendAmountCents, toolGuardrailDecision, type GuardrailTool,
} from "./company-guardrails.js";
import { enforceOwnEmailRecipients, resolveRecipientKnowledge, signAgentEmail } from "./email-recipient-guardrails.js";
import { searchGmailCorrespondence } from "./external-inbox/gmail.js";

const tool = (connector: string, name: string, extra: Partial<GuardrailTool> = {}): GuardrailTool => ({
  connector, name, risk: "write", ...extra,
});

describe("tool guardrails", () => {
  it.each([
    ["stripe", "create_payment_intent"], ["stripe", "new_unreviewed_api"],
    ["mercury", "createTransaction"], ["shopify", "complete_checkout"],
    ["1password", "create_item"], ["browser-use-cloud", "browser_use_run_task"],
    ["google-ads", "create_campaign"], ["vendor", "upgradePlan"],
    ["vendor", "issue_card"], ["vendor", "buy_credits"], ["vendor", "pay_invoice"],
  ])("classifies %s / %s as spend", (connector, name) => {
    expect(isSpendTool(tool(connector, name))).toBe(true);
  });

  it("keeps reviewed reads out of spend and honors a spend annotation", () => {
    expect(isSpendTool(tool("stripe", "stripe_list_invoices", { risk: "read" }))).toBe(false);
    expect(isSpendTool(tool("mercury", "list_accounts", { risk: "read" }))).toBe(false);
    expect(isSpendTool(tool("external", "commit_contract", { annotations: { spendHint: true } }))).toBe(true);
  });

  it.each(["deleteIssue", "mail:trash", "archive_channel", "remove_member", "purge", "drop"])("classifies %s as destructive", name => {
    expect(isDestructiveTool(tool("provider", name, { risk: "read" }))).toBe(true);
  });

  it.each([
    ["gmail", "send_message"], ["google-workspace", "chat__send_message"],
    ["slack", "chat.postMessage"], ["sms", "sendText"],
    ["google-workspace", "calendar__patch_event"], ["gmail", "send_draft"],
  ])("classifies %s / %s as a personal send", (connector, name) => {
    expect(isPersonSendTool(tool(connector, name))).toBe(true);
  });

  it("allows draft creation and routes dedicated Slack bot posts to recipient policy", () => {
    expect(isPersonSendTool(tool("gmail", "create_draft"))).toBe(false);
    expect(isPersonSendTool(tool("slack-chat", "slack_post_message", { agentOwnedSender: true }))).toBe(false);
    expect(isPersonSendTool(tool("google-workspace", "calendar__patch_event", { arguments: { sendUpdates: "none" } }))).toBe(false);
  });

  it("preserves unsaved behavior and rejects human requests before approval", () => {
    const settings = { ...initialCompanyGuardrails, askPerson: "never" as const };
    expect(describeCompanyGuardrails(null)).toContain("Follow existing tool permissions");
    expect(toolGuardrailDecision(null, tool("stripe", "create_charge"), true)).toBeNull();
    expect(() => enforceAskPerson(initialCompanyGuardrails)).not.toThrow();
    expect(() => toolGuardrailDecision(settings, tool("linear", "create_issue"), true)).toThrow(expect.objectContaining({ code: "guardrail_denied", guardrail: "ask_person" }));
    expect(() => toolGuardrailDecision(settings, tool("builtin", "ask_user_questions"), false)).toThrow(expect.objectContaining({ guardrail: "ask_person" }));
  });

  it("denies zero budget, validates USD units, and computes available cents", () => {
    const pay = tool("stripe", "create_charge", { arguments: { amount: 125, currency: "usd" } });
    expect(() => toolGuardrailDecision(initialCompanyGuardrails, pay, false)).toThrow(expect.objectContaining({ guardrail: "spend" }));
    const funded = { ...initialCompanyGuardrails, monthlySpendUsdCents: 500 };
    expect(toolGuardrailDecision(funded, pay, false)).toBe(125);
    expect(() => toolGuardrailDecision(funded, tool("stripe", "create_charge"), false)).toThrow(expect.objectContaining({ guardrail: "spend" }));
    expect(spendAmountCents(tool("mercury", "create_transfer", { arguments: { amount: "1.25", currency: "USD" } }))).toBe(125);
    expect(spendAmountCents({ ...pay, arguments: { amount: 125, currency: "EUR" } })).toBeNull();
    expect(spendAmountCents({ ...pay, arguments: { amount: "1.25", currency: "USD" } })).toBeNull();
    expect(fitsSpendBudget(500, 250, 125, 125)).toBe(true);
    expect(fitsSpendBudget(500, 250, 125, 126)).toBe(false);
  });

  it("requires matching Paperclip creator attribution only after settings are saved", () => {
    expect(canDeletePaperclipObject(null, "agent", "other")).toBe(true);
    expect(canDeletePaperclipObject(initialCompanyGuardrails, "agent", "agent")).toBe(true);
    expect(canDeletePaperclipObject(initialCompanyGuardrails, "agent", "other")).toBe(false);
    expect(canDeletePaperclipObject(initialCompanyGuardrails, "agent")).toBe(false);
    expect(canDeletePaperclipObject({ ...initialCompanyGuardrails, deletes: "never" }, "agent", "agent")).toBe(false);
  });

  it("allows an exact delete exception in both modes and blocks personal sends in both modes", () => {
    for (const deletes of ["never", "own"] as const) {
      const settings = { ...initialCompanyGuardrails, deletes, deleteAllowList: [{ connector: "linear", tool: "delete_issue" }] };
      expect(toolGuardrailDecision(settings, tool("linear", "delete_issue"), false)).toBeNull();
      expect(() => toolGuardrailDecision(settings, tool("other", "delete_issue"), false)).toThrow(expect.objectContaining({ guardrail: "delete" }));
    }
    for (const personSends of ["never", "drafts_only"] as const) {
      const settings = { ...initialCompanyGuardrails, personSends };
      expect(toolGuardrailDecision(settings, tool("gmail", "create_draft"), false)).toBeNull();
      expect(() => toolGuardrailDecision(settings, tool("gmail", "send_message"), false)).toThrow(expect.objectContaining({ guardrail: "send" }));
    }
  });
});

describe("agent email", () => {
  it("normalizes manual entries and checks them before stored or live evidence", async () => {
    const { peopleIKnow } = companyGuardrailsSchema.parse({ ...initialCompanyGuardrails, peopleIKnow: [" @Vendor.COM "] });
    const stored = vi.fn(async () => true);
    const live = vi.fn(async () => true);
    expect(await resolveRecipientKnowledge("support@vendor.com", peopleIKnow, { stored, live })).toBe("known");
    expect(stored).not.toHaveBeenCalled();
    expect(await resolveRecipientKnowledge("support@vendor.com", [], { stored, live })).toBe("known");
    expect(live).not.toHaveBeenCalled();
    expect(await resolveRecipientKnowledge("support@vendor.com", [], { stored: async () => false, live })).toBe("known");
    expect(await resolveRecipientKnowledge("support@vendor.com", [], { stored: async () => false, live: async () => false })).toBe("unknown");
    expect(await resolveRecipientKnowledge("support@vendor.com", [], { stored: async () => false, live: async () => null })).toBe("unverified");
    expect(await resolveRecipientKnowledge("support@vendor.com", [], { stored: async () => false, live: async () => { throw Error("timeout"); } })).toBe("unverified");
  });

  it("adds an exact Gmail correspondence query and rejects malformed results", async () => {
    const run = vi.fn(async (_args: readonly string[], _options: { account: string }) => '{"threads":[{"id":"thread"}]}');
    await expect(searchGmailCorrespondence("board@example.com", "support@vendor.com", run)).resolves.toBe(true);
    expect(run.mock.calls[0]).toEqual([expect.arrayContaining([expect.stringContaining('from:"support@vendor.com"')]), { account: "board@example.com" }]);
    await expect(searchGmailCorrespondence("board@example.com", "support@vendor.com", async () => "{}")).rejects.toThrow();
  });

  it("allows internal and unknown recipients by default, and blocks the whole send on an exception", async () => {
    await expect(enforceOwnEmailRecipients(initialCompanyGuardrails, ["Team <TEAM@TRYVETO.COM>", "support@vendor.com"], async () => "unknown")).resolves.toBeUndefined();
    await expect(enforceOwnEmailRecipients(initialCompanyGuardrails, ["team@tryveto.com", "friend@vendor.com", "support@store.com"],
      async address => address.startsWith("friend") ? "known" : "unverified"))
      .rejects.toMatchObject({ guardrail: "send", details: { blockedRecipients: [
        { address: "friend@vendor.com", reason: "known to the owner" },
        { address: "support@store.com", reason: "could not check whether the owner knows this recipient" },
      ] } });
    await expect(enforceOwnEmailRecipients({ ...initialCompanyGuardrails, insideSends: "never", knownSends: "allow", unknownSends: "never" },
      ["team@tryveto.com", "friend@vendor.com", "support@store.com"], async address => address.startsWith("friend") ? "known" : "unknown"))
      .rejects.toMatchObject({ message: expect.stringMatching(/team@tryveto.com.*support@store.com/) });
  });

  it("appends the agent's name and AI identity only once", () => {
    expect(signAgentEmail("Hello", "Scout")).toBe("Hello\n\nScout\nan AI agent at Veto");
    expect(signAgentEmail("Hello\n\n— Scout\n", "Scout")).toBe("Hello\n\n— Scout\n");
    const signed = signAgentEmail("Hello", "Scout");
    expect(signAgentEmail(signed, "Scout")).toBe(signed);
  });
});
