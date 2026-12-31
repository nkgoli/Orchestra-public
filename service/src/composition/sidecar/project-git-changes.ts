/** UI-159/160, UI-131, FR-GIT-001: metadata-only, exact committed Git/message joins. */
import { taskGitHasTarget, type ChannelMessage, type CommittedDomainEvent, type JsonObject } from "../../domain/index.js";
import {
  CANDIDATE_MERGE_AGGREGATE_TYPE, CANDIDATE_MERGE_EVENT_SCHEMA, PROJECT_CHECK_RUN_AGGREGATE_TYPE, PROJECT_CHECK_RUN_EVENT_SCHEMA,
  PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE, PROJECT_CHECK_SETTINGS_EVENT_SCHEMA, REQUEST_UNDO_AGGREGATE_TYPE, REQUEST_UNDO_EVENT_SCHEMA,
  type ProjectWorkspaceSummary,
} from "../../application/index.js";
import type { ProjectGitCommitCandidate, ProjectGitPublishReceipt } from "../../ports/index.js";

export interface ProjectGitChangeSummary {
  readonly sourceMessageId: string;
  readonly candidateId: string;
  readonly workItemId: string;
  readonly agentId: string;
  readonly attemptId: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly sealedAt: string;
  readonly status: "candidateSubmitted" | "integrated" | "blocked";
  readonly statusRecordedAt: string;
  readonly blockedReason?: "targetConflict";
  /** ADR-300: why the automatic merge of this result did not complete. */
  readonly mergeReasonCode?: string;
  readonly publicationCandidateId?: string;
  readonly integrationRef?: string;
  /** ADR-343: the request whose Task produced this result. */
  readonly requestId?: string;
  /** ADR-343: the human's undo of that request. */
  readonly undo?: ProjectGitChangeUndo;
  /** ADR-497: the human's latest undo of this result's Task, or of its results after one it kept. */
  readonly taskUndo?: ProjectGitChangeTaskUndo;
  /** ADR-497: the commit of the undo that reversed this result's merge, whichever undo it was. */
  readonly revertedBy?: string;
  /** ADR-497: how many later results of the same Task are merged and not reversed; a go-back to this result reverses them. */
  readonly laterMerges?: number;
  /** ADR-344: the project's checks on this result. */
  readonly checks?: ProjectGitChangeChecks;
}

/** ADR-344: a result's checks as its card shows them: no command text or output. */
export interface ProjectGitChangeChecks {
  /** waiting: an earlier run was interrupted and runs again when the result settles. */
  readonly status: "running" | "waiting" | "passed" | "failed";
  readonly recordedAt: string;
  /** The checks failed and the project holds the merge on failure, so the result has not merged. */
  readonly held?: true;
  readonly results: readonly {
    readonly name: string;
    readonly status: "pending" | "passed" | "failed" | "timedOut" | "skipped" | "error";
    readonly exitCode?: number;
  }[];
}

/** ADR-343: where the human's undo of a result's request stands. */
export interface ProjectGitChangeUndo {
  readonly status: "undoing" | "undone" | "blocked";
  readonly recordedAt: string;
  /** The commit that reversed the request's merges. */
  readonly commitSha?: string;
  readonly reasonCode?: string;
}

/** ADR-497: where the human's undo of one Task stands; `keepCandidateId` names the result a go-back kept. */
export interface ProjectGitChangeTaskUndo extends ProjectGitChangeUndo {
  readonly keepCandidateId?: string;
}

/** Bounded additive transport metadata; file content is still read only on demand. */
export function projectGitChangeProjection(events: readonly CommittedDomainEvent[],
  options: Parameters<typeof projectGitChanges>[1]) {
  const changes = [...projectGitChanges(events, options)].sort((left, right) => left.sealedAt.localeCompare(right.sealedAt));
  return { gitChanges: changes.slice(-512), gitChangesTruncated: changes.length > 512 };
}

type PublicationStatus = Pick<ProjectGitChangeSummary,
  "status" | "statusRecordedAt" | "blockedReason" | "mergeReasonCode" | "publicationCandidateId" | "integrationRef">;

