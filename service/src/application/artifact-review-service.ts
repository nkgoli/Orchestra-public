/** Connect the provider-independent review ledger to sealed project outputs. Discovery reads manifests only. */
import type { ReviewAsset, ReviewCandidate, ReviewLibrary, ReviewRevision, ReviewSource } from "@orchestra/schemas/wire";
import { verifiedGameBuilds } from "./verified-game-builds.js";
import type { ProjectJiraSource, WorkItemState } from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort, ProjectOutputCustodyPort } from "../ports/index.js";
import { applyReview, parseReviewCommand, readArtifactReviews, OUTPUT_REGISTRAR, REVIEW_AGGREGATE, REVIEW_SCHEMA, reviewFailure,
  reviewKind, reviewPath, reviewPayload, selectedRevision, type Registration } from "./artifact-review-ledger.js";
import { outputRegistration, routineDelivery, settledMedia } from "./artifact-output-registration.js";
import type { ProjectOutputService } from "./project-output-service.js";

interface Dependencies {
  readonly tenantId: string;
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;
  readonly digest: (value: string | Uint8Array) => string;
  readonly outputs: Pick<ProjectOutputService, "read">;
  readonly manifests: Pick<ProjectOutputCustodyPort, "recordedRevision">;
  readonly tasks: (projectId: string) => Promise<readonly WorkItemState[]>;
  readonly onOutputLimit?: (projectId: string, workItemId: string, reasonCode: string) => Promise<void>;
  readonly manualReviewIds?: (projectId: string) => Promise<ReadonlySet<string>>;
  readonly readFile: (projectId: string, root: string, source: ReviewSource) =>
    Promise<{ readonly content: Uint8Array; readonly mediaType: string; readonly studioFiles?: readonly string[] }>;
}

// One expired delivery or unsupported file must not hide valid assets from other Tasks.
function skipUnavailable(error: unknown): undefined {
  if (error instanceof Error && ["PROJECT_OUTPUT_REVISION_CHANGED", "PROJECT_OUTPUT_REVISION_MISSING",
    "PROJECT_OUTPUT_REVISION_EMPTY", "PROJECT_OUTPUT_SUBMISSION_NOT_FOUND", "PROJECT_OUTPUT_REVIEW_REVISION_UNAVAILABLE",
    "PROJECT_OUTPUT_REVIEW_BINDING_INVALID", "OUTPUT_FILE_TOO_LARGE", "OUTPUT_FILE_FORMAT_UNSUPPORTED",
    "OUTPUT_FILE_CHANGED", "ARTIFACT_REVIEW_FILE_NOT_FOUND", "ARTIFACT_REVIEW_FILE_CHANGED"].includes(error.message)) return;
  throw error;
}

// Include rejected revisions. A new receipt for identical bytes must not evade a previous decision.
function registeredDigests(assets: readonly ReviewAsset[]) {
  return new Set(assets.flatMap(asset => asset.revisions.map(revision => revision.sha256)));
}

function model(path: string) { return reviewPath(path) && /\.glb$/iu.test(path); }
// Bound the library picker like Output context. Older deliveries can be registered directly by their exact source.
const PICKER_LIMIT = 128;
function key(source: ReviewSource) {
  // Shared Output can appear on many Task receipts. Collapse only picker entries. The ledger
  // retains each exact Task and submission for authorization whenever a revision is opened.
  return JSON.stringify([source.outputRevision, source.path]);
}

function studioBundle(path: string, files: ReadonlySet<string>, names?: readonly string[]) {
  const root = path.slice(0, path.lastIndexOf("/") + 1);
  const has = (name: string) => files.has(root + name);
  // Discovery uses names only. Opening a recipe checks its actual tool and requested outputs.
  return names ? names.every(has) : has("index.html") || (has("model.stl") && has("drawing.svg"));
}

function companions(path: string, files: ReadonlySet<string>) {
  const root = path.slice(0, path.lastIndexOf("/") + 1);
  const stem = path.slice(root.length, path.lastIndexOf("."));
  const kind = reviewKind(path);
  if (kind === "studio") return {};
  const sibling = (filenames: readonly string[]) => filenames.map(name => root + name)
    .find(file => files.has(file) && reviewPath(file));
  const thumbnail = kind === "image" ? path : kind === "audio" ? undefined : sibling([stem, "render", "preview"].flatMap(name => [name + ".png", name + ".jpg", name + ".jpeg"]));
  const recipe = sibling([stem + ".json", ...(kind === "model3d" ? ["scene.json"] : kind === "video" ? ["storyboard.json"] : [])]);
  return { ...(thumbnail && { thumbnail }), ...(recipe && { recipe }) };
}

