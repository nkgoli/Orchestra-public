/** ACP host health and capability discovery. Host observations identify the adapter; Orchestra’s reviewed policy supplies its admitted tools, workspace permissions and optional local-model evidence. */
import { createHash } from "node:crypto";

import {
  AgentBackendError,
  AgentBackendInvariantError,
  validateAgentCapability,
  validateBackendHealth,
  type AgentCapability,
  type BackendHealth,
} from "../../domain/index.js";
import type { AgentBackend, ClockPort } from "../../ports/index.js";
import {
  AcpRuntimeHostClientError,
  ACP_RUNTIME_HOST_AGENTS,
  type AcpRuntimeHostAgent,
  type AcpRuntimeHostClientPort,
} from "./acp-runtime-host-client.js";
import {
  validateLocalModelAgentAdmissions,
  type LocalModelAgentAdmission,
} from "./local-model-admission.js";

export const ACP_RUNTIME_BACKEND_ID = "acp-runtime";
const systemClock: ClockPort = { now: () => new Date().toISOString() };

export interface AcpRuntimeHarnessPolicy {
  readonly version: string;
  readonly agent: AcpRuntimeHostAgent;
  readonly configuredModel?: string;
  readonly reasoningEffort?: string;
  readonly speed?: string;
  readonly quality: AgentCapability["quality"];
  readonly tools: readonly string[];
  readonly permissions: AgentCapability["permissions"];
  readonly approvalModes: AgentCapability["approvalModes"];
  readonly workspace: AgentCapability["workspace"];
  /** Effective configured window for any model route, independently of local admission. */
  readonly contextWindowTokens?: number | null;
  readonly localModel?: {
    readonly contextWindowTokens: number | null;
    readonly admission?: LocalModelAgentAdmission;
  };
}

export interface AcpRuntimeHostDiscoveryOptions {
  readonly client: AcpRuntimeHostClientPort;
  readonly policy: AcpRuntimeHarnessPolicy;
  readonly clock?: ClockPort;
}

type AgentBackendDiscovery = Pick<AgentBackend, "health" | "capabilities">;

/** Observation intersects with reviewed Orchestra policy; it grants nothing. */
export class AcpRuntimeHostDiscovery implements AgentBackendDiscovery {
  readonly #client: AcpRuntimeHostClientPort;
  readonly #policy: AcpRuntimeHarnessPolicy;
  readonly #clock: ClockPort;

  /** Validate and copy the reviewed harness policy, retaining the host client and observation clock. */
  constructor(options: AcpRuntimeHostDiscoveryOptions) {
    validatePolicy(options.policy);
    this.#client = options.client;
    this.#policy = structuredClone(options.policy);
    this.#clock = options.clock ?? systemClock;
  }

  /** Project host readiness with a fresh observation time, distinguishing authentication failure from general unavailability. */
  async health(): Promise<BackendHealth> {
    try {
      const payload = await this.#client.request<unknown>("health", {});
      const health: BackendHealth = {
        backendId: ACP_RUNTIME_BACKEND_ID,
        status:
          isRecord(payload) && payload.ready === true ? "ready" : "unavailable",
        checkedAt: this.#clock.now(),
        ...(isRecord(payload) && payload.ready === true
          ? {}
          : { reasonCode: "runtimeHostUnavailable" }),
      };
      validateBackendHealth(health);
      return health;
    } catch (error) {
      const health: BackendHealth = {
        backendId: ACP_RUNTIME_BACKEND_ID,
        status: "unavailable",
        checkedAt: this.#clock.now(),
        reasonCode:
          error instanceof AcpRuntimeHostClientError &&
          error.code === "AUTHENTICATION_REQUIRED"
            ? "runtimeAuthenticationRequired"
            : "runtimeHostUnavailable",
      };
      validateBackendHealth(health);
      return health;
    }
  }