/**
 * Callers supply only messages already authorized for the current response.
 * No Git process, live HEAD, Task closure, prose, or latest-submission guess is
 * consulted. Missing custody affects an on-demand read, never chat projection.
 */
export function projectGitChanges(events: readonly CommittedDomainEvent[], options: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly messages: readonly ChannelMessage[];
  /** ADR-343: each Task's request, by Task id. */
  readonly requests?: ReadonlyMap<string, string>;
  /** ADR-343: requests whose undo is running in this process. */
  readonly undoing?: ReadonlySet<string>;
  /** ADR-497: Tasks whose undo or go-back is running in this process. */
  readonly undoingTasks?: ReadonlySet<string>;
  /** ADR-344: results whose checks run in this process. */
  readonly checking?: ReadonlySet<string>;
}): readonly ProjectGitChangeSummary[] {
  const scoped = events.filter((event) => event.tenantId === options.tenantId && event.projectFeed?.projectId === options.projectId);
  const sealed = sealedCandidates(scoped, options.projectId);
  if (sealed === undefined) return [];
  const { candidates } = sealed;
  const { statuses, attempted } = publicationStatuses(scoped, options, sealed);
  return changeCards(scoped, options, candidates, statuses, attempted);
}

/** Reuse the same binding and publication fences for the dashboard, independent of the loaded chat window. */
function publicationStatuses(scoped: readonly CommittedDomainEvent[], options: { readonly projectId: string },
  { binding, candidates }: NonNullable<ReturnType<typeof sealedCandidates>>,
  onBlock?: (id: string, at: string, conflict: boolean) => void) {
  const intents = new Map(scoped.filter((event) => event.schema === "orchestra.projectGit.publication.v1" &&
    event.aggregate.type === "project_git_publication" && event.aggregate.sequence === 1 && event.payload["phase"] === "intent")
    .map((event) => [event.aggregate.id, event]));
  const statuses = new Map<string, PublicationStatus>();
  for (const event of scoped) {
    if (event.schema !== "orchestra.projectGit.publication.v1" || event.aggregate.type !== "project_git_publication" ||
        event.aggregate.sequence !== 2 || event.payload["phase"] !== "completed") continue;
    const candidate = candidates.get(event.aggregate.id);
    const intent = intents.get(event.aggregate.id);
    const request = intent?.payload["request"] as JsonObject | undefined;
    const receipt = event.payload["receipt"] as unknown as ProjectGitPublishReceipt | undefined;
    if (candidate === undefined || !taskGitHasTarget(candidate.git) || intent === undefined || receipt === undefined ||
        JSON.stringify(intent.payload["candidate"]) !== JSON.stringify(candidate) ||
        request?.["projectId"] !== options.projectId || request["candidateId"] !== candidate.candidateId ||
        request["targetRef"] !== candidate.git.targetRef || request["expectedTargetCommit"] !== candidate.git.expectedTargetCommit ||
        event.actor.id !== candidate.agentId || event.actor.agentAttemptId !== candidate.attemptId ||
        intent.actor.id !== candidate.agentId || intent.actor.agentAttemptId !== candidate.attemptId ||
        receipt.projectId !== options.projectId || receipt.candidateId !== candidate.candidateId ||
        receipt.targetRef !== candidate.git.targetRef || receipt.targetRef !== binding.integrationRef ||
        (receipt.status !== "applied" && receipt.status !== "alreadyApplied" && receipt.status !== "conflict")) continue;
    if (receipt.status === "conflict"
      ? receipt.expectedTargetCommit !== candidate.git.expectedTargetCommit
      : receipt.commitSha !== candidate.commitSha || receipt.previousCommit !== candidate.git.expectedTargetCommit) continue;
    const selected = [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }, ...(candidate.git.sourceCandidates ?? [])];
    for (const source of selected) {
      if (candidates.get(source.candidateId)?.commitSha !== source.commitSha) continue;
      // Once a candidate is factually integrated a later failed integration
      // cannot undo that fact. Only the Manager can choose a new operation.
      if (receipt.status === "conflict" && statuses.get(source.candidateId)?.status === "integrated") continue;
      if (receipt.status === "conflict") onBlock?.(source.candidateId, event.recordedAt, true);
      statuses.set(source.candidateId, {
        status: receipt.status === "conflict" ? "blocked" : "integrated",
        statusRecordedAt: event.recordedAt, publicationCandidateId: candidate.candidateId,
        integrationRef: receipt.targetRef,
        ...(receipt.status === "conflict" ? { blockedReason: "targetConflict" as const } : {}),
      });
    }
  }
  // Preserve pending publication and merge attempts even before a receipt exists.
  const attempted = new Set(intents.keys());
  // ADR-298/300: a merge is integrated once its ledger records completion, which happens only
  // after Git confirmed the candidate in the project branch, so the card keeps its merged state
  // without a live repository read. A blocked merge shows its reason until a retry starts.
  for (const event of scoped) {
    if (event.schema !== CANDIDATE_MERGE_EVENT_SCHEMA || event.aggregate.type !== CANDIDATE_MERGE_AGGREGATE_TYPE) continue;
    const snapshot = event.payload["snapshot"] as { readonly phase?: unknown; readonly reasonCode?: unknown; readonly operation?: {
      readonly projectId?: unknown; readonly candidateId?: unknown; readonly commitSha?: unknown; readonly targetRef?: unknown } } | undefined;
    const operation = snapshot?.operation;
    const candidate = typeof operation?.candidateId === "string" ? candidates.get(operation.candidateId) : undefined;
    if (operation?.projectId !== options.projectId || candidate === undefined || operation.commitSha !== candidate.commitSha ||
        statuses.get(candidate.candidateId)?.status === "integrated") continue;
    attempted.add(candidate.candidateId);
    const target = typeof operation.targetRef === "string" ? { integrationRef: operation.targetRef } : {};
    if (snapshot?.phase === "completed") {
      statuses.set(candidate.candidateId, { status: "integrated", statusRecordedAt: event.recordedAt, ...target });
    } else if (snapshot?.phase === "blocked") {
      onBlock?.(candidate.candidateId, event.recordedAt, typeof snapshot.reasonCode === "string" && snapshot.reasonCode.includes("CONFLICT"));
      statuses.set(candidate.candidateId, { status: "blocked", statusRecordedAt: event.recordedAt, ...target,
        mergeReasonCode: typeof snapshot.reasonCode === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(snapshot.reasonCode)
          ? snapshot.reasonCode : "PROJECT_GIT_MERGE_INCOMPLETE" });
    } else if (statuses.get(candidate.candidateId)?.mergeReasonCode !== undefined) statuses.delete(candidate.candidateId);
  }
  return { statuses, attempted };
}

