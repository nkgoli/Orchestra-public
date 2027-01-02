/** Bind creative guidance and completion evidence to the same Task. No tool, account or publication grants. */
import { applicableCreativeRequirements, creativeInstructions, creativeKinds, creativeRequirements, isGeneratedPicturePath, type CreativeKind,
  type CreativeRequirement, type CreativeSubject, type TaskWorkReport, type TaskWorkReportInput } from "../domain/index.js";
import { BROWSER_FEATURES, type BrowserScenario, type BrowserTrialObservation, type ManagedWorkTaskContext } from "../ports/index.js";
import { creationComponent } from "./task-tool-guide.js";
import { verifyVisualRegions, type CompareBrowserFrames, missingVisualChecks, visualChecks, VISUAL_GUIDANCE, type VisualEvidence } from "./visual-verification.js";

type Check = { readonly name: string; readonly test: string; readonly files?: RegExp; readonly tools?: readonly string[] };
const media: Record<CreativeKind, { test: string; files: RegExp }> = {
  "3d": { test: "Inspect the final model from multiple views for silhouette, proportions, scale, contact, materials and clipping. For realism check anatomy, texture scale, light and shadows both close up and at gameplay distance",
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
function outputInstructions(kinds: readonly CreativeKind[]): string {
  return "List final output/ paths in top-level files too. Never commit output/. Omit repositoryChanges for Output alone." +
    (kinds.includes("3d") ? " In creative-3d verify and cite every submitted model, image and HTML viewer, including nested index.html. " +
      "For a managed 3D handoff both Tasks must cite the original output/three-d/ paths in top-level files and the creative-3d check’s files. " +
      "Include scene.blend, model.glb, scene.json, every recipe asset and all relevant review and export files. " +
      "Keep those paths and bytes unchanged for verified dependencies. Cite runtime copies too. " +
      "Use fresh inspected exports only for new, edited or unverified models within your assignment." : "") +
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

/** A design handoff can describe future production checks in detail. Use
 * the assignment itself, never the owner's report text, to scope that work.
 * Actual media delivery or an explicit implementation outcome wins. */
function planningHandoff(task: ManagedWorkTaskContext, files: readonly string[]): boolean {
  const contract = task.executionContract ?? task.managerTask;
  const nativeDesign = (task.scope?.workKind ?? task.managerTask?.kind) === "design";
  if (!contract || (!nativeDesign && contract.artifactPolicy !== "projectOutput")) return false;
  const duties = assignmentText(task);
  if (!nativeDesign && !/\b(?:implementation plan|design (?:and plan|handoff|specification)|planning only|plans? (?:the |for )?(?:implementation|production))\b/iu.test(duties)) return false;
  if (!/\b(?:designs?|mockups?|storyboard|concept|wireframes?|planning)\b/iu.test(duties)) return false;
  // A compound assignment can include planning and actual production.
  if (/(?:^|[.!?;,:]\s*|\band\s+|\bthen\s+)(?:also\s+)?(?:implement|integrate|program|ship|model(?! preview)|sculpt|animate|render|export(?! of| recipe)|build|playtest)\b(?![^.\n]{0,24}\b(?:plan|design|mockups?|specification)\b)/imu.test(duties) ||
      /\b(?:create|produce|deliver|verify|make)\s+(?:a |the )?(?:working|playable|running|finished|final|interactive|editable)\b/iu.test(duties)) return false;
  return files.every(file => /\.(?:md|txt|json|ya?ml|csv|css|png|webp|jpe?g|svg)$/iu.test(file));
}

function specificChecks(text: string) {
  return {
    integration: /\b(?:integrat(?:e|ion|ing)|gameplay|playable|in[ -]game|viewer|load (?:the |an? )?(?:existing |approved )?(?:model|blender|glb))\b/iu.test(text),
    reference: /\b(?:reference (?:image|photo|art)|(?:from|match|use|compare|inspect) (?:this |the |an? |my )?(?:(?:assigned|attached|supplied|uploaded) )?(?:photo|image|reference)|image[ -]to[ -]3d)\b/iu.test(text),
    motion: /\b(?:animat(?:e|ions?|ed|ing)|rig(?:ged|ging)?|motion|physics|simulation|rigid bod(?:y|ies))\b/iu.test(text),
  };
}

/** Recompute at activation, takeover and reply. Never include the project conversation in the Task. */
export function taskCreativeContext(task: ManagedWorkTaskContext, requirements: readonly CreativeRequirement[], followup?: string, subjects: readonly CreativeSubject[] = []) {
  if (!isProductionTask(task)) return {};
  const text = assignmentText(task, followup ? [followup] : []);
  const constraints = applicableCreativeRequirements(requirements, text, subjects);
  const kinds = creativeKinds([text, ...constraints.filter(r => r.mode === "require").map(r => r.tool)].join("\n"));
  return {
    ...(constraints.length ? { creativeRequirements: constraints } : {}),
    // An empty selection is intentional. Project-level context can describe
    // unrelated media, including exclusions already resolved for this owner.
    creativeKinds: kinds,
    ...(followup && kinds.length ? { creativeFollowup: { ...specificChecks(followup), tools: creativeRequirements([followup]) } } : {}),
  };
}

// A game can animate an exact dependency at runtime. Distinguish that from making
// another model. This scopes the assignment only. The bridge must prove every export.
function reusesDependencyModels(task: ManagedWorkTaskContext, text: string, files: readonly string[]): boolean {
  if (!task.dependencyWorkItemIds?.length ||
      !files.some(path => /^output\/three-d\/[a-f0-9-]{36}\/model\.glb$/u.test(path))) return false;
  if (/\b(?:sculpt|author|remodel|rig|refine|re-?export)\b/iu.test(text) ||
      /\b(?:make|build|create|model|export)\s+(?:an? )?(?:new|another|second|additional|replacement|different)\b/iu.test(text) ||
      /\b(?:make|create|build)\s+an?\s+(?!(?:[\w-]+\s+){0,5}(?:game|viewer|website|app|demo|experience|integration|interface)\b)/iu.test(text) ||
      /\b(?:model|export|edit|modify|reshape)\s+(?:an?|the|each|both|these|those)\b/iu.test(text)) return false;
  return /\b(?:use|reuse|integrate|load|keep|retain|preserve)s?\b[^.!?\n]{0,36}\b(?:exact|unchanged|unmodified|byte-identical)\b[^.!?\n]{0,48}\b(?:blender|glbs?|models?|mesh(?:es)?|exports?)\b/iu.test(text);
}

function review(task: ManagedWorkTaskContext, extra: readonly string[] = [], files: readonly string[] = []) {
  if (!isProductionTask(task)) return;
  const output = (task.executionContract ?? task.managerTask)?.artifactPolicy === "projectOutput";
  const text = assignmentText(task, extra);
  const handoff = planningHandoff(task, files);
  const constraints = task.creativeRequirements ?? [];
  // Resolved project objectives can describe the finished product even on an asset-only assignment.
  const visuals = handoff ? [] : visualChecks(task, assignmentText(task));
  if (handoff) {
    const artwork = files.some(path => media.art.files.test(path) && (path.startsWith("output/") || isGeneratedPicturePath(path)));
    const checks: Check[] = artwork ? [{ name: "creative-art", ...media.art }] : [];
    return { output, text, kinds: artwork ? ["art" as const] : [], checks, constraints, handoff, visuals, scene: undefined };
  }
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
  if (output && !visuals.length && kinds.size === 0 && files.some(file => media.art.files.test(file)) &&
      files.every(file => media.art.files.test(file) || /\.(?:md|json|txt)$/iu.test(file))) kinds.add("art");
  if (!kinds.size && !constraints.length && !visuals.length) return;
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
  // Named exceptions were resolved per subject. A prohibition for one pin
  // doesn't cancel the proof required for another pin in the same batch.
  const modeFor = (tool: string) => {
    const rules = (constraints.some(rule => rule.tool === tool) ? constraints : assigned).filter(rule => rule.tool === tool);
    return rules.find(rule => rule.mode === "require")?.mode ?? rules[0]?.mode;
  };
  const needsBlender = modeFor("Blender") === "require";
  // Making an asset and integrating it can be one assignment. A viewer or
  // gameplay requirement must not cancel proof of the authoring step.
  const producesModel = files.some(path => /\.(?:blend|glb|gltf|fbx|usdz|obj)$/iu.test(path)) &&
    /\b(?:make|build|create|author|sculpt|model|rig|animate|export|refine)\b/iu.test(text) &&
    !/\b(?:existing|approved|supplied|provided|assigned) (?:\w+ ){0,3}(?:asset|model|mesh|glb|export)s?\b/iu.test(text) &&
    !(integration && reusesDependencyModels(task, text, files));
  const authoringAssigned = !integration || producesModel ||
    /\b(?:sculpt|author|model|make|create|build|export)\b[^.\n]{0,80}\b(?:in|with|using) Blender\b|\b(?:deliver|include|export|save)\b[^\n]{0,40}\.blend\b/iu.test(text) ||
    /\b(?:sculpt|author|create|model|export|refine|remodel|rig|texture|animate)\b(?![^.\n]{0,32}\b(?:existing|approved|supplied)\b)[^.\n]{0,48}\b(?:asset|models?|meshes|mesh|scene|geometry|glb|character|prop|blender)\b/iu.test(text) ||
    /\buse (?:the )?(?:bundled )?(?:3D Creation MCP|Blender) to (?:create|model|sculpt|build|make|refine|export)\b/iu.test(text);
  // Managed files always require a service receipt. An integration-only assignment
  // may retain the producer's receipt for unchanged, pinned dependency files.
  const authorsScene = authoringAssigned || files.some(path => path.startsWith("output/three-d/"));
  const blender = output && needsBlender && authorsScene;
  if (tools.length) checks.push({ name: "creative-tools", tools,
    test: "Name each tool and explain how you honored its requirement (" + tools.join(", ") + ")" +
      (blender ? " and verify the editable .blend file" : ""),
    ...(blender ? { files: /\.blend$/iu } : {}) });
  const scene = output && model && authorsScene ? {
    required: modeFor("3D Creation MCP") === "require", blender, ...(!authoringAssigned && { integrationOnly: true }),
    providerConflict: task.taskTools?.some(tool => tool.component === "3d-creation" && tool.provider !== "builtin") ?? false, avoidMcp: modeFor("3D Creation MCP") === "avoid", avoidBlender: modeFor("Blender") === "avoid",
  } : undefined;
  return { output, text, kinds: [...kinds], checks, constraints, scene, handoff, visuals };
}

/** Compare captures for assigned browser work only, after all report metadata has passed its checks. */
export async function visualPixelGap(task: ManagedWorkTaskContext, report: TaskWorkReport, files: readonly string[],
  workspaceRoot: string, compare?: CompareBrowserFrames) {
  const checks = review(task, [], files)?.visuals;
  return checks?.length ? verifyVisualRegions(checks, report, workspaceRoot, compare) : undefined;
}

// Match the assigned interaction, never the project name, screenshots or owner observations.
// A partial or ambiguous assignment keeps the generic browser check.
const scenarioRequirements: Record<BrowserScenario, readonly RegExp[]> = {
  quiz: [/\b(?:maths?|arithmetic)\b/iu, /\bquiz\b/iu,
    /\b(?:three|3)[ -](?:\w+[ -]){0,3}(?:questions|problems)\b/iu, /\bfeedback\b/iu, /\bscore\b/iu,
    /\b(?:retry|retake|try again|restart|start over)\b/iu],
  dog: [/\b(?:puppy|dog)\b/iu, /\b(?:follows?|moves?|walks?|runs?|movement)\b/iu,
    /\b(?:taps?|clicks?|pointer)\b/iu, /\b(?:collect(?:s|ion|ing)?|gather(?:s|ing)?|pick(?:s)? up)\b/iu,
    /\b(?:three|3)[ -]treats?\b/iu, /\b(?:play again|replay|restart|start over)\b/iu],
  aquarium: [/\b(?:aquarium|tank)\b/iu, /\bfish\b/iu, /\bswim(?:s|ming)?\b/iu, /\bturtle\b/iu,
    /\blight(?:s|ing)?\b/iu, /\b(?:toggles?|on\s*(?:\/|and|then)\s*off)\b/iu],
  koi: [/\bkoi\b/iu, /\bminnows?\b/iu, /\b(?:pond|water)\b/iu,
    /\b(?:tap(?:s|ping)?|click(?:s|ing)?)\b/iu, /\bfeed(?:s|ing)?\b/iu],
};

function browserScenario(assignment: string): BrowserScenario | undefined {
  const text = assignment.replace(/\s+/gu, " ");
  if (/\b(?:no|skip|omit|without|instead of|do not)\s+(?:\w+\s+){0,2}(?:turtle|fish|puppy|treats|feedback|score|retry|replay|feed(?:s|ing)?|taps?|koi|minnows?|light)\b/iu.test(text)) return;
  const matches = (Object.keys(scenarioRequirements) as BrowserScenario[]).filter(
    scenario => scenarioRequirements[scenario].every(requirement => requirement.test(text)));
  return matches.length === 1 ? matches[0] : undefined;
}

const featureRepair: Record<(typeof BROWSER_FEATURES)[BrowserScenario][number], string> = {
  "quiz-feedback": "Show whether each of the three answers is correct before advancing.",
  "quiz-score": "Recalculate the final score from the answers. Test both correct and incorrect answers.",
  "quiz-retry": "Reset answers, feedback and score when retrying. Start on question one.",
  "dog-movement": "Move the puppy toward the tapped target. Check the puppy’s position independently of background motion.",
  "dog-collect": "Count each treat once and finish the game when the puppy collects the third treat.",
  "dog-replay": "Make Play again restore all three treats and reset the collection count.",
  "aquarium-swim": "Check that the fish swims across the tank independently of the water animation.",
  "aquarium-turtle": "Make the turtle visible in the tank and check its framing.",
  "aquarium-light": "Make the light switch change the tank lighting both off and back on.",
  "koi-school": "Check that the koi and the school of minnows are both visible.",
  "koi-feed": "Show food at the point where the water was tapped.",
  "koi-approach": "Make the fish move toward the food. Compare their distance to it before and after feeding.",
};

/** Give owners the actual replay viewports up front, so the same interaction evidence can
 * cover those views without another Task. External providers keep their own check protocol. */
function replayWidths(task: ManagedWorkTaskContext, plan: NonNullable<ReturnType<typeof review>>): number[] {
  const layout = plan.visuals.find(check => check.name === "visual-layout" && check.buildsProduct);
  if (!layout || !plan.visuals.some(check => check.name === "visual-interaction") ||
      task.taskTools?.some(tool => tool.component === "browser-automation" && tool.provider !== "builtin")) return [];
  return layout.comparison === "widths" ? [1040, 390] : [/\b(?:phone|mobile)[ -]only\b/iu.test(assignmentText(task)) ? 390 : 1040];
}

/** Only the service may attest to a replay. Use the owner's check as a separate fallback on unsupported targets. */
export type PlaySubmittedBrowser = (root: string, entry: string, widths: readonly number[],
  files: TaskWorkReport["files"], intent?: { scenario: BrowserScenario; taskId: string }) =>
  Promise<readonly BrowserTrialObservation[] | undefined>;

/** Replay the submitted page after screenshot verification and bind observed responses to this exact Task attempt. */
export async function checkSubmittedBrowser(task: ManagedWorkTaskContext, report: TaskWorkReport, files: readonly string[],
  root: string, digest: (value: string) => string, play?: PlaySubmittedBrowser):
  Promise<{ gap?: string; report?: TaskWorkReport; replaced?: string }> {
  if (!play || report.reportOnly) return {};
  const plan = review(task, [], files);
  if (!plan) return {};
  const widths = replayWidths(task, plan);
  if (!widths.length) return {};
  const check = report.checks.find(row => row.name === "visual-interaction" && row.kind === "browser" && row.outcome === "passed");
  const pages = files.filter(path => /\.html?$/iu.test(path) && check?.files.includes(path));
  const entry = pages.length === 1 ? pages[0] : pages.find(path => /^(?:output\/)?index\.html?$/iu.test(path));
  if (!entry || !check || !report.checks.some(row => row.name === "visual-layout" && row.files.includes(entry))) return {};
  const submitted = new Set(files);
  const bundle = report.files.filter(file => submitted.has(file.path));
  const scenario = browserScenario(plan.text);
  const intent = scenario && { scenario, taskId: report.taskId };
  const rows = await play(root, entry, widths, bundle, intent).catch(() => undefined);
  if (!rows || rows.length !== widths.length || rows.some((row, i) => row.width !== widths[i])) return {};
  // Do not combine a static page with a server-backed page or two server revisions.
  const server = rows[0]?.serverDigest;
  if ((server !== undefined && !/^(?:sha256:)?[a-f0-9]{64}$/u.test(server)) ||
      rows.some(row => row.serverDigest !== server)) return {};
  const defects: string[] = [];
  const repairs: string[] = [];
  let witnessed = rows.every(row => row.status === "state" || row.status === "pixels");
  const reviewHints: string[] = [];
  for (const row of rows) {
    // A site needing its own server, remote resources or additional workspace files cannot be graded offline.
    if (row.status === "external" || row.status === "missing") continue;
    if (scenario && row.status !== "untested") {
      // A moving background or changing button does not establish the requested outcome.
      const expected = BROWSER_FEATURES[scenario];
      if (row.features?.length !== expected.length) witnessed = false;
      for (const id of expected) {
        const matches = row.features?.filter(feature => feature.id === id);
        const status = matches?.length === 1 ? matches[0]?.status : undefined;
        if (status !== "passed") witnessed = false;
        if (status === "failed") repairs.push(row.width + "px — " + featureRepair[id]);
      }
    }
    if (row.status === "error" || row.status === "covered") defects.push(row.width + "px " +
      (row.status === "covered" ? "controls could not be reached" : "uncaught browser error"));
    for (const problem of row.issues) {
      const label = row.width + "px " + problem;
      if (["placeholder-copy", "broken-image", "blank-screen", "horizontal-overflow"].includes(problem)) defects.push(label);
      else reviewHints.push(label);
    }
  }
  const notes = report.checks.find(row => row.name === "visual-layout")?.details ?? "";
  if (defects.length || repairs.length || (reviewHints.length && !/\bart direction\s*[-:]\s*\S.{18}/iu.test(notes))) {
    return { gap: ["Private browser replay of the submitted page.", ...repairs,
      ...(defects.length ? ["Fix " + defects.join(", ") + ". Check that all runtime files are included."] : []),
      ...(reviewHints.length ? ["Reinspect " + reviewHints.join(", ") + " against the brief. Improve the result or explain the intentional styling under 'Art direction' in visual-layout details."] : []),
      "Retest the affected views on this Task. Preserve unaffected evidence."].join(" ") };
  }
  const receipt = witnessed ? "playtest:v1:" + digest(JSON.stringify([task.scope.projectId, report.taskId, report.attemptId,
    check.referenceId, entry, bundle.map(file => [file.path, file.digest]), rows])) : check.referenceId;
  const note = "\nPrivate browser replay" + (witnessed
    ? scenario ? " verified all requested interactions" : " observed a response"
    : " inconclusive") +
    " (" + rows.map(row => row.width + "px " + row.status).join(", ") + ").";
  return { replaced: check.referenceId, report: { ...report, checks: report.checks.map(row => row !== check ? row :
    { ...row, referenceId: receipt, details: row.details.length + note.length <= 2048 ? row.details + note : row.details }) } };
}

/** Identify authoring Tasks that can carry scene receipts. Integration alone needs no new export. */
export function sceneEvidencePolicy(task: ManagedWorkTaskContext, extra: readonly string[] = [], files: readonly string[] = []) {
  return review(task, extra, files)?.scene;
}

function checkList(checks: readonly Check[]): string {
  return checks.map(check => check.name + " — " + check.test).join("\n");
}

/** Include actual steps on first dispatch and retained answers. Helpers cannot call the owner's MCP or submit. */
export function creativeTaskGuidance(task: ManagedWorkTaskContext, extra: readonly string[] = [], helper = false): string[] {
  const plan = review(task, extra);
  if (!plan) return [];
  if (plan.handoff) return [
    "DESIGN HANDOFF | Verify the saved design, plan and tool findings. Carry required tools and future checks into the build. Do not claim a model or gameplay check before implementation.",
    ...(plan.constraints.length ? ["Preserve current human requirements " + JSON.stringify(plan.constraints)] : []),
    helper ? "Return planning evidence to the owner." :
      "For a native design, record the exact revision, screens and observations in each check’s details (Designs/<name> revision <number>, screen IDs, findings). " +
      "If you deliver a handoff file, cite it in checks[].files for every required planning check. Verify and cite each delivered mockup image in creative-art. Never commit output/.",
  ];
  const widths = replayWidths(task, plan);
  const builtinKinds = plan.kinds.filter(kind => !task.taskTools?.some(entry =>
    entry.component === creationComponent(kind) && entry.provider !== "builtin"));
  return [
    helper ? "CREATIVE HELPER | Apply only the steps relevant to your assigned part. Tool calls and submission stay with the owner." :
      "CREATIVE TASK | This checklist replaces earlier creative suggestions. Work within this assignment. Carry the relevant constraints to helpers. A requirement grants no extra access or approval.",
    ...(plan.constraints.length ? ["Current human tool requirements for these assets " + JSON.stringify(plan.constraints) +
      ". Follow current corrections. Ask before substituting a required tool."] : []),
    ...(builtinKinds.length ? [creativeInstructions(builtinKinds, plan.text)] : []),
    // Only the owner can drive the scene tools. An independent UI or logic change
    // can proceed while a render is in flight, never a second job on that scene.
    ...(!helper && plan.visuals.some(check => check.buildsProduct) && plan.scene &&
      !plan.scene.integrationOnly && !plan.scene.avoidMcp && !plan.scene.providerConflict && builtinKinds.includes("3d")
      ? ["For a combined interactive build agree the model paths, scale and axes first. Overlap independent controls or tests with model work using a native helper on separate files when available. " +
        "Keep MCP calls with the owner. During rendering work on independent code, then use scene_status with waitSeconds:10. Export only needed formats. Load the inspected models in the final build and verify it together."] : []),
    "Check the exact final version after edits. Never claim unseen or untested work. " +
      (helper ? "Return observations to the owner for the relevant checks." :
        "In notify_completion.checks use each name below with required:true, outcome passed only after testing, details describing what you observed, and files citing the tested files. " +
        (plan.output ? outputInstructions(plan.kinds) + " " : "Cite tested source or evidence in checks even for a commit. ") +
        "Repair failed checks on this Task. Report a blocker if a required check cannot run."),
    ...(plan.visuals.length && !helper ? [VISUAL_GUIDANCE] : []),
    ...(!helper && widths.length ? [
      "Private replay uses " + widths.join(" and ") + " CSS px. Prefer those widths for the assigned interaction checks when compatible with the brief. Record viewport, input and observed change on the final build. Preserve all requested devices and sizes.",
    ] : []),
    ...(!helper && plan.visuals.some(check => check.buildsProduct) && !plan.output && task.executionContract?.git
      ? ["For a static Git delivery commit the actual entry page and runtime files in the repository. Test and cite those tracked paths. An ignored output/ preview alone cannot deliver a Git change."] : []),
    checkList([...plan.checks, ...plan.visuals]),
  ];
}

/**
 * Test only current, digest-bound observations before Git or Output preparation.
 * These are owner observations. Signatures catch bad files but do not certify subjective quality.
 */
export function creativeReviewGap(task: ManagedWorkTaskContext, input: TaskWorkReportInput | undefined,
  report: TaskWorkReport | undefined, snapshot: readonly VisualEvidence[] = [],
  extra: readonly string[] = []): string | undefined {
  const files = input?.files ?? [];
  const plan = review(task, extra, files);
  if (!plan) return;
  const bad = new Set(snapshot.filter(f => f.invalidMedia || f.sizeBytes === 0).map(f => f.relativePath));
  const bound = new Set(report?.files.map(f => f.path));
  const isOutput = (file: string) => file.startsWith("output/") || (plan.kinds.includes("art") && isGeneratedPicturePath(file));
  // A native mockup can be reviewed without exporting it, but a required
  // observation still needs a durable link to the submitted handoff.
  if (plan.handoff && files.length) {
    const backed = report?.checks.filter(check => check.outcome === "passed" && check.files.length > 0 &&
      check.files.every(path => bound.has(path) && !bad.has(path))) ?? [];
    const unverified = report?.checks.filter(check => check.required && !backed.includes(check)) ?? [];
    if (!backed.length || unverified.length) {
      const names = unverified.slice(0, 5).map(check => check.name);
      return "Design handoff evidence is incomplete. " + (names.length ? "Check " + JSON.stringify(names) + ". " : "") +
        "Verify the handoff and cite its exact file in checks[].files for each required observation. " +
        "For a native design, record the reviewed revision, screens and findings in the handoff. " +
        "Do not claim a pass for an unverified check. Keep this Task open and repair the evidence.";
    }
  }
  // Only echo the submitting owner's own paths, in the private correction.
  // Two viewers can have the same basename but represent different work.
  const corrections: string[] = [];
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
      (file.startsWith("output/") || (check.name === "creative-art" && isGeneratedPicturePath(file))));
    // Artwork or audio can be embedded in a final deck, movie or interactive document.
    if (!outputs.length && plan.kinds.length > 1 && (check.name === "creative-art" || check.name === "creative-audio")) {
      return !files.some(file => file.startsWith("output/") && evidence.has(file) && /\.(?:html?|pptx|odp|mp4|mov|webm|pdf)$/iu.test(file));
    }
    const uncited = outputs.filter(file => !evidence.has(file));
    if (uncited.length) {
      const paths = JSON.stringify(uncited.slice(0, 5));
      corrections.push(check.name + " is missing " + uncited.length + " submitted file(s) in checks[].files. " +
        "Verify and cite " + paths + (uncited.length > 5 ? " and the other submitted files of this type." : "."));
    }
    return !outputs.length || uncited.length > 0;
  });
  const delivery = plan.output ? files.filter(isOutput) : [...files, ...(input?.repositoryChanges?.paths ?? [])];
  const visualGaps = missingVisualChecks(plan.visuals, report, snapshot, delivery);
  if (plan.visuals.some(check => check.buildsProduct) && plan.output &&
      (report?.reportOnly || !files.some(path => isOutput(path) && !media.art.files.test(path)))) {
    corrections.push("Cite the delivered build under output/ in top-level files. Screenshots alone cannot deliver a build.");
  }
  missing.push(...visualGaps);
  if (!corrections.length && !missing.length && !files.some(file => bad.has(file))) return;
  return [
    "Creative verification is incomplete. Keep this Task open and repair the result. Do not repeat a successful export unless it needs changing.",
    ...(bad.size ? ["A cited file is empty or its content does not match its format. Check the files and repair invalid exports."] : []),
    ...(!missing.length ? [] : ["Run or correct these checks on the current result:", checkList(missing)]),
    ...(visualGaps.length ? [VISUAL_GUIDANCE] : []),
    ...corrections,
    "Resubmit notify_completion with all applicable checks. Use the exact names, required:true, outcome passed only after testing, specific observed details and checks[].files citing the tested files." +
      (plan.output ? " " + outputInstructions(plan.kinds) + " A report alone cannot deliver them." : ""),
    "If you cannot verify the result, report the blocker and what remains unverified.",
  ].join("\n");
}
