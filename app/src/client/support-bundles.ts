/** Request a bounded diagnostic bundle preview and validate its export identity and coverage before presenting it for saving. */
import type {
  SupportBundleClientPort,
  SupportBundlePreview,
  SupportBundlePreviewOutcome,
  SupportBundleScope,
} from "../core/support-bundle.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

const REASONS = new Set([
  "SUPPORT_SCOPE_TOO_LARGE",
  "SUPPORT_BUNDLE_TOO_LARGE",
  "DIAGNOSTIC_RECORD_UNAVAILABLE",
]);

/** HTTP adapter for previewing the diagnostic archive; saving its bytes is a separate shell operation. */
export class SupportBundleClient implements SupportBundleClientPort {
  readonly #bootstrap: ConnectionBootstrap;
  readonly #fetch: typeof fetch;

  /** Retain the supplied bootstrap and injectable fetch transport for support-preview requests. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#bootstrap = bootstrap;
    this.#fetch = fetchImplementation;
  }

  /** Submit the selected diagnostic scope without cookies or redirects, then parse a ready preview or typed refusal. */
  async preview(
    scope: SupportBundleScope,
    signal?: AbortSignal,
  ): Promise<SupportBundlePreviewOutcome> {
    const response = await this.#fetch(
      new URL("diagnostics/support-bundle/preview", this.#bootstrap.serviceBaseUrl),
      {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-orchestra-session": this.#bootstrap.sessionAuthorization,
        },
        body: JSON.stringify({ scope }),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (!response.ok) throw new Error("SUPPORT_BUNDLE_PREVIEW_FAILED");
    return parseOutcome(await response.json());
  }
}

/** Accept only ready previews or recognized refusal reasons with a bounded exceeded-limit list. */
function parseOutcome(value: unknown): SupportBundlePreviewOutcome {
  const body = object(value);
  if (body["status"] === "ready") {
    return { status: "ready", preview: parsePreview(body["preview"]) };
  }
  if (body["status"] !== "refused" || !REASONS.has(body["reasonCode"] as string)) {
    throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  }
  const exceeded = body["exceeded"] === undefined
    ? undefined
    : stringArray(body["exceeded"], 8, 64);
  return {
    status: "refused",
    reasonCode: body["reasonCode"] as Exclude<SupportBundlePreviewOutcome, { status: "ready" }>["reasonCode"],
    ...(exceeded === undefined ? {} : { exceeded }),
  };
}

/** Validate archive/selection hashes, observed times, counts and bounded category labels without reading archive content. */
function parsePreview(value: unknown): SupportBundlePreview {
  const body = object(value);
  const traceId = body["traceId"] === undefined ? undefined : text(body["traceId"], 128);
  return {
    diagnosticId: text(body["diagnosticId"], 128),
    ...(traceId === undefined ? {} : { traceId }),
    from: instant(body["from"]),
    to: instant(body["to"]),
    windowMinutes: integer(body["windowMinutes"], 1),
    maxRecords: integer(body["maxRecords"], 1),
    linkDepth: integer(body["linkDepth"], 0),
    maxSegments: integer(body["maxSegments"], 1),
    records: integer(body["records"], 0),
    omittedRecords: integer(body["omittedRecords"], 0),
    segments: integer(body["segments"], 0),
    archiveBytes: integer(body["archiveBytes"], 1),
    archiveSha256: hash(body["archiveSha256"]),
    selectionSha256: hash(body["selectionSha256"]),
    previewedAt: instant(body["previewedAt"]),
    includedCategories: stringArray(body["includedCategories"], 32, 64),
    omittedCategories: stringArray(body["omittedCategories"], 32, 64),
    retentionNotice: text(body["retentionNotice"], 512),
  };
}

/** Require a non-null object for each support response envelope. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  }
  return value as Record<string, unknown>;
}

/** Require a nonempty field within its preview-specific text limit. */
function text(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  }
  return value;
}

/** Require a bounded parseable timestamp, preserving the service representation. */
function instant(value: unknown): string {
  const result = text(value, 64);
  if (Number.isNaN(Date.parse(result))) throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  return result;
}

/** Validate safe counts and limits against their nonnegative or positive minimum. */
function integer(value: unknown, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  }
  return value as number;
}

/** Require the exact lowercase SHA-256 representation used to identify the previewed archive and selection. */
function hash(value: unknown): string {
  const result = text(value, 64);
  if (!/^[a-f0-9]{64}$/u.test(result)) throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  return result;
}

/** Validate both category count and per-entry text length. */
function stringArray(value: unknown, maximumItems: number, maximumLength: number): readonly string[] {
  if (
    !Array.isArray(value)
    || value.length > maximumItems
    || value.some((item) => typeof item !== "string" || item.length > maximumLength)
  ) {
    throw new Error("SUPPORT_BUNDLE_RESPONSE_INVALID");
  }
  return value as string[];
}
