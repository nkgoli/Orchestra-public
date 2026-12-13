/** Joins submitted Jira outcomes, managed file inventories and notification coordinates into delivery cards. */
import type { ProjectJiraProjection, ProjectOutputContext, SubmittedOutputReference } from "../../domain/index.js";
import type { ProjectSubmissionMessageCoordinate } from "./project-room.js";

const PROJECTED_FILE_LIMIT = 128;
const COLLAPSED_FILE_LIMIT = 3;

export interface ProjectDeliverySummaryProjection {
  readonly output?: SubmittedOutputReference;
  readonly agentId?: string;
  readonly sourceMessageId?: string;
  readonly title: string;
  readonly summary: string;
  readonly files: readonly string[];
  readonly fileCount: number;
  readonly filesUnavailable?: boolean;
  readonly filePreview?: {
    readonly collapsedFiles: readonly string[];
    readonly moreFileCount: number;
    readonly omittedFileCount: number;
  };
}

/** Only Tasks citing a saved Output can supply a file card. Avoid re-reading unrelated Task histories for Chat. */
export function projectOutputTaskIds(jira: ProjectJiraProjection): readonly string[] {
  return jira.items.filter(item => item.level === "task" && item.submissions.some(submission =>
    submission.artifactRefs.some(ref => ref.startsWith("artifact:project-output-revision:")))).map(item => item.id);
}

/** Each card uses an exact committed submission, including before current-output selection. */
export function projectSubmittedOutputSummaries(jira: ProjectJiraProjection, outputs: ProjectOutputContext,
  messages: readonly ProjectSubmissionMessageCoordinate[]): readonly ProjectDeliverySummaryProjection[] {
  return outputs.submissions.flatMap((result) => {
    const item = jira.items.find(({ id }) => id === result.workItemId);
    const submission = item?.submissions.find(({ id }) => id === result.submissionId);
    if (item === undefined || submission === undefined) return [];
    const exact = messages.filter((message) => message.workItemId === item.id && message.submissionId === submission.id);
    const legacy = messages.filter((message) => message.submissionId === undefined && message.workItemId === item.id &&
      message.artifactRefs?.some((ref) => ref === `artifact:project-output-revision:${result.outputRevision}` ||
        ref === `artifact:project-output-revision:${result.outputRevision.slice(0, 32)}`));
    // Legacy linkage is allowed only when both the notification and result are unique.
    const source = exact[0] ?? (legacy.length === 1 && outputs.submissions.filter((entry) =>
      entry.workItemId === item.id && entry.outputRevision === result.outputRevision).length === 1 ? legacy[0] : undefined);
    return [{ title: item.title, summary: submission.summary, agentId: result.agentId,
      ...(source === undefined ? {} : { sourceMessageId: source.messageId }),
      output: { workItemId: result.workItemId, submissionId: result.submissionId, outputRevision: result.outputRevision },
      files: result.files, fileCount: result.fileCount,
      ...(result.filesUnavailable === true ? { filesUnavailable: true } : {}),
      filePreview: { collapsedFiles: result.files.slice(0, COLLAPSED_FILE_LIMIT),
        moreFileCount: Math.max(0, result.files.length - COLLAPSED_FILE_LIMIT), omittedFileCount: result.fileCount - result.files.length } }];
  });
}

/**
 * UI-105/UI-159: joins durable typed delivery facts for presentation.
 *
 * Jira remains authoritative for the submitted summary and references, while the
 * managed output store remains authoritative for files. This legacy projection
 * selects the latest Task submission and bounds its displayed file inventory.
 */
export function projectDeliverySummary(input: {
  readonly jira: ProjectJiraProjection;
  readonly outputFiles?: readonly string[];
  readonly submissionMessages?: readonly {
    readonly workItemId: string;
    readonly messageId: string;
    readonly committedAt: string;
    readonly summary: string;
  }[];
}): ProjectDeliverySummaryProjection | undefined {
  const latest = input.jira.items
    .filter(({ level }) => level === "task")
    .flatMap((item) =>
      item.submissions.map((submission) => ({ item, submission })),
    )
    .sort((left, right) =>
      right.submission.submittedAt.localeCompare(left.submission.submittedAt)
      || right.submission.id.localeCompare(left.submission.id),
    )[0];
  const files = [...new Set(input.outputFiles ?? [])].sort();
  if (latest === undefined) return undefined;
  // Legacy adapters can show a recorded submission without reading its files.
  const filesUnavailable = input.outputFiles === undefined && latest.submission.artifactRefs
    .some(ref => /^artifact:project-output-revision:[a-f0-9]{32}(?:[a-f0-9]{32})?$/u.test(ref));
  if (files.length === 0 && !filesUnavailable) return undefined;
  const projectedFiles = files.slice(0, PROJECTED_FILE_LIMIT);
  const collapsedFiles = projectedFiles.slice(0, COLLAPSED_FILE_LIMIT);
  const sourceMessage = input.submissionMessages
    ?.filter(({ workItemId }) => workItemId === latest.item.id)
    .sort(
      (left, right) =>
        right.committedAt.localeCompare(left.committedAt) ||
        right.messageId.localeCompare(left.messageId),
    )[0];

  return {
    ...(latest.item.assignedTo?.kind === "agent"
      ? { agentId: latest.item.assignedTo.id }
      : {}),
    ...(sourceMessage === undefined
      ? {}
      : { sourceMessageId: sourceMessage.messageId }),
    title: latest.item.title,
    summary: latest.submission.summary,
    files: projectedFiles,
    fileCount: files.length,
    ...(filesUnavailable ? { filesUnavailable: true } : {}),
    filePreview: {
      collapsedFiles,
      moreFileCount: projectedFiles.length - collapsedFiles.length,
      omittedFileCount: files.length - projectedFiles.length,
    },
  };
}
