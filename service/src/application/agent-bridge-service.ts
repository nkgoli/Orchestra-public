/** Attempt-scoped capability sessions, context bindings and durable typed update acknowledgement for coding runtimes. In-memory deduplication supplements the sink’s ledger; session presence alone is not live Task authority. */
import { featureBoardGroup } from "./feature-board.js";
import type {
  AgentBridgeProvisioningContext,
  AgentBridgeProvisionedSession,
  AgentBridgeProvisioningPort,
  AgentBridgeRuntimeContinuity,
  AgentBridgeTaskPacket,
  AgentTaskUpdate,
  AgentTaskUpdateObservation,
} from "../ports/index.js";
import {
  PROJECT_RUNTIME_KINDS,
  isProjectAgentModelId,
  validateReviewTaskReport,
  parseTaskSelfCheckReport,
  parseTaskWorkReport,
  type WorkItemState,
  type AgentTaskBinding,
} from "../domain/index.js";

export interface AgentBridgeUpdateSink {
  append(
    input: { readonly packet: AgentBridgeTaskPacket; readonly update: AgentTaskUpdate },
    /** Acknowledge durable delivery before follow-up settlement; never call before the message commits. */
    onCommitted?: (delivery: { readonly eventRef: string }) => void,
  ): Promise<{ readonly eventRef: string }>;
}

export interface AgentBridgeServiceOptions {
  /** Called once a grant is revoked; ADR-482 also stops the attempt's own Previews. */
  readonly onSessionRevoked?: (subjectId: string, attemptId: string) => void;
  readonly committedSubmission?: (packet: AgentBridgeTaskPacket) => Promise<AgentTaskUpdate | null>;
  readonly validateTaskAuthority?: (packet: AgentBridgeTaskPacket) => Promise<void>;
  readonly tenantId: string;
  readonly updates: AgentBridgeUpdateSink;
  readonly contextReceipts: {

    prepare(packet: AgentBridgeTaskPacket): Promise<{
      readonly receiptId: string;
      readonly receiptHash: string;
    }>;
  };
  readonly capabilities: {

    issue(): {
      readonly bearerToken: string;
      readonly tokenDigest: string;
    };
    matches(candidate: string, expectedDigest: string): boolean;
  };
}

interface Session {
  readonly notifyFeatureBoard?: NonNullable<AgentBridgeProvisioningContext["notifyFeatureBoard"]>;
  readonly creationOutput?: NonNullable<AgentBridgeProvisioningContext["creationOutput"]>;
  readonly helperWorkspace?: NonNullable<AgentBridgeProvisioningContext["helperWorkspace"]>;
  packet: AgentBridgeTaskPacket;
  readonly subjectId: string;
  readonly tokenDigest: string;
  readonly workspaceRoot?: string;
  readonly runtimeBinding?: AgentTaskBinding;
  readonly continuity?: AgentBridgeRuntimeContinuity;
  contextReceipt: {
    readonly receiptId: string;
    readonly receiptHash: string;
  };
  readonly receipts: Map<
    string,
    {
      readonly fingerprint: string;
      readonly receipt: AgentBridgeUpdateReceipt;
    }
  >;
  readonly pending: Map<
    string,
    {
      readonly fingerprint: string;
      readonly receipt: Promise<AgentBridgeUpdateReceipt>;
    }
  >;
  readonly submissions: Map<string, {
    readonly fingerprint: string;
    readonly receipt: Promise<AgentBridgeSubmissionReceipt>;
  }>;
  latestUpdate?: AgentTaskUpdateObservation;
  featureWorkItemId?: string;
  readonly revocation: AbortController;
  revoked: boolean;
}

export interface AgentBridgeUpdateReceipt {
  readonly eventRef: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly kind: AgentTaskUpdate["kind"];
}

export interface AgentBridgeSubmissionReceipt extends AgentBridgeUpdateReceipt {
  readonly outcome?: "needsWork";
  readonly reasonCode?: string;
  readonly guidance?: string;
}

export interface AgentBridgeWorkingSetSession {
  readonly packet: AgentBridgeTaskPacket;
  readonly workspaceRoot: string;
  readonly continuity: AgentBridgeRuntimeContinuity;
  readonly contextReceipt: {
    readonly receiptId: string;
    readonly receiptHash: string;
  };
}

