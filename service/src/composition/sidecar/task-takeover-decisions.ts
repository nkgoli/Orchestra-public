/**
 * ADR-319 composition: the human's answer to the Agent's request to hand a stalled Task to a
 * fresh subagent. Allow hands the same Task, with its saved checkout, to a fresh subagent from
 * the profile the Agent named and ends the wait in one change; Decline ends the wait and leaves
 * the Task with the Agent. Either answer is posted as the human's message and wakes the Agent
 * once. Every step is idempotent under the decision's key, so a retried click finishes a
 * decision whose reply was lost. Traces carry stable codes and versions only (DIAGNOSTICS.md).
 *
 * ADR-356: the human may also hand a Task to a fresh subagent of the Agent at any time, with or
 * without a pending request; a running turn is stopped first and the handover waits briefly for it.
 *
 * ADR-358: subagent takeovers no longer ask, so a request is the Agent's own rescue (or one recorded
 * before that change). The answer names the Agent for a rescue, and a retried click words it the same.
 */
import { agentTakeoverAvailable, spawnSubagentId, taskTakeoverRequest, type RegisteredProject, type WorkItemState } from "../../domain/index.js";
import type { ManagerCommandReceipt } from "../../application/index.js";
import type { ManagerJiraAction } from "../../ports/index.js";

/** ADR-356: "agent" is the human handing the Task to a fresh subagent of the Agent, with or without a pending request. */
export type TaskTakeoverDecision = "allow" | "decline" | "agent";

/** How long the human's takeover waits for a stopped turn to end: polls of this many milliseconds. */
const STOP_POLLS = 40, STOP_POLL_MS = 250;
/** The reasons a Decline records, which a retried click reads back to word its answer the same. */
const DECLINED = "The human declined the takeover.", DECLINED_RESCUE = "The human declined the Agent's takeover.";

export interface TaskTakeoverDecisionDependencies {
  /** Revalidate project opt-in after preparation, including late delivery retries. */
  readonly automaticAllowed?: (project: RegisteredProject, state: WorkItemState, quota: boolean) => Promise<boolean>;
  /** The Task as the human's authority reads it. */
  readonly read: (project: RegisteredProject, workItemId: string, sourceId: string) => Promise<WorkItemState | undefined>;
  /** The receipts already committed under one decision, for a retried click. */
  readonly receipts: (project: RegisteredProject, sourceId?: string) => Promise<readonly ManagerCommandReceipt[]>;
  /** Historical Task definition keeps a lost answer's wording stable after later edits. */
  readonly readAtVersion?: (project: RegisteredProject, workItemId: string, version: number, sourceId: string) => Promise<WorkItemState | undefined>;
  /** Reuse an already posted answer, including its original wording after a team change. */
  readonly answer?: (project: RegisteredProject, sourceId: string) => Promise<{ readonly messageId?: string; readonly content: string } | undefined>;
  /** One message snapshot for a reconciliation pass, avoiding one full conversation read per old receipt. */
  readonly answers?: (project: RegisteredProject, sourceIds: readonly string[]) => Promise<ReadonlyMap<string, { readonly messageId?: string; readonly content: string }>>;
  /** Freeze the answer's original wording before handover, including a timed default. No execution is implied. */
  readonly remember?: (project: RegisteredProject, sourceId: string, content: string) => Promise<void>;
  /** Reconstruct only the receipt's exact, still-current unstarted assignment after activation. */
  readonly recover?: (project: RegisteredProject, receipt: ManagerCommandReceipt) => Promise<void>;
  /** The retry preflight: the stalled turn has ended, its attempt is quiesced and its saved checkout is present. */
  readonly prepare: (project: RegisteredProject, state: WorkItemState, targetAgentId: string) => Promise<void>;
  /** Applies Task actions as the human while keeping the Agent's completion policy. */
  readonly apply: (project: RegisteredProject, sourceId: string, actions: readonly ManagerJiraAction[],
    responsibilityAssignmentId: string) => Promise<readonly ManagerCommandReceipt[]>;
  /** Posts the human's answer idempotently and returns its message id. */
  readonly post: (project: RegisteredProject, idempotencyKey: string, content: string) => Promise<string>;
  /** Records durable attention for the message; true while it is still pending. */
  readonly attention: (project: RegisteredProject, messageId: string) => Promise<boolean>;
  /** Wakes the Agent for a pending answer. */
  readonly wake: (project: RegisteredProject, messageId: string, content: string) => void;
  /** ADR-356: whether the Task's owner has a turn running now. */
  readonly running?: (projectId: string, workItemId: string) => boolean;
  /** ADR-356: asks the Task's running turn to stop, under one key. */
  readonly stop?: (projectId: string, workItemId: string, key: string) => Promise<unknown>;
  /** ADR-356: waits between checks that a stopped turn has ended; injected so tests never sleep. */
  readonly pause?: (milliseconds: number) => Promise<void>;
  readonly trace?: (event: TaskTakeoverTrace) => void;
}

