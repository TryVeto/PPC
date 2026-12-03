import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";

import { capabilityGroups, foldLegacyMcpAliases, legacyMcpFoldTargets, validateInventorySchema, validateInventories } from "./lib/capability-inventory.mjs";

const inventorySchema = JSON.parse(await readFile(
  resolve(import.meta.dirname, "../spec/capability/inventory.schema.json"),
  "utf8",
));

function row(id, group = "hb") {
  return {
    id,
    group,
    sourceAnchor: "source:1",
    expectedSemantics: "semantic",
    primaryDisposition: "control_plane_owned",
    requiredGrants: [],
    assertionClasses: ["control_plane_invariant"],
    evidenceIds: [id],
  };
}

function validInventories() {
  const evaluations = Array.from({ length: 106 }, (_, index) => row(`eval-${index}`, capabilityGroups[index % capabilityGroups.length]));
  const aliases = Array.from({ length: Object.keys(legacyMcpFoldTargets).length }, (_, index) => ({
    id: `mcp:tool-${index}`,
    name: `tool-${index}`,
    sourceAnchor: `source:${index + 1}`,
    expectedSemantics: `legacy semantic ${index}`,
    foldedInto: `eval:eval-${index}`,
    evidenceId: `mcp:tool-${index}`,
  }));
  for (const [index, alias] of aliases.entries()) {
    evaluations[index].legacyMcpAliases = [alias.id];
    evaluations[index].evidenceIds.push(alias.evidenceId);
  }
  return {
    capabilities: {
      schemaVersion: 2,
      inventoryRole: "normative",
      generatedFrom: ["skills/paperclip/SKILL.md"],
      rows: Array.from({ length: 181 }, (_, index) => row(`capability-${index}`)),
    },
    evaluations: {
      schemaVersion: 2,
      inventoryRole: "normative",
      generatedFrom: "paperclip-evals/cases",
      rows: evaluations,
    },
    legacyMcpAliases: {
      schemaVersion: 2,
      inventoryRole: "legacy_alias_index",
      generatedFrom: "packages/mcp-server/src/tools.ts",
      normativeSources: ["capabilities", "evaluations"],
      rows: aliases,
    },
  };
}

test("capability inventory validator accepts exact baseline counts", () => {
  const inventories = validInventories();
  assert.deepEqual(validateInventorySchema(inventories, inventorySchema), []);
  assert.deepEqual(validateInventories(inventories), []);
});

test("capability inventory validator rejects duplicate rows and invalid dispositions", () => {
  const inventories = validInventories();
  inventories.legacyMcpAliases.rows[1].id = inventories.legacyMcpAliases.rows[0].id;
  inventories.evaluations.rows[0].primaryDisposition = "both";
  const errors = validateInventories(inventories);
  assert.ok(errors.some((error) => error.includes("duplicate id")));
  assert.ok(errors.some((error) => error.includes("invalid primaryDisposition")));
});

test("capability inventory validator rejects an independent MCP classification", () => {
  const inventories = validInventories();
  inventories.legacyMcpAliases.rows[0].primaryDisposition = "optional_agent_tool";
  const schemaErrors = validateInventorySchema(inventories, inventorySchema);
  const errors = validateInventories(inventories);
  assert.ok(schemaErrors.some((error) => error.includes("boolean schema is false")));
  assert.ok(errors.some((error) => error.includes("must not define an independent primaryDisposition")));
});

test("capability inventory validator rejects missing, duplicate, and unknown MCP folds", () => {
  const inventories = validInventories();
  inventories.evaluations.rows[0].legacyMcpAliases = [];
  inventories.evaluations.rows[1].legacyMcpAliases.push(inventories.legacyMcpAliases.rows[1].id);
  inventories.legacyMcpAliases.rows[2].foldedInto = "eval:missing";
  const errors = validateInventories(inventories);
  assert.ok(errors.some((error) => error.includes("must be folded exactly once")));
  assert.ok(errors.some((error) => error.includes("unknown normative row")));
});

test("foldLegacyMcpAliases folds aliases into skill and eval rows without dropping other evidence", () => {
  const inventories = validInventories();
  const skillRow = inventories.capabilities.rows[0];
  const evalRow = inventories.evaluations.rows[0];
  const skillAlias = {
    id: "mcp:paperclipCreateAgent",
    name: "paperclipCreateAgent",
    sourceAnchor: "source:skill",
    expectedSemantics: "create agent",
    foldedInto: skillRow.id,
    evidenceId: "mcp:paperclipCreateAgent",
  };
  const evalAlias = {
    id: "mcp:paperclipListAgents",
    name: "paperclipListAgents",
    sourceAnchor: "source:eval",
    expectedSemantics: "list agents",
    foldedInto: `eval:${evalRow.id}`,
    evidenceId: "mcp:paperclipListAgents",
  };
  const folded = foldLegacyMcpAliases(
    { capabilities: inventories.capabilities, evaluations: inventories.evaluations },
    { rows: [skillAlias, evalAlias] },
  );
  assert.deepEqual(folded.capabilities.rows[0].legacyMcpAliases, [skillAlias.id]);
  assert.deepEqual(folded.capabilities.rows[0].evidenceIds, [...skillRow.evidenceIds, skillAlias.evidenceId]);
  assert.ok(folded.capabilities.rows[0].evidenceIds.includes(skillRow.evidenceIds[0]));
  assert.equal(folded.evaluations.rows[0].legacyMcpAliases.at(-1), evalAlias.id);
  assert.ok(folded.evaluations.rows[0].evidenceIds.includes(evalAlias.evidenceId));
  assert.deepEqual(folded.evaluations.rows[1].evidenceIds, inventories.evaluations.rows[1].evidenceIds);
});

test("capability inventory validator accepts an alias folded into a skill row", () => {
  const inventories = validInventories();
  const index = inventories.legacyMcpAliases.rows.length - 1;
  const alias = inventories.legacyMcpAliases.rows[index];
  const evalRow = inventories.evaluations.rows[index];
  evalRow.legacyMcpAliases = evalRow.legacyMcpAliases.filter((id) => id !== alias.id);
  evalRow.evidenceIds = evalRow.evidenceIds.filter((id) => id !== alias.evidenceId);
  const skillRow = inventories.capabilities.rows[0];
  skillRow.id = "skill:skills/paperclip/references/company-skills.md:include-skills-during-hire-or-create:216";
  alias.foldedInto = skillRow.id;
  skillRow.legacyMcpAliases = [alias.id];
  skillRow.evidenceIds = [...skillRow.evidenceIds, alias.evidenceId];
  assert.deepEqual(validateInventorySchema(inventories, inventorySchema), []);
  assert.deepEqual(validateInventories(inventories), []);
});