  /** Combine observed harness identity with reviewed policy; reject stale local-model admission evidence and derive a stable capability ID. */
  async capabilities(): Promise<readonly AgentCapability[]> {
    try {
      const [health, observedValue] = await Promise.all([
        this.health(),
        this.#client.request<unknown>("capabilities", {}),
      ]);
      const observed = readObservedHarness(observedValue, this.#policy.agent);
      const identity = {
        policyVersion: this.#policy.version,
        agent: observed.agent,
        adapterVersion: observed.adapterVersion,
        transport: observed.transport,
        model: this.#policy.configuredModel ?? null,
        admission:
          this.#policy.localModel?.admission?.evidence.evidenceDigest ?? null,
      };
      if (
        this.#policy.localModel?.admission !== undefined &&
        this.#policy.localModel.admission.harnessVersion !==
          observed.adapterVersion
      ) {
        throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false);
      }
      const capability: AgentCapability = {
        capabilityId: `acp:${createHash("sha256")
          .update(JSON.stringify(identity), "utf8")
          .digest("hex")}`,
        backendId: ACP_RUNTIME_BACKEND_ID,
        runtime: {
          family: this.#policy.localModel === undefined
            ? "externalHarness"
            : "localModel",
          runtimeId: observed.agent,
          version: observed.adapterVersion,
        },
        modelId: this.#policy.configuredModel ?? null,
        observedAt: this.#clock.now(),
        contextWindowTokens:
          this.#policy.contextWindowTokens ?? this.#policy.localModel?.contextWindowTokens ?? null,
        tools: [...this.#policy.tools],
        permissions: [...this.#policy.permissions],
        approvalModes: [...this.#policy.approvalModes],
        workspace: structuredClone(this.#policy.workspace),
        supports: {
          send: health.status !== "unavailable",
          cancel: true,
          // Discovery advertises no session resume; recovery belongs to the execution policy.
          resume: false,
          toolEvents: true,
          approvals: false,
          usage: true,
          artifacts: false,
        },
        readiness:
          health.status === "ready"
            ? "ready"
            : health.status === "degraded"
              ? "degraded"
              : "unavailable",
        quality: this.#policy.quality,
        ...(this.#policy.localModel?.admission === undefined
          ? {}
          : {
              admission: structuredClone(
                this.#policy.localModel.admission.evidence,
              ),
            }),
      };
      validateAgentCapability(capability);
      return [capability];
    } catch (error) {
      throw capabilityError(error);
    }
  }
}

interface ObservedHarness {
  readonly agent: AcpRuntimeHostAgent;
  readonly adapterVersion: string;
  readonly transport: string;
}

/** Require the selected agent, adapter version and expected ACP adapter transport before trusting host capability metadata. */
function readObservedHarness(
  value: unknown,
  expectedAgent: AcpRuntimeHostAgent,
): ObservedHarness {
  if (
    !isRecord(value) ||
    value.agent !== expectedAgent ||
    !isText(value.adapterVersion) ||
    value.transport !== "acp-jsonrpc-stdio"
  ) {
    throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false);
  }
  return {
    agent: expectedAgent,
    adapterVersion: value.adapterVersion,
    transport: value.transport,
  };
}

/** Validate policy identity and unique tool/permission lists, then bind any local-model admission to the exact selected model, harness and policy. */
function validatePolicy(policy: AcpRuntimeHarnessPolicy): void {
  if (policy.contextWindowTokens !== undefined && policy.contextWindowTokens !== null &&
      (!Number.isSafeInteger(policy.contextWindowTokens) || policy.contextWindowTokens < 1)) {
    throw new AgentBackendInvariantError("policy context window must be a positive integer");
  }
  if (!isText(policy.version)) {
    throw new AgentBackendInvariantError("policy.version must not be empty");
  }
  if (!ACP_RUNTIME_HOST_AGENTS.includes(policy.agent)) {
    throw new AgentBackendInvariantError("policy.agent is unsupported");
  }
  if (new Set(policy.tools).size !== policy.tools.length) {
    throw new AgentBackendInvariantError("policy.tools must be unique");
  }
  if (new Set(policy.permissions).size !== policy.permissions.length) {
    throw new AgentBackendInvariantError("policy.permissions must be unique");
  }
  const localProvider = policy.agent === "ollama"
    ? "ollama"
      : undefined;
  if (localProvider !== undefined) {
    if (!isText(policy.configuredModel) || policy.localModel === undefined) {
      throw new AgentBackendInvariantError(
        `${localProvider} policy requires an exact selected model`,
      );
    }
    if (
      policy.localModel.contextWindowTokens !== null &&
      (!Number.isSafeInteger(policy.localModel.contextWindowTokens) ||
      policy.localModel.contextWindowTokens <= 0)
    ) {
      throw new AgentBackendInvariantError(
        `${localProvider} policy context window must be a positive integer`,
      );
    }
    if (policy.localModel.admission === undefined) return;
    validateLocalModelAgentAdmissions([policy.localModel.admission]);
    if (
      policy.localModel.admission.provider !== localProvider ||
      policy.localModel.admission.modelId !== policy.configuredModel ||
      policy.localModel.admission.harnessId !== "opencode-acp" ||
      policy.localModel.admission.policyVersion !== policy.version
    ) {
      throw new AgentBackendInvariantError(
        `${localProvider} policy differs from its exact local model admission`,
      );
    }
  } else if (policy.localModel !== undefined) {
    throw new AgentBackendInvariantError(
      "local model admission requires a supported local harness route",
    );
  }
}

/** Preserve typed backend failures and translate host authentication/protocol errors without inventing capability grants. */
function capabilityError(error: unknown): AgentBackendError {
  if (error instanceof AgentBackendError) return error;
  if (error instanceof AcpRuntimeHostClientError) {
    return new AgentBackendError({
      code:
        error.code === "AUTHENTICATION_REQUIRED"
          ? "AUTHENTICATION_REQUIRED"
          : error.code === "PROTOCOL_FAILURE"
            ? "PROTOCOL_FAILURE"
            : "BACKEND_UNAVAILABLE",
      operation: "capabilities",
      retryable: error.retryable,
    });
  }
  return new AgentBackendError({
    code: "BACKEND_UNAVAILABLE",
    operation: "capabilities",
    retryable: true,
  });
}

/** Require nonblank policy and adapter identity text. */
function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Reject arrays and null in host health/capability envelopes. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