/** One decision step as operational evidence. */
export interface TaskTakeoverTrace {
  readonly code: "TASK_TAKEOVER_DECIDED" | "TASK_TAKEOVER_REFUSED" | "TASK_TAKEOVER_MESSAGE_FAILED" | "TASK_TAKEOVER_RECOVERY_FAILED";
  readonly severity: "info" | "warning" | "error";
  readonly outcome: "succeeded" | "refused" | "failed";
  readonly projectId: string;
  readonly stage: `taskTakeover:${TaskTakeoverDecision | "reconcile"}`;
  readonly operationId: string;
  readonly workItemId?: string;
  readonly reasonCode?: string;
  readonly counters?: Readonly<Record<string, number>>;
}

export interface TaskTakeoverDecisions {
  /** Finish committed answers and unstarted handovers when the project explicitly becomes active. */
  reconcile(project: RegisteredProject): Promise<void>;
  decide(project: RegisteredProject, input: { readonly workItemId: string; readonly expectedVersion: number;
    readonly decision: TaskTakeoverDecision; readonly idempotencyKey: string;
    /** ADR-337: the human's default allows the takeover after their wait. */
    readonly byDefault?: { readonly minutes: number } }): Promise<{ readonly version: number }>;
}

/** A typed refusal the route returns as its error envelope. */
function refusal(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** "1 minute" or "N minutes". */
function minutes(value: number): string {
  return value === 1 ? "1 minute" : `${value} minutes`;
}

/** The Task's display title, as the Work view shows it. */
function title(state: WorkItemState): string {
  const text = state.titleRef.replace(/^title:/u, "").trim();
  return (text === "" ? state.key : text).slice(0, 120);
}


/** Wording frozen with the human decision, independently of later Task or team edits. */
function answerContent(state: WorkItemState, input: Parameters<TaskTakeoverDecisions["decide"]>[1], rescue: boolean): string {
  const taker = rescue ? "the Agent" : "a fresh subagent";
  if (input.decision === "agent" && input.byDefault) {
    return `Automatic Manager takeover is enabled. The Agent took over “${title(state)}” with its saved work after a provider usage limit.`;
  }
  return input.decision === "agent"
    ? `Handed “${title(state)}” to the Agent with its work so far.`
    : input.byDefault !== undefined && input.decision === "allow"
      ? `No answer in ${minutes(input.byDefault.minutes)}, so ${taker} takes over “${title(state)}” by default, with its work so far.`
      : input.decision === "allow"
        ? `Allowed ${taker} to take over “${title(state)}” with its work so far.`
        : rescue ? `Declined letting the Agent take over “${title(state)}”.`
          : `Declined handing “${title(state)}” to a fresh subagent; it stays with the Agent.`;
}

/** Builds the human's takeover decisions over Task actions, the conversation and durable attention. */
export function createTaskTakeoverDecisions(dependencies: TaskTakeoverDecisionDependencies): TaskTakeoverDecisions {
  const trace = (event: TaskTakeoverTrace): void => {
    try { dependencies.trace?.(event); } catch { /* A trace never changes a decision's outcome. */ }
  };
  const decide = async (project: RegisteredProject, input: Parameters<TaskTakeoverDecisions["decide"]>[1],
    committedReceipt?: ManagerCommandReceipt, savedAnswers?: ReadonlyMap<string, { readonly messageId?: string; readonly content: string }>): Promise<{ readonly version: number }> => {
    const sourceId = `task-takeover:${input.idempotencyKey}`;
    const coordinates = { projectId: project.id, stage: `taskTakeover:${input.decision}` as const, operationId: input.idempotencyKey,
      workItemId: input.workItemId };
    const refuse = (code: string, statusCode: number): Error => {
      trace({ code: "TASK_TAKEOVER_REFUSED", severity: "warning", outcome: "refused", ...coordinates, reasonCode: code });
      return refusal(code, statusCode);
    };
    let state = await dependencies.read(project, input.workItemId, sourceId);
    if (state === undefined || state.projectId !== project.id) throw refuse("TASK_TAKEOVER_NOT_FOUND", 404);
    const clientRef = `takeover-${input.decision}`;
    // A retried click finds its committed receipt and only finishes delivering the answer.
    let receipt = committedReceipt ?? (await dependencies.receipts(project, sourceId)).find(value => value.clientRef === clientRef && value.status === "committed");
    const prior = receipt === undefined ? undefined : savedAnswers === undefined
      ? await dependencies.answer?.(project, sourceId) : savedAnswers.get(sourceId);
    if (receipt !== undefined && prior === undefined && dependencies.readAtVersion !== undefined) {
      state = await dependencies.readAtVersion(project, state.id, receipt.expectedVersion, sourceId) ?? state;
    }
    // ADR-358: whether the answered request was the Agent's own rescue. A retried click reads it from what the answer
    // committed: the rescuer's deterministic ID among the Task's owners, or the Decline's recorded reason.
    const manager = project.team.manager;
    let rescue = receipt !== undefined && manager !== undefined && (input.decision === "decline" ? receipt.reason === DECLINED_RESCUE
      : taskTakeoverRequest(state)?.profileId === manager.id || state.assignments.some(({ owner }) => owner.id === spawnSubagentId(manager.id, "takeover", state!.id, sourceId)));
    const checkConsent = async () => {
      if (input.byDefault && !await dependencies.automaticAllowed?.(project, state!, input.decision === "agent")) {
        throw refuse("TASK_AUTOMATIC_TAKEOVER_NOT_AUTHORIZED", 409);
      }
    };
    if (!receipt) await checkConsent();
    if (receipt === undefined && input.decision === "agent") {
      // ADR-356: the human hands the Task to the Agent at any time: stop a running turn, then hand over as an Allow does.
      const request = taskTakeoverRequest(state);
      const contract = state.executionContract;
      if (state.version !== input.expectedVersion || contract === undefined || manager === undefined || !agentTakeoverAvailable(state)) {
        throw refuse("TASK_TAKEOVER_NOT_AVAILABLE", 409);
      }
      if (dependencies.running?.(project.id, state.id) === true) {
        if (input.byDefault) throw refuse("TASK_TAKEOVER_TURN_STOPPING", 409);
        await dependencies.stop?.(project.id, state.id, sourceId);
        for (let poll = 0; poll < STOP_POLLS && dependencies.running(project.id, state.id); poll++) {
          await (dependencies.pause ?? (() => Promise.resolve()))(STOP_POLL_MS);
        }
        if (dependencies.running(project.id, state.id)) throw refuse("TASK_TAKEOVER_TURN_STOPPING", 409);
      }
      try { await dependencies.prepare(project, state, manager.id); }
      catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "TASK_TAKEOVER_PREFLIGHT_FAILED";
        throw refuse(code, 409);
      }
      const agentId = spawnSubagentId(manager.id, "takeover", state.id, sourceId);
      const action = { ...contract, clientRef, action: "handover", workItemId: state.id, expectedVersion: state.version, agentId,
        kind: state.kind, taskAction: contract.action, reason: input.byDefault
          ? "The project allows automatic Manager takeover after provider quota exhaustion." : "The human handed this Task to the Agent.",
        ...(request === undefined ? {} : { clearsTakeoverWait: true }) } as unknown as ManagerJiraAction;
      await dependencies.remember?.(project, sourceId, answerContent(state, input, true));
      await checkConsent();
      [receipt] = await dependencies.apply(project, sourceId, [action], `responsibility:${state.id}:${agentId}`);
      if (receipt?.status !== "committed") throw refuse(receipt?.reasonCode ?? "TASK_TAKEOVER_NOT_AVAILABLE", 409);
      trace({ code: "TASK_TAKEOVER_DECIDED", severity: "info", outcome: "succeeded", ...coordinates,
        counters: { expectedVersion: input.expectedVersion, workItemVersion: receipt.currentVersion ?? 0 } });
    }
    if (receipt === undefined) {
      const request = taskTakeoverRequest(state);
      const contract = state.executionContract;
      const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
      if (request === undefined || state.version !== input.expectedVersion || contract === undefined || owner?.kind !== "agent" ||
          state.kind === "feature" || state.kind === "epic") throw refuse("TASK_TAKEOVER_NOT_PENDING", 409);
      rescue = manager !== undefined && request.profileId === manager.id;
      let agentId = owner.id;
      let action: ManagerJiraAction;
      if (input.decision === "allow") {
        try { await dependencies.prepare(project, state, request.profileId); }
        catch (error) {
          const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "TASK_TAKEOVER_PREFLIGHT_FAILED";
          throw refuse(code, 409);
        }
        agentId = spawnSubagentId(request.profileId, "takeover", state.id, sourceId);
        action = { ...contract, clientRef, action: "handover", workItemId: state.id, expectedVersion: state.version, agentId,
          kind: state.kind, taskAction: contract.action, reason: request.reason, clearsTakeoverWait: true } as unknown as ManagerJiraAction;
      } else {
        action = { clientRef, action: "clearBlock", workItemId: state.id, expectedVersion: state.version,
          reason: rescue ? DECLINED_RESCUE : DECLINED };
      }
      await dependencies.remember?.(project, sourceId, answerContent(state, input, rescue));
      await checkConsent();
      [receipt] = await dependencies.apply(project, sourceId, [action], `responsibility:${state.id}:${agentId}`);
      if (receipt?.status !== "committed") throw refuse(receipt?.reasonCode ?? "TASK_TAKEOVER_NOT_PENDING", 409);
      trace({ code: "TASK_TAKEOVER_DECIDED", severity: "info", outcome: "succeeded", ...coordinates,
        counters: { expectedVersion: input.expectedVersion, workItemVersion: receipt.currentVersion ?? 0 } });
    }
    // The answer is the human's message: it records the decision in the conversation and wakes the Agent once.
    try {
      const content = prior?.content ?? answerContent(state, input, rescue);
      const messageId = prior?.messageId ?? await dependencies.post(project, sourceId, content);
      if (await dependencies.attention(project, messageId)) dependencies.wake(project, messageId, content);
    } catch (error) {
      trace({ code: "TASK_TAKEOVER_MESSAGE_FAILED", severity: "error", outcome: "failed", ...coordinates,
        reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "TASK_TAKEOVER_MESSAGE_FAILED" });
      throw error;
    }
    // Recording the answer succeeds independently of runtime readiness. An active project can finish a lost dispatch;
    // an inactive one retains the receipt for reconcile() on its next explicit activation.
    try { await dependencies.recover?.(project, receipt); }
    catch (error) {
      trace({ code: "TASK_TAKEOVER_RECOVERY_FAILED", severity: "warning", outcome: "failed", ...coordinates,
        reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "TASK_TAKEOVER_RECOVERY_FAILED" });
    }
    return { version: receipt.currentVersion ?? state.version };

  };
  const decisions: TaskTakeoverDecisions = {
    async reconcile(project) {
      try {
        const receipts = (await dependencies.receipts(project)).filter(receipt => receipt.status === "committed" &&
          receipt.sourceId.startsWith("task-takeover:") && (receipt.clientRef === "takeover-decline" ? receipt.action === "clearBlock"
            : ["takeover-allow", "takeover-agent"].includes(receipt.clientRef) && receipt.action === "handover"));
        if (receipts.length === 0) return;
        const savedAnswers = await dependencies.answers?.(project, receipts.map(receipt => receipt.sourceId));
        for (const receipt of receipts) {
          const decision = receipt.clientRef.replace(/^takeover-/u, "");
          if (decision !== "allow" && decision !== "decline" && decision !== "agent") continue;
          try {
            await decide(project, { workItemId: receipt.workItemId, expectedVersion: receipt.expectedVersion,
              decision, idempotencyKey: receipt.sourceId.slice("task-takeover:".length) }, receipt, savedAnswers);
          } catch (error) {
            trace({ code: "TASK_TAKEOVER_RECOVERY_FAILED", severity: "warning", outcome: "failed", projectId: project.id,
              stage: `taskTakeover:${decision}`, operationId: receipt.sourceId, workItemId: receipt.workItemId,
              reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "TASK_TAKEOVER_RECOVERY_FAILED" });
          }
        }
      } catch (error) {
        // Read failures leave durable receipts intact and must not abort the project's ordinary activation.
        trace({ code: "TASK_TAKEOVER_RECOVERY_FAILED", severity: "warning", outcome: "failed", projectId: project.id,
          stage: "taskTakeover:reconcile", operationId: `takeover-reconcile:${project.id}`,
          reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "TASK_TAKEOVER_RECOVERY_FAILED" });
      }
    },
    decide,
  };
  return decisions;
}
