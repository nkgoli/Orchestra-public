/** Bind review reads and decisions to the current authenticated project. Model files stay inert until the isolated viewer parses them. */
import type { ReviewAnchor, ReviewCandidate, ReviewCommand, ReviewKind, ReviewLibrary, ReviewRevision, ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import { isStudioRecipePath, STUDIO_RECIPE_BYTES } from "@orchestra/schemas/wire/artifact-review";
import { ProjectOutputClient } from "./project-output.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

export interface GameBuild {
  readonly outputRevision: string;
  readonly title: string;
  readonly version: number;
  readonly submittedAt: string;
  readonly workItemId: string;
}

export interface GameModel {
  readonly name: string;
  readonly count: number;
  readonly image: Blob;
}

/** Reviewers can access exact submitted bytes. A display path alone never authorizes a read. */
export interface ArtifactReviewPort {
  games?(signal: AbortSignal): Promise<GameBuild[]>;
  models?(outputRevision: string, signal: AbortSignal): Promise<GameModel[]>;
  storyboard?(source: ReviewRevision, signal: AbortSignal): Promise<unknown>;
  list(signal: AbortSignal): Promise<ReviewLibrary>;
  decide(command: ReviewCommand, signal: AbortSignal): Promise<ReviewLibrary>;
  file(source: ReviewSource, signal: AbortSignal): Promise<ArrayBuffer>;
}

/** Read one sealed delivery, checking the saved hash before a model or image decoder sees the bytes. */
export async function reviewBytes(client: ArtifactReviewPort, file: ReviewRevision | ReviewCandidate, signal: AbortSignal) {
  const data = await client.file(file, signal);
  signal.throwIfAborted();
  if ("sha256" in file) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    if (Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("") !== file.sha256)
      throw new Error("This file no longer matches its saved revision.");
  }
  signal.throwIfAborted();
  return data;
}

/** Only render formats validated by the review file endpoint. Do not infer a MIME type from an arbitrary response. */
export function reviewFormat(path: string): { kind: ReviewKind; mime: string } | undefined {
  if (typeof path !== "string") return;
  if (isStudioRecipePath(path)) return { kind: "studio", mime: "application/json" };
  if (/\.glb$/iu.test(path)) return { kind: "model3d", mime: "model/gltf-binary" };
  if (/\.png$/iu.test(path)) return { kind: "image", mime: "image/png" };
  if (/\.jpe?g$/iu.test(path)) return { kind: "image", mime: "image/jpeg" };
  if (/\.wav$/iu.test(path)) return { kind: "audio", mime: "audio/wav" };
  if (/\.ogg$/iu.test(path)) return { kind: "audio", mime: "audio/ogg" };
  if (/\.mp4$/iu.test(path)) return { kind: "video", mime: "video/mp4" };
}

function validAnchor(anchor: ReviewAnchor, kind: ReviewKind) {
  return anchor && (anchor.kind === "image" ? kind === "image" &&
    [anchor.x, anchor.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1) :
    anchor.kind === "time" && (kind === "audio" || kind === "video") && Number.isFinite(anchor.seconds) && anchor.seconds >= 0);
}

const bad = () => new Error("The review response is incomplete. Refresh the library.");
const id = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/u.test(value);
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const coordinate = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,511}$/u.test(value);
const sourceValid = (value: ReviewSource) => value && coordinate(value.workItemId) && coordinate(value.submissionId) &&
  digest(value.outputRevision) && !!reviewFormat(value.path);
const vector = (values: unknown) => Array.isArray(values) && values.length === 3 && values.every(Number.isFinite);

function parse(value: unknown): ReviewLibrary {
  const library = value as ReviewLibrary;
  if (!library || !Number.isSafeInteger(library.version) || library.version < 0 ||
    !Array.isArray(library.assets) || !Array.isArray(library.candidates)) throw bad();
  if (library.style !== undefined && (!library.style || typeof library.style.visual !== "string" ||
    typeof library.style.audio !== "string")) throw bad();
  if (library.phaseLinks !== undefined && (!Array.isArray(library.phaseLinks) || library.phaseLinks.some(link =>
    !link || !coordinate(link.workItemId) || !id(link.stageId) || (link.planTaskId !== undefined && !id(link.planTaskId))))) throw bad();
  for (const candidate of library.candidates) {
    if (!sourceValid(candidate) || typeof candidate.title !== "string") throw bad();
  }
  for (const asset of library.assets) {
    if (!asset || !id(asset.id) || typeof asset.name !== "string" || (asset.rejectedRevisions !== undefined &&
        (!Array.isArray(asset.rejectedRevisions) || !asset.rejectedRevisions.every(Number.isSafeInteger))) ||
        !Array.isArray(asset.revisions) || !asset.revisions.length || !Array.isArray(asset.feedback)) throw bad();
    for (const revision of asset.revisions) {
      if (!sourceValid(revision) || asset.kind !== reviewFormat(revision.path)?.kind || !digest(revision.sha256) ||
        !Number.isSafeInteger(revision.revision) || (revision.verifiedOutput !== undefined && revision.verifiedOutput !== true)) throw bad();
    }
    if (asset.oneShotRevision !== undefined && (!Number.isSafeInteger(asset.oneShotRevision) || asset.oneShotRevision < 1 ||
        !asset.revisions.some((revision: ReviewRevision) => revision.revision === asset.oneShotRevision))) throw bad();
    for (const note of asset.feedback) {
      const point = note?.point;
      if (!note || typeof note.text !== "string" || !Number.isSafeInteger(note.revision) ||
        (note.anchor !== undefined && !validAnchor(note.anchor, asset.kind)) ||
        (point !== undefined && (asset.kind !== "model3d" || !point || typeof point.objectId !== "string" || !vector(point.position) ||
          !vector(point.camera) || !vector(point.target)))) throw bad();
    }
  }
  return library;
}

