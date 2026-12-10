/** Cancel one service-projected queued input over authenticated loopback HTTP. */
import type { MessageEntry } from "@orchestra/schemas/wire";
import { identifier, object } from "@orchestra/schemas/wire/semantics";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { boundedJson, validateLoopbackBase } from "./live-cockpit.js";
import { serviceRequestFailure } from "./service-request-error.js";

type InputDelivery = NonNullable<MessageEntry["agentInput"]>;

/** Keep cancellation bound to the displayed message, delivery version and native attempt. */
export async function cancelAgentInput(
  bootstrap: ConnectionBootstrap,
  projectId: string,
  messageId: string,
  input: InputDelivery,
  idempotencyKey: string,
  fetchPort: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<void> {
  const base = validateLoopbackBase(bootstrap.serviceBaseUrl);
  if (bootstrap.sessionAuthorization.length < 16 || /[\r\n]/u.test(bootstrap.sessionAuthorization)) throw new Error("AGENT_INPUT_BOOTSTRAP_INVALID");
  if (input.state !== "queued" || !Number.isSafeInteger(input.version) || input.version < 1) throw new Error("AGENT_INPUT_CANCEL_INVALID");
  const response = await fetchPort(new URL(`/projects/${encodeURIComponent(identifier(projectId))}/agent-inputs/${encodeURIComponent(identifier(messageId))}/commands`, base), {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "X-Orchestra-Session": bootstrap.sessionAuthorization },
    body: JSON.stringify({ action: "cancel", expectedVersion: input.version, idempotencyKey: identifier(idempotencyKey) }),
    cache: "no-store", credentials: "omit", redirect: "error",
  });
  const envelope = object(await boundedJson(response), "AGENT_INPUT_CANCEL_INVALID_RESPONSE");
  if (!response.ok) throw serviceRequestFailure(response, "AGENT_INPUT_CANCEL_REFUSED");
  const receipt = object(envelope["input"], "AGENT_INPUT_CANCEL_INVALID_RESPONSE");
  if (envelope["accepted"] !== true || receipt["agentId"] !== input.agentId || receipt["agentAttemptId"] !== input.agentAttemptId ||
    receipt["state"] !== "cancelled" || !Number.isSafeInteger(receipt["version"]) || (receipt["version"] as number) <= input.version) {
    throw new Error("AGENT_INPUT_CANCEL_INVALID_RESPONSE");
  }
}
