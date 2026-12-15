/** Read runtime availability for the model picker and signal desktop reconnects separately from full Settings discovery. */
import { parseModelControls } from "@orchestra/schemas/wire/runtime";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type {
  AutonomousCodingAgentModel,
  AutonomousCodingAgentReadiness,
  AutonomousCodingAgentReadinessPort,
} from "../core/coding-agent-readiness.js";
import { serviceRequestFailure } from "./service-request-error.js";

type FetchPort = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Project validated readiness observations and notify subscribers while a bounded startup scan settles. */
export class CodingAgentReadinessClient implements AutonomousCodingAgentReadinessPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: FetchPort;
  readonly #listeners = new Set<
    (observations: readonly AutonomousCodingAgentReadiness[]) => void
  >();
  #startupTimer: ReturnType<typeof setTimeout> | undefined;
  #startupPolls = 0;

  /** Require the authenticated IPv4 loopback bootstrap before issuing readiness requests. */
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
      throw new Error("CODING_AGENT_READINESS_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Read saved observations without requesting provider or model rediscovery. */
  observe(): Promise<readonly AutonomousCodingAgentReadiness[]> {
    return this.#request();
  }

  /** Register an observer and release startup polling when the last listener detaches. */
  subscribe(
    listener: (observations: readonly AutonomousCodingAgentReadiness[]) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        clearTimeout(this.#startupTimer);
        this.#startupTimer = undefined;
        this.#startupPolls = 0;
      }
    };
  }

  /** Request the explicit Settings discovery operation and publish its resulting observations. */
  refresh(): Promise<readonly AutonomousCodingAgentReadiness[]> {
    return this.#request("refresh");
  }

  /** Notify a connected service once. No catalog read, subscription or retry is required. */
  async reconnect(signal: AbortSignal): Promise<void> {
    const response = await this.#send("reconnect", signal);
    if (response.status !== 204) {
      throw serviceRequestFailure(response, "CODING_AGENT_RECONNECT_REFUSED");
    }
  }

  /** Retry a transient loopback read while the last response still said startup was active. */
  #scheduleStartupPoll(): void {
    if (this.#startupTimer !== undefined || this.#listeners.size === 0) return;
    const delayMs = this.#startupPolls++ < 12 ? 5_000 : 30_000;
    this.#startupTimer = setTimeout(() => {
      this.#startupTimer = undefined;
      void this.observe().catch(() => this.#scheduleStartupPoll());
    }, delayMs);
  }

  /** Send only to the authenticated loopback service without following redirects or forwarding cookies. */
  #send(action?: "refresh" | "reconnect", signal?: AbortSignal): Promise<Response> {
    const path = action === undefined ? "/runtime/coding-agents" : `/runtime/coding-agents/${action}`;
    return this.#fetch(new URL(path, this.#base), {
      method: action === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", "X-Orchestra-Session": this.#session },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
  }

  /** Follow the server's actual startup state; late agent and model probes must not strand a provisional snapshot. */
  async #request(action?: "refresh"): Promise<readonly AutonomousCodingAgentReadiness[]> {
    const response = await this.#send(action);
    if (!response.ok) {
      throw serviceRequestFailure(
        response,
        "CODING_AGENT_READINESS_REQUEST_REFUSED",
      );
    }
    const payload: unknown = await response.json();
    const discovering = record(payload)["discovering"] === true;
    const observations = parseReadiness(payload).map((observation) =>
      discovering && observation.discoveryState === undefined && observation.state === "notInstalled"
        ? { ...observation, startupPending: true }
        : observation);
    for (const listener of this.#listeners) listener(observations);
    // Follow the already-running startup scan. GET only reads saved observations;
    // provider/model discovery remains exclusive to explicit Settings refresh.
    if (discovering && this.#listeners.size > 0) {
      this.#scheduleStartupPoll();
    } else {
      clearTimeout(this.#startupTimer);
      this.#startupTimer = undefined;
      this.#startupPolls = 0;
    }
    return observations;
  }
}

