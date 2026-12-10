/** Observe the user-run Ollama server and public cloud inventory for shared OpenCode routing. Discovery retains exact IDs and marks quality unverified; persisted evaluation evidence is managed separately. */
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { arch, cpus, platform, totalmem } from "node:os";
import { dirname, join } from "node:path";

import type { CodingAgentReadinessModel } from "../../ports/index.js";
import { createOllamaLocalAgentProfile } from "./coding-agent-profile.js";
import {
  validateLocalModelAgentAdmissions,
  type LocalModelAgentAdmission,
  type LocalModelWorkerHardwareBinding,
} from "./local-model-admission.js";

export const LOCAL_MODEL_ADMISSIONS_SCHEMA =
  "orchestra.local-model-admissions.v1";
export const OLLAMA_LOCAL_POLICY_VERSION =
  "installed-acp-local-model-v2";
export const OLLAMA_LOCAL_QUALITY_SUITE_ID =
  "orchestra.local-consultant.feature-handoff.v1";
export const OLLAMA_OPEN_CODE_HARNESS_VERSION = "2.0.30";
/** The user-run Ollama server Orchestra connects to. */
export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_BASE_URL = OLLAMA_DEFAULT_BASE_URL;
const CLOUD_CATALOG_URL = "https://ollama.com/api/tags";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 128;

type FetchPort = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Legacy type name; an observed route is not a quality certification. */
export interface AdmittedOllamaLocalModel {
  readonly modelId: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly providerVersion: string;
  readonly contextWindowTokens: number | null;
  readonly quality: "unverified";
  readonly admission?: never;
  readonly configurationDigest: string;
  readonly imageInput: boolean;
}

export interface OllamaLocalModelCatalogSnapshot {
  readonly state: "available" | "notInstalled" | "unavailable";
  readonly reason:
    | "authenticated"
    | "notInstalled"
    | "statusUnreadable";
  readonly statusDetail?: string;
  readonly providerVersion?: string;
  readonly models: readonly CodingAgentReadinessModel[];
  readonly admitted: readonly AdmittedOllamaLocalModel[];
}

export interface OllamaLocalModelCatalogOptions {
  readonly dataRoot: string;
  readonly nodeExecutable: string;
  readonly baseUrl?: string;
  readonly fetch?: FetchPort;
  readonly now?: () => string;
}

export interface ObservedLocalModelWorkerHardware {
  readonly binding: LocalModelWorkerHardwareBinding;
  readonly evidence: LocalModelAgentAdmission["evidence"]["hardware"];
}

/**
 * Discovers the user's Ollama server, including cloud-backed model identifiers.
 * Optional benchmark records never determine whether a model can execute.
 */
