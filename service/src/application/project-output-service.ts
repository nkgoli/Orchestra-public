/** Submitted output reads and explicit current-output selection. Sealed revision custody is separate from Task acceptance and from the selection event that changes the project’s visible head. */
import { outputRevision, parseProjectOutputPromotion, parseSubmittedOutputReference } from "../domain/index.js";
import type { ActorRef, JsonObject, ProjectOutputContext, ProjectOutputHead, ProjectOutputPromotion,
  ProjectOutputSubmission, SubmittedOutputReference, WorkItemState } from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort, ProjectOutputCustodyPort, ProjectOutputReadPurpose } from "../ports/index.js";

export const PROJECT_OUTPUT_SELECTION_SCHEMA = "orchestra.projectOutput.selected.v1";
const AGGREGATE = "project_output_selection";

/** Read the latest explicit output selection; absence lets the caller choose the installation’s version-zero fallback. */
export async function readProjectOutputSelection(events: EventStorePort, tenantId: string, projectId: string): Promise<ProjectOutputHead | undefined> {

  const event = (await events.loadAggregate({ tenantId, aggregateType: AGGREGATE, aggregateId: projectId, limit: 1 }))[0];
  if (event === undefined) return undefined;
  if (event.aggregate.id !== projectId || event.schema !== PROJECT_OUTPUT_SELECTION_SCHEMA) throw failure("PROJECT_OUTPUT_SELECTION_INVALID");
  const result = parseSubmittedOutputReference(event.payload["result"]);
  return { version: event.aggregate.sequence, revision: result.outputRevision, result };
}