/** The active project owns one review stream. Client requests never choose a real path or supply hashes. */
export class ArtifactReviewService {
  // Cache only names already matched in immutable manifests. Never cache approval, authorization or file contents.
  readonly #manifestAssets = new Map<string, readonly Pick<ReviewCandidate, "path" | "thumbnail" | "recipe" | "outputRevision">[]>();

  /** Bind the local tenant to workspace-independent sealed output custody and immutable review facts. */
  constructor(private readonly deps: Dependencies) {}

  // Tokens live for one materialization or approval call. Cache only custody metadata within that call.
  readonly #batches = new WeakMap<object, Map<string, Awaited<ReturnType<ProjectOutputService["read"]>>>>();

  /** Recheck exact submission and file identity on every preview, approval, restore and Task handoff. */
  async file(projectId: string, source: ReviewSource, batch?: object) {
    const { path } = source;
    const kind = reviewKind(path);
    if (!kind) reviewFailure("ARTIFACT_REVIEW_FILE_INVALID", 400);
    const key = JSON.stringify([projectId, source.workItemId, source.submissionId, source.outputRevision]);
    const verified = batch && this.#batches.get(batch);
    const output = verified?.get(key) ?? await this.deps.outputs.read(this.deps.tenantId, projectId, source).catch((error: unknown) => {
      // Custody verifies the entire sealed revision, including its recipe. A changed or missing
      // bundle must not turn into an opaque transport failure or fall back to working files.
      if (error instanceof Error) {
        if (error.message === "PROJECT_OUTPUT_REVISION_CHANGED") reviewFailure("ARTIFACT_REVIEW_FILE_CHANGED");
        if (["PROJECT_OUTPUT_REVIEW_REVISION_UNAVAILABLE", "PROJECT_OUTPUT_REVISION_MISSING", "PROJECT_OUTPUT_REVISION_EMPTY",
          "PROJECT_OUTPUT_REVIEW_BINDING_INVALID"].includes(error.message)) reviewFailure("ARTIFACT_REVIEW_FILE_NOT_FOUND", 404);
      }
      throw error;
    });
    if (output.revision !== source.outputRevision || !output.files.includes(path)) reviewFailure("ARTIFACT_REVIEW_FILE_NOT_FOUND", 404);
    if (batch) {
      if (verified) verified.set(key, output);
      else this.#batches.set(batch, new Map([[key, output]]));
    }
    const files = new Set(output.files);
    const { content, mediaType, studioFiles } = await this.deps.readFile(projectId, output.root, source);
    if (kind === "studio") {
      // Only the reader of the exact bytes can derive the expected filenames from the validated recipe.
      if (!studioFiles?.length || mediaType !== "application/json") reviewFailure("OUTPUT_FILE_FORMAT_UNSUPPORTED", 415);
      if (!studioBundle(path, files, studioFiles)) reviewFailure("ARTIFACT_REVIEW_FILE_NOT_FOUND", 404);
    }
    return { content, mediaType, sha256: this.deps.digest(content), ...companions(path, files) };
  }

