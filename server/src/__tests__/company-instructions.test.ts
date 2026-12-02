import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRepoInstructionFiles, updateCompanyInstructionsSchema } from "@paperclipai/shared";
import { afterAll, describe, expect, it, vi } from "vitest";

const root = mkdtempSync(path.join(os.tmpdir(), "company-instructions-"));
vi.mock("../home-paths.js", () => ({ resolvePaperclipInstanceRoot: () => root }));

const {
  ADHD_MODE_RULES,
  HOW_TO_WRITE_SECTION,
  composeCompanyInstructionsLayer,
  disableCodexProjectInstructionsForAgent,
  readCompanyInstructions,
  updateCompanyInstructions,
  withCompanyInstructions,
} = await import("../services/company-instructions.js");

const companyId = "d633dd02-aa28-4c96-88f0-a55686ef1db4";

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("company instructions", () => {
  it("includes the shared writing section with empty company settings", async () => {
    expect(await readCompanyInstructions(companyId)).toMatchObject({ instructions: "", adhdMode: false, updatedAt: null });
    const entry = await withCompanyInstructions(companyId, "# Agent\n");
    expect(entry).toContain(HOW_TO_WRITE_SECTION);
    expect(entry).not.toContain("Extra rules (ADHD mode)");
    expect(entry.endsWith("# Agent\n")).toBe(true);
  });

  it("puts the company text ahead of the agent's own instructions", async () => {
    await updateCompanyInstructions(companyId, { instructions: "  - Never force-push.\r\n" }, "user-1");
    const entry = await withCompanyInstructions(companyId, "# Growth Lead\n\nDo growth.\n");
    expect(entry.indexOf("- Never force-push.")).toBeGreaterThan(-1);
    expect(entry.indexOf("- Never force-push.")).toBeLessThan(entry.indexOf(HOW_TO_WRITE_SECTION));
    expect(entry.indexOf(HOW_TO_WRITE_SECTION)).toBeLessThan(entry.indexOf("# Growth Lead"));
    expect(entry.endsWith("# Growth Lead\n\nDo growth.\n")).toBe(true);
  });

  it("adds the ADHD rules when ADHD mode is on, and keeps the earlier version", async () => {
    const { previous, next } = await updateCompanyInstructions(companyId, { adhdMode: true }, "user-1");
    expect(previous.adhdMode).toBe(false);
    expect(next.instructions).toBe("- Never force-push.");
    const layer = composeCompanyInstructionsLayer(next);
    expect(layer.match(/^## How to write to people$/gm)).toHaveLength(1);
    const extraRules = `### Extra rules (ADHD mode)\n\n${ADHD_MODE_RULES.map((rule, i) => `${i + 1}. ${rule}`).join("\n")}`;
    expect(layer).toContain(`${HOW_TO_WRITE_SECTION}\n\n${extraRules}`);
    expect(readdirSync(path.join(root, "company-instructions", companyId, "history")).length).toBe(1);
  });

  it("keeps the shared section when custom instructions and ADHD mode are cleared", async () => {
    await updateCompanyInstructions(companyId, { instructions: "", adhdMode: false }, "user-1");
    const entry = await withCompanyInstructions(companyId, "# Agent");
    expect(entry).toContain(HOW_TO_WRITE_SECTION);
    expect(entry).not.toContain("Never force-push.");
    expect(entry).not.toContain("Extra rules (ADHD mode)");
  });

  it("saves a custom guide and restores the built-in text when cleared", async () => {
    const guide = "## Writing guide\n\nLead with the result.";
    await updateCompanyInstructions(companyId, { writingGuide: `  ${guide.replaceAll("\n", "\r\n")}  ` }, null);
    expect((await readCompanyInstructions(companyId)).writingGuide).toBe(guide);
    const entry = await withCompanyInstructions(companyId, "# Agent");
    expect(entry).toContain(guide);
    expect(entry).not.toContain(HOW_TO_WRITE_SECTION);
    await updateCompanyInstructions(companyId, { writingGuide: "   " }, null);
    expect((await readCompanyInstructions(companyId)).writingGuide).toBe("");
    expect(await withCompanyInstructions(companyId, "# Agent")).toContain(HOW_TO_WRITE_SECTION);
  });

  it.each([
    ["engineer", "off", "off", "off", "override"],
    ["qa", "off", undefined, "on", "role"],
    ["cto", "off", undefined, "on", "role"],
    ["devops", "off", undefined, "on", "role"],
    ["general", "off", "on", "on", "override"],
    ["general", "on", "off", "off", "override"],
    ["general", "on", undefined, "on", "company"],
    ["general", "off", undefined, "off", "company"],
  ] as const)("resolves %s with company default %s and override %s", (role, companyDefault, override, value, source) => {
    const agent = { id: "agent", role };
    expect(resolveRepoInstructionFiles({
      default: companyDefault,
      agentOverrides: override === undefined ? {} : { [agent.id]: override },
    }, agent)).toEqual({ value, source });
  });

  it("applies saved repo settings while preserving concurrent company settings edits", async () => {
    const agent = { companyId, role: "qa", id: "2d635e52-cc3c-4c71-908f-2ae8cd985239" };
    expect(await disableCodexProjectInstructionsForAgent(agent)).toBe(false);
    await Promise.all([
      updateCompanyInstructions(companyId, { repoInstructionFiles: { default: "off", agentOverrides: { [agent.id]: "off" } } }, null),
      updateCompanyInstructions(companyId, { writingGuide: "Keep it short." }, null),
    ]);
    expect(await disableCodexProjectInstructionsForAgent(agent)).toBe(true);
    expect((await readCompanyInstructions(companyId)).writingGuide).toBe("Keep it short.");
  });

  it("rejects malformed repo settings and oversized guides", () => {
    for (const input of [
      { writingGuide: "x".repeat(20_001) },
      { repoInstructionFiles: { default: true, agentOverrides: {} } },
      { repoInstructionFiles: { default: "on", agentOverrides: { "not-an-agent-id": "off" } } },
      { repoInstructionFiles: { default: "off", agentOverrides: { "2d635e52-cc3c-4c71-908f-2ae8cd985239": false } } },
    ]) expect(updateCompanyInstructionsSchema.safeParse(input).success).toBe(false);
  });

  it("delivers the company layer to a custom process through a private run file", async () => {
    const { execute } = await import("../adapters/process/execute.js");
    const companyInstructions = composeCompanyInstructionsLayer({ instructions: "", adhdMode: false });
    const result = await execute({
      runId: "test-run",
      agent: { id: "test-agent", name: "Test", companyId, adapterType: "process", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      context: { companyInstructions },
      config: {
        command: process.execPath,
        args: ["-e", `const fs = require("node:fs");
          const file = process.env.PAPERCLIP_COMPANY_INSTRUCTIONS_FILE;
          console.log(JSON.stringify({ file, mode: fs.statSync(file).mode & 0o777, text: fs.readFileSync(file, "utf8") }));`],
        env: { PAPERCLIP_COMPANY_INSTRUCTIONS_FILE: "/forged" },
      },
      onLog: async () => {},
    });
    expect(result.exitCode).toBe(0);
    const received = JSON.parse(String(result.resultJson?.stdout));
    expect(received).toMatchObject({ mode: 0o600, text: companyInstructions });
    expect(existsSync(received.file)).toBe(false);
  });

  it("rejects a company id that could escape its folder", async () => {
    await expect(readCompanyInstructions("../../etc")).rejects.toThrow("invalid company id");
  });
});
