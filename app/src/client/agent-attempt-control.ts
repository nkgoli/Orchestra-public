/** Send human interruption commands over authenticated loopback HTTP and verify the receipt identifies the exact active agent attempt. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { boundedJson, validateLoopbackBase } from "./live-cockpit.js";
import { identifier, object } from "@orchestra/schemas/wire/semantics";
import { serviceRequestFailure } from "./service-request-error.js";

type FetchPort = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Version-fenced interruption input with an idempotency identity for this human command. */
export interface InterruptAgentAttemptCommand {
  readonly agentAttemptId: string;
  readonly expectedVersion: 1;
  readonly idempotencyKey: string;
}

/** Lazy UI-120 client for the exact active-turn command surface. */
export class AgentAttemptControlClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: FetchPort;

  /** Validate the loopback bootstrap and session header before retaining the injected HTTP transport. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchPort: FetchPort = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = validateLoopbackBase(bootstrap.serviceBaseUrl);
    if (
      bootstrap.sessionAuthorization.length < 16 ||
      bootstrap.sessionAuthorization.includes("\r") ||
      bootstrap.sessionAuthorization.includes("\n")
    ) {
      throw new Error("AGENT_ATTEMPT_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Request interruption once and require an accepted receipt for the specified agent, attempt and control version. */
  async interrupt(
    projectId: string,
    agentId: string,
    command: InterruptAgentAttemptCommand,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await this.#fetch(
      new URL(
        `/projects/${encodeURIComponent(identifier(projectId))}/agents/${encodeURIComponent(identifier(agentId))}/attempt-commands`,
        this.#base,
      ),
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Orchestra-Session": this.#session,
        },
        body: JSON.stringify({ action: "interrupt", ...command }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      },
    );
    const envelope = object(
      await boundedJson(response),
      "AGENT_ATTEMPT_INTERRUPT_INVALID_RESPONSE",
    );
    if (!response.ok) {
      throw serviceRequestFailure(response, "AGENT_ATTEMPT_INTERRUPT_REFUSED");
    }
    const control = object(
      envelope["control"],
      "AGENT_ATTEMPT_INTERRUPT_INVALID_RESPONSE",
    );
    if (
      envelope["accepted"] !== true ||
      identifier(control["agentId"]) !== agentId ||
      identifier(control["agentAttemptId"]) !== command.agentAttemptId ||
      control["version"] !== 1 ||
      control["state"] !== "interruptRequested"
    ) {
      throw new Error("AGENT_ATTEMPT_INTERRUPT_INVALID_RESPONSE");
    }
  }
}

/** Create a fresh human interruption command for the selected attempt and submit it through the typed client. */
export async function interruptAgentAttempt(
  bootstrap: ConnectionBootstrap,
  projectId: string,
  agentId: string,
  agentAttemptId: string,
  expectedVersion: 1,
): Promise<void> {
  await new AgentAttemptControlClient(bootstrap).interrupt(projectId, agentId, {
    agentAttemptId,
    expectedVersion,
    idempotencyKey: crypto.randomUUID(),
  });
}
