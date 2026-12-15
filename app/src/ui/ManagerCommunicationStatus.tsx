/** Present transient Manager communication and delivery status; idle readiness remains silent. */
import { isModelRequestTooLarge } from "./provider-request-size.js";
import { ProviderSignInButton, requiresSignIn } from "./ProviderSignIn.js";
import type { ProvisionalActivity } from "../core/chat-activity.js";
import type { ManagerCommunicationProjection } from "@orchestra/schemas/wire";
import {
  activityLabel,
  latestActivity,
} from "./ObservedActivityCapsule.js";
import { AgentPauseControl, type AgentProgressHold } from "./AgentProgressLine.js";

/** Communication observations plus explicit pending-send state. */
export interface ManagerCommunicationStatusProps {
  readonly actorName: string;
  readonly sendingRecipientName?: string;
  readonly communication?: ManagerCommunicationProjection;
  readonly sending: boolean;
  /** Legacy history can show a neutral waiting note, never evidence that a runtime is active. */
  readonly waitingForResponse: boolean;
  readonly activities: readonly ProvisionalActivity[];
  /** ADR-408: Pause at the end of the line while the Agent responds and no step shows yet, as on its progress line. */
  readonly hold?: AgentProgressHold | undefined;
}

/** UI-120/151/152/157/162: projection-backed transient status; no prompt, reasoning, or provider text. */
export function ManagerCommunicationStatus({
  actorName,
  sendingRecipientName,
  communication,
  sending,
  waitingForResponse,
  activities,
  hold,
}: ManagerCommunicationStatusProps) {
  const rosterStartingLabel = `Starting ${actorName}'s runtime`;
  const signIn = !sending && communication?.state === "failed" && requiresSignIn(communication.reasonCode);
  const tooLarge = communication?.state === "failed" && isModelRequestTooLarge(communication.reasonCode);
  const rosterFailedLabel = tooLarge ? `${actorName}'s model request was too large. Your saved work is still available.`
    : signIn ? `${actorName} needs you to sign in under Settings → Agents.` : `${actorName}'s runtime is not ready`;
  const active =
    communication?.state === "responding"
      ? latestActivity(activities)
      : undefined;
  const idle =
    !sending &&
    active === undefined &&
    (communication?.state === "ready" || (communication === undefined && !waitingForResponse));

  if (idle) {
    return null;
  }

  const tone = sending
    ? "busy"
    : communication?.state === "failed" || active?.status === "interrupted"
      ? "failed"
      : communication?.state === "starting" || communication?.state === "responding"
        ? "busy"
        : "ready";
  const label = sending
    ? `Delivering your message to ${sendingRecipientName ?? actorName}`
    : communication?.state === "failed"
      ? rosterFailedLabel
      : communication?.state === "responding" && communication.activity === "reviewingCompletedWork"
        ? `${actorName} is reviewing completed work`
        : active !== undefined
          ? activityLabel(actorName, active)
          : communication?.state === "starting"
            ? rosterStartingLabel
            : communication?.state === "responding"
              ? `${actorName} is preparing a response`
              : waitingForResponse
                ? `Waiting for ${actorName}`
                : undefined;

  if (label === undefined) {
    return null;
  }

  return (
    <p
      id="manager-communication-status"
      className={`factory-chat__communication-status factory-chat__communication-status--${tone}`}
      role="status"
      aria-live="polite"
    >
      {/* ADR-348: the same small spinner as the Agent's progress line. */}
      {tone === "busy" && <span className="chat-progress__spinner" aria-hidden="true" />}
      <span>{label}</span>
      {signIn && <ProviderSignInButton />}
      {!signIn && !tooLarge && communication?.state === "failed" &&
        communication.reasonCode !== undefined && (
          <code>{communication.reasonCode}</code>
        )}
      {/* ADR-373: a project whose start failed tries again on its own at the projected time. */}
      {!signIn && communication?.state === "failed" && communication.retryAt !== undefined && (
        <span className="factory-chat__communication-retry">
          Trying again at {new Date(communication.retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
        </span>
      )}
      {/* ADR-408: only while the Agent responds; a message waiting for it to start has no step to stop. */}
      {hold !== undefined && tone === "busy" && !sending && communication?.state === "responding" && <>
        <AgentPauseControl agentName={actorName} hold={hold} />
        {hold.failure && <span className="chat-progress__hold-failure" role="alert">The pause could not be sent. Try again.</span>}
      </>}
    </p>
  );
}