function changeCards(scoped: readonly CommittedDomainEvent[], options: Parameters<typeof projectGitChanges>[1],
  candidates: ReadonlyMap<string, ProjectGitCommitCandidate>, statuses: ReadonlyMap<string, PublicationStatus>,
  attempted: ReadonlySet<string>): readonly ProjectGitChangeSummary[] {
  const undos = requestUndos(scoped, options.projectId, options.undoing ?? new Set());
  const taskUndoStates = taskUndos(scoped, options.projectId, options.undoingTasks ?? new Set());
  const reverted = revertedCandidates(scoped, options.projectId);
  // ADR-497: the later results of the same Task that are merged and not reversed, for a go-back from each card.
  const laterMerges = (candidate: ProjectGitCommitCandidate): number => [...candidates.values()].filter((other) =>
    other.workItemId === candidate.workItemId && other.sealedAt > candidate.sealedAt && !reverted.has(other.candidateId) &&
    statuses.get(other.candidateId)?.status === "integrated").length;
  const checks = resultChecks(scoped, options.projectId, options.checking ?? new Set());
  const holdMerge = checksHoldMerge(scoped);
  return options.messages.flatMap((message) => {
    const update = message.consultantUpdate;
    if (message.authorKind !== "agent" || message.tombstone !== undefined || update?.kind !== "submission") return [];
    const outputOnly = update.repositoryDelivery === undefined && update.artifactRefs?.some(ref =>
      /^artifact:project-output-revision:[a-f0-9]{32}(?:[a-f0-9]{32})?$/u.test(ref));
    return [...new Set(update.artifactRefs ?? [])].flatMap((reference) => {
      if (!reference.startsWith("artifact:git-candidate:")) return [];
      const candidate = candidates.get(reference.slice("artifact:git-candidate:".length));
      if (candidate === undefined || candidate.agentId !== message.authorId || candidate.workItemId !== update.workItemId ||
          message.committedAt < candidate.sealedAt) return [];
      // An Output-only Task can inherit a target even when it submits the
      // untouched checkout. Do not promise a future merge for that snapshot.
      // Keep explicit Git work, history changes, checks and real merge outcomes.
      if (candidate.changedPaths?.length === 0 && candidate.git.operation === "work" && !statuses.has(candidate.candidateId)) {
        if (!taskGitHasTarget(candidate.git)) return [];
        if (outputOnly && candidate.commitSha === candidate.baseCommit && candidate.baseCommit === candidate.git.baseCommit &&
            candidate.git.expectedTargetCommit === candidate.baseCommit && !candidate.git.sourceCandidates?.length &&
            !candidate.git.baseCandidate && !candidate.git.upstreamSource && candidate.git.historyPolicy !== "rewrite" &&
            !attempted.has(candidate.candidateId) && !checks.has(candidate.candidateId) && !options.checking?.has(candidate.candidateId)) return [];
      }
      const requestId = options.requests?.get(candidate.workItemId);
      const undo = requestId === undefined ? undefined : undos.get(requestId);
      const status = statuses.get(candidate.candidateId) ?? { status: "candidateSubmitted" as const, statusRecordedAt: candidate.sealedAt };
      const check = checks.get(candidate.candidateId);
      const taskUndo = taskUndoStates.get(candidate.workItemId);
      const revertedBy = reverted.get(candidate.candidateId);
      const later = status.status === "integrated" && revertedBy === undefined ? laterMerges(candidate) : 0;
      return [{ sourceMessageId: message.messageId, candidateId: candidate.candidateId, workItemId: candidate.workItemId,
        agentId: candidate.agentId, attemptId: candidate.attemptId, baseCommit: candidate.baseCommit,
        commitSha: candidate.commitSha, branch: candidate.branch, sealedAt: candidate.sealedAt,
        ...status,
        ...(requestId === undefined ? {} : { requestId }), ...(undo === undefined ? {} : { undo }),
        ...(taskUndo === undefined ? {} : { taskUndo }), ...(revertedBy === undefined ? {} : { revertedBy }),
        ...(later > 0 ? { laterMerges: later } : {}),
        ...(check === undefined ? {} : { checks: check.status === "failed" && holdMerge && status.status !== "integrated" ? { ...check, held: true as const } : check }),
      }];
    });
  });
}

