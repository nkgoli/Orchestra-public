/** Bind review reads and decisions to the current authenticated project. Model files stay inert until the isolated viewer parses them. */
import type { ReviewCommand, ReviewLibrary, ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import type { ConnectionBootstrap } from "../shell/ports.js";

/** Reviewers can access exact submitted bytes. A display path alone never authorizes a read. */
export interface ArtifactReviewPort {
  list(signal: AbortSignal): Promise<ReviewLibrary>;
  decide(command: ReviewCommand, signal: AbortSignal): Promise<ReviewLibrary>;
  file(source: ReviewSource, signal: AbortSignal): Promise<ArrayBuffer>;
}

const bad = () => new Error("The review response is incomplete. Refresh the library.");
const id = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/u.test(value);
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const coordinate = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,511}$/u.test(value);
const sourceValid = (value: ReviewSource) => value && coordinate(value.workItemId) && coordinate(value.submissionId) &&
  digest(value.outputRevision) && typeof value.path === "string" && /\.glb$/iu.test(value.path);
const vector = (values: unknown) => Array.isArray(values) && values.length === 3 && values.every(Number.isFinite);

function parse(value: unknown): ReviewLibrary {
  const library = value as ReviewLibrary;
  if (!library || !Number.isSafeInteger(library.version) || library.version < 0 ||
    !Array.isArray(library.assets) || !Array.isArray(library.candidates)) throw bad();
  for (const candidate of library.candidates) {
    if (!sourceValid(candidate) || typeof candidate.title !== "string") throw bad();
  }
  for (const asset of library.assets) {
    if (!asset || !id(asset.id) || typeof asset.name !== "string" || asset.kind !== "model3d" ||
        !Array.isArray(asset.revisions) || !asset.revisions.length || !Array.isArray(asset.feedback)) throw bad();
    for (const revision of asset.revisions) {
      if (!sourceValid(revision) || !digest(revision.sha256) || !Number.isSafeInteger(revision.revision)) throw bad();
    }
    for (const note of asset.feedback) {
      const point = note?.point;
      if (!note || typeof note.text !== "string" || !Number.isSafeInteger(note.revision) ||
        (point !== undefined && (!point || typeof point.objectId !== "string" || !vector(point.position) ||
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
  async function request(url: URL, signal: AbortSignal, body?: ReviewCommand): Promise<Response> {
    const response = await fetcher(url, { signal, redirect: "error", credentials: "omit", cache: "no-store",
      method: body ? "POST" : "GET", headers: { "X-Orchestra-Session": bootstrap.sessionAuthorization,
        ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) {
      if (response.status === 409) throw new Error("Review changed. Refresh the library and check the version before continuing.");
      if (response.status === 413) throw new Error("This file exceeds the preview limit. Check Output media size in Settings.");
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
    decide: (body, signal) => library(signal, body),
    async file({ workItemId, submissionId, outputRevision, path: file }, signal) {
      const url = new URL(path + "/file", base);
      url.search = new URLSearchParams({ workItemId, submissionId, outputRevision, path: file }).toString();
      const response = await request(url, signal);
      const type = response.headers.get("content-type")?.split(";")[0];
      const model = /\.glb$/iu.test(file);
      if (!type || !(model ? ["model/gltf-binary", "application/octet-stream"] : ["image/png", "image/jpeg", "image/webp"]).includes(type)) throw bad();
      return receive(response, (model ? 128 : 16) * 1024 * 1024);
    },
  };
}
