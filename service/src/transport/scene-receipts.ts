/** Bind built-in Blender job results to one live Task attempt. Raw scenes, images and prompts never enter the ledger. */
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { TaskWorkReport } from "../domain/index.js";
import type { DependencyOutput, McpRequestContext } from "../ports/index.js";

type Receipt = { job: string; files: Map<string, string> };
type Scene = { revision: number; review?: { digest: string; files: Map<string, string>; flags: string[] }; exports: Map<string, Receipt> };
type Attempt = Map<string, Scene>;
type ProofPolicy = { required: boolean; blender: boolean; avoidBlender: boolean; avoidMcp?: boolean; providerConflict?: boolean; integrationOnly?: boolean };
// The renderer keeps 32 drafts and 64 jobs per session. Bound retained attempts across sessions too.
// Expired receipts can be restored from scene_status. Accepted submissions replay their stored proof.
const servers = new WeakMap<FastifyInstance, Map<string, Attempt>>();
const id = (value: unknown): value is string => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(value);
const hash = (items: unknown) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
const folder = /^output\/three-d\/[a-f0-9-]{36}\/(?:godot\/)?[a-z0-9.-]+$/u;
const model = /\.(?:blend|glb|gltf|obj|fbx|usdz?)$/iu;

function retain<T>(store: Map<string, T>, key: string, value: T, limit: number): T {
  store.delete(key);
  store.set(key, value);
  if (store.size > limit) store.delete(store.keys().next().value!);
  return value;
}

