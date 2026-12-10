/** Rehydrates retained Task context after refreshing current hierarchy and workspace evidence. Expired checkpoints, unavailable authority and insufficient capacity remain distinct outcomes. */
import {
  classifyTaskWorkingSetForRehydration,
  compactTaskWorkingSetForRehydration,
  taskCheckpointScope,
  type TaskWorkingSetCheckpoint,
  type TaskWorkingSetReference,
  type TaskWorkingSetResourceObservation,
} from "../domain/index.js";
import type { ManagedWorkTaskContext, TaskWorkingSetContinuityPort } from "../ports/index.js";
import type { ClockPort } from "../ports/index.js";
import type {
  TaskWorkingSetCheckpointService,
} from "./task-working-set-checkpoint-service.js";
import {
  compileTaskWorkingSetCurrentReferences,
  compileTaskWorkingSetWorkspaceFileReferences,
} from "./task-working-set-current-references.js";

/** Supplies checkpoint history, current Jira and evidence for only the files the checkpoint cites. */
export interface TaskWorkingSetContinuityServiceDependencies {
  readonly checkpoints: Pick<TaskWorkingSetCheckpointService, "latest">;
  readonly clock: ClockPort;
  readonly projectJira?: (projectId: string) => Promise<import("../domain/index.js").ProjectJiraProjection>;

  /** Captures only cited files. An unavailable optional observation invalidates affected continuity instead of blocking execution. */
  snapshot(workspaceRoot: string, paths: readonly string[]): Promise<{
    readonly digest: string;
    readonly files?: readonly {
      readonly relativePath: string;
      readonly digest: string;
    }[];
  }>;
  readonly evidenceWarning?: (input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly fileCount: number;
  }) => Promise<void>;
}