/** The project's bound repository and the results its Tasks sealed in it, from committed events only. */
function sealedCandidates(scoped: readonly CommittedDomainEvent[], projectId: string):
  { readonly binding: ProjectWorkspaceSummary; readonly candidates: ReadonlyMap<string, ProjectGitCommitCandidate> } | undefined {
  const bindingEvent = scoped.find((event) => event.schema === "orchestra.projectWorkspace.bound.v1" &&
    event.aggregate.type === "project_workspace" && event.aggregate.id === projectId && event.aggregate.sequence === 1);
  const binding = bindingEvent?.payload["summary"] as unknown as ProjectWorkspaceSummary | undefined;
  if (binding?.projectId !== projectId) return undefined;
  const candidates = new Map<string, ProjectGitCommitCandidate>();
  for (const event of scoped) {
    if (event.schema !== "orchestra.projectGit.candidateSealed.v1" || event.aggregate.type !== "project_git_candidate" || event.aggregate.sequence !== 1) continue;
    const candidate = event.payload["candidate"] as unknown as ProjectGitCommitCandidate | undefined;
    if (candidate?.candidateId !== event.aggregate.id || candidate.projectId !== projectId ||
        candidate.repositoryId !== binding.repositoryId || candidate.repositoryGeneration !== binding.repositoryGeneration ||
        candidate.agentId !== event.actor.id || candidate.attemptId !== event.actor.agentAttemptId) continue;
    candidates.set(candidate.candidateId, candidate);
  }
  return { binding, candidates };
}

/**
 * ADR-343: the results the Tasks of one request sealed in the bound repository, oldest first. ADR-497: `excludeReverted` leaves out
 * results a completed undo already reversed, so a later undo never reverses one twice.
 */
