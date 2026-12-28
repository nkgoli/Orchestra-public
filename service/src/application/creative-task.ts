/** Bind creative guidance and completion evidence to the same Task. No tool, account or publication grants. */
import { applicableCreativeRequirements, creativeInstructions, creativeKinds, creativeRequirements, type CreativeKind,
  type CreativeRequirement, type TaskWorkReport, type TaskWorkReportInput } from "../domain/index.js";
import type { ManagedWorkTaskContext } from "../ports/index.js";

type Check = { readonly name: string; readonly test: string; readonly files?: RegExp; readonly tools?: readonly string[] };
const media: Record<CreativeKind, { test: string; files: RegExp }> = {
  "3d": { test: "Inspect the final model from multiple views for shape, scale, contact, materials and clipping",
    files: /\.(?:blend|glb|gltf|obj|fbx|usdz?|dae|stl|3mf|tscn|html?|png|webp|jpe?g|mp4|webm|gd)$/iu },
  art: { test: "Open the final image at target size and inspect composition, edges, legibility and transparency",
    files: /\.(?:png|webp|svg|gif|jpe?g|avif|kra|psd|aseprite|tiff?|ico|exr)$/iu },
  audio: { test: "Play or decode the final audio and check duration, levels, clipping and any loop seams",
    files: /\.(?:wav|mp3|ogg|flac|m4a|opus|aac|aiff?|midi?|mp4|webm|mov)$/iu },
  video: { test: "Play the export and inspect beginning, middle, end, timing and any audio or captions",
    files: /\.(?:mp4|webm|mov|mkv|avi|m4v|gif|html?|vtt|srt)$/iu },
  lesson: { test: "Open the lesson and exercise navigation, responses and feedback", files: /\.(?:html?|pdf|zip|pptx)$/iu },
  document: { test: "Open the document and inspect content, page layout, overflow and links", files: /\.(?:html?|pdf|docx?|odt|epub|md|rtf|txt)$/iu },
  presentation: { test: "Open the slides and check order, clipping, readability and controls", files: /\.(?:html?|pptx?|pdf|odp)$/iu },
  dashboard: { test: "Open the dashboard and verify displayed values against the input and exercise filters", files: /\.(?:html?|xlsx|ods|pdf)$/iu },
  workflow: { test: "Exercise the workflow privately with a safe sample and check its output and failure handling", files: /\.(?:html?|json|ya?ml|zip)$/iu },
  cad: { test: "Inspect dimensions, units and solid geometry in the target viewer or slicer", files: /\.(?:stl|3mf|step|stp|scad|dxf|obj|fcstd)$/iu },
};

// generate_image returns a workspace-relative path that Design cites directly. Output custody
// delivers that exact reported file without requiring a second copy under output/.
const generatedPicture = /^generated-images\/image-[0-9a-f-]{36}\.(?:png|jpg|webp)$/u;
function outputInstructions(kinds: readonly CreativeKind[]): string {
  return "List final output/ paths in top-level files too." +
    (kinds.includes("art") ? " For generate_image pictures, use the returned generated-images/ paths in files and checks." : "");
}

function assignmentText(task: ManagedWorkTaskContext, extra: readonly string[] = []): string {
  const contract = task.executionContract ?? task.managerTask;
  return [task.outcomeRef, task.managerTask?.summary, ...(contract?.acceptanceCriteria ?? []),
    ...(contract?.evidenceRequirements ?? []), contract?.humanDirection?.followup?.instructions, ...extra].filter(Boolean).join("\n");
}

function isProductionTask(task: ManagedWorkTaskContext): boolean {
  const contract = task.executionContract ?? task.managerTask;
  return contract?.action === "work" && (contract.artifactPolicy === "projectOutput" || contract.artifactPolicy === "workspaceChanges") &&
    !contract.reviewTask && !contract.research && !contract.deliberation;
}

function specificChecks(text: string) {
  return {
    integration: /\b(?:integrat(?:e|ion|ing)|gameplay|playable|in[ -]game|viewer|load (?:the |an? )?(?:existing |approved )?(?:model|blender|glb))\b/iu.test(text),
    reference: /\b(?:reference (?:image|photo|art)|(?:from|match|use|compare|inspect) (?:this |the |an? |my )?(?:(?:assigned|attached|supplied|uploaded) )?(?:photo|image|reference)|image[ -]to[ -]3d)\b/iu.test(text),
    motion: /\b(?:animat(?:e|ions?|ed|ing)|rig(?:ged|ging)?|motion|physics|simulation|rigid bod(?:y|ies))\b/iu.test(text),
  };
}

