/** Display recorded input delivery and cancel only the service-projected queued message. */
import { useRef, useState } from "react";
import type { MessageEntry } from "@orchestra/schemas/wire";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

/** Keep a cancellation key across uncertain responses; never infer delivery from a click. */
export function AgentInputDelivery({ projectId, messageId, input, onCancel, bootstrap }: {
  readonly projectId?: string;
  readonly messageId: string;
  readonly input: NonNullable<MessageEntry["agentInput"]>;
  readonly onCancel?: ProjectCockpitCommands["cancelAgentInput"];
  readonly bootstrap?: ConnectionBootstrap;
}) {
  const [cancelling, setCancelling] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  const label = input.state === "queued" ? "Queued" : input.state === "dispatching" ? "Sending to agent" : input.state === "delivered" ? "Delivered to agent"
    : input.state === "cancelled" ? "Cancelled · Message saved" : "Delivery could not be confirmed · Message saved";
  /** Reuse the exact projected version and mutation key when delivery is uncertain. */
  const cancel = async () => {
    if (projectId === undefined || (onCancel === undefined && bootstrap === undefined) || input.state !== "queued" || cancelling) return;
    const fingerprint = JSON.stringify([projectId, messageId, input.agentId, input.agentAttemptId, input.version]);
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, key: crypto.randomUUID() };
    setCancelling(true); setFailed(false);
    try {
      if (onCancel !== undefined) {
        if (!await onCancel(projectId, messageId, input, pending.current.key)) setFailed(true);
      } else if (bootstrap !== undefined) {
        const { cancelAgentInput } = await import("../client/agent-input-control.js");
        await cancelAgentInput(bootstrap, projectId, messageId, input, pending.current.key);
      }
    } catch { setFailed(true); }
    finally { setCancelling(false); }
  };
  return <div className="agent-input-delivery" role="status">
    <small>{label}</small>
    {input.state === "queued" && (onCancel !== undefined || bootstrap !== undefined) && projectId !== undefined && <button type="button"
      disabled={cancelling} onClick={() => void cancel()}>{cancelling ? "Cancelling…" : "Cancel queued message"}</button>}
    {failed && <small role="alert">Couldn’t cancel this message. Check its latest status and try again.</small>}
  </div>;
}
