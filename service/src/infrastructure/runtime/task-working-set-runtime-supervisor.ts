/** Observe content-free runtime events to request continuity checkpoints at safe tool boundaries. Checkpoint correction has its own small budget and never authorizes a Task retry. */
import {
  decideTaskWorkingSetCheckpointRequest,
  type AgentCapability,
  type AgentEvent,
  type TaskWorkingSetCheckpointRequestReason,
  type TaskWorkingSetCheckpointRequestDecision,
  type TaskWorkingSetRuntimeQualification,
} from "../../domain/index.js";

const TERMINAL_TOOL_NAMES = new Set([
  "notify_completion",
  "notify_blocked",
  "notify_question",
]);
const RETRYABLE_AUTONOMOUS_CHECKPOINT_REASONS =
  new Set<TaskWorkingSetCheckpointRequestReason>([
    "contextPressure",
    "boundedActivity",
    "elapsedWork",
    "agentRequested",
  ]);

/** Reserve context for checkpoint and terminal tools, with explicit activity, elapsed-time and shutdown limits. */
export interface TaskWorkingSetRuntimeSupervisorPolicy {
  readonly policyVersion: string;
  readonly checkpointReserveTokens: number;
  readonly terminalNotificationReserveTokens: number;
  readonly maximumActivityUnitsWithoutCheckpoint: number;
  readonly maximumElapsedMsWithoutCheckpoint: number;
  /** Total checkpoint-tool attempts allowed at one autonomous pressure boundary. */
  readonly maximumCheckpointToolAttempts?: number;
  /** Maximum close latency while an active attempt records unfinished state. */
  readonly controlledShutdownCheckpointTimeoutMs?: number;
}

export type TaskWorkingSetExternalCheckpointRequestReason =
  | "controlledShutdown"
  | "providerSessionReplacement"
  | "projectLeadHandover"
  | "agentRequested";

export type TaskWorkingSetRuntimeSupervisorDecision =
  | TaskWorkingSetCheckpointRequestDecision
  | {
      readonly status: "continuityLimited";
      readonly reason: "CHECKPOINT_TOOL_FAILED" | "CHECKPOINT_REQUEST_FAILED";
    }
  | {
      readonly status: "requestCheckpointRetry";
      readonly reason: TaskWorkingSetCheckpointRequestReason;
      readonly attempt: number;
      readonly maximumAttempts: number;
    }
  | {
      readonly status: "sessionReplacementRequired";
      readonly reason: "CONTEXT_PRESSURE_CHECKPOINTED";
    }
  | {
      readonly status: "checkpointAccepted";
      readonly reason: Exclude<
        TaskWorkingSetCheckpointRequestReason,
        "contextPressure"
      >;
    }
  | {
      readonly status: "checkpointNotNeeded";
      readonly reason: "NO_UNCHECKPOINTED_ACTIVITY";
    }
  | {
      readonly status: "terminalNotificationAccepted";
      readonly notification:
        "notify_completion" | "notify_blocked" | "notify_question";
    };

/**
 * Converts provider-neutral runtime observations into one bounded checkpoint
 * request. It observes only public event metadata and never summarizes work,
 * reads model reasoning, or chooses a recovery/lifecycle action.
 */
export class TaskWorkingSetRuntimeSupervisor {
  readonly #policy: TaskWorkingSetRuntimeSupervisorPolicy;
  readonly #capability: AgentCapability;
  readonly #maximumCheckpointToolAttempts: number;
  readonly #toolNames = new Map<string, string>();
  readonly #messageUnits = new Set<string>();
  #startedAtUnixMs: number | undefined;
  #activityUnits = 0;
  #providerUsedTokens: number | null = null;
  #requestIssued = false;
  #requestReason: TaskWorkingSetCheckpointRequestReason | undefined;
  #externalRequestReason:
    TaskWorkingSetExternalCheckpointRequestReason | undefined;
  #terminalNotificationStarted = false;
  #safeBoundaryAvailable = false;
  #workObservedSinceCheckpoint = false;
  #checkpointEstablished = false;
  #checkpointToolAttempts = 0;
  #lastObservedAtUnixMs: number | undefined;

