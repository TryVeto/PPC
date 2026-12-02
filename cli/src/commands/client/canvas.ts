import type { Command } from "commander";
import { canvasAddSchema, type CanvasAdd } from "@paperclipai/shared";
import {
  addCommonClientOptions, apiPath, handleCommandError, printOutput, resolveCommandContext, type BaseClientOptions,
} from "./common.js";

interface CanvasOptions extends BaseClientOptions {
  near?: string;
  title?: string;
  note?: string[];
}

export function registerCanvasCommands(program: Command) {
  const canvas = program.command("canvas").description("Read and contribute to company canvases");
  const command = (name: string, description: string) =>
    addCommonClientOptions(canvas.command(name).description(description), { includeCompany: true });

  async function run(opts: CanvasOptions, request: (
    api: ReturnType<typeof resolveCommandContext>["api"], path: string,
  ) => Promise<unknown>, asText = false) {
    try {
      const ctx = resolveCommandContext(opts, { requireCompany: true });
      const result = await request(ctx.api, apiPath`/api/companies/${ctx.companyId}/canvases`);
      if (asText && !ctx.json && result && typeof result === "object" && "text" in result) {
        console.log(result.text);
      } else {
        printOutput(result, { json: ctx.json });
      }
    } catch (error) {
      handleCommandError(error);
    }
  }

  function add(id: string, opts: CanvasOptions, content: unknown) {
    return run(opts, (api, path) => {
      const input: CanvasAdd = canvasAddSchema.parse({ content, nearElementId: opts.near });
      return api.post(`${path}/${encodeURIComponent(id)}/add`, input);
    });
  }

  command("list", "List company canvases").action((opts: CanvasOptions) => run(opts, (api, path) => api.get(path)));
  command("get", "Read canvas elements as text").argument("<canvas-id>")
    .action((id: string, opts: CanvasOptions) =>
      run(opts, (api, path) => api.get(`${path}/${encodeURIComponent(id)}?format=text`), true));
  command("add-note", "Add a sticky note").argument("<canvas-id>").argument("<text>").option("--near <element-id>")
    .action((id: string, text: string, opts: CanvasOptions) => add(id, opts, { type: "note", text }));
  command("add-card", "Add a PPC card").argument("<canvas-id>").argument("<kind>", "issue, project, goal, routine, chat, artifact, or wiki")
    .argument("<linked-id>").option("--near <element-id>")
    .action((id: string, kind: string, linkedId: string, opts: CanvasOptions) => add(id, opts, { type: "card", card: { kind, id: linkedId } }));
  command("add-frame", "Add a frame with one or more notes").argument("<canvas-id>").requiredOption("--title <title>")
    .requiredOption("--note <text...>", "Note texts (quote each note)").option("--near <element-id>")
    .action((id: string, opts: CanvasOptions) => add(id, opts, { type: "frame", title: opts.title, notes: opts.note }));
}