/** Recompute at activation, takeover and reply. Never include the project conversation in the Task. */
export function taskCreativeContext(task: ManagedWorkTaskContext, requirements: readonly CreativeRequirement[], followup?: string) {
  if (!isProductionTask(task)) return {};
  const text = assignmentText(task, followup ? [followup] : []);
  const constraints = applicableCreativeRequirements(requirements, text);
  const kinds = creativeKinds([text, ...constraints.filter(r => r.mode === "require").map(r => r.tool)].join("\n"));
  return {
    ...(constraints.length ? { creativeRequirements: constraints } : {}),
    ...(kinds.length ? { creativeKinds: kinds } : {}),
    ...(followup && kinds.length ? { creativeFollowup: { ...specificChecks(followup), tools: creativeRequirements([followup]) } } : {}),
  };
}

function review(task: ManagedWorkTaskContext, extra: readonly string[] = [], files: readonly string[] = []) {
  if (!isProductionTask(task)) return;
  const output = (task.executionContract ?? task.managerTask)?.artifactPolicy === "projectOutput";
  const text = assignmentText(task, extra);
  const constraints = task.creativeRequirements ?? [];
  const kinds = new Set(task.creativeKinds ?? creativeKinds(text));
  // A vague assignment can still hand in a model, movie or sound. Check the actual named deliverables,
  // never evidence-only screenshots, unrelated workspace files, or a task's entire project history.
  if (output) for (const file of files) {
    if (/\.(?:blend|glb|gltf|fbx|usdz|obj)$/iu.test(file)) kinds.add("3d");
    if (/\.(?:mp4|webm|mov|mkv|avi|m4v)$/iu.test(file)) kinds.add("video");
    if (/\.(?:wav|mp3|ogg|flac|m4a|opus|aac)$/iu.test(file)) kinds.add("audio");
    if (/\.(?:3mf|step|stp|scad|stl)$/iu.test(file)) kinds.add("cad");
    if (/\.(?:pptx?|odp)$/iu.test(file)) kinds.add("presentation");
    if (/\.(?:docx|odt|epub)$/iu.test(file) || (!kinds.size && /\.pdf$/iu.test(file))) kinds.add("document");
  }
  if (output && kinds.size === 0 && files.some(file => media.art.files.test(file)) &&
      files.every(file => media.art.files.test(file) || /\.(?:md|json|txt)$/iu.test(file))) kinds.add("art");
  if (!kinds.size && !constraints.length) return;
  const checks: Check[] = Array.from(kinds, kind => ({ name: "creative-" + kind, ...media[kind] }));
  const model = kinds.has("3d");
  const focus = specificChecks(text);
  const integration = model && (focus.integration || task.creativeFollowup?.integration);
  if ((model || kinds.has("art")) && (focus.reference || task.creativeFollowup?.reference))
    checks.push({ name: "creative-reference", test: "Compare matching views with the assigned reference and describe the differences" });
  if (model && (focus.motion || task.creativeFollowup?.motion))
    checks.push({ name: "creative-motion", test: "Inspect motion over time, including joints, intersections and any baked simulation" });
  if (integration)
    checks.push({ name: "creative-integration", test: "Run the integrated result and check the actual camera, interaction and frame time" });
  // A Manager can specify a tool in the Task itself. A mention of an existing model
  // in an integration Task does not ask the owner to produce another Blender source.
  const assigned = [...creativeRequirements([text]), ...(task.creativeFollowup?.tools ?? [])];
  const tools = [...new Set([...constraints, ...assigned].map(r => r.tool))];
  const needsBlender = constraints.some(r => r.tool === "Blender" && r.mode === "require") ||
    (!constraints.some(r => r.tool === "Blender") && assigned.some(r => r.tool === "Blender" && r.mode === "require"));
  const blender = output && needsBlender && (!integration ||
    /\b(?:sculpt|author|model|make|create|build|export)\b[^.\n]{0,80}\b(?:in|with|using) Blender\b|\b(?:deliver|include|export|save)\b[^\n]{0,40}\.blend\b/iu.test(text));
  if (tools.length) checks.push({ name: "creative-tools", tools,
    test: "Name each tool and explain how you honored its requirement (" + tools.join(", ") + ")" +
      (blender ? " and verify the editable .blend file" : ""),
    ...(blender ? { files: /\.blend$/iu } : {}) });
  return { output, text, kinds: [...kinds], checks, constraints };
}

function checkList(checks: readonly Check[]): string {
  return checks.map(check => check.name + " — " + check.test).join("\n");
}