export function requestGitCandidates(events: readonly CommittedDomainEvent[], options: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly workItemIds: ReadonlySet<string>;
  readonly excludeReverted?: boolean;
}): readonly { readonly candidateId: string; readonly commitSha: string }[] {
  return gitCandidateResults(events, options).map(({ candidateId, commitSha }) => ({ candidateId, commitSha }));
}

/** Advisory only. A shared branch may include a sibling's paths even before its own merge.
 * Also name downstream work which relied directly on the result being reversed. */
export function taskUndoImpact(events: readonly CommittedDomainEvent[], projectId: string, tenantId: string,
  items: readonly import("../../domain/index.js").ProjectJiraItem[], workItemId: string, files: ReadonlySet<string>) {
  const scoped = events.filter(event => event.tenantId === tenantId && event.projectFeed?.projectId === projectId);
  const related = new Set<string>();
  const reverted = revertedCandidates(scoped, projectId);
  for (const result of sealedCandidates(scoped, projectId)?.candidates.values() ?? []) {
    if (result.workItemId !== workItemId && !reverted.has(result.candidateId) &&
        result.changedPaths?.some(path => files.has(path))) related.add(result.workItemId);
  }
  return items.filter(item => item.level === "task" && item.id !== workItemId &&
    (related.has(item.id) || item.dependencyWorkItemIds.includes(workItemId)))
    .map(item => ({ workItemId: item.id, title: item.title.slice(0, 256) }));
}

/** ADR-497: the same results with their Task and seal time, so a go-back can keep one and reverse those after it. */
export function gitCandidateResults(events: readonly CommittedDomainEvent[], options: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly workItemIds: ReadonlySet<string>;
  readonly excludeReverted?: boolean;
}): readonly { readonly candidateId: string; readonly commitSha: string; readonly workItemId: string; readonly sealedAt: string }[] {
  const scoped = events.filter((event) => event.tenantId === options.tenantId && event.projectFeed?.projectId === options.projectId);
  const reverted = options.excludeReverted === true ? revertedCandidates(scoped, options.projectId) : new Map<string, string>();
  return [...sealedCandidates(scoped, options.projectId)?.candidates.values() ?? []]
    .filter((candidate) => options.workItemIds.has(candidate.workItemId) && !reverted.has(candidate.candidateId))
    .sort((left, right) => left.sealedAt.localeCompare(right.sealedAt))
    .map(({ candidateId, commitSha, workItemId, sealedAt }) => ({ candidateId, commitSha, workItemId, sealedAt }));
}

/** ADR-497: every result a completed undo reversed, with that undo's commit, from recorded events only. */
function revertedCandidates(scoped: readonly CommittedDomainEvent[], projectId: string): ReadonlyMap<string, string> {
  const reverted = new Map<string, string>();
  for (const event of scoped) {
    if (event.schema !== REQUEST_UNDO_EVENT_SCHEMA || event.aggregate.type !== REQUEST_UNDO_AGGREGATE_TYPE) continue;
    const snapshot = event.payload["snapshot"] as { readonly phase?: unknown; readonly commitSha?: unknown;
      readonly operation?: { readonly projectId?: unknown; readonly candidates?: unknown } } | undefined;
    if (snapshot?.phase !== "completed" || snapshot.operation?.projectId !== projectId || typeof snapshot.commitSha !== "string" ||
      !COMMIT.test(snapshot.commitSha) || !Array.isArray(snapshot.operation.candidates)) continue;
    for (const candidate of snapshot.operation.candidates as readonly { readonly candidateId?: unknown }[]) {
      if (typeof candidate?.candidateId === "string" && !reverted.has(candidate.candidateId)) reverted.set(candidate.candidateId, snapshot.commitSha);
    }
  }
  return reverted;
}

