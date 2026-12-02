import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { COMPANY_INSTRUCTIONS_MAX_CHARS, updateCompanyInstructionsSchema } from "@paperclipai/shared";
import { DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE } from "@paperclipai/adapter-utils/server-utils";
import { badRequest } from "../errors.js";
import { logActivity } from "../services/index.js";
import {
  ADHD_MODE_RULES,
  HOW_TO_WRITE_SECTION,
  composeCompanyInstructionsLayer,
  readCompanyInstructions,
  updateCompanyInstructions,
  type CompanyInstructions,
} from "../services/company-instructions.js";
import {
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  PAPERCLIP_NATIVE_TURN_GUIDANCE,
} from "../vendor/paperclip-runner/index.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

function view(settings: CompanyInstructions) {
  return {
    ...settings,
    maxChars: COMPANY_INSTRUCTIONS_MAX_CHARS,
    adhdRules: [...ADHD_MODE_RULES],
    defaultWritingGuide: HOW_TO_WRITE_SECTION,
    defaultAdapterPromptTemplate: DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
    nativeTurnGuidance: PAPERCLIP_NATIVE_TURN_GUIDANCE,
    // What a run actually receives ahead of the agent's own instructions.
    layer: composeCompanyInstructionsLayer(settings),
    systemPrompt: { revision: PAPERCLIP_EXECUTION_PROMPT_REVISION, text: PAPERCLIP_EXECUTION_PROMPT },
  };
}

export function companyInstructionsRoutes(db: Db) {
  const router = Router();

  router.get("/companies/:companyId/instructions", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(view(await readCompanyInstructions(companyId)));
  });

  // Board only: an agent never edits the text that every agent reads.
  router.put("/companies/:companyId/instructions", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req, ["instructions", "/<prefix>/company/settings/instructions"]);
    const body = updateCompanyInstructionsSchema.safeParse(req.body ?? {});
    if (!body.success) throw badRequest(body.error.issues.map(issue => `${issue.path.join(".") || "Body"}: ${issue.message}`).join("; "));
    const userId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    const { previous, next } = await updateCompanyInstructions(companyId, body.data, userId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.instructions_updated",
      entityType: "company",
      entityId: companyId,
      details: {
        instructionsChanged: previous.instructions !== next.instructions,
        writingGuideChanged: previous.writingGuide !== next.writingGuide,
        repoInstructionFilesChanged: JSON.stringify(previous.repoInstructionFiles) !== JSON.stringify(next.repoInstructionFiles),
        previousLength: previous.instructions.length,
        length: next.instructions.length,
        previousAdhdMode: previous.adhdMode,
        adhdMode: next.adhdMode,
      },
    });
    res.json(view(next));
  });

  return router;
}