/** Compiles a valid checkpoint only after current Jira and workspace facts. */
export class TaskWorkingSetContinuityService
  implements TaskWorkingSetContinuityPort
{
  readonly #dependencies: TaskWorkingSetContinuityServiceDependencies;

  /** Retains the read and snapshot operations used to classify checkpoint freshness. */
  constructor(dependencies: TaskWorkingSetContinuityServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Loads a retained checkpoint, validates current hierarchy, classifies changed resources and compacts the projection within the supplied budget. */
  async restore(
    input: Parameters<TaskWorkingSetContinuityPort["restore"]>[0],
  ): ReturnType<TaskWorkingSetContinuityPort["restore"]> {
    if (input.task.lifecycle !== "IN_PROGRESS") {
      return { status: "absent" };
    }
    const checkpoint = await this.#dependencies.checkpoints.latest({
      tenantId: input.task.scope.tenantId,
      projectId: input.task.scope.projectId,
      taskId: input.task.workItemId,
    });
    if (checkpoint === null) return { status: "absent" };
    const nowUnixMs = Date.parse(this.#dependencies.clock.now());
    if (!Number.isSafeInteger(nowUnixMs) || nowUnixMs < 1) {
      throw new Error("TASK_WORKING_SET_CLOCK_INVALID");
    }
    if (checkpoint.retentionExpiresAtUnixMs <= nowUnixMs) {
      return { status: "absent" };
    }
    const baseline = input.task.projectBaseline?.jira;
    // A complete saved baseline is still historical after a reply or restart.
    // Refresh owned records before classifying the checkpoint; never scan source
    // merely to establish the current Task version.
    const jira = this.#dependencies.projectJira === undefined
      ? baseline : await this.#dependencies.projectJira(input.task.scope.projectId);
    if (jira === undefined || jira.truncated) {
      return {
        status: "continuityBlocked",
        reason: "CURRENT_AUTHORITY_UNAVAILABLE",
      };
    }
    const scope = taskCheckpointScope(jira, input.task.workItemId);
    if (scope === undefined || scope.task.version < input.task.workItemVersion) {
      return {
        status: "continuityBlocked",
        reason: "CURRENT_AUTHORITY_UNAVAILABLE",
      };
    }
    const { task, feature, iteration } = scope;

    const oldReferences = checkpointReferences(checkpoint);
    const paths = [...oldReferences.values()]
      .filter(reference => reference.referenceKind === "file")
      .map(reference => reference.referenceId);
    let snapshot: Awaited<ReturnType<TaskWorkingSetContinuityServiceDependencies["snapshot"]>> | undefined;
    try {
      snapshot = await this.#dependencies.snapshot(input.workspaceRoot, [...new Set(paths)].sort());
    } catch {
      // ADR-322: optional file observations may be unavailable; the current Task
      // remains executable. Its affected saved conclusions become stale below.
      await this.#dependencies.evidenceWarning?.({
        projectId: input.task.scope.projectId,
        taskId: input.task.workItemId,
        fileCount: paths.length,
      }).catch(() => undefined);
    }
    const currentReferences = [
      ...compileTaskWorkingSetCurrentReferences({
      task,
      feature,
      iteration,
      projectId: input.task.scope.projectId,
      taskId: input.task.workItemId,
      workspaceDigest: snapshot?.digest ?? "unavailable",
      inputAttachments: input.task.inputAttachments,
      }).filter(reference => snapshot !== undefined || reference.referenceKind !== "workspaceSnapshot"),
      ...compileTaskWorkingSetWorkspaceFileReferences({
        files: snapshot?.files ?? [],
        projectId: input.task.scope.projectId,
        taskId: input.task.workItemId,
      }),
    ];
    const currentByKey = new Map(currentReferences.map((reference) => [
      referenceKey(reference),
      reference,
    ]));
    const resourceObservations: TaskWorkingSetResourceObservation[] =
      [...oldReferences].sort(([left], [right]) => left.localeCompare(right))
        .map(([, old]) => {
          const current = currentByKey.get(referenceKey(old));
          return {
            referenceKind: old.referenceKind,
            referenceId: old.referenceId,
            projectId: old.projectId,
            taskId: old.taskId,
            availability: current === undefined ? "unavailable" : "available",
            currentRevision: current?.revision ?? null,
          };
        });
    const delta = classifyTaskWorkingSetForRehydration({
      checkpoint,
      currentAuthority: {
        tenantId: input.task.scope.tenantId,
        workspaceId: `workspace:${input.task.scope.projectId}`,
        projectId: input.task.scope.projectId,
        iterationId: iteration.id,
        iterationVersion: iteration.version,
        featureId: feature.id,
        featureVersion: feature.version,
        taskId: task.id,
        taskVersion: task.version,
        attemptId: input.assignment.attemptId,
        attemptVersion: 1,
        assignmentGeneration: input.assignment.fence,
        leaseId: input.leaseId,
        leaseGeneration: input.assignment.fence,
        fence: input.assignment.fence,
        // A new receipt is committed after this projection. Receipt identity is
        // delivery provenance and does not change semantic member standing.
        contextReceiptId: checkpoint.contextReceiptId,
      },
      resourceObservations,
      canonicalOverrides: [],
    });
    /** The character-based token estimate bounds restoration; capacity failure is returned rather than silently discarding required context. */
    const compacted = compactTaskWorkingSetForRehydration({
      checkpoint,
      delta,
      maximumTokens: input.maximumTokens,
      countTokens: (canonical) => Math.max(1, Math.ceil(canonical.length / 4)),
    });
    // Capacity describes the starting brief. Retain the full validated projection
    // from this same authority and resource observation for the Task packet.
    const retrievable = compacted.status === "capacityBlocked"
      ? compactTaskWorkingSetForRehydration({ checkpoint, delta,
          maximumTokens: Number.MAX_SAFE_INTEGER,
          countTokens: (canonical) => Math.max(1, Math.ceil(canonical.length / 4)) })
      : compacted;
    if (retrievable.status === "capacityBlocked") return retrievable;
    const workingSet: NonNullable<ManagedWorkTaskContext["workingSet"]> = {
        schemaVersion: "orchestra.task-working-set-delivery.v1",
        binding: {
          taskId: task.id,
          taskVersion: task.version,
          checkpointId: checkpoint.checkpointId,
          checkpointSequence: checkpoint.sequence,
          checkpointManifestSha256: checkpoint.checkpointManifestSha256,
          coveredSourceHash:
            checkpoint.payload.compactionCoverage.coveredSourceHash,
          workingSetCompilerVersion: "task-working-set-compiler-v1",
          authorizationGeneration: input.assignment.fence,
          resourceVersions: [...oldReferences]
            .map(([, old]) => currentByKey.get(referenceKey(old)))
            .filter((reference): reference is TaskWorkingSetReference =>
              reference !== undefined
            )
            .sort((left, right) =>
              referenceKey(left).localeCompare(referenceKey(right))
            ),
        },
        projection: compacted.status === "capacityBlocked"
          ? { ...retrievable.projection, payload: structuredClone(checkpoint.payload) }
          : retrievable.projection,
    };
    return compacted.status === "capacityBlocked" ? { ...compacted, workingSet } : { status: "restored", workingSet };
  }
}

/** Collects cited resources across all checkpoint sections and deduplicates them by kind and identity. */
function checkpointReferences(
  checkpoint: TaskWorkingSetCheckpoint,
): Map<string, TaskWorkingSetReference> {
  const references = [
    ...checkpoint.subjectRevisions,
    ...checkpoint.payload.workUnits.flatMap(({ subject, evidence }) =>
      [subject, ...evidence]
    ),
    ...checkpoint.payload.observations.flatMap(({ subjects, evidence }) =>
      [...subjects, ...evidence]
    ),
    ...checkpoint.payload.verifications.flatMap(({ receipt }) =>
      receipt === null ? [] : [receipt]
    ),
    ...checkpoint.payload.unresolvedItems.flatMap(({ subjects, evidence }) =>
      [...subjects, ...evidence]
    ),
    ...checkpoint.payload.changedResources.map(({ resource }) => resource),
  ];
  return new Map(references.map((reference) => [
    referenceKey(reference),
    reference,
  ]));
}

/** Matches a resource across revisions so changes can be detected rather than treated as unrelated references. */
function referenceKey(reference: TaskWorkingSetReference): string {
  return `${reference.referenceKind}\0${reference.referenceId}`;
}