export interface AgentBridgeContextSession {
  readonly workspaceRoot?: string;
  readonly packet: AgentBridgeTaskPacket;
  readonly contextReceipt: {
    readonly receiptId: string;
    readonly receiptHash: string;
  };
}

/**
 * Attempt-scoped capability bridge between a coding agent and the canonical Work Item ledger.
 *
 * Tokens are held only as digests. Every command is bound to the exact provisioned task and
 * delegated to a durable update sink before an acknowledgement is returned.
 */
export class AgentBridgeService implements AgentBridgeProvisioningPort {
  readonly #options: AgentBridgeServiceOptions;
  readonly #bySubject = new Map<string, Session>();
  readonly #byAttempt = new Map<string, Session>();

  /** Require tenant scope and bind capability issuance, receipt preparation and durable update delivery. */
  constructor(options: AgentBridgeServiceOptions) {
    if (!options.tenantId.trim()) {
      throw new Error("AGENT_BRIDGE_TENANT_REQUIRED");
    }
    this.#options = options;
  }

  /** Prepare context for a running Task packet before issuing an attempt capability; retain token digests and copied continuity metadata. */
  async provision(
    packet: AgentBridgeTaskPacket,
    context?: AgentBridgeProvisioningContext,
  ): Promise<AgentBridgeProvisionedSession> {
    if (
      packet.task.lifecycle !== "IN_PROGRESS" ||
      packet.task.workItemId.length === 0 ||
      packet.attemptId.length === 0 ||
      packet.agentId.length === 0 ||
      !validRuntimeAttribution(packet)
    ) {
      throw new Error("AGENT_BRIDGE_PACKET_INVALID");
    }
    const existing = this.#byAttempt.get(packet.attemptId);
    if (existing !== undefined && !existing.revoked) {
      throw new Error("AGENT_BRIDGE_ATTEMPT_ALREADY_PROVISIONED");
    }
    validateContinuity(context?.continuity);
    const runtimeBinding = context?.runtimeBinding;
    if (runtimeBinding !== undefined && (Object.keys(runtimeBinding).length !== 5 ||
        runtimeBinding.tenantId !== packet.task.scope.tenantId || runtimeBinding.projectId !== packet.task.scope.projectId ||
        runtimeBinding.taskId !== packet.task.workItemId || Object.values(runtimeBinding).some(value =>
          typeof value !== "string" || value.length === 0 || value.length > 512))) {
      throw new Error("AGENT_BRIDGE_RUNTIME_BINDING_INVALID");
    }
    const contextReceipt = await this.#options.contextReceipts.prepare(packet);
    const capability = this.#options.capabilities.issue();
    const bearerToken = capability.bearerToken;
    const subjectId = `agent-attempt:${packet.attemptId}`;
    const session: Session = {
      packet: structuredClone(packet),
      subjectId,
      tokenDigest: capability.tokenDigest,
      ...(context?.notifyFeatureBoard ? { notifyFeatureBoard: context.notifyFeatureBoard } : {}),
      ...(context?.creationOutput ? { creationOutput: context.creationOutput } : {}),
      ...(context?.helperWorkspace ? { helperWorkspace: context.helperWorkspace } : {}),
      ...(runtimeBinding === undefined ? {} : { runtimeBinding: structuredClone(runtimeBinding) }),
      ...(context === undefined
        ? {}
        : { workspaceRoot: context.workspaceRoot }),
      ...(context?.continuity === undefined
        ? {}
        : { continuity: structuredClone(context.continuity) }),
      contextReceipt: structuredClone(contextReceipt),
      receipts: new Map(),
      pending: new Map(),
      submissions: new Map(),
      ...(isFeatureScoped(packet)
        ? { featureWorkItemId: packet.task.workItemId }
        : {}),
      revocation: new AbortController(),
      revoked: false,
    };
    this.#bySubject.set(subjectId, session);
    this.#byAttempt.set(packet.attemptId, session);
    return { subjectId, bearerToken };
  }

