import { and, eq, exists, inArray, or, sql } from "drizzle-orm";
import { companyMemberships, externalInboxItems, externalInboxSources, type Db } from "@paperclipai/db";
import type { CompanyGuardrails } from "@paperclipai/shared";
import { GuardrailDenied } from "./company-guardrails.js";
import { bareAddress, isCompanyEmailAddress } from "./email-outside-recipients.js";
import { searchGmailCorrespondence } from "./external-inbox/gmail.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const cache = new Map<string, { expiresAt: number; known: boolean }>();
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

export type RecipientKnowledge = "known" | "unknown" | "unverified";

export async function resolveRecipientKnowledge(address: string, manual: readonly string[], evidence: {
  stored: () => Promise<boolean>;
  live: () => Promise<boolean | null>;
}): Promise<RecipientKnowledge> {
  const domain = address.split("@").at(-1)!;
  if (manual.includes(address) || manual.includes(domain) || manual.includes(`@${domain}`)) return "known";
  try {
    if (await evidence.stored()) return "known";
    const live = await evidence.live();
    return live === null ? "unverified" : live ? "known" : "unknown";
  } catch {
    return "unverified";
  }
}

function boardSource(db: Db, companyId: string, userId: typeof externalInboxItems.userId | typeof externalInboxSources.userId) {
  return or(eq(userId, "local-board"), exists(db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId),
    eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.status, "active"),
    eq(companyMemberships.principalId, userId),
  ))));
}

export function knownEmailRecipient(db: Db, companyId: string, address: string, manual: readonly string[]) {
  return resolveRecipientKnowledge(address, manual, {
    async stored() {
      const [item] = await db.select({ id: externalInboxItems.id }).from(externalInboxItems).where(and(
        eq(externalInboxItems.companyId, companyId),
        inArray(externalInboxItems.source, ["gmail", "calendar", "slack", "sms"]),
        boardSource(db, companyId, externalInboxItems.userId),
        sql`${address} = any(regexp_split_to_array(lower(concat_ws(' ', ${externalInboxItems.sender},
          ${externalInboxItems.payload}->>'from', ${externalInboxItems.payload}->>'to',
          ${externalInboxItems.payload}->>'cc', ${externalInboxItems.payload}->>'bcc',
          ${externalInboxItems.payload}->>'recipients', ${externalInboxItems.payload}->>'participants')), '[^a-z0-9.!#$%&''*+/=?^_\`{|}~@-]+'))`,
      )).limit(1);
      return !!item;
    },
    async live() {
      const sources = await db.select({ id: externalInboxSources.id, account: externalInboxSources.account })
        .from(externalInboxSources).where(and(
          eq(externalInboxSources.companyId, companyId), eq(externalInboxSources.source, "gmail"),
          eq(externalInboxSources.enabled, true), boardSource(db, companyId, externalInboxSources.userId),
        ));
      if (!sources.length) return null;
      const results = await Promise.allSettled(sources.map(async (source) => {
        const key = JSON.stringify([companyId, source.id, source.account, address]);
        const cached = cache.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.known;
        const known = await searchGmailCorrespondence(source.account, address);
        if (cache.size >= 10_000) cache.delete(cache.keys().next().value!);
        cache.set(key, { known, expiresAt: Date.now() + DAY_MS });
        return known;
      }));
      if (results.some(result => result.status === "fulfilled" && result.value)) return true;
      return results.some(result => result.status === "rejected") ? null : false;
    },
  });
}

export async function enforceOwnEmailRecipients(
  settings: CompanyGuardrails,
  recipients: Array<string | undefined>,
  known: (address: string) => Promise<RecipientKnowledge>,
) {
  const addresses = [...new Set(recipients.filter((value): value is string => !!value).map(value => {
    const mailbox = value.trim();
    // A reply can carry provider-authored display names. Reject an address list
    // or extra mailbox syntax before treating the angle-bracket address as the recipient.
    return /^[^<>@,;\r\n]*<[^<>]+>$/.test(mailbox) ? bareAddress(mailbox) : mailbox.toLowerCase();
  }))];
  const blocked = (await Promise.all(addresses.map(async (address) => {
    if (!emailPattern.test(address)) return { address, reason: "address could not be verified" };
    if (isCompanyEmailAddress(address)) return settings.insideSends === "never" ? { address, reason: "inside the company" } : null;
    const knowledge = await known(address);
    if (knowledge === "unverified") return { address, reason: "could not check whether the owner knows this recipient" };
    return (knowledge === "known" ? settings.knownSends : settings.unknownSends) === "never"
      ? { address, reason: knowledge === "known" ? "known to the owner" : "unknown to the owner" }
      : null;
  }))).filter(item => item !== null);
  if (blocked.length) {
    throw new GuardrailDenied("send", `Company guardrails block this send to ${blocked.map(item => `${item.address} (${item.reason})`).join(", ")}. Skip the send and continue. Do not try another way.`, { blockedRecipients: blocked });
  }
}

export function signAgentEmail(body: string, agentName: string) {
  const trimmed = body.trimEnd();
  const lower = trimmed.toLowerCase();
  const name = agentName.toLowerCase();
  if (name && lower.endsWith(name) && !/[\p{L}\p{N}]/u.test(lower.at(-name.length - 1) ?? "")) return body;
  const signoff = `${agentName}\nan AI agent at Veto`;
  return trimmed.endsWith(signoff) ? body : `${trimmed}\n\n${signoff}`;
}
