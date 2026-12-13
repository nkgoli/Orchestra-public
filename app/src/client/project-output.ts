/** Reads published text or media through authenticated loopback HTTP. Submitted output references pin a revision; attempt-scoped reads use a separate coordinate. */
import type { OutputFileContent, OutputMediaContent } from "../core/workspace-tabs.js";
import { type SubmittedOutputReference } from "../core/project-output.js";
import { validateSubmittedOutputReference } from "@orchestra/schemas/wire/records";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { serviceRequestFailure } from "./service-request-error.js";

type FetchPort = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Read-only client for files explicitly published in a project's output root. */
export class ProjectOutputClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: FetchPort;

  /** Validates the local service bootstrap and retains the explicit session credential. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchPort: FetchPort = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    if (
      this.#base.protocol !== "http:" ||
      this.#base.hostname !== "127.0.0.1" ||
      bootstrap.sessionAuthorization.length < 16
    ) {
      throw new Error("PROJECT_OUTPUT_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Reads one output path, rejecting mixed submission/attempt coordinates and validating media type and exact streamed byte count. */
  async read(
    projectId: string,
    relativePath: string,
    signal?: AbortSignal,
    agentAttemptId?: string,
    output?: SubmittedOutputReference,
  ): Promise<OutputFileContent | OutputMediaContent> {
    const expectedMedia = mediaTypeForPath(relativePath);
    if ((expectedMedia === "video/mp4" || expectedMedia === "model/stl") && output === undefined) throw new Error("PROJECT_OUTPUT_REFERENCE_INVALID");
    if (output !== undefined) {
      validateSubmittedOutputReference(output);
      if (agentAttemptId !== undefined) throw new Error("PROJECT_OUTPUT_REFERENCE_INVALID");
    }
    const url = new URL(expectedMedia === undefined ? "/projects/output-file" : "/projects/output-file/media", this.#base);
    url.searchParams.set("projectId", identifier(projectId));
    url.searchParams.set("relativePath", outputPath(relativePath));
    if (output !== undefined) {
      url.searchParams.set("workItemId", output.workItemId);
      url.searchParams.set("submissionId", output.submissionId);
      url.searchParams.set("outputRevision", output.outputRevision);
    }
    if (agentAttemptId !== undefined) {
      url.searchParams.set("agentAttemptId", identifier(agentAttemptId));
    }
    const response = await this.#fetch(url, {
      method: "GET",
      headers: {
        Accept: expectedMedia ?? "application/json",
        "X-Orchestra-Session": this.#session,
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      throw serviceRequestFailure(response, response.status === 413 ? "PROJECT_OUTPUT_TOO_LARGE"
        : response.status === 415 ? "PROJECT_OUTPUT_MEDIA_UNSUPPORTED"
        : response.status === 409 ? "PROJECT_OUTPUT_CHANGED" : "PROJECT_OUTPUT_REQUEST_REFUSED");
    }
    if (expectedMedia !== undefined) {
      const size = response.headers.get("content-length");
      if (response.headers.get("content-type") !== expectedMedia || size === null || !/^\d+$/u.test(size)) {
        await response.body?.cancel().catch(() => undefined);
        throw invalid();
      }
      const byteLength = Number(size);
      // ADR-327: the service applies the human's media size; this caps a response at the largest one a person can set.
      if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > 128 * 1_048_576 || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        throw invalid();
      }
      const bytes = new Uint8Array(byteLength);
      const reader = response.body.getReader();
      let offset = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          if (offset + part.value.byteLength > byteLength) throw invalid();
          bytes.set(part.value, offset);
          offset += part.value.byteLength;
        }
        if (offset !== byteLength) throw invalid();
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      return { kind: "media", relativePath, mediaType: expectedMedia, bytes, byteLength, truncated: false };
    }
    const value = object(await response.json());
    return {
      relativePath: outputPath(value["relativePath"]),
      content: outputText(value["content"]),
      mediaType: text(value["mediaType"]),
      language: text(value["language"]),
      byteLength: nonnegativeInteger(value["byteLength"]),
      truncated: bool(value["truncated"]),
    };
  }
}

/** Selects the binary endpoint for supported image, PDF, submitted video and STL extensions. */
function mediaTypeForPath(path: string): OutputMediaContent["mediaType"] | undefined {
  switch (path.split(".").at(-1)?.toLowerCase()) {
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "pdf": return "application/pdf";
    case "mp4": return "video/mp4";
    case "stl": return "model/stl";
    default: return undefined;
  }
}

/** Requires a JSON object before reading the text-output response fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Bounds project and attempt identifiers before placing them in the request query. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Bounds the path string and rejects NUL; filesystem containment remains enforced by the service. */
function outputPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1_024 ||
    value.includes("\0")
  ) {
    throw invalid();
  }
  return value;
}

/** Caps the decoded text field at the largest text preview a person can set (ADR-327). */
function outputText(value: unknown): string {
  if (typeof value !== "string" || value.length > 16 * 1_048_576) throw invalid();
  return value;
}

/** Requires bounded nonempty media-type and language metadata. */
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw invalid();
  }
  return value;
}

/** Rejects invalid or negative response byte counts. */
function nonnegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid();
  return value as number;
}

/** Requires an explicit truncation flag instead of coercing response data. */
function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalid();
  return value;
}

/** Produces the closed response-validation error used by output consumers. */
function invalid(): Error {
  return new Error("PROJECT_OUTPUT_RESPONSE_INVALID");
}
