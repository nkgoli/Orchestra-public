/** The shared artifact review ledger. A decision points to an immutable version. New drafts never move an approval. */
import type { ReviewAnchor, ReviewAsset, ReviewKind, ReviewStyle, ReviewCommand, ReviewPoint, ReviewRevision, ReviewSelection,
  ReviewSource, Vec3 } from "@orchestra/schemas/wire";
import { parseSubmittedOutputReference, type CommittedDomainEvent, type JsonObject } from "../domain/index.js";
import type { EventStorePort } from "../ports/index.js";

export const REVIEW_AGGREGATE = "project_artifact_review";
export const REVIEW_SCHEMA = "orchestra.artifactReview.recorded.v1";
export const OUTPUT_REGISTRAR = { kind: "service", id: "orchestra-output-registration" } as const;

/** Stable failures deliberately exclude filenames, feedback and raw parser errors. */
export function reviewFailure(code: string, statusCode = 409): never {
  throw Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
const invalid = (): never => reviewFailure("ARTIFACT_REVIEW_INVALID", 400);
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/u;
type Fields = Record<string, unknown>;

function record(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Fields;
}
function exact(fields: Fields, names: readonly string[]) {
  if (Object.keys(fields).some(key => !names.includes(key))) invalid();
}
function integer(value: unknown, minimum = 1): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : invalid();
}
function text(value: unknown, limit = 128): string {
  return typeof value === "string" && value.trim() && value.length <= limit && !/[\x00-\x1f\x7f-\x9f]/u.test(value)
    ? value.trim() : invalid();
}
function id(value: unknown): string {
  return typeof value === "string" && identifier.test(value) ? value : invalid();
}
function vec3(value: unknown): Vec3 {
  if (!Array.isArray(value) || value.length !== 3 ||
      !value.every(item => typeof item === "number" && Number.isFinite(item) && Math.abs(item) <= 1e9)) invalid();
  return value as Vec3;
}
function point(value: unknown): ReviewPoint {
  const fields = record(value);
  exact(fields, ["objectId", "position", "camera", "target", "clip", "time", "material", "view", "light"]);
  const { time, view, light } = fields;
  return {
    objectId: text(fields.objectId), position: vec3(fields.position), camera: vec3(fields.camera), target: vec3(fields.target),
    ...(fields.clip === undefined ? {} : { clip: text(fields.clip) }),
    ...(fields.material === undefined ? {} : { material: text(fields.material) }),
    ...(light === undefined ? {} : { light: light === "Studio" || light === "Daylight" || light === "Sunset" ? light : invalid() }),
    ...(view === undefined ? {} : { view: view === "studio" || view === "game" ? view : invalid() }),
    ...(time === undefined ? {} : { time: typeof time === "number" && Number.isFinite(time) && time >= 0 ? time : invalid() }),
  };
}

/** Limit style notes to plain text, including blank fields when the user clears a preference. */
function direction(value: unknown) {
  if (typeof value !== "string" || value.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(value)) return invalid();
  return value.trim();
}

function anchor(value: unknown): ReviewAnchor {
  const fields = record(value);
  const { x, y, seconds } = fields;
  if (fields.kind === "image") {
    exact(fields, ["kind", "x", "y"]);
    if (typeof x === "number" && x >= 0 && x <= 1 && typeof y === "number" && y >= 0 && y <= 1)
      return { kind: "image", x, y };
  } else if (fields.kind === "time") {
    exact(fields, ["kind", "seconds"]);
    if (typeof seconds === "number" && seconds >= 0 && Number.isFinite(seconds))
      return { kind: "time", seconds };
  }
  return invalid();
}

/** Derive review kind from the submitted filename, never a client-supplied media label. */
export function reviewKind(path: string): ReviewKind | undefined {
  if (!reviewPath(path)) return;
  // Match the sealed Studio path during manifest discovery and ledger replay, before any file read.
  if (/^studio\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/recipe\.json$/u.test(path)) return "studio";
  if (/\.glb$/iu.test(path)) return "model3d";
  if (/\.(?:png|jpe?g)$/iu.test(path)) return "image";
  if (/\.(?:wav|ogg)$/iu.test(path)) return "audio";
  if (/\.mp4$/iu.test(path)) return "video";
}

/** Paths are exact Output-relative manifest keys. No separator aliases, drive names, streams or traversal. */
export function reviewPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    !/[\x00-\x1f\x7f-\x9f:\\]/u.test(value) && value.split("/").every(part => part && part !== "." && part !== "..");
}

/** Only exact Task submissions have reviewable files. */
export function parseReviewSource(value: unknown): ReviewSource {
  const fields = record(value);
  exact(fields, ["workItemId", "submissionId", "outputRevision", "path"]);
  const path = fields.path;
  if (!reviewPath(path)) return invalid();
  try { return { ...parseSubmittedOutputReference(fields), path }; } catch { return invalid(); }
}