  /** Reconcile a bounded set of settled deliveries. Never run during a library GET or promote an Output head. */
  async syncOutputs(projectId: string, changed?: () => void): Promise<void> {
    const { tenantId, events, manifests, clock, digest, ids } = this.deps;
    const append = events.appendWithPreconditions;
    if (!append || !manifests.recordedRevision) reviewFailure("ARTIFACT_REVIEW_SYNC_UNAVAILABLE");
    const deliveries = settledMedia(await this.deps.tasks(projectId), tenantId, projectId, PICKER_LIMIT);
    if (!deliveries.length) return;
    let state = await readArtifactReviews(events, tenantId, projectId);
    const known = registeredDigests(state.assets);
    // A paired cover has no separate ledger digest. Once registered, avoid verifying
    // that entire sealed Output again just to rediscover the same cover on each sync.
    const registeredCovers = new Set(state.assets.flatMap(asset =>
      asset.kind === "model3d" || asset.kind === "video" ? asset.revisions.flatMap(entry =>
        entry.thumbnail ? [key({ ...entry, path: entry.thumbnail })] : []) : []));
    let manualReviewIds: ReadonlySet<string> | undefined;
    let remaining = PICKER_LIMIT;
    for (const delivery of deliveries) {
      const { task, submission, revision, files } = delivery;
      if (files.every(file => known.has(file.sha256))) continue;
      const manifest = await manifests.recordedRevision(projectId, revision).catch(skipUnavailable);
      if (!manifest?.revision.startsWith(revision)) continue;
      const ref = { workItemId: task.id, submissionId: submission.id, outputRevision: manifest.revision };
      if (files.every(file => known.has(file.sha256) || registeredCovers.has(key({ ...ref, path: file.path })))) continue;
      // Verify custody once per submission. Read media serially, and never trust the report's digest alone.
      const output = await this.deps.outputs.read(tenantId, projectId, ref).catch(async (error: unknown) => {
        // A single out-of-budget seal cannot authorize any files or block later deliveries.
        if (error instanceof Error && ["PROJECT_OUTPUT_REVISION_BYTE_LIMIT", "PROJECT_OUTPUT_REVISION_FILE_LIMIT",
          "LOCAL_CODING_WORKSPACE_CAPTURE_LIMIT"].includes(error.message)) {
          await this.deps.onOutputLimit?.(projectId, task.id, error.message);
          return undefined;
        }
        return skipUnavailable(error);
      });
      if (!output || output.revision !== ref.outputRevision) continue;
      const paths = new Set(output.files);
      const covers = new Set<string>();
      for (const path of paths) {
        if (!model(path) && reviewKind(path) !== "video") continue;
        const thumbnail = companions(path, paths).thumbnail;
        if (thumbnail) covers.add(thumbnail);
      }
      for (const { path, sha256, requiredSiblings } of files) {
        if (!paths.has(path) || covers.has(path) || known.has(sha256) || !requiredSiblings.every(p => paths.has(p))) continue;
        if (remaining-- <= 0) return;
        const source = { ...ref, path };
        const media = await this.deps.readFile(projectId, output.root, source).catch(skipUnavailable);
        if (!media || digest(media.content) !== sha256) continue;
        if (this.deps.manualReviewIds) manualReviewIds ??= await this.deps.manualReviewIds(projectId);
        const verifiedOutput = routineDelivery(task, manualReviewIds);
        const fingerprint = digest(JSON.stringify([tenantId, projectId, source, sha256, verifiedOutput]));
        const clientRef = "output-" + fingerprint;
        // Re-evaluate identity and lineage after a racing human edit, without re-reading bytes.
        for (let attempt = 0; !known.has(sha256); attempt++) {
          if (attempt >= 3) reviewFailure("ARTIFACT_REVIEW_VERSION_CONFLICT");
          const command = outputRegistration(state.assets, state.version, delivery, source, clientRef);
          const registration = { id: command.action === "revise" ? command.assetId : ids.nextId(), sha256, ...companions(path, paths),
            ...(verifiedOutput && { verifiedOutput: true as const }) };
          const index = new Map(state.assets.map(asset => [asset.id, asset]));
          const occurredAt = clock.now();
          applyReview(index, command, occurredAt, registration);
          const result = await append.call(events, {
            idempotencyKey: "artifact-output:" + fingerprint, idempotencyFingerprint: fingerprint, expectedVersion: state.version,
            event: { id: "event-" + ids.nextId(), tenantId, actor: OUTPUT_REGISTRAR,
              aggregateType: REVIEW_AGGREGATE, aggregateId: projectId, projectId, schema: REVIEW_SCHEMA,
              occurredAt, classification: ["internal"], correlationId: "review:" + clientRef,
              payload: reviewPayload(command, registration) },
          }, [{ aggregateType: "workItem", aggregateId: task.id, expectedVersion: task.version }], () => {});
          if (result.status === "preconditionConflict") break; // Task reopened or was superseded during verification.
          if (result.status === "idempotencyConflict") reviewFailure("ARTIFACT_REVIEW_IDEMPOTENCY_CONFLICT");
          if (result.status === "appended") {
            changed?.();
            state = { ...state, version: state.version + 1, assets: [...index.values()] };
            known.add(sha256);
            break;
          }
          state = await readArtifactReviews(events, tenantId, projectId);
          for (const hash of registeredDigests(state.assets)) known.add(hash);
        }
      }
    }
  }