/** ADR-497: each Task's latest recorded undo or go-back; a recorded intent that is not running here was interrupted. */
function taskUndos(scoped: readonly CommittedDomainEvent[], projectId: string, undoing: ReadonlySet<string>):
  ReadonlyMap<string, ProjectGitChangeTaskUndo> {
  const undos = new Map<string, ProjectGitChangeTaskUndo>();
  for (const event of scoped) {
    if (event.schema !== REQUEST_UNDO_EVENT_SCHEMA || event.aggregate.type !== REQUEST_UNDO_AGGREGATE_TYPE) continue;
    const snapshot = event.payload["snapshot"] as { readonly requestId?: unknown; readonly workItemId?: unknown; readonly keepCandidateId?: unknown;
      readonly phase?: unknown; readonly reasonCode?: unknown; readonly commitSha?: unknown; readonly operation?: { readonly projectId?: unknown } } | undefined;
    const workItemId = snapshot?.workItemId;
    if (snapshot?.operation?.projectId !== projectId || snapshot.requestId !== undefined || typeof workItemId !== "string" ||
      !REQUEST_ID.test(workItemId)) continue;
    const keep = typeof snapshot.keepCandidateId === "string" && REQUEST_ID.test(snapshot.keepCandidateId)
      ? { keepCandidateId: snapshot.keepCandidateId } : {};
    const reasonCode = typeof snapshot.reasonCode === "string" && REASON.test(snapshot.reasonCode) ? snapshot.reasonCode : undefined;
    if (snapshot.phase === "completed" && typeof snapshot.commitSha === "string" && COMMIT.test(snapshot.commitSha)) {
      undos.set(workItemId, { status: "undone", recordedAt: event.recordedAt, commitSha: snapshot.commitSha, ...keep });
    } else if (snapshot.phase === "pending" && reasonCode === undefined && undoing.has(workItemId)) {
      undos.set(workItemId, { status: "undoing", recordedAt: event.recordedAt, ...keep });
    } else if (snapshot.phase === "pending" || snapshot.phase === "blocked") {
      undos.set(workItemId, { status: "blocked", recordedAt: event.recordedAt, ...keep,
        reasonCode: reasonCode ?? (snapshot.phase === "pending" ? "PROJECT_GIT_UNDO_INTERRUPTED" : "PROJECT_GIT_UNDO_FAILED") });
    }
  }
  return undos;
}

/** ADR-343: each request's latest recorded undo; a recorded intent that is not running here was interrupted. */
function requestUndos(scoped: readonly CommittedDomainEvent[], projectId: string, undoing: ReadonlySet<string>):
  ReadonlyMap<string, ProjectGitChangeUndo> {
  const undos = new Map<string, ProjectGitChangeUndo>();
  for (const event of scoped) {
    if (event.schema !== REQUEST_UNDO_EVENT_SCHEMA || event.aggregate.type !== REQUEST_UNDO_AGGREGATE_TYPE) continue;
    const snapshot = event.payload["snapshot"] as { readonly requestId?: unknown; readonly phase?: unknown; readonly reasonCode?: unknown;
      readonly commitSha?: unknown; readonly operation?: { readonly projectId?: unknown } } | undefined;
    const requestId = snapshot?.requestId;
    if (snapshot?.operation?.projectId !== projectId || typeof requestId !== "string" || !REQUEST_ID.test(requestId)) continue;
    const reasonCode = typeof snapshot.reasonCode === "string" && REASON.test(snapshot.reasonCode) ? snapshot.reasonCode : undefined;
    if (snapshot.phase === "completed" && typeof snapshot.commitSha === "string" && COMMIT.test(snapshot.commitSha)) {
      undos.set(requestId, { status: "undone", recordedAt: event.recordedAt, commitSha: snapshot.commitSha });
    } else if (snapshot.phase === "pending" && reasonCode === undefined && undoing.has(requestId)) {
      undos.set(requestId, { status: "undoing", recordedAt: event.recordedAt });
    } else if (snapshot.phase === "pending" || snapshot.phase === "blocked") {
      undos.set(requestId, { status: "blocked", recordedAt: event.recordedAt,
        reasonCode: reasonCode ?? (snapshot.phase === "pending" ? "PROJECT_GIT_UNDO_INTERRUPTED" : "PROJECT_GIT_UNDO_FAILED") });
    }
  }
  return undos;
}

