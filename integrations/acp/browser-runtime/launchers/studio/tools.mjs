/** Resolve Studio's closed tool vocabulary. Only this host can publish to a writable local Task. */
import { createHash } from "node:crypto";
import { saveOutput } from "../creation-session.mjs";
import { SceneInputError, validateInput } from "../three-d/scene.mjs";
import { publicationTools, renderPublication } from "./publications.mjs";
import { cadTool, renderCad } from "./cad.mjs";
import { workflowTool, renderWorkflow } from "./workflow.mjs";

export const studioTools = [...publicationTools, workflowTool, cadTool, {
  name: "studio_get", description: "Check this session's last eight successful exports and any pending render before retrying.",
  inputSchema: { type: "object", required: [], additionalProperties: false, properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}];
const error = (code, message) => ({ code, message });

/** Coalesce identical calls, keep receipts only and publish all files together. Never replay uncertain effects. */
export function createStudioTools(options) {
  const receipts = new Map();
  let active;
  return async (name, input = {}, signal = new AbortController().signal) => {
    const tool = studioTools.find(candidate => candidate.name === name);
    if (!tool || !input || typeof input !== "object" || Array.isArray(input))
      return error("STUDIO_INPUT_INVALID", "Check the tool and arguments.");
    try {
      signal.throwIfAborted();
      if (name === "studio_get") {
        validateInput(tool.inputSchema, input);
        return { recent: [...receipts.values()].slice(-8), active: active?.name ?? null, canExport: Boolean(options.outputRoot) };
      }
      if (!options.outputRoot) return error("STUDIO_TASK_OUTPUT_REQUIRED", "Use a local projectOutput Task with writable Output.");
      const args = structuredClone(input);
      const recipe = JSON.stringify({ tool: name, arguments: args }, null, 2) + "\n";
      if (Buffer.byteLength(JSON.stringify(args)) > 112 * 1024) return error("STUDIO_INPUT_LIMIT", "Use at most 112 KiB of input.");
      const key = createHash("sha256").update(recipe).digest("hex");
      if (receipts.has(key)) return structuredClone(receipts.get(key));
      if (active) return active.key === key ? await active.job : error("STUDIO_BUSY", "Check studio_get before starting another export.");
      const render = async () => {
        const started = performance.now();
        const output = name === "workflow_create" ? renderWorkflow(args) : name === "cad_create" ? renderCad(args)
          : await renderPublication(name, args, { ...options, signal });
        const rendered = performance.now();
        const files = await saveOutput(options.outputRoot, "studio", { ...output.files, "recipe.json": recipe }, signal);
        const receipt = { tool: name, state: "completed", title: output.title, summary: output.summary, files,
          timings: { renderMs: Math.round(rendered - started), saveMs: Math.round(performance.now() - rendered) } };
        if (receipts.size >= 32) receipts.delete(receipts.keys().next().value);
        receipts.set(key, receipt);
        return structuredClone(receipt);
      };
      active = { name, key, job: render() };
      try { return await active.job; } finally { active = undefined; }
    } catch (cause) {
      if (signal.aborted) return error("STUDIO_CANCELLED", "Check studio_get and Task Output before retrying.");
      if (cause instanceof SceneInputError) return error("STUDIO_INPUT_INVALID", cause.hint);
      if (cause.message === "PUBLICATION_INVALID") return error("STUDIO_INPUT_INVALID", "Check the tool fields, lengths, question answers and data series.");
      if (cause.message === "CAD_DIMENSIONS_INVALID") return error(cause.message, "Use a round cylinder with one central bore at most. Keep walls at least 1 mm thick.");
      if (cause.message === "PUBLICATION_BROWSER_UNAVAILABLE" || cause.message === "PUBLICATION_PRINT_FAILED") return error(cause.message, "Check the local browser or request HTML without PDF.");
      return error("STUDIO_SAVE_FAILED", "Check that Task Output is writable and contains only ordinary folders.");
    }
  };
}
