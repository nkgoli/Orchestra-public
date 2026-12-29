/** UI-157: build portable verification skills from evidence types. No project text goes into device storage. */
import type { GitChangeReference, WorkHierarchyItem } from "@orchestra/schemas/wire";

const steps = {
  browser: ["Browser walkthrough", "Exercise the main interaction in a browser. Compare the result with the intended design and keep before and after screenshots at the relevant viewport sizes."],
  layout: ["Responsive layout", "Inspect each target viewport for missing assets, overflow, clipped content and overlap. Compare again after repairs."],
  reference: ["Reference matching", "Compare corresponding views against the supplied reference. Identify the reference version, differences and any intentional deviations."],
  motion: ["Motion", "Capture distinct frames at the same size. Verify that the subject moves as expected and that controls work after pausing and resuming."],
  model: ["3D inspection", "Inspect the model from multiple angles. Check scale, silhouette, materials and contact, then open the exported result in its target viewer."],
  audio: ["Audio review", "Listen to the delivered audio, check levels and duration, and inspect any loop seams."],
  video: ["Video playback", "Play the finished export and check the start, middle and end for framing, timing, captions and audio synchronization."],
  files: ["File validation", "Identify every file used by each deterministic check. Record the inputs and repeat the check if any input changes."],
  deterministic: ["Reproducible checks", "Run the applicable deterministic checks against the finished result and cite the exact inputs and outcomes."],
  independent_agent: ["Independent review", "Arrange an independent review of the finished result if authorized. Resolve findings and verify the corrected revision."],
  human: ["Human review", "Present the exact result for human review. Record the decision before treating it as approved."],
  integration: ["Integration checks", "Run the configured project checks on the combined changes. Record the tested revision, each outcome and any skipped checks."],
} as const;
type Step = keyof typeof steps;
const storageKey = "orchestra.verification-skills.v1";
const order = Object.keys(steps) as Step[];

/** Only built-in instructions may enter another project's draft, never check names or free-form reports. */
function recipe(selected: ReadonlySet<Step>) {
  const ids = order.filter(id => selected.has(id));
  return {
    id: "v1/" + ids.join("+"),
    name: ids.slice(0, 2).map(id => steps[id][0]).join(" + ") + (ids.length > 2 ? " + " + (ids.length - 2) + " more" : "") + " · v1",
    instructions: [...ids.map(id => steps[id][1]), "Keep the result private. Report failures and missing evidence explicitly."].join("\n"),
  };
}

export type VerificationSkill = ReturnType<typeof recipe>;

/** Match the latest submission by exact revision and attempt. Never learn from unresolved or reversed work. */
export function verificationEvidence(task: WorkHierarchyItem, changes: readonly GitChangeReference[]) {
  const submission = task.submissions.at(-1);
  const report = submission?.workReport;
  const cited = new Set(submission?.evidenceRefs);
  const recorded = task.checks.filter(check => check.evidenceIds.some(id => cited.has(id) &&
    task.evidence.some(e => e.id === id && e.checkKey === check.key && e.checkVersion === check.version &&
      !e.quarantined && e.outcome === "passed")));
  const bound = changes.filter(c => c.workItemId === task.id &&
    (c.requestId === undefined || task.request === undefined || c.requestId === task.request.requestId) &&
    submission?.artifactRefs.includes("artifact:git-candidate:" + c.candidateId) &&
    (!report || (report.taskId === task.id && report.attemptId === c.attemptId &&
      (!report.repositoryChanges?.commitSha || report.repositoryChanges.commitSha === c.commitSha))));
  const needsGit = !!report?.repositoryChanges?.commitSha || submission?.artifactRefs.some(ref => ref.startsWith("artifact:git-candidate:"));
  const reliable = !!submission && task.state === "CLOSED" && !task.reconciliationRequired &&
    ["COMPLETED", "FIXED", "VERIFIED"].includes(task.latestResolution?.code ?? "") &&
    (!report || (report.taskId === task.id && report.checks.every(check => check.outcome === "passed"))) &&
    task.checks.every(c => c.state !== "FAILED" && (!c.required || c.state === "PASSED")) &&
    !task.evidence.some(e => cited.has(e.id) && (e.quarantined || e.outcome !== "passed")) &&
    (!needsGit || bound.length === 1) &&
    bound.every(c => !c.revertedBy && !c.laterMerges && c.status === "integrated" && (!c.checks ||
      (c.checks.status === "passed" && c.checks.results.every(check => check.status === "passed"))));
  const verified = new Set<Step>();
  for (const check of recorded) if (check.state === "PASSED") verified.add(check.verifierKind);
  if (bound.some(c => c.checks?.status === "passed" && c.checks.results.length > 0)) verified.add("integration");
  // Owner-reported checks can enrich a recipe, but cannot establish a verified outcome alone.
  const canSave = reliable && verified.size > 0;
  for (const check of report?.checks ?? []) {
    if (!check.files.length || !check.files.every(path => report?.files.some(file => file.path === path))) continue;
    if (check.kind === "browser") verified.add("browser");
    if (check.kind === "fileInputs") verified.add("files");
    if (check.kind === "browser" && check.name === "visual-layout") verified.add("layout");
    if (check.kind === "browser" && check.name === "visual-motion") verified.add("motion");
    if (["visual-reference", "creative-reference"].includes(check.name)) verified.add("reference");
    if (check.name === "creative-3d") verified.add("model");
    if (check.name === "creative-audio") verified.add("audio");
    if (check.name === "creative-video") verified.add("video");
  }
  return { recorded, bound, skill: canSave ? recipe(verified) : undefined };
}

/** Validate a canonical, versioned ID, rejecting unknown versions or additional instructions. */
function decode(id: unknown) {
  if (typeof id !== "string" || id.length > 128 || !id.startsWith("v1/")) return undefined;
  const selected = new Set(id.slice(3).split("+"));
  const known = order.filter(step => selected.has(step));
  const skill = recipe(new Set(known));
  return known.length && skill.id === id ? skill : undefined;
}

/** Bad or unavailable browser storage cannot block project use. */
export function deviceSkills(): VerificationSkill[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw)].flatMap(id => {
      const skill = decode(id);
      return skill ? [skill] : [];
    });
  } catch { return []; }
}

/** An explicit person action saves or forgets a recipe on this device. */
export function setDeviceSkill(id: string, enabled: boolean): boolean {
  if (!decode(id)) return false;
  try {
    const saved = new Set(deviceSkills().map(skill => skill.id));
    if (enabled) saved.add(id); else saved.delete(id);
    if (saved.size) window.localStorage.setItem(storageKey, JSON.stringify([...saved]));
    else window.localStorage.removeItem(storageKey);
    return true;
  } catch { return false; }
}
