/** Builds citable working-set coordinates from current Task hierarchy, admitted inputs and previously captured workspace evidence. This projection performs no filesystem scan. */
import type {
  ProjectJiraItem,
  TaskWorkingSetReference,
} from "../domain/index.js";

const MAX_CURRENT_REFERENCES = 256;

/** Supplies current hierarchy versions and exact workspace/input identities for one Task checkpoint. */
export interface TaskWorkingSetCurrentReferenceInput {
  readonly task: ProjectJiraItem;
  readonly feature: ProjectJiraItem;
  readonly iteration: ProjectJiraItem;
  readonly projectId: string;
  readonly taskId: string;
  readonly workspaceDigest: string;
  readonly inputAttachments?: readonly {
    readonly attachmentId: string;
    readonly versionId: string;
    readonly contentDigest: string;
  }[] | undefined;
}

/** Carries one pre-captured relative file path and digest for citation. */
export interface TaskWorkingSetWorkspaceFileRevision {
  readonly relativePath: string;
  readonly digest: string;
}

/**
 * Compile the live, server-observed facts an agent may cite in one Task
 * checkpoint. Submission artifacts are bound to the latest candidate
 * submission: a later submission therefore supersedes the earlier candidate
 * without treating opaque artifact coordinates as mutable content.
 */
export function compileTaskWorkingSetCurrentReferences(
  input: TaskWorkingSetCurrentReferenceInput,
): TaskWorkingSetReference[] {

  /** Binds every emitted resource coordinate to the same project and Task. */
  const reference = (
    referenceKind: string,
    referenceId: string,
    revision: string,
  ): TaskWorkingSetReference => ({
    referenceKind,
    referenceId,
    revision,
    projectId: input.projectId,
    taskId: input.taskId,
  });
  const base = [
    reference("iteration", input.iteration.id,
      `version:${input.iteration.version}`),
    reference("feature", input.feature.id, `version:${input.feature.version}`),
    reference("task", input.task.id, `version:${input.task.version}`),
    ...(typeof input.task.reconciliationRequired === "boolean"
      ? [reference(
          "sideEffectReconciliation",
          input.task.id,
          `required:${input.task.reconciliationRequired}`,
        )]
      : []),
    reference(
      "workspaceSnapshot",
      `workspace:${input.task.id}`,
      input.workspaceDigest,
    ),
  ];
  const latestSubmission = input.task.submissions?.at(-1);
  const current = [
    ...(input.inputAttachments ?? []).map((attachment) =>
      reference(
        "inputAttachment",
        attachment.attachmentId,
        `version:${attachment.versionId}:content:${attachment.contentDigest}`,
      )
    ),
    ...(input.task.checks ?? []).map((check) =>
      reference("check", check.key, `version:${check.version}`)
    ),
    ...(input.task.evidence ?? []).map((evidence) =>
      reference(
        "evidence",
        evidence.id,
        `check:${evidence.checkKey}:version:${evidence.checkVersion}`,
      )
    ),
    ...(latestSubmission === undefined
      ? []
      : [
          reference(
            "taskSubmission",
            latestSubmission.id,
            `submitted-at:${latestSubmission.submittedAt}`,
          ),
          ...[...new Set(latestSubmission.artifactRefs)].map((artifactRef) =>
            reference(
              "artifact",
              artifactRef,
              `submission:${latestSubmission.id}`,
            )
          ),
        ]),
  ].sort((left, right) =>
    currentReferenceKey(left).localeCompare(currentReferenceKey(right))
  );

  // The ADR-115 contract is explicitly bounded. Base authority coordinates are
  // never displaced; excess optional facts are unavailable to this checkpoint.
  return [...base, ...current].slice(0, MAX_CURRENT_REFERENCES);
}

/** Turn a pre-captured, symlink-safe workspace manifest into citable revisions. */
export function compileTaskWorkingSetWorkspaceFileReferences(input: {
  readonly files: readonly TaskWorkingSetWorkspaceFileRevision[];
  readonly projectId: string;
  readonly taskId: string;
}): TaskWorkingSetReference[] {
  return input.files.map(({ relativePath, digest }) => ({
    referenceKind: "file",
    referenceId: relativePath,
    revision: digest,
    projectId: input.projectId,
    taskId: input.taskId,
  })).sort((left, right) =>
    currentReferenceKey(left).localeCompare(currentReferenceKey(right))
  );
}

/** Builds a stable kind/identity/revision ordering key without conflating adjacent fields. */
function currentReferenceKey(reference: TaskWorkingSetReference): string {
  return [
    reference.referenceKind,
    reference.referenceId,
    reference.revision,
  ].join("\u0000");
}