function selection(fields: Fields): ReviewSelection {
  return { assetId: id(fields.assetId), revision: integer(fields.revision) };
}

/** Normalize once for the HTTP boundary, receipt fingerprint and event replay. */
export function parseReviewCommand(value: unknown): ReviewCommand {
  const fields = record(value), action = fields.action;
  const base = { expectedVersion: integer(fields.expectedVersion, 0), clientRef: id(fields.clientRef) };
  const keys = (...names: string[]) => exact(fields, ["action", "expectedVersion", "clientRef", ...names]);
  switch (action) {
    case "register": {
      keys("name", "category", "source");
      const category = fields.category;
      if (category !== "character" && category !== "environment" && category !== "vehicle" &&
          category !== "prop" && category !== "animation" && category !== "illustration" && category !== "sprite" &&
          category !== "sound" && category !== "music" && category !== "voice" && category !== "video" &&
          category !== "studio" && category !== "other") return invalid();
      return { ...base, action, name: text(fields.name, 80), category, source: parseReviewSource(fields.source) };
    }
    case "revise":
      keys("assetId", "source");
      return { ...base, action, assetId: id(fields.assetId), source: parseReviewSource(fields.source) };
    case "style": {
      keys("style");
      const fieldsStyle = record(fields.style);
      exact(fieldsStyle, ["visual", "audio"]);
      return { ...base, action, style: { visual: direction(fieldsStyle.visual), audio: direction(fieldsStyle.audio) } };
    }
    case "feedback": {
      keys("assetId", "revision", "text", "point", "anchor");
      if (fields.point !== undefined && fields.anchor !== undefined) return invalid();
      const body = fields.text;
      if (typeof body !== "string" || !body.trim() || body.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(body)) return invalid();
      return { ...base, action, ...selection(fields), text: body.trim(),
        ...(fields.point === undefined ? {} : { point: point(fields.point) }),
        ...(fields.anchor === undefined ? {} : { anchor: anchor(fields.anchor) }) };
    }
    case "approve": {
      keys("selections");
      if (!Array.isArray(fields.selections) || fields.selections.length === 0) return invalid();
      const selections = fields.selections.map(item => {
        const pair = record(item);
        exact(pair, ["assetId", "revision"]);
        return selection(pair);
      });
      if (new Set(selections.map(({ assetId }) => assetId)).size !== selections.length) invalid();
      return { ...base, action, selections };
    }
    case "reject":
    case "restore":
      keys("assetId", "revision");
      return { ...base, action, ...selection(fields) };
    default: return invalid();
  }
}

/** Resolve only a specific review version, never "latest" or the current Output head. */
export function selectedRevision(assets: ReadonlyMap<string, ReviewAsset>, pair: ReviewSelection) {
  const asset = assets.get(pair.assetId);
  const revision = asset?.revisions[pair.revision - 1];
  if (!asset || !revision || revision.revision !== pair.revision) reviewFailure("ARTIFACT_REVIEW_REVISION_NOT_FOUND", 404);
  return { asset, revision };
}

export type Registration = Pick<ReviewRevision, "sha256" | "thumbnail" | "recipe" | "verifiedOutput"> & { readonly id: string };

/** Apply a single delta to a request-local index. The aggregate's version fences a batch of approvals atomically. */
export function applyReview(assets: Map<string, ReviewAsset>, command: ReviewCommand, createdAt: string, registration?: Registration): void {
  switch (command.action) {
    case "register":
    case "revise": {
      if (!registration) reviewFailure("ARTIFACT_REVIEW_DAMAGED");
      const { id: assetId, ...file } = registration;
      const existing = assets.get(assetId);
      const kind = reviewKind(command.source.path);
      if (!kind || (existing && existing.kind !== kind)) return invalid();
      // Studio reviews pin the recipe itself. No sibling is ever read as a thumbnail or a second editing input.
      if (kind === "studio" && (file.recipe !== undefined || file.thumbnail !== undefined)) return invalid();
      if (command.action === "register" && (existing || [...assets.values()].some(item =>
        item.name.toLowerCase() === command.name.toLowerCase()))) reviewFailure("ARTIFACT_REVIEW_NAME_CONFLICT");
      const asset: ReviewAsset | undefined = command.action === "register"
        ? { id: assetId, name: command.name, kind, category: command.category, revisions: [], feedback: [] }
        : existing;
      if (!asset || command.action === "revise" && assetId !== command.assetId) reviewFailure("ARTIFACT_REVIEW_NOT_FOUND", 404);
      const next = { ...command.source, ...file, revision: asset.revisions.length + 1, createdAt };
      assets.set(assetId, { ...asset, revisions: [...asset.revisions, next] });
      break;
    }
    case "restore": {
      const { asset, revision } = selectedRevision(assets, command);
      // Restoring an old revision is a human draft, even when it copies an automatically registered source.
      const { verifiedOutput: _origin, ...restored } = revision;
      const next = { ...restored, revision: asset.revisions.length + 1, createdAt };
      assets.set(asset.id, { ...asset, revisions: [...asset.revisions, next] });
      break;
    }
    case "feedback": {
      const { asset } = selectedRevision(assets, command);
      if ((command.point && asset.kind !== "model3d") || (command.anchor && (asset.kind === "model3d" || asset.kind === "studio" ||
        command.anchor.kind !== (asset.kind === "image" ? "image" : "time")))) return invalid();
      const feedback = { revision: command.revision, text: command.text, createdAt, ...(command.point && { point: command.point }),
        ...(command.anchor && { anchor: command.anchor }) };
      assets.set(asset.id, { ...asset, feedback: [...asset.feedback, feedback] });
      break;
    }
    case "reject": {
      const { asset } = selectedRevision(assets, command);
      if (asset.approvedRevision === command.revision || asset.rejectedRevisions?.includes(command.revision)) return invalid();
      assets.set(asset.id, { ...asset, rejectedRevisions: [...asset.rejectedRevisions ?? [], command.revision] });
      break;
    }
    case "approve":
      for (const pair of command.selections) {
        const { asset } = selectedRevision(assets, pair);
        if (asset.rejectedRevisions?.includes(pair.revision)) return invalid();
        assets.set(asset.id, { ...asset, approvedRevision: pair.revision });
      }
  }
}