// Both the browser and the service enforce a ceiling, including for chunked responses.
async function receive(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get("content-length")) > limit) throw bad();
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw bad(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
  return all.buffer;
}

/** Use only the desktop's loopback connection, never a URL supplied by a model or a deliverable. */
export function artifactReviewClient(bootstrap: ConnectionBootstrap, project: string,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis)): ArtifactReviewPort {
  const base = new URL(bootstrap.serviceBaseUrl);
  if (!id(project) || base.protocol !== "http:" || base.hostname !== "127.0.0.1" ||
      base.username || base.password || base.pathname !== "/" || base.search || base.hash || !bootstrap.sessionAuthorization)
    throw new Error("Review connection unavailable.");
  const path = "/projects/" + encodeURIComponent(project) + "/artifact-reviews";
  async function request(url: URL, signal: AbortSignal, body?: ReviewCommand | { outputRevision: string }): Promise<Response> {
    const response = await fetcher(url, { signal, redirect: "error", credentials: "omit", cache: "no-store",
      method: body ? "POST" : "GET", headers: { "X-Orchestra-Session": bootstrap.sessionAuthorization,
        ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) {
      if (response.status === 409) throw new Error("Review changed. Refresh the library and check the version before continuing.");
      if (response.status === 413) throw new Error("This file exceeds the preview limit. Check Output media size in Settings.");
      if (response.status === 415) throw new Error("This file is not a supported review format. Ask for a fresh export.");
      if (response.status === 404) throw new Error("This project or file is unavailable. Refresh the library.");
      if (response.status === 400 || response.status === 422) throw new Error("Check the asset name, version and selected file.");
      throw new Error("The review service did not confirm this request. Check the connection and retry.");
    }
    return response;
  }
  const library = async (signal: AbortSignal, body?: ReviewCommand) => {
    const response = await request(new URL(path, base), signal, body);
    return parse(JSON.parse(new TextDecoder().decode(await receive(response, 16 * 1024 * 1024))));
  };
  return {
    list: signal => library(signal),
    async games(signal) {
      const response = await request(new URL(path + "/games", base), signal);
      const { builds } = JSON.parse(new TextDecoder().decode(await receive(response, 1024 * 1024))) as { builds: GameBuild[] };
      if (!Array.isArray(builds) || builds.length > 128 || builds.some(build => !build || !digest(build.outputRevision) ||
          !coordinate(build.workItemId) || typeof build.title !== "string" || !Number.isSafeInteger(build.version) ||
          build.version < 1 || !Number.isFinite(Date.parse(build.submittedAt)))) throw bad();
      return builds;
    },
    async models(outputRevision, signal) {
      if (!digest(outputRevision)) throw bad();
      const response = await request(new URL(path + "/games", base), signal, { outputRevision });
      const { models } = JSON.parse(new TextDecoder().decode(await receive(response, 12 * 1024 * 1024))) as {
        models: { name: string; count: number; png: string }[];
      };
      if (!Array.isArray(models) || models.length > 12) throw bad();
      return models.map(model => {
        if (!model || typeof model.name !== "string" || model.name.length > 64 || !Number.isSafeInteger(model.count) ||
            model.count < 1 || typeof model.png !== "string" || !model.png.startsWith("iVBORw0KGgo")) throw bad();
        return { name: model.name, count: model.count,
          image: new Blob([Uint8Array.from(atob(model.png), c => c.charCodeAt(0))], { type: "image/png" }) };
      });
    },
    decide: (body, signal) => library(signal, body),
    async storyboard(source, signal) {
      // Only a same-directory companion selected by the sealed review manifest is editable.
      const { path, recipe, workItemId, submissionId, outputRevision } = source;
      const root = path.slice(0, path.lastIndexOf("/") + 1);
      if (!recipe || !sourceValid(source) || reviewFormat(path)?.kind !== "video" ||
          (recipe !== root + "storyboard.json" && recipe !== path.slice(0, -4) + ".json")) throw bad();
      const result = await new ProjectOutputClient(bootstrap, fetcher).read(project, recipe, signal, undefined,
        { workItemId, submissionId, outputRevision });
      if (!("content" in result) || result.truncated || result.relativePath !== recipe || result.content.length > 262144) throw bad();
      return JSON.parse(result.content);
    },
    async file({ workItemId, submissionId, outputRevision, path: file }, signal) {
      const url = new URL(path + "/file", base);
      url.search = new URLSearchParams({ workItemId, submissionId, outputRevision, path: file }).toString();
      const response = await request(url, signal);
      const type = response.headers.get("content-type")?.split(";")[0];
      const format = reviewFormat(file);
      if (!format || (type !== format.mime && !(format.kind === "model3d" && type === "application/octet-stream"))) throw bad();
      return receive(response, format.kind === "studio" ? STUDIO_RECIPE_BYTES : 128 * 1024 * 1024);
    },
  };
}
