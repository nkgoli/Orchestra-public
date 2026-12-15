/** Translate observed backend outcomes once at the runtime boundary; uncertain effects require reconciliation. */
import { isDeepStrictEqual } from "node:util";
import { parseExecutionFailure } from "@orchestra/schemas/wire";
import { ExecutionFailureError, executionFailureNeedsRuntimeReconciliation, executionFailureOf, type ExecutionFailure, type TaskRuntimeRecoveryRecord } from "../../ports/index.js";

/** Compare the two exact packets already in custody. A cancellation, model refusal or changed assignment breaks the streak. */
export function repeatedTaskRuntimeFailure(previous: TaskRuntimeRecoveryRecord | undefined, current: TaskRuntimeRecoveryRecord,
  failure: ExecutionFailure): boolean {
  if (!executionFailureNeedsRuntimeReconciliation(failure) &&
      !["PERSISTENT_BACKEND_ACP_RUNTIME_FAILURE", "PERSISTENT_BACKEND_PROTOCOL_FAILURE", "PERSISTENT_TURN_TIMEOUT",
        "PERSISTENT_BACKEND_SHELL_TOOL_TIMEOUT"].includes(failure.cause)) return false;
  return previous?.phase === "failed" && previous.failure?.cause === failure.cause &&
    previous.failure.stage === failure.stage && previous.failure.effect === failure.effect &&
    previous.projectId === current.projectId && previous.workItemId === current.workItemId &&
    previous.assignment.agentId === current.assignment.agentId && previous.assignment.executorId === current.assignment.executorId &&
    previous.assignment.attemptId !== current.assignment.attemptId && previous.assignment.fence < current.assignment.fence &&
    previous.providerConversation !== undefined && previous.providerConversation.profileDigest === current.providerConversation?.profileDigest &&
    previous.providerConversation.attemptId === current.providerConversation.attemptId &&
    previous.input.managerResponse === undefined && current.input.managerResponse === undefined &&
    isDeepStrictEqual(previous.prepared.task.executionContract, current.prepared.task.executionContract) &&
    isDeepStrictEqual(previous.prepared.task.managerTask, current.prepared.task.managerTask);
}

/** A first-turn native broker refusal occurs before ACP host creation; later or ambiguous failures cannot prove no writer launched. */
export function taskRuntimeLaunchNotStarted(record: TaskRuntimeRecoveryRecord | undefined,
  projectId: string, workItemId: string, attemptId: string): boolean {
  const failure = record?.failure;
  return record?.projectId === projectId && record.workItemId === workItemId &&
    record.assignment.attemptId === attemptId && record.phase === "failed" &&
    record.prepared.clientTurnId === attemptId &&
    failure?.cause === "PERSISTENT_BACKEND_NATIVE_CREDENTIAL_BROKER_UNAVAILABLE" &&
    failure.stage === "admission" && failure.effect === "notStarted" && failure.recovery === "none" &&
    failure.identity.taskId === workItemId && failure.identity.attemptId === attemptId &&
    failure.identity.sessionId === undefined &&
    record.firstActivityAt === undefined && record.lastActivityAt === undefined;
}

/** Adapt a native/protocol error once. Outer layers preserve the typed outcome. */
export function runtimeExecutionFailure(error: unknown, observed: Omit<ExecutionFailure, "version">): ExecutionFailureError {
  const existing = executionFailureOf(error);
  return new ExecutionFailureError(parseExecutionFailure(existing ?? { version: 1, ...observed }), error);
}

/** Stable provider codes, not prose matching, identify failures that cannot benefit from replay. */
export function backendExecutionFailure(input: {
  readonly cause: string;
  readonly category: string;
  readonly identity: ExecutionFailure["identity"];
  readonly accepted: boolean;
}): ExecutionFailure {
  const refused = new Set(["AUTHENTICATION_REQUIRED", "INVALID_REQUEST", "CAPABILITY_UNSUPPORTED", "RESUME_UNSUPPORTED",
    "CANCEL_UNSUPPORTED", "REQUEST_FRAME_TOO_LARGE", "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE"]);
  const cancelled = input.category === "CANCELLED" || input.category === "USER_CANCELLED" || input.category === "ABORTED";
  // A definite provider or local size refusal is not a lost transport. Earlier
  // tools can already have changed the workspace, so never replay an accepted turn.
  // A login can expire while streaming. Keep possible effects and never replay the admitted request.
  if (PROVIDER_CONDITIONS.has(input.category) || (input.accepted && input.category === "AUTHENTICATION_REQUIRED")) {
    return parseExecutionFailure({ version: 1, cause: input.cause, stage: "execution",
      effect: input.accepted ? "uncertain" : "notStarted", recovery: "none", identity: input.identity });
  }
  if (input.category === "SHELL_TOOL_TIMEOUT") {
    return parseExecutionFailure({ version: 1, cause: input.cause, stage: "execution",
      effect: "uncertain", recovery: "reconcile", identity: input.identity });
  }
  return parseExecutionFailure({ version: 1, cause: input.cause,
    stage: refused.has(input.category) ? "admission" : cancelled ? "execution" : "transport",
    effect: input.accepted ? "uncertain" : refused.has(input.category) ? "notStarted" : "uncertain",
    // A send/start without a receipt can still have committed. The transport's
    // own reconnect policy owns its budget; an outer Task must reconcile it.
    recovery: refused.has(input.category) || cancelled ? "none" : "reconcile",
    identity: input.identity,
  });
}

/** ADR-260: provider conditions reported by the model's provider, never a transport loss. */
const PROVIDER_CONDITIONS = new Set(["CONFIGURATION_INVALID", "CONTEXT_WINDOW_EXCEEDED", "PROVIDER_REQUEST_TOO_LARGE", "PROVIDER_RATE_LIMITED",
  "PROVIDER_QUOTA_EXHAUSTED", "PROVIDER_REFUSED", "PROVIDER_HISTORY_INVALID", "MODEL_UNSUPPORTED"]);

/** ADR-260: true when this failure means the retained conversation no longer fits the model's context window. */
export function contextWindowExceeded(failure: ExecutionFailure | undefined): boolean {
  return failure?.cause.endsWith("CONTEXT_WINDOW_EXCEEDED") === true;
}

/** ADR-444: only the exact typed history rejection invalidates retained conversation history on an explicit new attempt. */
export function providerHistoryInvalid(failure: ExecutionFailure | undefined): boolean {
  return failure?.cause === "PERSISTENT_BACKEND_PROVIDER_HISTORY_INVALID";
}
