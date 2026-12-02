import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  COMPANY_INSTRUCTIONS_MAX_CHARS,
  repoInstructionFilesSchema,
  resolveRepoInstructionFiles,
  type RepoInstructionFiles,
  type UpdateCompanyInstructions,
} from "@paperclipai/shared";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

/**
 * Company-wide instructions: one place in Settings > Instructions whose text
 * every agent in the company reads on every run, ahead of its own
 * instructions. Kept as a small file per company under the instance root, so
 * no schema change is needed. Agents' own instruction bundles are never
 * written to; the layer is added only to the read-only copy a run receives.
 */

const HISTORY_LIMIT = 50;
const pendingWrites = new Map<string, Promise<unknown>>();

export const HOW_TO_WRITE_SECTION = `## How to write to people

Sebastian reads what you write on his phone, between other things. Everything you write for a person (run notes, session notes, issue comments, chat replies, summaries, questions) reads like a text from a sharp chief of staff: the point first, in plain words. Your own instructions decide what to report; this section decides how it reads.

1. Open with the point in one plain sentence: the answer, the result, or what you need from Sebastian and by when. If you need nothing from him, say so in that sentence.
2. If you need something from him, ask it first, as one question he can answer in a word.
3. After that sentence, use short paragraphs of one to three sentences, or a short list. One thought per paragraph, with an empty line between them.
4. Use plain words. Never use an internal name, code, metric or field name (like "session.open timeouts", "tool limit", "cause class") without saying what it means in everyday words. Write "the Runner stopped answering", not "session.open timeouts".
5. Name people and agents by what they do, not only their title, the first time ("the Outcome Auditor, the agent that checks whether fixes worked").
6. Put ids only inside links on plain words, like [the retry ticket](url). Never leave a bare id such as VET-287 or a chain of them in a sentence.
7. Write whole sentences of about 20 words or fewer. No arrow chains, no fragments, no dashes used as joiners, no stacked headings like "A · B · Blocked".
8. Leave out how you got there, what changed nothing, and what he already knows. If he would not write back to ask for a sentence, cut it.
9. Session notes keep the headings your instructions ask for (for example Made, Decided, Open, Corrections). Put the one-sentence point above them, then give each heading one or two short plain lines. Write "Nothing" for an empty heading.
10. Before you post, read only your first sentence. If that were all he read, would he know what happened and what he needs to do? If not, rewrite it.

Example. Before:

> Runner session-open timeouts · tool limit · Blocked
> Made — Saved one proposal. After two identical session.open timeouts in the same retry chain, stop automatic retries and show the existing error. The Dec 8 check asks the Outcome Auditor to measure whether attempts after the second failure drop from four to zero across both cases.
> Decided — Eight matching timeouts blocked two tasks. Four attempts came after the second failure and accounted for about 21 minutes of run time. The reason the Runner failed to respond is still unknown. VET-287 · VET-290

After:

> I need you to file one Linear update I drafted, because this run wasn't allowed to post to Linear.
>
> The Runner sometimes fails to start a session, and we keep retrying it anyway. Those retries blocked two tasks and wasted about 21 minutes. We still don't know why it fails.
>
> Made: a proposal to stop after the second identical failure and show the error. [Run note](url)
> Decided: the extra retries are worth fixing. [The two blocked tasks](url)
> Open: why the Runner fails to start. On Dec 8 we check that the wasted retries dropped from four to zero.`;

export const ADHD_MODE_RULES = [
  "The first line is the thing to do or answer, in bold.",
  "Steps are a numbered list of five or fewer, and the first one is small.",
  "No recap, no preamble, no closing offer.",
  "Work in progress says where it is in one clause.",
  "Time is given in units, or not at all.",
  "Errors give the cause, then the fix.",
] as const;

export interface CompanyInstructions {
  companyId: string;
  instructions: string;
  adhdMode: boolean;
  writingGuide: string;
  repoInstructionFiles: RepoInstructionFiles;
  updatedAt: string | null;
  updatedByUserId: string | null;
}

function companyDir(companyId: string) {
  if (!/^[0-9a-f-]{8,64}$/i.test(companyId)) throw new Error("invalid company id");
  return path.resolve(resolvePaperclipInstanceRoot(), "company-instructions", companyId);
}

function empty(companyId: string): CompanyInstructions {
  return {
    companyId, instructions: "", adhdMode: false, writingGuide: "",
    repoInstructionFiles: { default: "off", agentOverrides: {} },
    updatedAt: null, updatedByUserId: null,
  };
}

