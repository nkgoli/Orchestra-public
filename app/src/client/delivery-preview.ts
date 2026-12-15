/** Adapt Preview observation and explicit lifecycle commands to loopback HTTP, validating descriptors and capability URLs before they reach the native view. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type {
  DeliveryPreviewClientPort,
  DeliveryPreviewProjection,
} from "../core/delivery-preview.js";
import { serviceRequestFailure } from "./service-request-error.js";
import { parsePreviewSnapshot } from "./pointing.js";
import type { PreviewSnapshot } from "../core/pointing.js";

type FetchPort = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Authenticated loopback adapter for ADR-074's service-owned preview lifecycle. */
export class DeliveryPreviewClient implements DeliveryPreviewClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: FetchPort;

  /** Require the IPv4 loopback HTTP service and a minimum-length session credential before storing the injected transport. */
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
      throw new Error("DELIVERY_PREVIEW_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Read and validate the current service Preview projection, forwarding cancellation for this observation. */
  async observe(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<DeliveryPreviewProjection> {
    const url = new URL("/phase5/delivery-preview", this.#base);
    url.searchParams.set("projectId", identifier(projectId));
    return parseProjection(
      await this.#request(url, { method: "GET", signal }),
    );
  }

  /** Request a service-managed start and return its validated projection without assuming the application is already ready. */
  start(projectId: string): Promise<DeliveryPreviewProjection> {
    return this.#command("start", projectId);
  }

  /** Authorize a review by its pending decision only. The service selects the revision and files. */
  async review(projectId: string, approvalId: string): Promise<DeliveryPreviewProjection> {
    return parseProjection(await this.#request(new URL("/phase5/delivery-preview/review", this.#base), {
      method: "POST",
      body: JSON.stringify({ projectId: identifier(projectId), approvalId: identifier(approvalId) }),
    }));
  }

  /** Reconcile on demand, keeping unchanged sessions alive. */
  latest(projectId: string): Promise<DeliveryPreviewProjection> {
    return this.#command("latest", projectId);
  }

  /** Request an explicit managed restart for the identified project. */
  restart(projectId: string): Promise<DeliveryPreviewProjection> {
    return this.#command("restart", projectId);
  }

  /** Request an explicit managed stop and return the resulting lifecycle projection. */
  stop(projectId: string): Promise<DeliveryPreviewProjection> {
    return this.#command("stop", projectId);
  }

  /** ADR-498: the running page drawn at the pane's size, at the path the WebView shows, read strictly. */
  async snapshot(projectId: string, request: { readonly width: number; readonly height: number; readonly path?: string }, signal?: AbortSignal):
    Promise<PreviewSnapshot> {
    const size = (value: number) => {
      const whole = Math.round(value);
      if (!Number.isFinite(value) || whole < 200 || whole > 4096) throw new Error("DELIVERY_PREVIEW_SNAPSHOT_INVALID");
      return String(whole);
    };
    const url = new URL("/phase5/delivery-preview/snapshot", this.#base);
    url.searchParams.set("projectId", identifier(projectId));
    url.searchParams.set("width", size(request.width));
    url.searchParams.set("height", size(request.height));
    if (request.path !== undefined) url.searchParams.set("path", request.path);
    const body = await this.#request(url, { method: "GET", ...(signal === undefined ? {} : { signal }) }) as { readonly snapshot?: unknown } | null;
    return parsePreviewSnapshot(body?.snapshot);
  }

  /** Post the bounded project identifier to the selected lifecycle operation and validate its response. */
  async #command(
    operation: "start" | "restart" | "stop" | "latest",
    projectId: string,
  ): Promise<DeliveryPreviewProjection> {
    return parseProjection(
      await this.#request(
        new URL(`/phase5/delivery-preview/${operation}`, this.#base),
        {
          method: "POST",
          body: JSON.stringify({ projectId: identifier(projectId) }),
        },
      ),
    );
  }

  /** Preserve non-success service responses as request failures before decoding successful JSON. */
  async #request(url: URL, init: RequestInit): Promise<unknown> {
    const response = await this.#rawRequest(url, init);
    if (!response.ok) {
      throw serviceRequestFailure(
        response,
        "DELIVERY_PREVIEW_REQUEST_REFUSED",
      );
    }
    return await response.json() as unknown;
  }

  /** Apply session authorization and prohibit cookie credentials, caching and redirects for every Preview request. */
  #rawRequest(url: URL, init: RequestInit): Promise<Response> {
    return this.#fetch(url, {
      ...init,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Orchestra-Session": this.#session,
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
  }
}

/** Validate lifecycle, bounded file/log inventories and optional descriptor data; ready state requires both descriptor and capability URL. */
export function parseProjection(value: unknown): DeliveryPreviewProjection {
  const item = record(value);
  const projectId = identifier(item["projectId"]);
  const state = item["state"];
  if (
    state !== "absent" &&
    state !== "preparing" &&
    state !== "starting" &&
    state !== "probing" &&
    state !== "ready" &&
    state !== "stopped" &&
    state !== "failed"
  ) {
    throw invalid();
  }
  const sessionGeneration = nonNegativeInteger(item["sessionGeneration"]);
  const files = stringArray(item["files"], 512).map(filePath);
  const logs = boundedArray(item["logs"], 200).map((candidate) => {
    const log = record(candidate);
    const stream = log["stream"];
    if (
      (stream !== "lifecycle" && stream !== "stderr") ||
      typeof log["observedAt"] !== "string" ||
      !Number.isFinite(Date.parse(log["observedAt"])) ||
      typeof log["message"] !== "string" ||
      log["message"].length > 4_096
    ) {
      throw invalid();
    }
    return {
      sequence: positiveInteger(log["sequence"]),
      observedAt: log["observedAt"],
      stream: stream as "lifecycle" | "stderr",
      message: log["message"],
    };
  });
  const descriptor = item["descriptor"] === undefined
    ? undefined
    : parseDescriptor(item["descriptor"]);
  const url = item["url"] === undefined
    ? undefined
    : previewUrl(item["url"]);
  if (state === "ready" && (descriptor === undefined || url === undefined)) {
    throw invalid();
  }
  return {
    projectId,
    state,
    sessionGeneration,
    files,
    logs,
    ...(descriptor === undefined ? {} : { descriptor }),
    ...(url === undefined ? {} : { url }),
    ...(item["reasonCode"] === undefined
      ? {}
      : { reasonCode: stableCode(item["reasonCode"]) }),
    ...(item["diagnosticId"] === undefined
      ? {}
      : { diagnosticId: identifier(item["diagnosticId"]) }),
  };
}