export class OllamaLocalModelCatalog {
  readonly #options: OllamaLocalModelCatalogOptions;
  readonly #fetch: FetchPort;
  readonly #base: URL;
  #snapshot: OllamaLocalModelCatalogSnapshot = {
    state: "notInstalled",
    reason: "notInstalled",
    models: [],
    admitted: [],
  };
  #refreshing: Promise<OllamaLocalModelCatalogSnapshot> | undefined;
  #cloudInventory: readonly ObservedOllamaModel[] = [];

  /** Validate the loopback endpoint and retain discovery dependencies without starting a model server. */
  constructor(options: OllamaLocalModelCatalogOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#base = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  }

  /** Return an isolated copy of the last observed inventory and availability. */
  snapshot(): OllamaLocalModelCatalogSnapshot {
    return structuredClone(this.#snapshot);
  }

  /** Passive startup liveness only: no inventory, metadata, authentication or inference request. */
  async probeServer(signal?: AbortSignal): Promise<"available" | "unavailable" | "rejected"> {
    try {
      readVersion(await this.#requestJson("/api/version", signal === undefined ? undefined : { signal }, 3_000));
      return "available";
    } catch (error) {
      return error instanceof OllamaDiscoveryHttpError && error.status < 500 && error.status !== 429 ? "rejected" : "unavailable";
    }
  }

  /** Share one refresh across callers and clear its pending slot after settlement. */
  refresh(): Promise<OllamaLocalModelCatalogSnapshot> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  /** Look up the exact observed route; the historical method name does not imply quality certification. */
  admitted(modelId: string): AdmittedOllamaLocalModel | undefined {
    const model = this.#snapshot.admitted.find(
      (candidate) => candidate.modelId === modelId,
    );
    return model === undefined ? undefined : structuredClone(model);
  }

  /** Construct an OpenCode profile from current route identities and their configuration digests. */
  profile() {
    return createOllamaLocalAgentProfile({
      program: this.#options.nodeExecutable,
      harnessVersion: OLLAMA_OPEN_CODE_HARNESS_VERSION,
      models: this.#snapshot.admitted.map((model) => ({
        id: model.modelId,
        configurationDigest: model.configurationDigest,
      })),
    });
  }

  /** Merge public and installed inventories, enrich metadata without inference, and retain prior observations with an outage status on failure. */
  async #refresh(): Promise<OllamaLocalModelCatalogSnapshot> {
    try {
      const [inventory, providerVersion] = await Promise.all([
        this.#requestJson("/api/tags", undefined, 3_000),
        this.#requestJson("/api/version", undefined, 3_000),
      ]);
      const version = readVersion(providerVersion);
      const installedModels = readInventory(inventory);
      let cloudFailure: string | undefined;
      try {
        // Public inventory only: Ollama keeps custody of cloud authentication and inference.
        this.#cloudInventory = readInventory(await this.#requestJson(CLOUD_CATALOG_URL, undefined, 5_000), true);
      } catch (error) {
        cloudFailure = `Cloud model discovery failed: ${discoveryError(error)}${this.#cloudInventory.length > 0 ? " Previously discovered cloud models are retained." : ""}`;
      }
      const observedModels = [...new Map([
        ...this.#cloudInventory.map((model) => [model.name, model] as const),
        // Keep every installed ID unchanged, including legacy cloud aliases.
        ...installedModels.map((model) => [model.name, model] as const),
      ]).values()].sort((left, right) => left.name.localeCompare(right.name));
      // Metadata reads do not run inference or require local artifact/hardware proof.
      const entries = await Promise.all(observedModels.map(async (model) => {
        let detail: Record<string, unknown> = {};
        let statusDetail: string | undefined;
        try {
          detail = record(await this.#requestJson("/api/show", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: model.name }),
          }, 5_000));
        } catch (error) {
          statusDetail = `Model metadata unavailable: ${discoveryError(error)}`;
        }
        const cloud = model.cloud === true || typeof detail["remote_model"] === "string" ||
          model.name.endsWith("-cloud") || model.name.endsWith(":cloud");
        const info = isRecord(detail["model_info"]) ? detail["model_info"] : {};
        const architecture = info["general.architecture"];
        const capacity = typeof architecture === "string" ? info[`${architecture}.context_length`] : undefined;
        // A local model's maximum capacity does not prove the server's configured num_ctx.
        const contextWindowTokens = contextFromParameters(detail["parameters"]) ||
          (cloud && typeof capacity === "number" && Number.isSafeInteger(capacity) && capacity > 0 ? capacity : null);
        const capabilities = detail["capabilities"];
        const tools = Array.isArray(capabilities) ? capabilities.includes("tools") : undefined;
        const imageInput = Array.isArray(capabilities) && capabilities.includes("vision");
        const notes = [statusDetail,
          contextWindowTokens === null ? "Context limit not reported; Ollama will enforce its configured limit." : undefined,
          tools === false ? "Ollama reports no tool support; agent tool calls may fail." :
            tools === undefined ? "Tool support not reported by Ollama." : undefined,
        ].filter((value): value is string => value !== undefined);
        const route: AdmittedOllamaLocalModel = {
          modelId: model.name, label: model.name, baseUrl: this.#base.toString(),
          providerVersion: version, contextWindowTokens, quality: "unverified",
          imageInput,
          configurationDigest: digest({ model: model.name, manifest: model.digest ?? null, contextWindowTokens, imageInput }),
        };
        const observation: CodingAgentReadinessModel = {
          id: model.name, label: model.name, availability: "admitted",
          ...(cloud ? { hosting: "cloud" as const } : statusDetail === undefined ? { hosting: "local" as const } : {}),
          ...(contextWindowTokens === null ? {} : { contextWindowTokens }),
          ...(notes.length === 0 ? {} : { statusDetail: notes.join(" ").slice(0, 1024) }),
        };
        return { route, observation };
      }));
      this.#snapshot = {
        state: "available", reason: "authenticated", providerVersion: version,
        ...(cloudFailure !== undefined ? { statusDetail: cloudFailure.slice(0, 1024) } :
          entries.length === 0 ? { statusDetail: "Connected to Ollama. No local or cloud models were discovered. Add a model in Ollama, then refresh." } : {}),
        models: entries.map(({ observation }) => observation),
        admitted: entries.map(({ route }) => route),
      };
    } catch (error) {
      // Retain the exact saved inventory during an outage; never pick another model.
      this.#snapshot = { ...this.#snapshot, state: "unavailable", reason: "statusUnreadable",
        statusDetail: discoveryError(error) };
    }
    return this.snapshot();
  }

  /** Read bounded JSON under a request timeout with redirects disabled and bounded user-facing rejection detail. */
  async #requestJson(
    path: string,
    init: RequestInit | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    const response = await this.#fetch(new URL(path, this.#base.origin), {
      ...init,
      signal: init?.signal == null ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]),
      redirect: "error",
    });
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
      await response.body?.cancel("OLLAMA_DISCOVERY_RESPONSE_TOO_LARGE").catch(
        () => undefined,
      );
      throw new Error("OLLAMA_DISCOVERY_RESPONSE_TOO_LARGE");
    }
    const bytes = await readBoundedResponse(response, MAX_RESPONSE_BYTES);
    const text = new TextDecoder().decode(bytes);
    if (!response.ok) {
      let detail = "";
      try { const body = JSON.parse(text); if (typeof body?.error === "string") detail = body.error.slice(0, 768); } catch { /* Non-JSON error bodies are not provider diagnostics. */ }
      throw new OllamaDiscoveryHttpError(response.status, `Ollama HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    return JSON.parse(text);
  }
}

/** Keep an actual HTTP refusal distinct from a server that has not started listening. */
class OllamaDiscoveryHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Enforce the actual streamed byte limit and release the reader even when the body is rejected. */
async function readBoundedResponse(
  response: Response,
  maximumBytes: number,
): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel("OLLAMA_DISCOVERY_RESPONSE_TOO_LARGE").catch(
          () => undefined,
        );
        throw new Error("OLLAMA_DISCOVERY_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/** Locate Orchestra-owned evaluation records independently of the model server’s files. */
export function localModelAdmissionCatalogPath(dataRoot: string): string {
  return join(dataRoot, "agent-runtime", "local-model-admissions.json");
}

/** Treat a missing catalog as empty and validate bounded schema/content bindings before returning evidence. */
export async function readLocalModelAdmissions(
  dataRoot: string,
): Promise<readonly LocalModelAgentAdmission[]> {
  const path = localModelAdmissionCatalogPath(dataRoot);
  const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (bytes === undefined) return [];
  if (bytes.byteLength > 512 * 1024) {
    throw new Error("LOCAL_MODEL_ADMISSION_CATALOG_TOO_LARGE");
  }
  const payload = record(JSON.parse(bytes.toString("utf8")));
  if (
    payload["schemaVersion"] !== LOCAL_MODEL_ADMISSIONS_SCHEMA ||
    !Array.isArray(payload["admissions"]) ||
    payload["admissions"].length > 64
  ) {
    throw new Error("LOCAL_MODEL_ADMISSION_CATALOG_INVALID");
  }
  const admissions = payload["admissions"] as LocalModelAgentAdmission[];
  validateLocalModelAgentAdmissions(admissions);
  return structuredClone(admissions);
}

/** Replace the exact evaluation selector through a temporary-file rename; other model evaluations remain in the catalog. */
export async function upsertLocalModelAdmission(input: {
  readonly dataRoot: string;
  readonly admission: LocalModelAgentAdmission;
}): Promise<string> {
  validateLocalModelAgentAdmissions([input.admission]);
  const existing = await readLocalModelAdmissions(input.dataRoot);
  const admissions = [
    ...existing.filter(
      (candidate) =>
        !(
          candidate.provider === input.admission.provider &&
          candidate.modelId === input.admission.modelId &&
          candidate.harnessId === input.admission.harnessId &&
          candidate.harnessVersion === input.admission.harnessVersion &&
          candidate.policyVersion === input.admission.policyVersion
        ),
    ),
    input.admission,
  ];
  validateLocalModelAgentAdmissions(admissions);
  const path = localModelAdmissionCatalogPath(input.dataRoot);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporary,
      `${JSON.stringify({
        schemaVersion: LOCAL_MODEL_ADMISSIONS_SCHEMA,
        admissions,
      })}\n`,
      { encoding: "utf8", flag: "wx" },
    );
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return path;
}

interface ObservedOllamaModel {
  readonly name: string;
  readonly digest?: string;
  readonly cloud?: true;
}

/** Validate bounded provider inventory and optional digests, preserving installed IDs and qualifying public cloud IDs with their source selector. */
function readInventory(value: unknown, cloud = false): readonly ObservedOllamaModel[] {
  const payload = record(value);
  if (!Array.isArray(payload["models"]) || payload["models"].length > MAX_MODELS) {
    throw new Error("OLLAMA_MODEL_INVENTORY_INVALID");
  }
  const seen = new Set<string>();
  return payload["models"].map((candidate) => {
    const model = record(candidate);
    if (
      typeof model["name"] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(model["name"]) ||
      (model["digest"] !== undefined && model["digest"] !== "" &&
        (typeof model["digest"] !== "string" || !(cloud ? /^(?:[a-f0-9]{12}|[a-f0-9]{64})$/u : /^(?:sha256:)?[a-f0-9]{64}$/u).test(model["digest"]))) ||
      seen.has(model["name"])
    ) {
      throw new Error("OLLAMA_MODEL_INVENTORY_INVALID");
    }
    seen.add(model["name"]);
    // :cloud is Ollama's explicit source selector, also after an existing size/version tag.
    const name = cloud && !model["name"].endsWith(":cloud") ? `${model["name"]}:cloud` : model["name"];
    if (name.length > 128) throw new Error("OLLAMA_MODEL_INVENTORY_INVALID");
    return { name, ...(cloud ? { cloud: true as const } : {}),
      ...(typeof model["digest"] === "string" && model["digest"] !== "" ? { digest: model["digest"] } : {}) };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

/** Require a bounded semantic-version-shaped provider version before recording the snapshot. */
function readVersion(value: unknown): string {
  const version = record(value)["version"];
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/u.test(version)
  ) {
    throw new Error("OLLAMA_VERSION_INVALID");
  }
  return version;
}

/** Fingerprint observed CPU/platform/memory facts while leaving accelerator facts explicitly unknown. */
export function observeLocalModelWorkerHardware(): ObservedLocalModelWorkerHardware {
  const observed = {
    platform: platform(),
    architecture: arch(),
    logicalProcessors: cpus().length,
    memoryBytes: totalmem(),
    acceleratorModel: null,
    acceleratorMemoryBytes: null,
  };
  const evidenceDigest = digest(observed);
  const profileId = `worker:${evidenceDigest.slice("sha256:".length, "sha256:".length + 32)}`;
  return {
    binding: { profileId, evidenceDigest },
    evidence: {
      profileId,
      evidenceDigest,
      requirements: {
        memoryBytes: Math.min(observed.memoryBytes, 16 * 1024 ** 3),
        acceleratorMemoryBytes: null,
      },
      observed,
    },
  };
}

/** Read an explicit positive num_ctx setting; zero means it was not reported. */
function contextFromParameters(value: unknown): number {
  if (typeof value !== "string") return 0;
  const match = /(?:^|\n)num_ctx\s+(\d+)(?:\n|$)/u.exec(value);
  const parsed = Number(match?.[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** Fingerprint the constructed route or hardware observation for exact evidence binding. */
function digest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex")}`;
}

/** Require an unauthenticated 127.0.0.1 HTTP v1 endpoint without query or fragment. */
function validateBaseUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "" ||
    url.password !== "" ||
    !/^\/v1\/?$/u.test(url.pathname) ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("OLLAMA_ENDPOINT_INVALID");
  }
  return url;
}

/** Reject malformed provider objects rather than interpreting primitives as metadata. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("OLLAMA_DISCOVERY_RESPONSE_INVALID");
  }
  return value as Record<string, unknown>;
}

/** Bounded provider-facing detail. Never send this content to operational logs. */
function discoveryError(error: unknown): string {
  if (!(error instanceof Error)) return "Ollama discovery failed.";
  const cause = error.cause;
  const code = isRecord(cause) && typeof cause["code"] === "string" ? ` (${cause["code"]})` : "";
  return `${error.message}${code}`.slice(0, 1024)
    .replace(/(Bearer\s+)[^\s"']+/giu, "$1[redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*)[^\s,;]+/giu, "$1[redacted]").slice(0, 1024);
}

/** Recognize optional object metadata without throwing when it is absent. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
