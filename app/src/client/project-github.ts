/** Connect and inspect project-scoped GitHub bindings through authenticated loopback requests, retaining caller retry identity and validating version advancement. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import {
  gitHubMutation, gitHubProjectId, validateProjectGitHubProjection, validateGitHubCliAccount,
  type ProjectGitHubClientPort, type ProjectGitHubConnect, type ProjectGitHubMutation,
} from "../core/project-github.js";
import { serviceRequestFailure } from "./service-request-error.js";

const MAX_RESPONSE_BYTES = 32 * 1_024;

/** FR-GIT-006: exact scoped loopback commands; a retry retains caller-owned identity. */
export class ProjectGitHubClient implements ProjectGitHubClientPort {
  readonly #base: URL;

  /** Reject non-loopback or credential-bearing bootstrap locations and malformed session headers before sending GitHub commands. */
  constructor(private readonly bootstrap: ConnectionBootstrap, private readonly fetchPort: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    if (this.#base.protocol !== "http:" || this.#base.hostname !== "127.0.0.1" ||
      this.#base.username !== "" || this.#base.password !== "" || this.#base.pathname !== "/" || this.#base.search !== "" || this.#base.hash !== "" ||
      typeof bootstrap.sessionAuthorization !== "string" || bootstrap.sessionAuthorization.length < 16 || /[\r\n]/u.test(bootstrap.sessionAuthorization)) {
      throw new Error("PROJECT_GITHUB_BOOTSTRAP_INVALID");
    }
  }

  /** Read the current project binding without changing its connection. */
  load(projectId: string, signal?: AbortSignal) { return this.#projection(projectId, "", undefined, signal); }

  /** Read and validate the service-observed CLI account for the selected project. */
  async cliAccount(projectId: string, signal?: AbortSignal) {
    return validateGitHubCliAccount((await this.#request(projectId, "/cli-account", undefined, signal)).value);
  }

  /** Validate the explicit connection choice and retain its version and idempotency fences. */
  connect(projectId: string, input: ProjectGitHubConnect, signal?: AbortSignal) {
    return this.#projection(projectId, "/connect", gitHubMutation(input, true), signal);
  }

  /** Submit the version-bound disconnect decision without choosing a replacement account. */
  disconnect(projectId: string, input: ProjectGitHubMutation, signal?: AbortSignal) {
    return this.#projection(projectId, "/disconnect", gitHubMutation(input, false), signal);
  }
  /** Validate project identity and require successful mutations to advance beyond the submitted expected version. */
  async #projection(projectId: string, suffix: string, body?: ProjectGitHubMutation, signal?: AbortSignal) {
    const { value, response } = await this.#request(projectId, suffix, body, signal);
    const projection = validateProjectGitHubProjection(value, projectId);
    if (body !== undefined && projection.version <= body.expectedVersion) throw serviceRequestFailure(response, "PROJECT_GITHUB_STALE_RESPONSE");
    return projection;
  }
  /** Issue scoped GET/POST requests, reject redirects/non-JSON responses and strictly decode the bounded response. */
  async #request(projectId: string, suffix: string, body?: ProjectGitHubMutation, signal?: AbortSignal) {
    gitHubProjectId(projectId);
    signal?.throwIfAborted();
    const response = await this.fetchPort(new URL(`/projects/${encodeURIComponent(projectId)}/github${suffix}`, this.#base), {
      method: body === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", "X-Orchestra-Session": this.bootstrap.sessionAuthorization,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": body.idempotencyKey }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store", credentials: "omit", redirect: "error", signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, response.status === 409 ? "PROJECT_GITHUB_CONFLICT" : "PROJECT_GITHUB_REQUEST_REFUSED");
    }
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "PROJECT_GITHUB_RESPONSE_INVALID");
    }
    const bytes = await boundedResponse(response, signal);
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw serviceRequestFailure(response, "PROJECT_GITHUB_RESPONSE_INVALID"); }
    signal?.throwIfAborted();
    return { value: parsed, response };
  }
}

/** Read at most 32 KiB, cancel on errors or cancellation and release the stream reader before assembling bytes. */
async function boundedResponse(response: Response, signal?: AbortSignal): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw serviceRequestFailure(response, "PROJECT_GITHUB_RESPONSE_INVALID");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw serviceRequestFailure(response, "PROJECT_GITHUB_RESPONSE_TOO_LARGE");
      chunks.push(next.value);
    }
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
