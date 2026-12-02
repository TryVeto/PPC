import type { Db } from "@paperclipai/db";
import type { CompanyGuardrails } from "@paperclipai/shared";
import { GuardrailDenied } from "../company-guardrails.js";
import { enforceOwnEmailRecipients, knownEmailRecipient } from "../email-recipient-guardrails.js";

type Channel = {
  id?: unknown;
  user?: unknown;
  is_im?: unknown;
  is_mpim?: unknown;
  is_ext_shared?: unknown;
  is_pending_ext_shared?: unknown;
};

export async function enforceSlackSendAudience(db: Db, companyId: string, settings: CompanyGuardrails, channel: Channel, lookup: {
  userEmail(id: string): Promise<unknown>;
  members(): Promise<string[]>;
}, invited: string[] = []) {
  const channelName = typeof channel.id === "string" ? channel.id : "unknown";
  const unverifiable = () => new GuardrailDenied("send",
    `Could not verify all recipients in Slack conversation ${channelName}. Skip the send and continue.`);
  const direct = channel.is_im === true;
  const internal = !direct && channel.is_mpim !== true && channel.is_ext_shared === false && channel.is_pending_ext_shared !== true;
  if (internal && settings.insideSends === "never") {
    throw new GuardrailDenied("send", `Company guardrails block sends to internal Slack channel ${channelName}. Skip the send and continue.`);
  }
  let emails: string[];
  try {
    const audience = internal ? [] : direct ? [channel.user] : await lookup.members();
    const ids = [...new Set([...audience, ...invited])];
    if ((!internal && !audience.length) || ids.length > 100 || ids.some(id => typeof id !== "string")) throw unverifiable();
    emails = await Promise.all(ids.map(async id => {
      const email = await lookup.userEmail(id as string);
      if (typeof email !== "string" || !email) {
        throw new GuardrailDenied("send", `Could not verify Slack recipient ${id}. Skip the send and continue.`);
      }
      return email;
    }));
  } catch (error) {
    if (error instanceof GuardrailDenied) throw error;
    throw unverifiable();
  }
  await enforceOwnEmailRecipients(settings, emails, address => knownEmailRecipient(db, companyId, address, settings.peopleIKnow));
}