/** Admit static HTML or Node-web descriptors tied to an output digest, requiring the supported isolation fields for Node-web previews. */
function parseDescriptor(value: unknown): NonNullable<
  DeliveryPreviewProjection["descriptor"]
> {
  const item = record(value);
  const outputRevision = sha256(item["outputRevision"]);
  if (
    item["kind"] === "staticWeb" &&
    typeof item["entryPoint"] === "string" &&
    item["entryPoint"].length <= 256 &&
    /^[A-Za-z0-9][A-Za-z0-9._@ -]*\.[Hh][Tt][Mm][Ll]?$/u.test(item["entryPoint"])
  ) {
    return {
      kind: "staticWeb",
      entryPoint: item["entryPoint"],
      outputRevision,
    };
  }
  if (
    item["kind"] !== "nodeWeb" ||
    typeof item["packageRoot"] !== "string" ||
    typeof item["packageScript"] !== "string" ||
    typeof item["initialRoute"] !== "string" ||
    typeof item["readinessPath"] !== "string" ||
    (item["expectedStatusClass"] !== 2 && item["expectedStatusClass"] !== 3) ||
    (item["effectiveIsolationProfile"] !== "containerStrong" &&
      item["effectiveIsolationProfile"] !== "microvmHardened") ||
    typeof item["isolationMechanism"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(item["isolationMechanism"])
  ) {
    throw invalid();
  }
  return {
    kind: "nodeWeb",
    packageRoot: relativeDescriptorPath(item["packageRoot"]),
    packageScript: descriptorScript(item["packageScript"]),
    initialRoute: descriptorRoute(item["initialRoute"]),
    readinessPath: descriptorRoute(item["readinessPath"]),
    expectedStatusClass: item["expectedStatusClass"],
    outputRevision,
    effectiveIsolationProfile: item["effectiveIsolationProfile"],
    isolationMechanism: item["isolationMechanism"],
  };
}

/** Require the lowercase 64-character digest form used for output revisions. */
function sha256(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw invalid();
  }
  return value;
}

/** Admit the package root marker or bounded relative segments, excluding traversal, rooted paths and backslashes. */
function relativeDescriptorPath(value: string): string {
  if (
    value === "." ||
    (value.length <= 256 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value.split("/").every((segment) =>
        segment !== "" && segment !== "." && segment !== ".." &&
        /^[A-Za-z0-9._@-]+$/u.test(segment)
      ))
  ) {
    return value;
  }
  throw invalid();
}

/** Admit a bounded package-script name rather than arbitrary shell command text. */
function descriptorScript(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/u.test(value)) return value;
  throw invalid();
}

/** Require a bounded absolute-path route without an authority prefix, backslash, query or fragment. */
function descriptorRoute(value: unknown): string {
  if (
    typeof value === "string" &&
    value.length > 0 && value.length <= 512 && value.startsWith("/") &&
    !value.startsWith("//") && !value.includes("\\") &&
    !value.includes("?") && !value.includes("#")
  ) {
    return value;
  }
  throw invalid();
}

/** Require the loopback HTTP origin, explicit port and fixed capability-path shape without credentials, query or fragment. */
function previewUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) throw invalid();
  const parsed = new URL(value);
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !/^\/orchestra-preview\/[A-Za-z0-9_-]{32}\/$/u.test(parsed.pathname) ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw invalid();
  }
  return parsed.href;
}

/** Reject empty, oversized, rooted, drive-qualified and parent-traversal file references before exposing the inventory. */
function filePath(value: string): string {
  if (
    value.length > 512 ||
    value === "" ||
    value.startsWith("/") ||
    /^[A-Za-z]:/u.test(value) ||
    value.split("/").some((segment) => segment === "" || segment === "..")
  ) {
    throw invalid();
  }
  return value;
}

/** Require every member of a bounded collection to be a string before field-specific validation. */
function stringArray(value: unknown, max: number): readonly string[] {
  return boundedArray(value, max).map((candidate) => {
    if (typeof candidate !== "string") throw invalid();
    return candidate;
  });
}

/** Enforce an actual array and the field-specific maximum item count. */
function boundedArray(value: unknown, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return value;
}

/** Require a non-null object rather than accepting scalars or arrays as projection records. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Admit a bounded identifier alphabet for project and diagnostic coordinates. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Require the uppercase operational reason-code format rather than arbitrary error prose. */
function stableCode(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Z][A-Z0-9_]{2,63}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Admit a safe integer generation including the initial zero value. */
function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid();
  return value as number;
}

/** Admit a safe positive sequence number for an observed log entry. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw invalid();
  return value as number;
}

/** Return the shared malformed-projection error without copying rejected payload content. */
function invalid(): Error {
  return new Error("DELIVERY_PREVIEW_RESPONSE_INVALID");
}