  /** Delegate live ledger/grant admission to the configured validator, refusing when that authority check is unavailable. */
  async validateTaskAuthority(packet: AgentBridgeTaskPacket): Promise<void> {
    if (this.#options.validateTaskAuthority === undefined) throw new Error("AGENT_BRIDGE_TASK_AUTHORITY_UNAVAILABLE");
    await this.#options.validateTaskAuthority(packet);
  }

  /** Refresh an idle active session’s permitted Task packet and context receipt while preserving agent, attempt, executor and project identity. */
  async refresh(packet: AgentBridgeTaskPacket): Promise<void> {
    const session = this.#byAttempt.get(packet.attemptId);
    const current = session?.packet;
    if (
      session === undefined ||
      current === undefined ||
      session.revoked ||
      (session.pending.size !== 0 || session.submissions.size !== 0) ||
      packet.task.lifecycle !== "IN_PROGRESS" ||
      packet.agentId !== current.agentId ||
      packet.attemptId !== current.attemptId ||
      packet.executorId !== current.executorId ||
      packet.task.scope.tenantId !== current.task.scope.tenantId ||
      packet.task.scope.projectId !== current.task.scope.projectId ||
      (packet.task.workItemId !== current.task.workItemId &&
        packet.task.workItemId !== session.featureWorkItemId) ||
      !validRuntimeAttribution(packet)
    ) {
      throw new Error("AGENT_BRIDGE_ATTEMPT_REFRESH_INVALID");
    }
    const contextReceipt = await this.#options.contextReceipts.prepare(packet);
    session.packet = structuredClone(packet);
    session.contextReceipt = structuredClone(contextReceipt);
    delete session.latestUpdate;
  }

  /** Match an issued bearer token against active session digests; Task authority remains a separate command boundary. */
  authenticate(bearerToken: string): {
    readonly tenantId: string;
    readonly subjectId: string;
  } | null {
    for (const session of this.#bySubject.values()) {
      if (
        !session.revoked &&
        this.#options.capabilities.matches(
          bearerToken,
          session.tokenDigest,
        )
      ) {
        return {
          tenantId: this.#options.tenantId,
          subjectId: session.subjectId,
        };
      }
    }
    return null;
  }

  /** Return a copy of the active provisioned packet without exposing mutable bridge state. */
  task(subjectId: string): AgentBridgeTaskPacket | null {
    const session = this.#bySubject.get(subjectId);
    return session === undefined || session.revoked
      ? null
      : structuredClone(session.packet);
  }

