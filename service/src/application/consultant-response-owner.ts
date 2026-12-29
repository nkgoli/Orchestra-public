/** Serializes replies per project recipient and settles durable delivery evidence. Failures preserve whether continuation was never invoked, uncertain or completed before settlement failed. */
import type { RegisteredProject, WorkItemState } from "../domain/index.js";
import type { ManagedWorkExecutorPort, ManagerConsultantResponse, OperationalDiagnosticEvent } from "../ports/index.js";
import type { ConsultantResponseDeliveryService, ConsultantResponseDeliveryAuthority } from "./consultant-response-delivery-service.js";
import type { ManagerAttentionService, ManagerAttentionAuthority } from "./manager-attention-service.js";
import type { WorkItemService, WorkItemCommandAuthority } from "./work-item-service.js";
import type { QueuedManagerTurn } from "./manager-turn-owner.js";
import type { ProviderSessionWaits } from "./provider-session-waits.js";
import { taskResources } from "./task-scheduling.js";
import type { SubagentTurnSlots } from "./subagent-turn-slots.js";
import { subagentProfileId } from "../domain/index.js";
import { executionFailureOf, executionFailureProviderResetAt, executionFailureRetryable, type ExecutionFailure } from "../ports/index.js";

const MANAGER_RESPONSE_SETTLEMENT_RACE_CODES = new Set([
  "MANAGER_CONSULTANT_RESPONSE_NOT_IN_PROGRESS",
  "MANAGER_CONSULTANT_RESPONSE_VERSION_CONFLICT",
  "PROJECT_RUNTIME_CONSULTANT_RESPONSE_NOT_RESUMABLE",
]);
const MANAGER_RESPONSE_SUPERSEDING_LIFECYCLES:
  ReadonlySet<WorkItemState["lifecycle"]> = new Set([
    "VERIFYING",
    "RESOLVED",
    "CLOSED",
    "CANCELLED",
  ]);

