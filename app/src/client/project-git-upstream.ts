/** Read or explicitly connect the selected local Git source through the service, requiring returned repository identity and generation to match the command. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import {
  projectGitUpstreamConnect, projectGitUpstreamId, validateProjectGitWorkspaceResponse,
  type ProjectGitUpstreamClientPort, type ProjectGitUpstreamConnect, type ProjectGitWorkspaceProjection,
} from "../core/project-git-upstream.js";
import { serviceRequestFailure } from "./service-request-error.js";

const MAX_RESPONSE_BYTES = 64 * 1_024;

/** FR-GIT-001/004/006: explicit local-source connection, never a fetch or integration. */
export class ProjectGitUpstreamClient implements ProjectGitUpstreamClientPort {
  readonly #base: URL;

  /** Require a clean IPv4 loopback base and a bounded-form session header before accepting workspace requests. */
  constructor(private readonly bootstrap: ConnectionBootstrap, private readonly fetchPort: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    if (this.#base.protocol !== "http:" || this.#base.hostname !== "127.0.0.1" ||
      this.#base.username !== "" || this.#base.password !== "" || this.#base.pathname !== "/" || this.#base.search !== "" || this.#base.hash !== "" ||
      typeof bootstrap.sessionAuthorization !== "string" || bootstrap.sessionAuthorization.length < 16 || /[\r\n]/u.test(bootstrap.sessionAuthorization)) {
      throw new Error("PROJECT_GIT_UPSTREAM_BOOTSTRAP_INVALID");
    }
  }

  /** Observe the current workspace binding, allowing a null result when none is connected. */
  load(projectId: string, signal?: AbortSignal) { return this.#request(projectId, undefined, signal); }

  /** Validate and submit the explicit local repository binding; this request performs no fetch or integration. */
  connect(projectId: string, input: ProjectGitUpstreamConnect, signal?: AbortSignal) {
    return this.#request(projectId, projectGitUpstreamConnect(input), signal);
  }
  /** A successful explicit connection must return a workspace binding. */
  #request(projectId: string, body: ProjectGitUpstreamConnect, signal?: AbortSignal): Promise<ProjectGitWorkspaceProjection>;
  /** A read may report that this project has no connected workspace. */
  #request(projectId: string, body: undefined, signal?: AbortSignal): Promise<ProjectGitWorkspaceProjection | null>;
  /** Validate the response contract and confirm the exact repository generation after connection, preserving typed conflict failures. */
  async #request(projectId: string, body?: ProjectGitUpstreamConnect, signal?: AbortSignal) {
    projectGitUpstreamId(projectId);
    signal?.throwIfAborted();
    const suffix = body === undefined ? "" : "/upstream/connect";
    const response = await this.fetchPort(new URL(`/projects/${encodeURIComponent(projectId)}/workspace${suffix}`, this.#base), {
      method: body === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", "X-Orchestra-Session": this.bootstrap.sessionAuthorization,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store", credentials: "omit", redirect: "error", signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, response.status === 409 ? "PROJECT_GIT_UPSTREAM_CONFLICT" : "PROJECT_GIT_UPSTREAM_REQUEST_REFUSED");
    }
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "PROJECT_GIT_UPSTREAM_RESPONSE_INVALID");
    }
    const bytes = await boundedResponse(response, signal);
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw serviceRequestFailure(response, "PROJECT_GIT_UPSTREAM_RESPONSE_INVALID"); }
    let workspace: ProjectGitWorkspaceProjection | null;
    try { workspace = validateProjectGitWorkspaceResponse(parsed, projectId); }
    catch { throw serviceRequestFailure(response, "PROJECT_GIT_UPSTREAM_CONTRACT_INVALID"); }
    if (body !== undefined && (workspace === null || workspace.repositoryId !== body.repositoryId || workspace.repositoryGeneration !== body.repositoryGeneration)) {
      throw serviceRequestFailure(response, "PROJECT_GIT_UPSTREAM_CONNECTION_UNCONFIRMED");
    }
    return workspace;
  }
}

/** Read the workspace response within 64 KiB and release or cancel its reader on every settlement path. */
async function boundedResponse(response: Response, signal?: AbortSignal): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw serviceRequestFailure(response, "PROJECT_GIT_UPSTREAM_RESPONSE_INVALID");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw serviceRequestFailure(response, "PROJECT_GIT_UPSTREAM_RESPONSE_TOO_LARGE");
      chunks.push(next.value);
    }
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