/** PM-134/FR-GIT-004: submission grants reads; only an explicit decision selects current output. */
export class ProjectOutputService {
  /** Bind selection events, sealed output custody and scoped Task reads; output selection does not perform a Git merge. */
  constructor(private readonly dependencies: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly digest: (value: string) => string;
    readonly custody: ProjectOutputCustodyPort;
    readonly readTask: (tenantId: string, projectId: string, workItemId: string) => Promise<WorkItemState | undefined>;
  }) {}

  /** Read the explicitly selected revision, falling back to the installation’s existing output at version zero when no selection was recorded. */
  async head(tenantId: string, projectId: string): Promise<ProjectOutputHead> {
    return await readProjectOutputSelection(this.dependencies.events, tenantId, projectId) ??
      { version: 0, revision: await this.dependencies.custody.legacyRevision(projectId) };
  }

  /** Require an exact Task submission artifact reference before reading the sealed revision from custody. */
  async read(tenantId: string, projectId: string, reference: SubmittedOutputReference, purpose: ProjectOutputReadPurpose = "files") {
    reference = parseSubmittedOutputReference(reference);
    const task = await this.#task(tenantId, projectId, reference.workItemId);
    const submission = task.submissions.find(({ id }) => id === reference.submissionId);
    if (submission === undefined || !submission.artifactRefs.some((ref) => matchesRevision(ref, reference.outputRevision))) {
      throw failure("PROJECT_OUTPUT_SUBMISSION_NOT_FOUND", 404);
    }
    return this.dependencies.custody.revision(projectId, reference.outputRevision, purpose);
  }

  /** Build bounded submission metadata from recorded output manifests, marking unavailable file lists without inspecting project source. */
  async context(tenantId: string, projectId: string, taskIds: readonly string[]): Promise<ProjectOutputContext> {
    const unique = [...new Set(taskIds)];
    const submissions: ProjectOutputSubmission[] = [];
    let truncated = unique.length > 512;
    for (const taskId of unique.slice(-512)) {
      const task = await this.#task(tenantId, projectId, taskId);
      for (const submission of task.submissions) {
        for (const reference of submission.artifactRefs) {
          const match = /^artifact:project-output-revision:([a-f0-9]{32}|[a-f0-9]{64})$/u.exec(reference);
          if (match === null) continue;
          const output = await this.dependencies.custody.recordedRevision?.(projectId, match[1]!);
          // Legacy short IDs without a manifest cannot be expanded without source inspection.
          if (output === undefined && match[1]!.length !== 64) { truncated = true; continue; }
          const files = output?.files ?? [];
          submissions.push({ workItemId: task.id, submissionId: submission.id, outputRevision: output?.revision ?? match[1]!,
            taskVersion: task.version, title: task.titleRef.replace(/^title:/u, ""), agentId: submission.submittedBy.id,
            submittedAt: submission.submittedAt, accepted: accepted(task, submission.id), files: files.slice(0, 128), fileCount: files.length,
            ...(output === undefined ? { filesUnavailable: true } : {}) });
        }
      }
    }
    submissions.sort((a, b) => a.submittedAt < b.submittedAt ? -1 : a.submittedAt > b.submittedAt ? 1 : a.submissionId.localeCompare(b.submissionId));
    truncated ||= submissions.length > 128;
    return { current: await this.head(tenantId, projectId), submissions: submissions.slice(-128), truncated };
  }

  /** Select an accepted latest submission under current actor, Task and output-head fences, preserving idempotent command replay. */
  async promote(input: { readonly tenantId: string; readonly projectId: string; readonly actor: ActorRef;
    readonly projectLeadId?: string;
    readonly correlationId: string; readonly idempotencyKey: string; readonly command: ProjectOutputPromotion;
    readonly assertCurrent: () => void }): Promise<ProjectOutputHead> {
    const command = parseProjectOutputPromotion(input.command);
    input.assertCurrent();
    if (!["human", "user"].includes(input.actor.kind) && (input.actor.kind !== "agent" || input.actor.id !== input.projectLeadId)) {
      throw failure("PROJECT_OUTPUT_PROMOTION_FORBIDDEN", 403);
    }
    const fingerprint = this.dependencies.digest(JSON.stringify({ projectId: input.projectId, actor: input.actor, command }));
    const receipt = await this.dependencies.events.readIdempotencyReceipt({ tenantId: input.tenantId, aggregateType: AGGREGATE,
      aggregateId: input.projectId, idempotencyKey: input.idempotencyKey, idempotencyFingerprint: fingerprint });
    if (receipt.status === "idempotencyConflict") throw failure("PROJECT_OUTPUT_PROMOTION_IDEMPOTENCY_CONFLICT");
    if (receipt.status === "deduplicated") {
      input.assertCurrent();
      const result = parseSubmittedOutputReference(receipt.event.payload["result"]);
      return { version: receipt.event.aggregate.sequence, revision: result.outputRevision, result };
    }
    const task = await this.#task(input.tenantId, input.projectId, command.workItemId);
    if (task.version !== command.expectedTaskVersion || !accepted(task, command.submissionId)) {
      throw failure("PROJECT_OUTPUT_SUBMISSION_NOT_ACCEPTED");
    }
    await this.read(input.tenantId, input.projectId, command, "snapshot");
    const current = await this.head(input.tenantId, input.projectId);
    if (current.version !== command.expectedOutputVersion || current.revision !== command.expectedOutputRevision) {
      throw failure("PROJECT_OUTPUT_PROMOTION_CONFLICT");
    }
    // Task acceptance and output-head version must hold in the same transaction; separate reads cannot prevent a racing revision.
    const append = this.dependencies.events.appendWithPreconditions;
    if (append === undefined) throw failure("PROJECT_OUTPUT_PROMOTION_FENCE_UNAVAILABLE");
    const result: SubmittedOutputReference = { workItemId: command.workItemId, submissionId: command.submissionId,
      outputRevision: outputRevision(command.outputRevision) };
    const recorded = await append.call(this.dependencies.events, {
      idempotencyKey: input.idempotencyKey, idempotencyFingerprint: fingerprint, expectedVersion: current.version,
      event: { id: this.dependencies.ids.nextId(), schema: PROJECT_OUTPUT_SELECTION_SCHEMA, tenantId: input.tenantId,
        aggregateType: AGGREGATE, aggregateId: input.projectId, projectId: input.projectId,
        occurredAt: this.dependencies.clock.now(), actor: input.actor, correlationId: input.correlationId,
        classification: task.classification, payload: { result: result as unknown as JsonObject, command: command as unknown as JsonObject } },
    }, [{ aggregateType: "workItem", aggregateId: task.id, expectedVersion: task.version }], input.assertCurrent);
    if (recorded.status !== "appended" && recorded.status !== "deduplicated") throw failure("PROJECT_OUTPUT_PROMOTION_CONFLICT");
    return { version: recorded.event.aggregate.sequence, revision: result.outputRevision, result };
  }

  /** Resolve only executable work in the exact tenant/project and hide absent or out-of-scope submissions behind one not-found result. */
  async #task(tenantId: string, projectId: string, workItemId: string): Promise<WorkItemState> {
    const task = await this.dependencies.readTask(tenantId, projectId, workItemId);
    if (task === undefined || task.tenantId !== tenantId || task.projectId !== projectId || ["epic", "feature"].includes(task.kind)) {
      throw failure("PROJECT_OUTPUT_SUBMISSION_NOT_FOUND", 404);
    }
    return task;
  }
}

/** Match full output hashes and their stored short reference form to the requested sealed revision. */
function matchesRevision(reference: string, revision: string): boolean {
  return reference === `artifact:project-output-revision:${revision}` || reference === `artifact:project-output-revision:${revision.slice(0, 32)}`;
}

/** Require the latest submission on successfully resolved/closed work with no reconciliation hold. */
function accepted(task: WorkItemState, submissionId: string): boolean {
  return ["CLOSED", "RESOLVED"].includes(task.lifecycle) && !task.reconciliationRequired &&
    ["COMPLETED", "FIXED", "VERIFIED"].includes(task.resolutions.at(-1)?.code ?? "") && task.submissions.at(-1)?.id === submissionId;
}

/** Attach the symbolic output error and HTTP status used by the service transport. */
function failure(code: string, statusCode = 409): Error { return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code }); }