/** Observe only a successful built-in call over an authorized local Output grant. Ignore malformed replies. */
export function recordSceneResult(server: FastifyInstance, context: McpRequestContext,
  params: Record<string, unknown>, result: Record<string, unknown>): void {
  const { projectId, workItemId, attemptId, runtimeSessionId, workspaceRoot } = context;
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  if (!projectId || !workItemId || !attemptId || !runtimeSessionId || !workspaceRoot || result.isError ||
      first?.type !== "text" || typeof first.text !== "string") return;
  let item;
  try { item = JSON.parse(first.text); } catch { return; }
  if (!id(item?.sceneId) || !Number.isSafeInteger(item.revision) || item.revision < 1) return;
  const ledger = servers.get(server) ?? new Map<string, Attempt>();
  servers.set(server, ledger);
  const key = hash([projectId, workItemId, attemptId]);
  const scenes = retain(ledger, key, ledger.get(key) ?? new Map<string, Scene>(), 128);
  const identity = hash([runtimeSessionId, item.sceneId]);
  const previous = scenes.get(identity);
  if ((!previous && params.name === "scene_get") || (previous && previous.revision > item.revision)) return;
  // scene_update and automatic refinement both supersede every older review and export.
  const current = retain<Scene>(scenes, identity, previous && previous.revision === item.revision ? previous :
    { revision: item.revision, exports: new Map() }, 32);
  if (params.name !== "scene_status" || item.state !== "completed" || !id(item.jobId) ||
      item.jobId !== (params.arguments as { jobId?: unknown } | undefined)?.jobId ||
      !Array.isArray(item.files) || !item.files.length || item.files.length > 16) return;
  const files = new Map<string, string>();
  for (const file of item.files) {
    if (typeof file?.path !== "string" || !folder.test(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 ||
        typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(file.sha256) || files.has(file.path)) return;
    files.set(file.path, "sha256:" + file.sha256);
  }
  if (item.mode === "export") {
    retain(current.exports, item.jobId, { job: item.jobId, files }, 64);
    return;
  }
  const metrics = item.reviewMetrics;
  if (item.mode !== "preview" || !Array.isArray(item.views) || ![4, 9].includes(item.views.length) ||
      !["front", "right", "top", "authored"].every(view => item.views.includes(view)) ||
      !Number.isSafeInteger(metrics?.triangles) || metrics.triangles < 1 || typeof metrics.clipped !== "boolean" ||
      typeof metrics.belowGround !== "boolean" || files.size !== 1 || !item.files[0].path.endsWith("/review.png")) return;
  // Use the renderer's measured scores, never arbitrary engine advice. A low score calls for inspection,
  // not a mandate to abandon a stylized, intentionally cropped or submerged subject.
  const flags: string[] = [];
  if (metrics.clipped) flags.push("framing");
  for (const [name, floor] of Object.entries({ composition: 70, lighting: 75, materials: 60, proportions: 80 })) {
    const score = metrics.quality?.[name];
    if (Number.isFinite(score) && score >= 0 && score < floor) flags.push(name);
  }
  current.review = { files, flags, digest: hash([item.jobId, item.views, metrics.triangles, metrics.clipped, metrics.belowGround, flags, ...files]) };
}

const repair = "Use the bundled 3D Creation MCP on this Task. Read scene_get and poll scene_status for the completed " +
  "multi-view scene_preview (inspection:true) and scene_export on the same current scene and revision. " +
  "Cite the exact unchanged export files in files and creative-3d. If the session expired, recover from the saved scene.json, " +
  "inspect and export again. Preserve the previous files. If recovery is unavailable, report the blocker.";

/** Trust only an exact, service-verified dependency. Preserve the producing submission
 * and revision in the new receipt. A renamed or edited file needs fresh evidence. */
function inheritedProofs(inherited: DependencyOutput | undefined, checked: TaskWorkReport["files"], cited: Set<string>) {
  const proofs = new Map<string, string>();
  if (!inherited) return proofs;
  const current = new Map(checked.map(file => [file.path, file.digest]));
  for (const source of "sources" in inherited ? inherited.sources : [inherited]) {
    for (const { path, digest, sceneReceipt } of source.files) {
      const full = "output/" + path;
      if (!sceneReceipt || !/^scene-mcp:v1:[0-9a-f]{64}$/u.test(sceneReceipt) ||
          !folder.test(full) || !cited.has(full) || current.get(full) !== digest) continue;
      proofs.set(full, hash([source.workItemId, source.submissionId, source.revision, sceneReceipt, full, digest]));
    }
  }
  return proofs;
}

/** Correlate the owner's verified file digests with the exact scene revisions. No match can be inferred from prose. */
export function bindSceneReceipt(server: FastifyInstance, projectId: string, report: TaskWorkReport, paths: readonly string[],
  policy: ProofPolicy | undefined, inherited?: DependencyOutput): { report: TaskWorkReport; gap?: string } {
  if (!policy) return { report };
  const key = hash([projectId, report.taskId, report.attemptId]);
  const scenes = servers.get(server)?.get(key);
  const managed = paths.some(path => folder.test(path));
  if (!policy.required && !managed && !scenes?.size) return { report };
  if (policy.providerConflict) return { report, gap: "The bundled 3D Creation MCP is not selected or available for this Task. Report the provider conflict before continuing. Do not switch providers or substitute evidence." };
  if (policy.avoidBlender || policy.avoidMcp) return { report, gap: "This Task excludes the bundled 3D Creation MCP or Blender. Report the conflicting requirement before continuing." };
  const exports = [...(scenes ?? [])].flatMap(([identity, scene]) => !scene.review ? [] :
    [...scene.exports.values()].map(job => ({ ...job, identity, revision: scene.revision, review: scene.review! })));
  const cited = new Set(report.checks.filter(check => check.name === "creative-3d").flatMap(check => check.files));
  const checked = report.files.filter(file => paths.includes(file.path) && (cited.has(file.path) || folder.test(file.path)));
  const prior = inheritedProofs(inherited, checked, cited);
  // Games often copy a GLB into their static assets folder. Accept that copy only
  // alongside a cited, unchanged managed export submitted on this attempt. A copy
  // cannot replace the original, supply an editable source, or satisfy a review.
  const originals = new Map(checked.filter(file => folder.test(file.path) && file.path.endsWith(".glb") &&
    cited.has(file.path) && (prior.has(file.path) || exports.some(job => job.files.get(file.path) === file.digest)))
    .map(file => [file.digest, file]));
  const selected = new Map<string, { editable: boolean; delivered: boolean }>();
  const receipts: string[] = [];
  const flags = new Set<string>();
  for (const file of checked) {
    const bound = exports.find(job => job.files.get(file.path) === file.digest || job.review.files.get(file.path) === file.digest);
    if (!bound) {
      const producer = prior.get(file.path);
      if (producer) {
        receipts.push(hash([key, "inherited", producer, file.referenceId]));
        continue;
      }
      if (file.path.startsWith("output/") && !file.path.startsWith("output/three-d/") && /\.glb$/iu.test(file.path)) {
        const original = originals.get(file.digest);
        if (!original) return { report, gap: "No matching verified GLB for " + JSON.stringify(file.path) + ". " +
          "Check the runtime copy against the export and cite both unchanged paths in files and creative-3d. " + repair };
        receipts.push(hash([key, "runtime-copy", original.referenceId, file.referenceId, file.digest]));
        continue;
      }
      // Extra evidence or a custom viewer may accompany an export. Neither can stand in for a model.
      if (model.test(file.path) || folder.test(file.path)) return { report,
        gap: "No matching current review and export for " + JSON.stringify(file.path) + ". " + repair };
      continue;
    }
    for (const flag of bound.review.flags) flags.add(flag);
    const evidence = selected.get(bound.identity) ?? { editable: false, delivered: false };
    evidence.editable ||= file.path.endsWith("/scene.blend");
    // A recipe or a preview sheet alone does not establish delivery of an actual export.
    evidence.delivered ||= bound.files.has(file.path) && cited.has(file.path) && !file.path.endsWith(".json");
    selected.set(bound.identity, evidence);
    receipts.push(hash([key, bound.identity, bound.revision, bound.review.digest, bound.job, file.referenceId, file.digest]));
  }
  // Only integration can rely entirely on existing models. A render, recipe or
  // review sheet alone never proves delivery, even when it has valid provenance.
  const integrated = policy.integrationOnly && [...prior.keys()].some(path =>
    path.endsWith("/model.glb") && (!policy.blender || prior.has(path.replace(/model\.glb$/u, "scene.blend"))));
  if ((!selected.size && !integrated) || [...selected.values()].some(source => !source.delivered)) return { report, gap: repair };
  if (policy.blender && [...selected.values()].some(source => !source.editable)) {
    return { report, gap: "Include scene.blend from the reviewed revision of each Blender scene. " + repair };
  }
  if (flags.size) {
    const notes = report.checks.filter(check => check.name === "creative-3d").map(check => check.details).join(" ");
    const missing = [...flags].filter(flag => !notes.toLowerCase().includes(flag));
    if (missing.length) return { report, gap: "The Blender review flagged " + missing.join(", ") +
      ". Compare the subject with the brief in the review sheet and at intended size. Check anatomy, silhouette, depth and surface detail. " +
      "Fix unintended problems and recheck the same scene, or explain each intentional choice by name in creative-3d details. Keep valid exports." };
  }
  // The service alone assigns referenceId. The stored report round-trips on an exact replay without live jobs.
  return { report: { ...report, checks: report.checks.map(check => check.name !== "creative-3d" ? check :
    { ...check, referenceId: "scene-mcp:v1:" + hash([check.referenceId, receipts]) }) } };
}