  /** Resolve older submissions by manifest as well as the latest one, independent of Chat and Work pagination. */
  async library(projectId: string, sources?: readonly ProjectJiraSource[]): Promise<ReviewLibrary> {
    const { tenantId, events, manifests } = this.deps;
    const [state, tasks] = await Promise.all([readArtifactReviews(events, tenantId, projectId),
      sources?.map(source => source.state) ?? this.deps.tasks(projectId)]);
    const seen = new Set(state.assets.flatMap(asset => asset.revisions.map(key)));
    const known = registeredDigests(state.assets);
    const candidates: ReviewCandidate[] = [];
    // The plan only names the latest Task for each node. Include older delivery links on demand
    // so a review never needs to fetch the entire closed Task history or inspect live checkouts.
    const result = (truncated: boolean): ReviewLibrary => {
      const library = { ...state, candidates, ...(truncated && { truncated }) };
      if (!sources) return library;
      const ids = new Set(state.assets.flatMap(asset => asset.revisions.map(revision => revision.workItemId)));
      for (const file of candidates) ids.add(file.workItemId);
      for (const build of verifiedGameBuilds(tasks, tenantId, projectId)) ids.add(build.workItemId);
      const phaseLinks = sources.flatMap(({ state: task, request }) => {
        if (!request?.stageId || task.tenantId !== tenantId || task.projectId !== projectId || !ids.has(task.id)) return [];
        return [{ workItemId: task.id, stageId: request.stageId, ...(request.planTaskId && { planTaskId: request.planTaskId }) }];
      });
      return phaseLinks.length ? { ...library, phaseLinks } : library;
    };
    const references = tasks.filter(task => task.tenantId === tenantId && task.projectId === projectId &&
      !["feature", "epic"].includes(task.kind)).flatMap(task => (task.submissions ?? []).flatMap(submission =>
        submission.artifactRefs.flatMap(ref => {
          const revision = /^artifact:project-output-revision:([a-f0-9]{32}|[a-f0-9]{64})$/u.exec(ref)?.[1];
          return revision ? [{ revision, workItemId: task.id, submissionId: submission.id,
            title: task.titleRef.replace(/^title:/u, ""), at: submission.submittedAt, report: submission.workReport }] : [];
        }))).sort((a, b) => b.at.localeCompare(a.at));
    let truncated = references.length > PICKER_LIMIT;
    for (const { revision, workItemId, submissionId, title, report } of references.slice(0, PICKER_LIMIT)) {
      const cacheKey = JSON.stringify([projectId, revision]);
      let models = this.#manifestAssets.get(cacheKey);
      if (models === undefined) {
        // An expired manifest cannot invalidate other saved assets or force a scan of the working tree.
        const entry = await manifests.recordedRevision?.(projectId, revision).catch(() => undefined);
        if (!entry || !entry.revision.startsWith(revision)) { truncated = true; continue; }
        const files = new Set(entry.files);
        const found = [];
        // Do not surface a GLB's cover art twice. It remains reviewable via the exact delivery link.
        const covers = new Set<string>();
        for (const path of files) {
          if (!model(path)) continue;
          const cover = companions(path, files).thumbnail;
          if (cover) covers.add(cover);
        }
        for (const path of files) {
          const kind = reviewKind(path);
          if (!kind || covers.has(path) || (kind === "studio" && !studioBundle(path, files))) continue;
          // The managed Godot export carries a private copy of its sibling model, not a second design.
          if (/(?:^|\/)godot\/model\.glb$/u.test(path) && files.has(path.slice(0, -"godot/model.glb".length) + "model.glb")) continue;
          found.push({ path, outputRevision: entry.revision, ...companions(path, files) });
          if (found.length > PICKER_LIMIT) break;
        }
        models = found;
        if (this.#manifestAssets.size >= PICKER_LIMIT) this.#manifestAssets.delete(this.#manifestAssets.keys().next().value!);
        this.#manifestAssets.set(cacheKey, models);
      }
      if (models.length > PICKER_LIMIT) truncated = true;
      // Only use recorded digests to suppress picker duplicates. Exact opens still revalidate bytes.
      const duplicatePaths = new Set(report?.files.filter(file => file.path.startsWith("output/") &&
        file.digest.startsWith("sha256:") && known.has(file.digest.slice(7))).map(file => file.path.slice("output/".length)));
      // Number each medium in manifest order, before filtering saved assets. Otherwise the
      // next sound in a multi-file delivery would keep inheriting the name of the first one.
      const ordinals = { image: 0, audio: 0, video: 0, model3d: 0, studio: 0 };
      const labels = { image: "Image", audio: "Audio", video: "Video", model3d: "3D model", studio: "Studio" };
      for (const entry of models) {
        const kind = reviewKind(entry.path)!;
        const ordinal = ++ordinals[kind];
        const source = { workItemId, submissionId, ...entry };
        if (seen.has(key(source)) || duplicatePaths.has(entry.path)) continue;
        if (candidates.length >= PICKER_LIMIT) return result(true);
        seen.add(key(source));
        candidates.push({ ...source, title: models.length > 1 ? labels[kind] + " " + ordinal + " · " + title : title });
      }
    }
    return result(truncated);
  }

  /** Commit a human decision once, or reconcile a lost receipt without repeating the original file operation. */
  async save(projectId: string, subjectId: string, value: unknown) {
    const command = parseReviewCommand(value);
    const { tenantId, events, clock, ids, digest } = this.deps;
    const receipt = {
      tenantId, aggregateType: REVIEW_AGGREGATE, aggregateId: projectId, idempotencyKey: "artifact-review:" + command.clientRef,
      idempotencyFingerprint: digest(JSON.stringify([projectId, subjectId, command])),
    };
    const previous = await events.readIdempotencyReceipt(receipt);
    if (previous.status === "idempotencyConflict") reviewFailure("ARTIFACT_REVIEW_IDEMPOTENCY_CONFLICT");
    if (previous.status === "deduplicated") return;
    const { version, assets } = await readArtifactReviews(events, tenantId, projectId);
    if (version !== command.expectedVersion) reviewFailure("ARTIFACT_REVIEW_VERSION_CONFLICT");
    const index = new Map<string, ReviewAsset>(assets.map(asset => [asset.id, asset]));
    let registration: Registration | undefined;
    if (command.action === "register" || command.action === "revise") {
      if (!reviewKind(command.source.path)) reviewFailure("ARTIFACT_REVIEW_FILE_INVALID", 400);
      const { sha256, thumbnail, recipe } = await this.file(projectId, command.source);
      registration = { id: command.action === "register" ? ids.nextId() : command.assetId, sha256,
        ...(thumbnail && { thumbnail }), ...(recipe && { recipe }) };
    } else if (command.action === "approve" || command.action === "restore") {
      const selections = command.action === "approve" ? command.selections : [command];
      const batch = {};
      for (const pair of selections) {
        const revision: ReviewRevision = selectedRevision(index, pair).revision;
        if ((await this.file(projectId, revision, batch)).sha256 !== revision.sha256) reviewFailure("ARTIFACT_REVIEW_FILE_CHANGED");
      }
    }
    const occurredAt = clock.now();
    applyReview(index, command, occurredAt, registration);
    const result = await events.append({
      idempotencyKey: receipt.idempotencyKey, idempotencyFingerprint: receipt.idempotencyFingerprint, expectedVersion: version,
      event: { id: "event-" + ids.nextId(), tenantId, actor: { kind: "human", id: subjectId },
        aggregateType: REVIEW_AGGREGATE, aggregateId: projectId, projectId, schema: REVIEW_SCHEMA,
        occurredAt, classification: ["internal"], correlationId: "review:" + command.clientRef,
        payload: reviewPayload(command, registration) },
    });
    if (result.status === "versionConflict") reviewFailure("ARTIFACT_REVIEW_VERSION_CONFLICT");
    if (result.status === "idempotencyConflict") reviewFailure("ARTIFACT_REVIEW_IDEMPOTENCY_CONFLICT");
  }
}