  /** Copy admitted policy and capability data; allow at most two checkpoint-tool attempts at one pressure boundary. */
  constructor(input: {
    readonly policy: TaskWorkingSetRuntimeSupervisorPolicy;
    readonly capability: AgentCapability;
  }) {
    this.#policy = structuredClone(input.policy);
    this.#capability = structuredClone(input.capability);
    const maximumCheckpointToolAttempts =
      input.policy.maximumCheckpointToolAttempts ?? 1;
    if (
      !Number.isSafeInteger(maximumCheckpointToolAttempts) ||
      maximumCheckpointToolAttempts < 1 ||
      maximumCheckpointToolAttempts > 2
    ) {
      throw new Error("TASK_WORKING_SET_RUNTIME_POLICY_INVALID");
    }
    this.#maximumCheckpointToolAttempts = maximumCheckpointToolAttempts;
  }

  /** Track in-flight tools, durable checkpoint outcomes and activity pressure; return a decision without executing it. */
  observe(event: AgentEvent): TaskWorkingSetRuntimeSupervisorDecision {
    const observedAtUnixMs = Date.parse(event.observedAt);
    if (!Number.isSafeInteger(observedAtUnixMs) || observedAtUnixMs < 1) {
      throw new Error("TASK_WORKING_SET_RUNTIME_CLOCK_INVALID");
    }
    this.#startedAtUnixMs ??= observedAtUnixMs;
    this.#lastObservedAtUnixMs = observedAtUnixMs;

    if (event.type === "ToolStarted") {
      const agentCheckpointAtSafeBoundary =
        this.#safeBoundaryAvailable &&
        this.#toolNames.size === 0 &&
        normalizedToolName(event.toolName) === "checkpoint_working_set" &&
        !this.#requestIssued;
      this.#safeBoundaryAvailable = false;
      const toolName = normalizedToolName(event.toolName);
      this.#toolNames.set(event.toolCallId, toolName);
      if (TERMINAL_TOOL_NAMES.has(toolName)) {
        this.#terminalNotificationStarted = true;
      } else if (agentCheckpointAtSafeBoundary) {
        // A consultant may voluntarily persist continuity at a safe outcome.
        // Treat that exact observed call as agent-requested so a protocol-level
        // tool failure receives the same single bounded correction as an
        // Orchestra-requested autonomous checkpoint. No semantic content or
        // Task/recovery authority is inferred here.
        this.#requestIssued = true;
        this.#requestReason = "agentRequested";
        this.#externalRequestReason = "agentRequested";
        this.#checkpointToolAttempts = 1;
      } else if (toolName !== "checkpoint_working_set") {
        this.#workObservedSinceCheckpoint = true;
      }
    } else if (event.type === "ToolCompleted") {
      const toolName = this.#toolNames.get(event.toolCallId) ?? "";
      this.#toolNames.delete(event.toolCallId);
      if (toolName === "checkpoint_working_set") {
        const supervisorRequested = this.#requestIssued;
        const requestReason = this.#requestReason;
        if (event.outcome === "succeeded") {
          this.#clearCheckpointRequest();
          this.#activityUnits = 0;
          this.#providerUsedTokens = null;
          this.#startedAtUnixMs = observedAtUnixMs;
          this.#messageUnits.clear();
          this.#safeBoundaryAvailable = false;
          this.#workObservedSinceCheckpoint = false;
          this.#checkpointEstablished = true;
        } else {
          this.#safeBoundaryAvailable = this.#toolNames.size === 0;
          if (
            supervisorRequested &&
            requestReason !== undefined &&
            RETRYABLE_AUTONOMOUS_CHECKPOINT_REASONS.has(requestReason) &&
            this.#checkpointToolAttempts < this.#maximumCheckpointToolAttempts
          ) {
            this.#checkpointToolAttempts += 1;
            return {
              status: "requestCheckpointRetry",
              reason: requestReason,
              attempt: this.#checkpointToolAttempts,
              maximumAttempts: this.#maximumCheckpointToolAttempts,
            };
          }
          this.#clearCheckpointRequest();
        }
        if (supervisorRequested && event.outcome === "failed") {
          if (this.#deferRoutineCheckpoint(requestReason)) {
            // A rejected progress report is visible to the agent for correction.
            // Keep working; only an actual continuity boundary can stop execution.
            return { status: "notRequired" };
          }
          return {
            status: "continuityLimited",
            reason: "CHECKPOINT_TOOL_FAILED",
          };
        }
        if (
          supervisorRequested &&
          event.outcome === "succeeded" &&
          requestReason === "contextPressure"
        ) {
          return {
            status: "sessionReplacementRequired",
            reason: "CONTEXT_PRESSURE_CHECKPOINTED",
          };
        }
        if (
          supervisorRequested &&
          event.outcome === "succeeded" &&
          requestReason !== undefined
        ) {
          return {
            status: "checkpointAccepted",
            reason: requestReason as Exclude<
              TaskWorkingSetCheckpointRequestReason,
              "contextPressure"
            >,
          };
        }
        return { status: "notRequired" };
      }
      if (TERMINAL_TOOL_NAMES.has(toolName)) {
        if (event.outcome === "succeeded") {
          this.#terminalNotificationStarted = true;
          return {
            status: "terminalNotificationAccepted",
            notification: toolName as
              "notify_completion" | "notify_blocked" | "notify_question",
          };
        }
        // A failed tool call is not a terminal notification. Preserve any
        // concurrently active terminal call, but otherwise reopen the safe
        // continuity boundary so pressure or controlled shutdown can still be
        // checkpointed before the consultant retries the terminal protocol.
        this.#terminalNotificationStarted = [...this.#toolNames.values()].some(
          (activeToolName) => TERMINAL_TOOL_NAMES.has(activeToolName),
        );
        this.#safeBoundaryAvailable = this.#toolNames.size === 0;
        if (this.#requestIssued) return { status: "notRequired" };
        return this.#decide(observedAtUnixMs);
      }
      this.#activityUnits += 1;
      this.#safeBoundaryAvailable = this.#toolNames.size === 0;
    } else if (event.type === "MessageDelta") {
      this.#workObservedSinceCheckpoint = true;
      const key = event.messageId ?? `input:${event.inputId}`;
      if (!this.#messageUnits.has(key)) {
        this.#messageUnits.add(key);
        this.#activityUnits += 1;
      }
    } else if (event.type === "UsageReported") {
      this.#providerUsedTokens = combinedUsedTokens(event);
    } else if (event.type === "ArtifactProduced") {
      this.#workObservedSinceCheckpoint = true;
    }

    if (
      this.#requestIssued ||
      this.#terminalNotificationStarted ||
      event.type === "TaskCompleted" ||
      event.type === "TaskFailed"
    ) {
      return { status: "notRequired" };
    }

    return this.#decide(observedAtUnixMs);
  }