function normalize(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

async function writeAtomic(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, body, { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function readCompanyInstructions(companyId: string): Promise<CompanyInstructions> {
  return readSettingsFile(companyId, path.join(companyDir(companyId), "settings.json"));
}

async function readSettingsFile(companyId: string, file: string): Promise<CompanyInstructions> {
  const raw = await fs.readFile(file, "utf8").catch(() => null);
  if (raw === null) return empty(companyId);
  try {
    const parsed = JSON.parse(raw) as Partial<CompanyInstructions>;
    return {
      companyId,
      instructions: typeof parsed.instructions === "string" ? parsed.instructions : "",
      adhdMode: parsed.adhdMode === true,
      writingGuide: typeof parsed.writingGuide === "string" ? parsed.writingGuide : "",
      repoInstructionFiles: repoInstructionFilesSchema.safeParse(parsed.repoInstructionFiles).data ?? empty(companyId).repoInstructionFiles,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      updatedByUserId: typeof parsed.updatedByUserId === "string" ? parsed.updatedByUserId : null,
    };
  } catch {
    return empty(companyId);
  }
}

export async function disableCodexProjectInstructionsForAgent(agent: { companyId: string; id: string; role: string }) {
  const settings = await readCompanyInstructions(agent.companyId);
  return resolveRepoInstructionFiles(settings.repoInstructionFiles, agent).value === "off";
}

export async function readCompanyInstructionHistory(companyId: string) {
  const dir = path.join(companyDir(companyId), "history");
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  return Promise.all(files.filter(name => name.endsWith(".json")).map(name => readSettingsFile(companyId, path.join(dir, name))));
}

export async function updateCompanyInstructions(
  companyId: string,
  patch: UpdateCompanyInstructions,
  userId: string | null,
): Promise<{ previous: CompanyInstructions; next: CompanyInstructions }> {
  const previousWrite = pendingWrites.get(companyId);
  const write = (previousWrite ?? Promise.resolve()).catch(() => undefined)
    .then(() => writeCompanyInstructions(companyId, patch, userId));
  pendingWrites.set(companyId, write);
  try {
    return await write;
  } finally {
    if (pendingWrites.get(companyId) === write) pendingWrites.delete(companyId);
  }
}

async function writeCompanyInstructions(companyId: string, patch: UpdateCompanyInstructions, userId: string | null) {
  const previous = await readCompanyInstructions(companyId);
  const instructions = patch.instructions === undefined ? previous.instructions : normalize(patch.instructions);
  const writingGuide = patch.writingGuide === undefined ? previous.writingGuide : normalize(patch.writingGuide);
  if (instructions.length > COMPANY_INSTRUCTIONS_MAX_CHARS || writingGuide.length > COMPANY_INSTRUCTIONS_MAX_CHARS) {
    throw new Error(`Instructions and writing guides are each limited to ${COMPANY_INSTRUCTIONS_MAX_CHARS} characters`);
  }
  // History filenames use the timestamp, including when saves share a clock tick.
  const previousTimestamp = Date.parse(previous.updatedAt ?? "") || 0;
  const next: CompanyInstructions = {
    companyId,
    instructions,
    writingGuide,
    repoInstructionFiles: patch.repoInstructionFiles ?? previous.repoInstructionFiles,
    adhdMode: patch.adhdMode === undefined ? previous.adhdMode : patch.adhdMode,
    updatedAt: new Date(Math.max(Date.now(), previousTimestamp + 1)).toISOString(),
    updatedByUserId: userId,
  };
  const dir = companyDir(companyId);
  if (previous.updatedAt) {
    // Keep earlier versions so a bad edit can be undone by hand.
    const historyDir = path.join(dir, "history");
    await writeAtomic(path.join(historyDir, `${previous.updatedAt.replace(/[:.]/g, "-")}.json`), `${JSON.stringify(previous, null, 2)}\n`);
    const old = (await fs.readdir(historyDir).catch(() => [] as string[])).filter(name => name.endsWith(".json")).sort();
    for (const name of old.slice(0, Math.max(0, old.length - HISTORY_LIMIT))) {
      await fs.rm(path.join(historyDir, name), { force: true });
    }
  }
  await writeAtomic(path.join(dir, "settings.json"), `${JSON.stringify(next, null, 2)}\n`);
  return { previous, next };
}

type LayerSettings = Pick<CompanyInstructions, "instructions" | "adhdMode"> & { writingGuide?: string };
const NO_COMPANY_SETTINGS: LayerSettings = { instructions: "", adhdMode: false };
const numberedAdhdRules = ADHD_MODE_RULES.map((rule, i) => `${i + 1}. ${rule}`);

/** The text every agent reads ahead of its own instructions. */
export function composeCompanyInstructionsLayer(settings: LayerSettings) {
  const parts = [settings.instructions.trim(), settings.writingGuide?.trim() || HOW_TO_WRITE_SECTION];
  if (settings.adhdMode) {
    parts.push(["### Extra rules (ADHD mode)", "", ...numberedAdhdRules].join("\n"));
  }
  return wrapCompanyInstructions(parts.filter(Boolean));
}

// Preserve the exact bytes used to pin older instruction assets.
export function composeLegacyCompanyInstructionsLayer(settings: LayerSettings) {
  const parts: string[] = [];
  const text = settings.instructions.trim();
  if (text) parts.push(text);
  if (settings.adhdMode) {
    parts.push([
      "## How to write to people",
      "",
      "Everything you write for a person (comments, replies, summaries, questions) follows these rules:",
      "",
      ...numberedAdhdRules,
    ].join("\n"));
  }
  return parts.length ? wrapCompanyInstructions(parts) : "";
}

function wrapCompanyInstructions(parts: string[]) {
  return [
    "<!-- company-instructions:start -->",
    "# Company instructions",
    "",
    "Set in Settings > Instructions. Every agent in this company reads these first; your own instructions follow.",
    "",
    parts.join("\n\n"),
    "<!-- company-instructions:end -->",
    "",
    "",
  ].join("\n");
}

export async function companyInstructionsLayer(companyId: string) {
  return composeCompanyInstructionsLayer(await readCompanyInstructions(companyId).catch(() => NO_COMPANY_SETTINGS));
}

/** Prepends the company layer to an agent's entry file content for a run. */
export async function withCompanyInstructions(companyId: string, entryContent: string) {
  return `${await companyInstructionsLayer(companyId)}${entryContent}`;
}