/** Include actual steps on first dispatch and retained answers. Helpers cannot call the owner's MCP or submit. */
export function creativeTaskGuidance(task: ManagedWorkTaskContext, extra: readonly string[] = [], helper = false): string[] {
  const plan = review(task, extra);
  if (!plan) return [];
  return [
    helper ? "CREATIVE HELPER | Apply only the steps relevant to your assigned part. Tool calls and submission stay with the owner." :
      "CREATIVE TASK | This checklist replaces earlier creative suggestions. Work within this assignment. Carry the relevant constraints to helpers. A requirement grants no extra access or approval.",
    ...(plan.constraints.length ? ["Current human tool requirements for these assets " + JSON.stringify(plan.constraints) +
      ". Follow current corrections. Ask before substituting a required tool."] : []),
    ...(plan.kinds.length ? [creativeInstructions(plan.kinds, plan.text)] : []),
    "Check the exact final version after edits. Never claim unseen or untested work. " +
      (helper ? "Return observations to the owner for the relevant checks." :
        "In notify_completion.checks use each name below with required:true, outcome passed only after testing, details describing what you observed, and files citing the tested files. " +
        (plan.output ? outputInstructions(plan.kinds) + " " : "Cite tested source or evidence in checks even for a commit. ") +
        "Repair failed checks on this Task. Report a blocker if a required check cannot run."),
    checkList(plan.checks),
  ];
}

/**
 * Test only current, digest-bound observations before Git or Output preparation.
 * These are owner observations. Signatures catch bad files but do not certify subjective quality.
 */
export function creativeReviewGap(task: ManagedWorkTaskContext, input: TaskWorkReportInput | undefined,
  report: TaskWorkReport | undefined, snapshot: readonly { readonly relativePath: string; readonly invalidMedia?: true; readonly sizeBytes?: number }[] = [],
  extra: readonly string[] = []): string | undefined {
  const files = input?.files ?? [];
  const plan = review(task, extra, files);
  if (!plan) return;
  const bad = new Set(snapshot.filter(f => f.invalidMedia || f.sizeBytes === 0).map(f => f.relativePath));
  const bound = new Set(report?.files.map(f => f.path));
  const isOutput = (file: string) => file.startsWith("output/") || (plan.kinds.includes("art") && generatedPicture.test(file));
  const missing = plan.checks.filter(check => {
    const rows = report?.checks.filter(item => item.name === check.name) ?? [];
    if (!rows.length || rows.some(row => !row.required || row.outcome !== "passed" || !row.files.length ||
        row.files.some(path => !bound.has(path) || bad.has(path)) ||
        /^(?:ok|pass(?:ed)?|done|yes|n\/a|success|verified|looks good|all good|checked)[.! ]*$/iu.test(row.details.trim()))) return true;
    if (check.tools) {
      const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/gu, "");
      const details = normalize(rows.map(row => row.details).join(" "));
      if (!check.tools.every(tool => details.includes(normalize(tool)))) return true;
    }
    const evidence = new Set(rows.flatMap(row => row.files));
    if (!plan.output) return false;
    if (report?.reportOnly || !files.length) return true;
    const accepted = check.files;
    if (!accepted) return !files.some(file => isOutput(file) && evidence.has(file) &&
      (plan.kinds.length === 0 || plan.kinds.some(kind => media[kind].files.test(file))));
    const outputs = files.filter(file => accepted.test(file) &&
      (file.startsWith("output/") || (check.name === "creative-art" && generatedPicture.test(file))));
    // Artwork or audio can be embedded in a final deck, movie or interactive document.
    if (!outputs.length && plan.kinds.length > 1 && (check.name === "creative-art" || check.name === "creative-audio")) {
      return !files.some(file => file.startsWith("output/") && evidence.has(file) && /\.(?:html?|pptx|odp|mp4|mov|webm|pdf)$/iu.test(file));
    }
    return !outputs.length || outputs.some(file => !evidence.has(file));
  });
  if (!missing.length && !files.some(file => bad.has(file))) return;
  return [
    "Creative verification is incomplete. Keep this Task open and repair the result. Do not repeat a successful export unless it needs changing.",
    ...(bad.size ? ["A cited file is empty or its content does not match its format. Check the files and repair invalid exports."] : []),
    ...(!missing.length ? [] : ["Run or correct these checks on the current result:", checkList(missing)]),
    "Resubmit notify_completion with all applicable checks. Use the exact names, required:true, outcome passed only after testing, specific observed details and checks[].files citing the tested files." +
      (plan.output ? " " + outputInstructions(plan.kinds) + " A report alone cannot deliver them." : ""),
    "If you cannot verify the result, report the blocker and what remains unverified.",
  ].join("\n");
}