  /**
   * Requests one non-authoritative checkpoint for an externally authorized
   * runtime boundary. An in-flight tool defers the request until its outcome is
   * observed; no caller can declare that boundary safe itself.
   */
  requestCheckpoint(
    reason: TaskWorkingSetExternalCheckpointRequestReason,
  ): TaskWorkingSetRuntimeSupervisorDecision {
    if (this.#requestIssued || this.#terminalNotificationStarted) {
      return { status: "notRequired" };
    }
    if (
      this.#checkpointEstablished &&
      !this.#workObservedSinceCheckpoint &&
      this.#toolNames.size === 0
    ) {
      return {
        status: "checkpointNotNeeded",
        reason: "NO_UNCHECKPOINTED_ACTIVITY",
      };
    }
    this.#externalRequestReason = reason;
    return this.#decide(
      this.#lastObservedAtUnixMs ?? this.#startedAtUnixMs ?? 0,
    );
  }

  /** Failed steering must not turn routine bookkeeping into a failed Task. */
  checkpointRequestFailed(): TaskWorkingSetRuntimeSupervisorDecision {
    const reason = this.#requestReason;
    this.#clearCheckpointRequest();
    if (this.#deferRoutineCheckpoint(reason)) return { status: "notRequired" };
    return { status: "continuityLimited", reason: "CHECKPOINT_REQUEST_FAILED" };
  }

  /** Reset routine scheduling after a failed request while retaining usage pressure and the fact that work remains unsaved. */
  #deferRoutineCheckpoint(
    reason: TaskWorkingSetCheckpointRequestReason | undefined,
  ): boolean {
    if (
      reason !== "agentRequested" &&
      reason !== "boundedActivity" &&
      reason !== "elapsedWork"
    )
      return false;
    this.#activityUnits = 0;
    this.#messageUnits.clear();
    this.#startedAtUnixMs = this.#lastObservedAtUnixMs;
    // Keep usage and uncheckpointed work: no saved continuity is claimed.
    return true;
  }

  /** Evaluate the domain checkpoint policy using observed metadata and latch a request before returning it. */
  #decide(observedAtUnixMs: number): TaskWorkingSetRuntimeSupervisorDecision {
    const qualification = this.#qualification();
    if (qualification === null) {
      return {
        status: "continuityUnavailable",
        reason: "CHECKPOINT_TOOL_UNSUPPORTED",
      };
    }
    const decision = decideTaskWorkingSetCheckpointRequest({
      qualification,
      observation: {
        safeToolBoundary: this.#safeBoundaryAvailable,
        providerUsedTokens: this.#providerUsedTokens,
        activityUnitsSinceCheckpoint: this.#activityUnits,
        elapsedMsSinceCheckpoint:
          this.#startedAtUnixMs === undefined
            ? 0
            : observedAtUnixMs - this.#startedAtUnixMs,
        controlledShutdownPending:
          this.#externalRequestReason === "controlledShutdown",
        providerSessionReplacementPending:
          this.#externalRequestReason === "providerSessionReplacement",
        projectLeadHandoverAuthorized:
          this.#externalRequestReason === "projectLeadHandover",
        agentRequestedCheckpoint:
          this.#externalRequestReason === "agentRequested",
      },
    });
    if (decision.status === "requestCheckpoint") {
      this.#requestIssued = true;
      this.#requestReason = decision.reason;
      this.#checkpointToolAttempts = 1;
    }
    return decision;
  }

  /** Release the pending request and its correction budget after its outcome is known. */
  #clearCheckpointRequest(): void {
    this.#requestIssued = false;
    this.#requestReason = undefined;
    this.#externalRequestReason = undefined;
    this.#checkpointToolAttempts = 0;
  }

  /** Combine runtime context capacity and policy reserves; unknown context capacity cannot qualify for supervised checkpoints. */
  #qualification(): TaskWorkingSetRuntimeQualification | null {
    if (this.#capability.contextWindowTokens === null) return null;
    return {
      qualificationId: `${this.#policy.policyVersion}:${this.#capability.capabilityId}`,
      supportsCheckpointTool: true,
      providerUsage:
        this.#providerUsedTokens === null ? "unavailable" : "reliable",
      contextWindowTokens: this.#capability.contextWindowTokens,
      checkpointReserveTokens: this.#policy.checkpointReserveTokens,
      terminalNotificationReserveTokens:
        this.#policy.terminalNotificationReserveTokens,
      maximumActivityUnitsWithoutCheckpoint:
        this.#policy.maximumActivityUnitsWithoutCheckpoint,
      maximumElapsedMsWithoutCheckpoint:
        this.#policy.maximumElapsedMsWithoutCheckpoint,
    };
  }
}

/** Recognize terminal and checkpoint tools across MCP naming conventions, then fall back to the final namespace segment. */
function normalizedToolName(value: string): string {
  const normalized = value.trim();
  for (const toolName of ["checkpoint_working_set", ...TERMINAL_TOOL_NAMES]) {
    if (
      normalized === toolName ||
      normalized.endsWith(`__${toolName}`) ||
      normalized.endsWith(`_${toolName}`)
    ) {
      return toolName;
    }
  }
  return normalized.split(/[.:/]/u).at(-1) ?? "";
}

/** Prefer provider context usage; otherwise safely sum available input and output counts without inventing missing usage. */
function combinedUsedTokens(
  event: Extract<AgentEvent, { readonly type: "UsageReported" }>,
): number | null {
  if (event.contextUsedTokens !== undefined) {
    return event.contextUsedTokens;
  }
  if (event.inputTokens === null && event.outputTokens === null) return null;

  const total = (event.inputTokens ?? 0) + (event.outputTokens ?? 0);
  return Number.isSafeInteger(total) ? total : null;
}