/** Canonical event JSON only admits integer numbers. Preserve fractional camera coordinates and clip times
 * losslessly in the normalized command string. No binary model or screenshot is duplicated in event history. */
export function reviewPayload(command: ReviewCommand, registration?: Registration): JsonObject {
  return { command: JSON.stringify(command), ...(registration && { registration: { ...registration } }) };
}

function replay(assets: Map<string, ReviewAsset>, event: CommittedDomainEvent) {
  const payload = event.payload;
  const command = parseReviewCommand(JSON.parse(String(payload.command)));
  if (event.aggregate.sequence !== command.expectedVersion + 1) reviewFailure("ARTIFACT_REVIEW_DAMAGED");
  // Only this service actor can record verified deliveries. Neither a client field nor a
  // registration event can grant approval, and service decisions cannot enter the ledger.
  const automatic = event.actor.kind === OUTPUT_REGISTRAR.kind && event.actor.id === OUTPUT_REGISTRAR.id;
  if (event.actor.kind !== "human" && (!automatic || (command.action !== "register" && command.action !== "revise") ||
      reviewKind(command.source.path) === "studio")) reviewFailure("ARTIFACT_REVIEW_DAMAGED");
  if (command.action === "register" || command.action === "revise") {
    const data = record(payload.registration);
    if (typeof data.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(data.sha256)) reviewFailure("ARTIFACT_REVIEW_DAMAGED");
    if (data.verifiedOutput !== undefined && (!automatic || data.verifiedOutput !== true)) reviewFailure("ARTIFACT_REVIEW_DAMAGED");
    applyReview(assets, command, event.occurredAt, {
      id: id(data.id), sha256: data.sha256, ...(data.verifiedOutput === true && { verifiedOutput: true as const }),
      ...(data.thumbnail !== undefined && { thumbnail: reviewPath(data.thumbnail) ? data.thumbnail : invalid() }),
      ...(data.recipe !== undefined && { recipe: reviewPath(data.recipe) ? data.recipe : invalid() }),
    });
  } else if (command.action === "style") return command.style;
  else applyReview(assets, command, event.occurredAt);
}

/** Rehydrate either today's decisions or exactly the version pinned to an earlier Task. Never open project files. */
export async function readArtifactReviews(events: EventStorePort, tenantId: string, projectId: string, maxVersion?: number) {
  const all = await events.loadAggregate({ tenantId, aggregateType: REVIEW_AGGREGATE, aggregateId: projectId });
  if (maxVersion !== undefined && (!Number.isSafeInteger(maxVersion) || maxVersion < 0 || maxVersion > all.length)) {
    reviewFailure("ARTIFACT_REVIEW_VERSION_CONFLICT");
  }
  const history = maxVersion === undefined ? all : all.slice(0, maxVersion);
  const assets = new Map<string, ReviewAsset>();
  let style: ReviewStyle | undefined;
  try {
    for (const [index, event] of history.entries()) {
      if (event.schema !== REVIEW_SCHEMA || event.aggregate.sequence !== index + 1 || event.projectFeed?.projectId !== projectId ||
        event.tenantId !== tenantId || event.aggregate.id !== projectId) reviewFailure("ARTIFACT_REVIEW_DAMAGED");
      style = replay(assets, event) ?? style;
    }
  } catch { reviewFailure("ARTIFACT_REVIEW_DAMAGED"); }
  return { version: history.length, assets: [...assets.values()], ...(style && { style }) };
}