/** Owns per-recipient continuation delivery and its durable settlement/reconciliation. */
export class ConsultantResponseOwner {
  readonly #runs = new Map<string, Promise<void>>();
  /** Injects continuation, validation and durable receipt/attention operations without owning Task policy. */
  constructor(private readonly dependencies: {
    /** ADR-293: the turn lock of a model server on this machine or network the agent's profile uses, if any. */
    readonly localModelEndpoint?: (project: RegisteredProject, agentId: string) => Promise<string | undefined>;
    readonly paused?: (projectId: string, agentId: string) => Promise<boolean>;
    readonly tenantId: string;
    readonly subjectId: string;
    readonly providerWaits?: ProviderSessionWaits;
    readonly reconcileRuntime?: (project: RegisteredProject, workItemId: string) => Promise<void>;
    readonly active?: (project: RegisteredProject) => boolean;
    readonly workExecutor: ManagedWorkExecutorPort | undefined;
    readonly slots: Pick<SubagentTurnSlots, "run">;
    readonly consultantResponseDeliveries: Pick<ConsultantResponseDeliveryService, "read" | "settle">;
    readonly interruptedWorkItems: Pick<WorkItemService, "read">;
    readonly managerAttention: Pick<ManagerAttentionService, "recordPending">;
    readonly managerJiraAuthority: (project: RegisteredProject, sourceId: string) => WorkItemCommandAuthority;
    readonly consultantResponseDeliveryAuthority: (projectId: string, sourceId: string) => ConsultantResponseDeliveryAuthority;
    readonly managerAttentionAuthority: (projectId: string, sourceId: string) => ManagerAttentionAuthority;
    readonly validateManagerConsultantResponse: (input: { readonly project: RegisteredProject; readonly sourceMessageId: string; readonly response: ManagerConsultantResponse; readonly decisionAuthority?: "human" }) => Promise<WorkItemState>;
    readonly recordHumanCommandReceipt: (project: RegisteredProject, sourceId: string, workItemId: string, status: "rejected", reasonCode: string, clientRef: string) => Promise<unknown>;
    readonly queueManagerTurn: (input: QueuedManagerTurn) => unknown;
    readonly safeReasonCode: (error: unknown) => string;
    readonly diagnostic: (event: OperationalDiagnosticEvent) => Promise<void>;
  }) {}
  busyAgent(projectId: string, agentId: string): boolean {
    return [...this.#runs.keys()].some(key => { const [project, owner] = key.split("\0");
      return project === projectId && owner !== undefined && (owner === agentId || subagentProfileId(owner) === agentId); });
  }
  /** Reports whether any recipient queue still has tracked work for this project. */
  busy(projectId: string): boolean { return [...this.#runs.keys()].some(key => key.startsWith(projectId + "\0")); }
  /** Returns tracked delivery tails so lifecycle owners can await outstanding work. */
  pending(): readonly Promise<void>[] { return [...this.#runs.values()]; }
  /** Queues one exact-recipient reply, checks prior settlement and current Task authority, then records delivery or a correlated failure. */
  queue(input: {
    readonly project: RegisteredProject;
    readonly decisionAuthority?: "human";
    readonly sourceMessageId: string;
    readonly responseMessageId: string;
    readonly content: string;
    readonly response: ManagerConsultantResponse;
  }): void {
    const executor = this.dependencies.workExecutor;
    const continueWork = executor?.continue?.bind(executor);
    if (continueWork === undefined) {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_EXECUTOR_UNAVAILABLE");
    }
    /** Serialize each recipient independently; a failed earlier reply must not strand later queued replies. */
    const runKey = [input.project.id, input.response.agentId].join("\0");
    const prior = this.#runs.get(runKey) ?? Promise.resolve();
    let continuationCompleted = false;
    let continuationInvoked = false;
    let providerStop: string | undefined;
    const run = prior.catch(() => undefined).then(async () => {
      if (await this.dependencies.paused?.(input.project.id, input.response.agentId)) return;
      const authority = this.dependencies.consultantResponseDeliveryAuthority(
        input.project.id,
        input.responseMessageId,
      );
      const settled = await this.dependencies.consultantResponseDeliveries.read(
        input.responseMessageId,
        input.response.clientRef,
        authority,
      );
      if (settled !== undefined) return;
      if (!input.content.trim()) {
        throw new Error("MANAGER_CONSULTANT_RESPONSE_CONTENT_UNAVAILABLE");
      }
      // Only an uninvoked reply may re-enter the delivery queue. On release the
      // original envelope must still be unsettled, current and owned by this recipient.
      const deferReply = (state: WorkItemState) => {
        const owner = state.assignments.findLast(a => a.active)?.owner;
        return owner?.kind === "agent" && this.dependencies.providerWaits?.defer(
          input.project, owner.id, state.id, state.assignmentGeneration, async () => {
            if (this.dependencies.active?.(input.project) !== false) this.queue(input);
          }, JSON.stringify([input.responseMessageId, input.response.clientRef]));
      };
      if (this.dependencies.providerWaits?.limited(input.project, input.response.agentId) &&
          deferReply(await this.dependencies.validateManagerConsultantResponse(input))) return;
      // ADR-276: an Agent reply resumes its subagent in the next free slot, ahead of new starts;
      // validation follows the wait. A human reply never waits but counts.
      // The saved assignment is a scheduling hint only. Validate authority afresh after admission.
      const saved = await this.dependencies.interruptedWorkItems.read(input.response.workItemId,
        this.dependencies.managerJiraAuthority(input.project, input.sourceMessageId));
      const endpointKey = await this.dependencies.localModelEndpoint?.(input.project, input.response.agentId);
      const turn = await this.dependencies.slots.run(input.project.id, input.response.workItemId,
        input.decisionAuthority === "human" ? "immediate" : "resume", async () => {
          const currentWorkItem = await this.dependencies.validateManagerConsultantResponse(input);
          if (await this.dependencies.paused?.(input.project.id, currentWorkItem.assignments.findLast(value => value.active)?.owner.id ?? input.response.agentId)) return;
          if (this.dependencies.providerWaits && deferReply(currentWorkItem)) return;
          continuationInvoked = true;
          // A reply may name the profile. Bind the stop to the Task's exact subagent.
          const targetAgentId = currentWorkItem.assignments?.findLast(({ active }) => active)?.owner.id ?? input.response.agentId;
          try {
            await continueWork({
              tenantId: this.dependencies.tenantId,
              projectId: input.project.id,
              sourceMessageId: input.responseMessageId,
              clientRef: input.response.clientRef,
              workItemId: input.response.workItemId,
              expectedVersion: input.response.expectedVersion,
              targetAgentId,
              content: input.content,
              workItem: currentWorkItem,
            });
          } catch (error) {
            const failure = executionFailureOf(error);
            const reason = failure?.cause ?? this.dependencies.safeReasonCode(error);
            if ((!failure?.identity.taskId || failure.identity.taskId === input.response.workItemId) &&
                this.dependencies.providerWaits?.requireChoice(input.project, targetAgentId, currentWorkItem.id,
                  currentWorkItem.assignmentGeneration, reason, executionFailureProviderResetAt(failure))) {
              // The reply was invoked. Settle it once and leave further execution to the human.
              providerStop = reason;
            }
            throw error;
          }
        }, taskResources(endpointKey, [saved?.titleRef, saved?.descriptionRef].join("\n"), saved?.executionContract));
      // Shutdown while queued: the unsettled committed response is requeued on restart.
      if (turn.status === "closed" || !continuationInvoked) return;
      continuationCompleted = true;
      await this.dependencies.consultantResponseDeliveries.settle(
        {
          sourceMessageId: input.responseMessageId,
          response: input.response,
          status: "delivered",
        },
        authority,
      );
      await this.dependencies.diagnostic({
        severity: "info",
        code: "MANAGER_CONSULTANT_RESPONSE_DELIVERED",
        subsystem: "collaboration",
        stage: "executionDispatch",
        operationId: input.responseMessageId,
        correlationId: `correlation:manager-response:${input.responseMessageId}`,
        projectId: input.project.id,
        workItemId: input.response.workItemId,
        outcome: "succeeded",
        counters: { recipients: 1 },
      });
    });
    // Settle the original envelope once. A failed continuation may already have
    // produced effects, so recovery must not redeliver the same answer.
    const settleFailure = async (reasonCode: string) => {
      const authority = this.dependencies.consultantResponseDeliveryAuthority(input.project.id, input.responseMessageId);
      await this.dependencies.consultantResponseDeliveries.settle({
        sourceMessageId: input.responseMessageId, response: input.response, status: "failed", reasonCode,
      }, input.decisionAuthority === "human" ? { ...authority, actor: { kind: "user", id: this.dependencies.subjectId } } : authority)
        .catch(async (settlementError) => {
          await this.dependencies.diagnostic({
            severity: "error", code: "MANAGER_CONSULTANT_RESPONSE_SETTLEMENT_FAILED",
            subsystem: "collaboration", stage: "reconciliation", operationId: input.responseMessageId,
            correlationId: `correlation:manager-response:${input.responseMessageId}`,
            projectId: input.project.id, workItemId: input.response.workItemId,
            reasonCode: this.dependencies.safeReasonCode(settlementError), retryable: true,
          });
        });
    };
    /** Preserve effect certainty before reconciliation; an invoked continuation cannot be treated as an untouched request. */
    const tracked = run.catch(async (error) => {
      if (providerStop) return settleFailure(providerStop);
      const reasonCode = this.dependencies.safeReasonCode(error);
      if (reasonCode === "AGENT_EXECUTION_PAUSED" || /^(?:PERSISTENT_BACKEND_)?(?:CANCELLED|USER_CANCELLED|ABORTED)$/u.test(reasonCode) && await this.dependencies.paused?.(input.project.id, input.response.agentId)) return;
      const executionFailure: ExecutionFailure = executionFailureOf(error) ?? { version: 1, cause: reasonCode, stage: "delivery",
        effect: continuationCompleted ? "completed" : continuationInvoked ? "uncertain" : "notStarted",
        recovery: continuationInvoked ? "reconcile" : "none", identity: { taskId: input.response.workItemId } };
      if (
        !continuationCompleted &&
        MANAGER_RESPONSE_SETTLEMENT_RACE_CODES.has(reasonCode)
      ) {
        try {
          const current = await this.dependencies.interruptedWorkItems.read(
            input.response.workItemId,
            this.dependencies.managerJiraAuthority(input.project, input.sourceMessageId),
          );
          if (
            current !== undefined &&
            current.version > input.response.expectedVersion &&
            MANAGER_RESPONSE_SUPERSEDING_LIFECYCLES.has(current.lifecycle)
          ) {
            await this.dependencies.consultantResponseDeliveries.settle(
              {
                sourceMessageId: input.responseMessageId,
                response: input.response,
                status: "superseded",
                reasonCode:
                  "MANAGER_CONSULTANT_RESPONSE_WORK_ITEM_SETTLED",
              },
              this.dependencies.consultantResponseDeliveryAuthority(
                input.project.id,
                input.responseMessageId,
              ),
            );
            await this.dependencies.diagnostic({
              severity: "info",
              code: "MANAGER_CONSULTANT_RESPONSE_SUPERSEDED",
              subsystem: "collaboration",
              stage: "executionDispatch",
              operationId: input.responseMessageId,
              correlationId:
                `correlation:manager-response:${input.responseMessageId}`,
              projectId: input.project.id,
              workItemId: input.response.workItemId,
              reasonCode:
                "MANAGER_CONSULTANT_RESPONSE_WORK_ITEM_SETTLED",
              outcome: "succeeded",
              counters: {
                workItemVersionDelta:
                  current.version - input.response.expectedVersion,
              },
            });
            return;
          }
        } catch (settlementError) {
          await this.dependencies.diagnostic({
            severity: "error",
            code: "MANAGER_CONSULTANT_RESPONSE_SETTLEMENT_FAILED",
            subsystem: "collaboration",
            stage: "reconciliation",
            operationId: input.responseMessageId,
            correlationId:
              `correlation:manager-response:${input.responseMessageId}`,
            projectId: input.project.id,
            workItemId: input.response.workItemId,
            reasonCode: this.dependencies.safeReasonCode(settlementError),
            retryable: true,
          });
        }
      }
      /** Return human-command failure receipts directly while preserving the human-authored delivery policy. */
      if (input.decisionAuthority === "human") {
        await this.dependencies.recordHumanCommandReceipt(input.project, input.sourceMessageId, input.response.workItemId, "rejected", reasonCode, `human-response:${input.response.clientRef}`);
        if (!continuationCompleted) await this.dependencies.consultantResponseDeliveries.settle({ sourceMessageId: input.responseMessageId, response: input.response, status: "failed", reasonCode }, { ...this.dependencies.consultantResponseDeliveryAuthority(input.project.id, input.responseMessageId), actor: { kind: "user", id: this.dependencies.subjectId } });
        return;
      }
      const failureStage = continuationCompleted
        ? "settlement" as const
        : continuationInvoked ? "continuation" as const : "delivery" as const;
      await this.dependencies.diagnostic({
        severity: "error",
        code: continuationCompleted
          ? "MANAGER_CONSULTANT_RESPONSE_SETTLEMENT_FAILED"
          : "MANAGER_CONSULTANT_RESPONSE_FAILED",
        subsystem: "collaboration",
        stage: "executionDispatch",
        operationId: input.responseMessageId,
        correlationId: `correlation:manager-response:${input.responseMessageId}`,
        projectId: input.project.id,
        workItemId: input.response.workItemId,
        reasonCode,
        retryable: executionFailureRetryable(executionFailure),
      });
      const reconciliationSourceId = [
        "reconciliation",
        "manager-response",
        input.responseMessageId,
        input.response.clientRef,
      ].join(":");
      try {
        const attention = await this.dependencies.managerAttention.recordPending(
          {
            sourceId: reconciliationSourceId,
            sourceKind: "reconciliation",
            consultantResponseFailure: {
              executionFailure,
              stage: failureStage,
              sourceMessageId: input.responseMessageId,
              clientRef: input.response.clientRef,
              agentId: input.response.agentId,
              workItemId: input.response.workItemId,
              expectedVersion: input.response.expectedVersion,
              reasonCode,
            },
          },
          this.dependencies.managerAttentionAuthority(
            input.project.id,
            reconciliationSourceId,
          ),
        );
        if (attention.status === "pending") {
          this.dependencies.queueManagerTurn({
            projectId: input.project.id,
            sourceMessageId: reconciliationSourceId,
            content: "",
            trigger: "reconciliation",
          });
        }
      } catch (attentionError) {
        await this.dependencies.diagnostic({
          severity: "error",
          code: "MANAGER_CONSULTANT_RESPONSE_ATTENTION_FAILED",
          subsystem: "collaboration",
          stage: "reconciliation",
          operationId: input.responseMessageId,
          correlationId: `correlation:manager-response:${input.responseMessageId}`,
          projectId: input.project.id,
          workItemId: input.response.workItemId,
          reasonCode: this.dependencies.safeReasonCode(attentionError),
          retryable: true,
        });
      }
      if (!continuationCompleted) await settleFailure(reasonCode);
    }).finally(async () => {
      // Only the current tail may release this recipient. The retained attempt
      // owns reconciliation independently of any later queued reply.
      if (this.#runs.get(runKey) === tracked) this.#runs.delete(runKey);
      if (providerStop && this.dependencies.active?.(input.project) !== false) {
        try { await this.dependencies.reconcileRuntime?.(input.project, input.response.workItemId); }
        catch (error) {
          await this.dependencies.diagnostic({ severity: "warning", code: "TASK_RUNTIME_RECONCILIATION_FAILED",
            subsystem: "runtime", stage: "recovery", projectId: input.project.id, workItemId: input.response.workItemId,
            reasonCode: this.dependencies.safeReasonCode(error), retryable: true }).catch(() => undefined);
        }
      }
    });
    this.#runs.set(runKey, tracked);
    void tracked.catch(() => undefined);
  }
}