/** Validate runtime routes, availability reasons and optional model catalogs before exposing them to the picker. */
function parseReadiness(
  value: unknown,
): readonly AutonomousCodingAgentReadiness[] {
  const envelope = record(value);
  if (!Array.isArray(envelope["runtimes"])) throw invalid();
  return envelope["runtimes"].map((candidate) => {
    const item = record(candidate);
    const runtimeKind = item["runtimeKind"];
    const executionBackendId = item["executionBackendId"];
    const connectionMode = item["connectionMode"];
    const state = item["state"];
    const reason = item["reason"];
    const discoveryState = item["discoveryState"];
    if (
      (runtimeKind !== "codex-cli" &&
        runtimeKind !== "claude-code-cli" &&
        runtimeKind !== "github-copilot-cli" &&
        runtimeKind !== "gemini-cli" &&
        runtimeKind !== "qwen-code-cli" &&
        runtimeKind !== "muse-code-cli" &&
        runtimeKind !== "grok-build-cli" &&
        runtimeKind !== "openrouter-api" &&
        runtimeKind !== "custom-api" &&
        runtimeKind !== "nvidia-kimi-api" &&
        runtimeKind !== "ollama-local") ||
      (state !== "available" &&
        state !== "notInstalled" &&
        state !== "loginRequired" &&
        state !== "unavailable") ||
      (reason !== "authenticated" &&
        reason !== "notInstalled" &&
        reason !== "loginRequired" &&
        reason !== "statusUnreadable" &&
        reason !== "acpUnsupported" &&
        reason !== "backendNotConfigured" &&
        reason !== "backendUnavailable" &&
        reason !== "modelQualificationRequired") ||
      (discoveryState !== undefined && discoveryState !== "notChecked" && discoveryState !== "checking" && discoveryState !== "checked") ||
      (executionBackendId !== undefined &&
        (typeof executionBackendId !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(executionBackendId))) ||
      (connectionMode !== undefined &&
        connectionMode !== "managedGateway" &&
        connectionMode !== "managedRuntime") ||
      (item["statusDetail"] !== undefined &&
        (typeof item["statusDetail"] !== "string" ||
          item["statusDetail"].length > 1024)) ||
      typeof item["displayName"] !== "string" ||
      (item["version"] !== undefined && typeof item["version"] !== "string") ||
      (item["configuredModel"] !== undefined &&
        (typeof item["configuredModel"] !== "string" ||
          item["configuredModel"].length === 0 ||
          item["configuredModel"].length > 128)) ||
      (item["models"] !== undefined && !Array.isArray(item["models"]))
    ) {
      throw invalid();
    }
    return {
      runtimeKind,
      ...(executionBackendId === undefined ? {} : { executionBackendId }),
      ...(connectionMode === undefined ? {} : { connectionMode }),
      displayName: item["displayName"],
      ...(discoveryState === undefined ? {} : { discoveryState }),
      ...(typeof item["statusDetail"] === "string"
        ? { statusDetail: item["statusDetail"] }
        : {}),
      state,
      reason,
      ...(item["version"] === undefined ? {} : { version: item["version"] }),
      ...(item["configuredModel"] === undefined
        ? {}
        : { configuredModel: item["configuredModel"] }),
      ...(item["models"] === undefined
        ? {}
        : { models: item["models"].map(parseModel) }),
    };
  });
}

/** Validate model identity and admission metadata without treating discovery as qualification. */
function parseModel(value: unknown): AutonomousCodingAgentModel {
  const model = record(value);
  const availability = model["availability"];
  const quality = model["quality"];
  const contextWindowTokens = model["contextWindowTokens"];
  const hosting = model["hosting"];
  if (
    (hosting !== undefined && hosting !== "local" && hosting !== "cloud") ||
    (model["statusDetail"] !== undefined &&
      (typeof model["statusDetail"] !== "string" ||
        model["statusDetail"].length > 1024)) ||
    typeof model["id"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(model["id"]) ||
    typeof model["label"] !== "string" ||
    model["label"].trim().length === 0 ||
    model["label"].length > 160 ||
    (availability !== "admitted" && availability !== "qualificationRequired") ||
    (quality !== undefined &&
      quality !== "certified" &&
      quality !== "experimental") ||
    (contextWindowTokens !== undefined &&
      (typeof contextWindowTokens !== "number" ||
        !Number.isSafeInteger(contextWindowTokens) ||
        contextWindowTokens <= 0))
  ) {
    throw invalid();
  }
  return {
    id: model["id"],
    ...(model["controls"] === undefined ? {} : { controls: parseModelControls(model["controls"]) }),
    ...(typeof model["statusDetail"] === "string"
      ? { statusDetail: model["statusDetail"] }
      : {}),
    label: model["label"],
    availability,
    ...(hosting === undefined ? {} : { hosting }),
    ...(quality === undefined ? {} : { quality }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
  };
}

/** Require an object envelope before inspecting readiness fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Create a content-free refusal for malformed readiness responses. */
function invalid(): Error {
  return new Error("CODING_AGENT_READINESS_RESPONSE_INVALID");
}