  /** Resolve live sessions sharing both the authorized group and the physical
   * workspace. A fallback checkout with the same label stays isolated. */
  featureBoardSessions(subjectId: string) {
    const sender = this.#bySubject.get(subjectId);
    if (!sender?.workspaceRoot || sender.revoked || isFeatureScoped(sender.packet)) return [];
    const group = featureBoardGroup(sender.packet.task);
    if (!group) return [];
    return [sender, ...this.#bySubject.values()].flatMap((session, i) => {
      if ((i > 0 && session === sender) || session.revoked || isFeatureScoped(session.packet) ||
          session.workspaceRoot !== sender.workspaceRoot || featureBoardGroup(session.packet.task) !== group) return [];
      const { packet, assertCurrent, revoked } = this.captureExecutionSession(session.subjectId);
      return [{ subjectId: session.subjectId, packet, assertCurrent, revoked,
        ...(session.notifyFeatureBoard ? { notify: session.notifyFeatureBoard } : {}) }];
    });
  }

  /** Internal exact-address lookup; never exposed as an agent directory. */
  collaborationPeer(projectId: string, agentId: string): AgentBridgeTaskPacket | null {
    const matches = [...this.#bySubject.values()].filter((session) =>
      !session.revoked && session.packet.task.scope.projectId === projectId &&
      session.packet.agentId === agentId);
    return matches.length === 1 ? structuredClone(matches[0]!.packet) : null;
  }

  /** Require an active executable Task packet; compatibility Feature-scoped sessions must first bind a ledger-backed child. */
  executionTask(subjectId: string): AgentBridgeTaskPacket {
    const session = this.#bySubject.get(subjectId);
    if (session === undefined || session.revoked) throw notFound();
    if (isFeatureScoped(session.packet)) throw childTaskRequired();
    return structuredClone(session.packet);
  }

  /** A synchronous identity fence; revocation or even same-attempt replacement invalidates it. */
  captureExecutionSession(subjectId: string): {
    readonly creationOutput?: NonNullable<AgentBridgeProvisioningContext["creationOutput"]>;
    readonly helperWorkspace?: NonNullable<AgentBridgeProvisioningContext["helperWorkspace"]>;
    readonly packet: AgentBridgeTaskPacket;
    readonly revoked: AbortSignal;
    readonly assertCurrent: () => void;
  } {
    const session = this.#bySubject.get(subjectId);
    if (session === undefined || session.revoked) throw notFound();
    if (isFeatureScoped(session.packet)) throw childTaskRequired();
    const packet = session.packet;
    return {
      packet: structuredClone(packet),
      revoked: session.revocation.signal,
      ...(session.creationOutput ? { creationOutput: session.creationOutput } : {}),
      ...(session.helperWorkspace ? { helperWorkspace: session.helperWorkspace } : {}),
      assertCurrent: () => {
        if (session.revoked || this.#bySubject.get(subjectId) !== session ||
            this.#byAttempt.get(packet.attemptId) !== session || session.packet !== packet) throw notFound();
      },
    };
  }

  /** Bind a compatibility Feature-scoped session to a running child with matching project, owner and Plan binding; reuse the existing runtime. */
  bindTask(subjectId: string, state: WorkItemState): AgentBridgeTaskPacket {
    const session = this.#bySubject.get(subjectId);
    if (session === undefined || session.revoked) throw notFound();
    const featureWorkItemId = session.featureWorkItemId;
    const owner = state.assignments.findLast(({ active }) => active)?.owner;
    if (
      featureWorkItemId === undefined ||
      (session.pending.size !== 0 || session.submissions.size !== 0) ||
      state.lifecycle !== "IN_PROGRESS" ||
      state.parentId !== featureWorkItemId ||
      state.tenantId !== session.packet.task.scope.tenantId ||
      state.projectId !== session.packet.task.scope.projectId ||
      state.planTask === undefined ||
      owner?.kind !== "agent" ||
      owner.id !== session.packet.agentId
    ) {
      throw Object.assign(new Error("AGENT_BRIDGE_TASK_BINDING_INVALID"), {
        statusCode: 409,
      });
    }
    const task: AgentBridgeTaskPacket["task"] = {
      workItemId: state.id,
      workItemKey: state.key,
      lifecycle: "IN_PROGRESS",
      workItemVersion: state.version,
      assignmentGeneration: state.assignmentGeneration,
      outcomeRef: state.descriptionRef,
      scope: {
        ...session.packet.task.scope,
        taskId: state.id,
        workKind: workKindForTask(state),
      },
      requirementRefs: [...state.planTask.requirementKeys],
      acceptanceCriteriaRefs: [
        ...state.planTask.acceptanceCriterionKeys,
      ],
      dependencyWorkItemIds: state.links
        .filter(({ kind }) => kind === "depends_on")
        .map(({ targetId }) => targetId),
      decisionAndSourceRefs: [state.originRef, "ADR-078"],
      expectedArtifactKinds: ["result", "executionLog"],
      requiredCheckKeys: ["acceptance"],
      constraints: [
        "authority:consultant-authored-task",
        "work-item-scope:task",
        `work-item-kind:${state.kind}`,
        `parent-feature:${featureWorkItemId}`,
        "jira-before-chat",
      ],
      escalationRef: session.packet.task.escalationRef,
      ...(session.packet.task.projectBaseline === undefined
        ? {}
        : {
            projectBaseline: structuredClone(
              session.packet.task.projectBaseline,
            ),
          }),
      ...(session.packet.task.reviewDigests === undefined
        ? {}
        : { reviewDigests: structuredClone(session.packet.task.reviewDigests) }),
      ...(state.executionContract === undefined
        ? {}
        : {
            executionContract: structuredClone(state.executionContract),
            executionContractAuthor: "consultant" as const,
          }),
      ...(session.packet.task.managerTask === undefined
        ? {}
        : { managerTask: session.packet.task.managerTask }),
      ...(session.packet.task.inputAttachments === undefined
        ? {}
        : { inputAttachments: session.packet.task.inputAttachments }),
    };
    session.packet = {
      ...session.packet,
      task,
      resolved: {
        objective: displayRef(state.descriptionRef),
        requirements: [...state.planTask.requirementKeys],
        acceptanceCriteria: [...state.planTask.acceptanceCriterionKeys],
        decisionsAndSources: [state.originRef, "ADR-078"],
      },
    };
    session.featureWorkItemId = featureWorkItemId;
    delete session.latestUpdate;
    return structuredClone(session.packet);
  }

  /** Return the provisioned checkout only for an active session with workspace context. */
  workspaceRoot(subjectId: string): string | null {
    const session = this.#bySubject.get(subjectId);
    return session === undefined || session.revoked ||
        session.workspaceRoot === undefined
      ? null
      : session.workspaceRoot;
  }

  /** Require executable Task scope, a retained workspace and explicit continuity coordinates before exposing working-set context. */
  workingSetSession(subjectId: string): AgentBridgeWorkingSetSession {
    const session = this.#bySubject.get(subjectId);
    if (
      session === undefined ||
      session.revoked ||
      session.workspaceRoot === undefined ||
      session.continuity === undefined ||
      isFeatureScoped(session.packet)
    ) {
      throw continuityUnavailable();
    }
    return {
      packet: structuredClone(session.packet),
      workspaceRoot: session.workspaceRoot,
      continuity: structuredClone(session.continuity),
      contextReceipt: structuredClone(session.contextReceipt),
    };
  }

  /** Exact active Task/attempt and signed root receipt without a continuity capability gate. */
  contextSession(subjectId: string): AgentBridgeContextSession {
    const session = this.#bySubject.get(subjectId);
    if (session === undefined || session.revoked) throw notFound();
    if (isFeatureScoped(session.packet)) throw childTaskRequired();
    return {
      ...(session.workspaceRoot === undefined ? {} : { workspaceRoot: session.workspaceRoot }),
      packet: structuredClone(session.packet),
      contextReceipt: structuredClone(session.contextReceipt),
    };
  }

  /** Read only the retained conversation binding selected by the executor for this authenticated attempt. */
  terminalRuntimeBinding(subjectId: string): AgentTaskBinding | undefined {
    const session = this.#bySubject.get(subjectId);
    if (!session || session.revoked || isFeatureScoped(session.packet)) throw notFound();
    return session.runtimeBinding === undefined ? undefined : structuredClone(session.runtimeBinding);
  }

  /** Join an exact in-flight HTTP submission before evidence/Git preparation; serialize distinct reports for the same attempt. */
  async deliverSubmission(
    subjectId: string,
    idempotencyKey: string,
    fingerprint: string,
    deliver: () => Promise<AgentBridgeSubmissionReceipt>,
  ): Promise<AgentBridgeSubmissionReceipt> {
    const session = this.#bySubject.get(subjectId);
    if (!session || session.revoked) throw notFound();
    if (isFeatureScoped(session.packet)) throw childTaskRequired();
    const pending = session.submissions.get(idempotencyKey);
    if (pending) {
      if (pending.fingerprint !== fingerprint) throw idempotencyConflict();
      return pending.receipt;
    }
    const predecessors = [...session.submissions.values()].map(entry => entry.receipt);
    const receipt = waitForSubmissions(session, predecessors).then(() => {
      if (session.revoked) throw notFound();
      return deliver();
    }).finally(() => {
      if (session.submissions.get(idempotencyKey)?.receipt === receipt) session.submissions.delete(idempotencyKey);
    });
    session.submissions.set(idempotencyKey, { fingerprint, receipt });
    return receipt;
  }

  /** Coalesce identical pending updates and acknowledge only durable sink appends, rejecting reused keys with changed report content. */
  async update(
    subjectId: string,
    update: AgentTaskUpdate,
  ): Promise<AgentBridgeUpdateReceipt> {
    const session = this.#bySubject.get(subjectId);
    if (session === undefined || session.revoked) {
      throw notFound();
    }
    if (isFeatureScoped(session.packet)) throw childTaskRequired();
    validateUpdate(update);
    const fingerprint = updateFingerprint(update);
    const replay = session.receipts.get(update.idempotencyKey);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) throw idempotencyConflict();
      return replay.receipt;
    }
    const pending = session.pending.get(update.idempotencyKey);
    if (pending !== undefined) {
      if (pending.fingerprint !== fingerprint) throw idempotencyConflict();
      return pending.receipt;
    }
    let accept!: (delivery: { readonly eventRef: string }) => void;
    let reject!: (error: unknown) => void;
    let settled = false;
    const append = new Promise<AgentBridgeUpdateReceipt>((resolve, fail) => {
      reject = error => {
        if (settled) return;
        settled = true;
        session.pending.delete(update.idempotencyKey);
        fail(error);
      };
      accept = ({ eventRef }) => {
        // The sink may still be settling dependencies after durable delivery.
        // Keep the first receipt immutable and release the caller at that commit.
        if (settled) return;
        const receipt: AgentBridgeUpdateReceipt = {
          eventRef,
          workItemId: session.packet.task.workItemId,
          attemptId: session.packet.attemptId,
          kind: update.kind,
        };
        const observation = {
          ...structuredClone(update),
          task: structuredClone(session.packet.task),
        };
        session.receipts.set(update.idempotencyKey, { fingerprint, receipt });
        session.latestUpdate = observation;
        settled = true;
        session.pending.delete(update.idempotencyKey);
        resolve(receipt);
      };
    });
    // Defer invocation until pending is registered, including synchronous sinks.
    void Promise.resolve()
      .then(() => this.#options.updates.append({ packet: session.packet, update }, accept))
      .then(accept)
      .catch(reject);
    session.pending.set(update.idempotencyKey, {
      fingerprint,
      receipt: append,
    });
    return append;
  }

  /** Recover an already committed submission through the same update path when the local bridge observation is missing. */
  async reconcileSubmission(attemptId: string): Promise<AgentTaskUpdateObservation | null> {
    const session = [...this.#bySubject.values()].find(session => session.packet.attemptId === attemptId && !session.revoked);
    if (!session || !this.#options.committedSubmission) return this.latestUpdate(attemptId);
    // A model can finish while its HTTP caller timed out. Do not spend a repair
    // turn or read a misleading empty report while the original write still runs.
    await waitForSubmissions(session, [...session.submissions.values()].map(entry => entry.receipt));
    if (session.revoked) return null;
    const report = await this.#options.committedSubmission(session.packet);
    if (report) await this.update(session.subjectId, report);
    return this.latestUpdate(attemptId);
  }

  /** Return the last acknowledged update for an active attempt as a detached copy. */
  latestUpdate(attemptId: string): AgentTaskUpdateObservation | null {
    const session = this.#byAttempt.get(attemptId);
    return session === undefined ||
        session.revoked ||
        session.latestUpdate === undefined
      ? null
      : structuredClone(session.latestUpdate);
  }

  /** Remove future capability access and notify revocation; this does not cancel an update already submitted to the durable sink. */
  async revoke(attemptId: string): Promise<void> {
    const session = this.#byAttempt.get(attemptId);
    if (session !== undefined) {
      session.revoked = true;
      session.revocation.abort();
      this.#bySubject.delete(session.subjectId);
      this.#byAttempt.delete(attemptId);
      this.#options.onSessionRevoked?.(session.subjectId, attemptId);
    }
  }
}

/** Await the original operations without keeping shutdown or queued writes behind a revoked capability. */
async function waitForSubmissions(session: Session, pending: readonly Promise<unknown>[]): Promise<void> {
  if (session.revoked || pending.length === 0) return;
  await new Promise<void>(resolve => {
    const signal = session.revocation.signal;
    const done = () => { signal.removeEventListener("abort", done); resolve(); };
    signal.addEventListener("abort", done, { once: true });
    void Promise.allSettled(pending).then(done);
    if (signal.aborted) done();
  });
}

/** Require runtime kind and configured model together, permitting packets where both are absent. */
function validRuntimeAttribution(packet: AgentBridgeTaskPacket): boolean {
  const hasRuntimeKind = packet.runtimeKind !== undefined;
  const hasConfiguredModel = packet.configuredModel !== undefined;
  if (hasRuntimeKind !== hasConfiguredModel) return false;
  if (!hasRuntimeKind) return true;
  return (
    PROJECT_RUNTIME_KINDS.includes(packet.runtimeKind!)
    && isProjectAgentModelId(packet.configuredModel)
  );
}

/** Validate optional lease identity and positive attempt, assignment, lease and executor fences. */
function validateContinuity(
  continuity: AgentBridgeRuntimeContinuity | undefined,
): void {
  if (continuity === undefined) return;
  if (
    !continuity.leaseId.trim() ||
    [
      continuity.attemptVersion,
      continuity.assignmentGeneration,
      continuity.leaseGeneration,
      continuity.fence,
    ].some((value) => !Number.isSafeInteger(value) || value < 1)
  ) {
    throw new Error("AGENT_BRIDGE_CONTINUITY_INVALID");
  }
}

/** Reject structural Epic/Feature kinds when binding executable Task scope. */
function workKindForTask(
  state: WorkItemState,
): AgentBridgeTaskPacket["task"]["scope"]["workKind"] {
  if (state.kind === "epic" || state.kind === "feature") {
    throw new Error("AGENT_BRIDGE_EXECUTABLE_TASK_KIND_REQUIRED");
  }
  return state.kind;
}

/** Strip the first reference prefix for the displayed objective without changing the stored source coordinate. */
function displayRef(value: string): string {
  const separator = value.indexOf(":");
  return separator === -1 ? value : value.slice(separator + 1);
}

/** Recognize explicit Feature-scope constraints that cannot emit executable Task updates before binding a child. */
function isFeatureScoped(packet: AgentBridgeTaskPacket): boolean {
  return (
    packet.task.constraints.includes("work-item-scope:feature") ||
    packet.task.constraints.includes("work-item-kind:feature")
  );
}

/** Serialize the report fields that define local idempotency meaning, excluding the command key itself. */
function updateFingerprint(update: AgentTaskUpdate): string {
  return JSON.stringify([
    update.kind,
    update.summary,
    update.artifactRefs,
    update.checkRefs,
    update.evidenceRefs ?? [],
    update.risks ?? [],
    update.reviewReport ?? null,
    update.suggestedRespondent ?? null,
    update.selfCheckReport ?? null,
    ...(update.workReport === undefined ? [] : [update.workReport]),
  ]);
}

/** Bound update content and references, allowing owner/review reports only on submissions and respondent hints only on questions. */
function validateUpdate(update: AgentTaskUpdate): void {
  if (update.workReport !== undefined) {
    if (update.kind !== "submission") throw new Error("TASK_WORK_REPORT_SUBMISSION_REQUIRED");
    parseTaskWorkReport(update.workReport);
  }
  if (update.selfCheckReport !== undefined) {
    if (update.kind !== "submission") throw new Error("AGENT_SELF_CHECK_SUBMISSION_REQUIRED");
    parseTaskSelfCheckReport(update.selfCheckReport);
  }
  if (
    !["progress", "blocked", "question", "proposal", "submission"].includes(
      update.kind,
    ) ||
    update.summary.length === 0 ||
    update.summary.length > 4_096 ||
    update.summary.includes("\0") ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(
      update.idempotencyKey,
    ) ||
    update.artifactRefs.length > 64 ||
    update.checkRefs.length > 64 ||
    (update.evidenceRefs?.length ?? 0) > 64 ||
    (update.risks?.length ?? 0) > 32 ||
    (update.reviewReport !== undefined && update.kind !== "submission") ||
    (update.suggestedRespondent !== undefined &&
      (update.kind !== "question" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(
          update.suggestedRespondent,
        ))) ||
    [
      ...update.artifactRefs,
      ...update.checkRefs,
      ...(update.evidenceRefs ?? []),
    ].some(
      (value) =>
        !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(value),
    ) ||
    (update.risks ?? []).some(
      (value) =>
        value.trim().length === 0 ||
        value.length > 1_024 ||
      value.includes("\0"),
    )
  ) {
    throw Object.assign(new Error("AGENT_BRIDGE_UPDATE_INVALID"), {
      statusCode: 400,
    });
  }
  if (update.reviewReport !== undefined) {
    try {
      validateReviewTaskReport(update.reviewReport);
    } catch {
      throw Object.assign(new Error("AGENT_BRIDGE_UPDATE_INVALID"), {
        statusCode: 400,
      });
    }
  }
}

/** Hide absent or revoked bridge sessions behind the same 404 response. */
function notFound(): Error {
  return Object.assign(new Error("AGENT_BRIDGE_SESSION_NOT_FOUND"), {
    statusCode: 404,
  });
}

/** Return a 409 when one update key is reused with different report content. */
function idempotencyConflict(): Error {
  return Object.assign(new Error("AGENT_BRIDGE_IDEMPOTENCY_CONFLICT"), {
    statusCode: 409,
  });
}

/** Refuse executable operations until a Feature-scoped session binds an actual child Task. */
function childTaskRequired(): Error {
  return Object.assign(new Error("AGENT_BRIDGE_CHILD_TASK_REQUIRED"), {
    statusCode: 409,
    orchestraReasonCode: "AGENT_BRIDGE_CHILD_TASK_REQUIRED",
  });
}

/** Return a typed conflict when the active session lacks the working-set continuity contract. */
function continuityUnavailable(): Error {
  return Object.assign(new Error("TASK_WORKING_SET_CONTINUITY_UNAVAILABLE"), {
    statusCode: 409,
    orchestraReasonCode: "TASK_WORKING_SET_CONTINUITY_UNAVAILABLE",
  });
}