/** ADR-344: whether the project's current checks hold the merge of a result whose checks failed. */
function checksHoldMerge(scoped: readonly CommittedDomainEvent[]): boolean {
  const latest = scoped.findLast((event) => event.schema === PROJECT_CHECK_SETTINGS_EVENT_SCHEMA &&
    event.aggregate.type === PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE);
  const settings = latest?.payload["settings"] as { readonly holdMerge?: unknown; readonly commands?: unknown } | undefined;
  return settings?.holdMerge === true && Array.isArray(settings.commands) && settings.commands.length > 0;
}

/** ADR-344: each result's latest check run; a recorded run no process is running was interrupted. */
function resultChecks(scoped: readonly CommittedDomainEvent[], projectId: string, checking: ReadonlySet<string>,
  onFailure?: (id: string, at: string, timedOut: boolean) => void):
  ReadonlyMap<string, ProjectGitChangeChecks> {
  const runs = new Map<string, ProjectGitChangeChecks>();
  for (const event of scoped) {
    if (event.schema !== PROJECT_CHECK_RUN_EVENT_SCHEMA || event.aggregate.type !== PROJECT_CHECK_RUN_AGGREGATE_TYPE) continue;
    const snapshot = event.payload["snapshot"] as { readonly projectId?: unknown; readonly candidateId?: unknown; readonly phase?: unknown;
      readonly passed?: unknown; readonly checks?: unknown } | undefined;
    const candidateId = snapshot?.candidateId;
    if (snapshot?.projectId !== projectId || typeof candidateId !== "string" || !Array.isArray(snapshot.checks)) continue;
    const results = snapshot.checks.slice(0, 8).flatMap((entry: unknown) => {
      const check = entry as { readonly name?: unknown; readonly status?: unknown; readonly exitCode?: unknown } | null;
      if (typeof check?.name !== "string" || !CHECK_NAME.test(check.name) || typeof check.status !== "string" ||
        !CHECK_STATUSES.has(check.status)) return [];
      return [{ name: check.name, status: check.status as ProjectGitChangeChecks["results"][number]["status"],
        ...(Number.isSafeInteger(check.exitCode) ? { exitCode: Number(check.exitCode) } : {}) }];
    });
    const status = snapshot.phase === "completed" ? snapshot.passed === true ? "passed" as const : "failed" as const
      : checking.has(candidateId) ? "running" as const : "waiting" as const;
    if (status === "failed") onFailure?.(candidateId, event.recordedAt, results.some(result => result.status === "timedOut"));
    if (snapshot.phase === "completed" || snapshot.phase === "running") runs.set(candidateId, { status, recordedAt: event.recordedAt, results });
  }
  return runs;
}

type Failure = { at: string; cause: import("@orchestra/schemas/wire/project-reliability").ReliabilityCause };

/** Index sealed changes once. Unlike the chat cards this keeps prior attempts on the same candidate. */
export function projectCandidateHistory(events: readonly CommittedDomainEvent[], tenantId: string, projectId: string) {
  const scoped = events.filter(event => event.tenantId === tenantId && event.projectFeed?.projectId === projectId);
  const sealed = sealedCandidates(scoped, projectId);
  if (!sealed) return new Map<string, never>();
  const failures = new Map<string, Failure[]>();
  const add = (id: string, at: string, cause: Failure["cause"]) => {
    const history = failures.get(id) ?? [];
    history.push({ at, cause });
    failures.set(id, history);
  };
  const { statuses } = publicationStatuses(scoped, { projectId }, sealed,
    (id, at, conflict) => add(id, at, conflict ? "conflict" : "blocked"));
  const checks = resultChecks(scoped, projectId, new Set(),
    (id, at, timeout) => add(id, at, timeout ? "timeout" : "checks"));
  const reverted = revertedCandidates(scoped, projectId);
  return new Map([...sealed.candidates].map(([id, candidate]) => [id, {
    workItemId: candidate.workItemId, status: statuses.get(id), checks: checks.get(id),
    failures: failures.get(id) ?? [], reverted: reverted.has(id),
  }] as const));
}

const CHECK_NAME = /^[^\u0000-\u001f\u007f]{1,60}$/u;
const CHECK_STATUSES = new Set(["pending", "passed", "failed", "timedOut", "skipped", "error"]);
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const REASON = /^[A-Z][A-Z0-9_]{0,127}$/u;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
