/** Read-only Jira projection of authoritative Work Items, including current checks, explicit hierarchy links and attention overlays. */
import type { ActorRef } from "./platform-event.js";
import type {
  CheckPhase,
  CheckState,
  ResolutionCode,
  VerifierKind,
  WorkItemAttention,
  WorkItemExecutionContract,
  WorkItemKind,
  WorkItemLifecycle,
  WorkItemState,
  WorkItemWaitKind,
} from "./work-item.js";
import { currentChecks } from "./work-item.js";
import { agentTakeoverAvailable, taskTakeoverRequest } from "./task-takeover.js";
import {
  projectTaskReviewFindings,
  type ProjectReviewFinding,
  type ReviewTaskReport,
} from "./task-review.js";

export type ProjectJiraLevel = "iteration" | "feature" | "task";

/** Work-item state plus application-observed assignment and overlay start metadata. */
export interface ProjectJiraSource {
  readonly state: WorkItemState;
  /** Actor on the latest accepted assignment transition. */
  readonly assignedBy?: ActorRef | undefined;
  /** Start of the current unchanged wait/attention overlay. */
  readonly overlayStartedAt?: string | undefined;
  /** The request that filed this flat Task (ADR-268). */
  readonly request?: ProjectJiraRequest | undefined;
}

/** One authored request grouping flat Tasks: its journaled command identity and authored title. */
export interface ProjectJiraRequest {
  readonly requestId: string;
  readonly title: string;
  /** ADR-311: the plan phase the request was filed under. */
  readonly stageId?: string;
  /** ADR-311: the planned task this Task files. */
  readonly planTaskId?: string;
  /** When the request was accepted; a phase's rounds count requests filed since it started. */
  readonly filedAt?: string;
  /** ADR-326: filed while the phase's round still had Tasks working, so it continues that round rather than starting another. */
  readonly continuesRound?: boolean;
  /** ADR-385: the request this one fixes after its one review; a fix gets no review of its own. */
  readonly fixOf?: string;
}

export type ProjectJiraOverlayKind =
  | "waiting"
  | "blocked"
  | "atRisk"
  | "stale";

/** Attention/wait presentation frozen at the projection boundary rather than a live state transition. */
export interface ProjectJiraOverlay {
  readonly kind: ProjectJiraOverlayKind;
  readonly reason: string;
  readonly startedAt: string;
  /** Server-projected duration frozen at the named projection boundary. */
  readonly elapsed: {
    readonly minutes: number;
    readonly asOf: string;
  };
}

/** Server-provided routes joining one work-item view to its conversation. */
export interface ProjectJiraCorrespondence {
  readonly conversationId: string;
  readonly workItemRoute: string;
  readonly threadRoute: string;
}

/** Closed immediate-child count, or the item's own closed state when it has no children. */
export interface ProjectJiraProgress {
  readonly completed: number;
  readonly total: number;
  readonly percent: number;
}

/** Current check generation and evidence IDs projected without raw evidence content. */
export interface ProjectJiraCheck {
  readonly key: string;
  readonly version: number;
  readonly phase: CheckPhase;
  readonly required: boolean;
  readonly state: CheckState;
  readonly verifierKind: VerifierKind;
  readonly evidenceIds: readonly string[];
}

/** Outcome and quarantine state for evidence referenced by current checks. */
export interface ProjectJiraEvidence {
  readonly id: string;
  readonly checkKey: string;
  readonly checkVersion: number;
  readonly outcome: "passed" | "failed" | "unknown";
  readonly quarantined: boolean;
}

/** Submitted owner report and references; submission alone does not imply acceptance or closure. */
export interface ProjectJiraSubmission {
  readonly workReport?: import("./task-work-report.js").TaskWorkReport;
  readonly id: string;
  readonly summary: string;
  readonly artifactRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly risks: readonly string[];
  readonly submittedAt: string;
  readonly reviewReport?: ReviewTaskReport;
}

/** Resolution summary tied to the check versions and evidence used for that decision. */
export interface ProjectJiraResolution {
  readonly code: ResolutionCode;
  readonly summary: string;
  readonly evidenceIds: readonly string[];
  readonly checkVersions: Readonly<Record<string, number>>;
}

/** One hierarchy item with exact assignment, execution contract, submission history and current attention facts. */
export interface ProjectJiraItem {
  readonly id: string;
  /** Optimistic-concurrency version required by typed manager commands. */
  readonly version: number;
  readonly key: string;
  readonly level: ProjectJiraLevel;
  readonly title: string;
  readonly description: string;
  readonly kind: WorkItemKind;
  /** Exact executable kind selected by the Project Lead; null for Iterations. */
  readonly workKind: Exclude<WorkItemKind, "epic" | "feature"> | null;
  readonly priority: WorkItemState["priority"];
  readonly state: WorkItemLifecycle;
  readonly waitKind: WorkItemWaitKind;
  readonly attention: WorkItemAttention;
  readonly waitReason: string | null;
  readonly overlay?: ProjectJiraOverlay | undefined;
  /** Exact server-authored route pair between the Work rail and its Task thread. */
  readonly correspondence?: ProjectJiraCorrespondence | undefined;
  readonly reconciliationRequired: boolean;
  readonly assignedTo: ActorRef | null;
  readonly assignedBy: ActorRef | null;
  readonly parentId: string | null;
  readonly iterationId: string | null;
  /** Hard Jira prerequisites copied from the authoritative Work Item links. */
  readonly dependencyWorkItemIds: readonly string[];
  readonly hierarchyStatus: "linked" | "legacyUnlinked";
  readonly progress: ProjectJiraProgress;
  /** Current Project Lead-authored execution boundary, if this item is executable. */
  readonly executionContract: WorkItemExecutionContract | null;
  /** Consultant index only: authored repository-relative paths, never file contents. */
  readonly gitOwnedPaths?: readonly string[];
  /** Current check/evidence facts only; raw logs and evidence payloads stay out of prompts. */
  readonly checks: readonly ProjectJiraCheck[];
  readonly evidence: readonly ProjectJiraEvidence[];
  readonly submissions: readonly ProjectJiraSubmission[];
  readonly resolutionProposal: ProjectJiraResolution | null;
  readonly latestResolution: ProjectJiraResolution | null;
  /** The request that filed this Task (ADR-268); absent for Tasks filed outside a request. */
  readonly request?: ProjectJiraRequest;
  /** ADR-319: the takeover the Agent asked the human for, while the Task waits on that answer. */
  readonly takeover?: { readonly profileId: string; readonly reason: string };
  /** ADR-356: the human may hand this Task to a fresh subagent of the Agent now. */
  readonly agentTakeover?: true;
  /** ADR-375: the cockpit carries this Task as a summary (closed or cancelled, or the project view over its size); its details load when the human opens it. */
  readonly detail?: "summary";
}

/** Snapshot boundary and bounded item set shared by the UI and agent context. */
export interface ProjectJiraProjection {
  readonly asOfPosition: string;
  readonly truncated: boolean;
  /** A Task bootstrap may carry coordinates only; fetch source items for exact bodies. */
  readonly contextForm?: "index";
  readonly items: readonly ProjectJiraItem[];
  /** Current ADR-056 state derived only from immutable Task contracts/reports. */
  readonly reviewFindings?: readonly ProjectReviewFinding[];
}

export type ProjectJiraWorkListItem = Pick<ProjectJiraItem,
  "id" | "version" | "key" | "level" | "title" | "description" | "kind" | "workKind" | "priority" |
  "state" | "waitKind" | "attention" | "waitReason" | "reconciliationRequired" | "assignedTo" | "parentId" | "request">;

export interface ProjectJiraWorkList {
  readonly items: readonly ProjectJiraWorkListItem[];
  readonly truncated: boolean;
}

function taskFields(state: WorkItemState) {
  return {
    id: state.id,
    version: state.version,
    key: state.key,
    level: "task" as const,
    title: displayText(state.titleRef, state.key),
    description: displayText(state.descriptionRef, ""),
    kind: state.kind,
    workKind: state.planTask?.workKind ??
      (state.kind === "epic" || state.kind === "feature" ? null : state.kind),
    priority: state.priority,
    state: state.lifecycle,
    waitKind: state.waitKind,
    attention: state.attention,
    waitReason: state.waitReasonRef === undefined ? null : displayText(state.waitReasonRef, ""),
  };
}

export function projectJiraWorkList(sources: readonly ProjectJiraSource[]): ProjectJiraWorkList {
  return {
    truncated: false,
    items: sources.filter(({ state }) => state.kind !== "epic" && state.kind !== "feature")
      .map(({ state, request }) => ({
        ...taskFields(state),
        reconciliationRequired: state.reconciliationRequired,
        assignedTo: state.assignments.findLast(({ active }) => active)?.owner ?? null,
        parentId: null,
        ...(request === undefined ? {} : { request: { ...request } }),
      })).sort(compareJiraItems),
  };
}

/**
 * Named server projection for the internal Jira view (ADR-072).
 *
 * Every projected item is a flat Task (ADR-270). The frozen `epic` and
 * `feature` kinds and the `level`, `parentId`, `iterationId` and
 * `hierarchyStatus` fields stay in the additive-only wire shape, but
 * Iteration and Feature records are not projected.
 */
export function projectJira(
  sources: readonly ProjectJiraSource[],
  input: {
    readonly asOfPosition: string;
    readonly asOf: string;
    readonly correspondences?: readonly (ProjectJiraCorrespondence & {
      readonly workItemId: string;
    })[] | undefined;
    readonly truncated?: boolean | undefined;
  },
): ProjectJiraProjection {
  const correspondenceByWorkItemId = new Map<string, ProjectJiraCorrespondence>();
  for (const { workItemId, ...correspondence } of input.correspondences ?? []) {
    if (correspondenceByWorkItemId.has(workItemId)) {
      throw new Error("PROJECT_JIRA_CORRESPONDENCE_DUPLICATE");
    }
    correspondenceByWorkItemId.set(workItemId, correspondence);
  }
  // ADR-270: work is flat Tasks. Iteration and Feature records are no longer
  // projected, and a Task never reports a parent.
  const tasks = sources.filter(({ state }) => state.kind !== "epic" && state.kind !== "feature");
  return {
    asOfPosition: input.asOfPosition,
    truncated: input.truncated ?? false,
    reviewFindings: projectTaskReviewFindings(tasks.map(({ state }) => state)),
    items: tasks
      .map(({ state, assignedBy, overlayStartedAt, request }) => {
        const checks = currentChecks(state);
        const overlay = overlayProjection(state, overlayStartedAt, input.asOf);
        const currentEvidenceIds = new Set(
          checks.flatMap(({ evidenceIds }) => evidenceIds),
        );
        return {
          ...taskFields(state),
          ...(overlay === undefined ? {} : { overlay }),
          ...(correspondenceByWorkItemId.has(state.id)
            ? { correspondence: correspondenceByWorkItemId.get(state.id)! }
            : {}),
          reconciliationRequired: state.reconciliationRequired,
          assignedTo:
            state.assignments.findLast(({ active }) => active)?.owner ?? null,
          assignedBy: assignedBy ?? null,
          parentId: null,
          iterationId: null,
          dependencyWorkItemIds: state.links
            .filter(({ kind, hard }) => kind === "depends_on" && hard)
            .map(({ targetId }) => targetId)
            .sort(),
          hierarchyStatus: "linked" as const,
          ...(request === undefined ? {} : { request: { ...request } }),
          ...((takeover) => takeover === undefined ? {} : { takeover: { ...takeover } })(taskTakeoverRequest(state)),
          ...(agentTakeoverAvailable(state) ? { agentTakeover: true as const } : {}),
          progress: state.lifecycle === "CLOSED"
            ? { completed: 1, total: 1, percent: 100 }
            : { completed: 0, total: 1, percent: 0 },
          executionContract: state.executionContract === undefined
            ? null
            : structuredClone(state.executionContract),
          checks: checks.map((check) => ({
            key: check.key,
            version: check.version,
            phase: check.phase,
            required: check.required,
            state: check.state,
            verifierKind: check.verifierKind,
            evidenceIds: [...check.evidenceIds],
          })),
          evidence: state.evidence
            .filter(({ id }) => currentEvidenceIds.has(id))
            .map((evidence) => ({
              id: evidence.id,
              checkKey: evidence.checkKey,
              checkVersion: evidence.checkVersion,
              outcome: evidence.outcome,
              quarantined: evidence.quarantined,
            }))
            .sort((left, right) => left.id.localeCompare(right.id)),
          submissions: state.submissions.map((submission) => ({
            ...(submission.workReport ? { workReport: structuredClone(submission.workReport) } : {}),
            id: submission.id,
            summary: displayText(submission.summaryRef, ""),
            artifactRefs: [...submission.artifactRefs],
            checkRefs: [...submission.checkRefs],
            evidenceRefs: [...submission.evidenceRefs],
            risks: [...submission.risks],
            submittedAt: submission.submittedAt,
            ...(submission.reviewReport === undefined
              ? {}
              : { reviewReport: structuredClone(submission.reviewReport) }),
          })),
          resolutionProposal: state.resolutionProposal === undefined
            ? null
            : {
                code: state.resolutionProposal.code,
                summary: displayText(state.resolutionProposal.summaryRef, ""),
                evidenceIds: [...state.resolutionProposal.evidenceIds],
                checkVersions: { ...state.resolutionProposal.checkVersions },
              },
          latestResolution: resolutionProjection(state.resolutions.at(-1)),
        } satisfies ProjectJiraItem;
      })
      .sort(compareJiraItems),
  };
}

/** Builds a bounded elapsed-time label from the supplied snapshot time, defaulting a missing start to that boundary. */
function overlayProjection(
  state: WorkItemState,
  startedAt: string | undefined,
  asOf: string,
): ProjectJiraOverlay | undefined {
  const kind = overlayKind(state);
  if (kind === undefined) return undefined;
  const boundary = parseInstant(asOf, "PROJECT_JIRA_AS_OF_INVALID");
  const effectiveStartedAt = startedAt ?? asOf;
  const start = parseInstant(
    effectiveStartedAt,
    "PROJECT_JIRA_OVERLAY_STARTED_AT_INVALID",
  );
  const reason = state.waitReasonRef === undefined
    ? `${overlayLabel(kind)} was recorded without a supplied reason.`
    : displayText(
        state.waitReasonRef,
        `${overlayLabel(kind)} was recorded without a supplied reason.`,
      );
  return {
    kind,
    reason,
    startedAt: effectiveStartedAt,
    elapsed: {
      minutes: Math.floor(Math.max(0, boundary - start) / 60_000),
      asOf,
    },
  };
}

/** Prioritizes blocked, at-risk and stale attention over an ordinary wait overlay. */
function overlayKind(
  state: WorkItemState,
): ProjectJiraOverlayKind | undefined {
  if (state.attention === "BLOCKED") return "blocked";
  if (state.attention === "AT_RISK") return "atRisk";
  if (state.attention === "STALE") return "stale";
  return state.waitKind === "NONE" ? undefined : "waiting";
}

/** Provides the display label used when an overlay lacks an authored reason. */
function overlayLabel(kind: ProjectJiraOverlayKind): string {
  switch (kind) {
    case "waiting": return "Waiting";
    case "blocked": return "Blocked";
    case "atRisk": return "At risk";
    case "stale": return "Stale";
  }
}

/** Rejects invalid projection timestamps using the caller's boundary-specific error code. */
function parseInstant(value: string, code: string): number {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) throw new Error(code);
  return instant;
}

/** Copies the latest resolution into display form or returns explicit absence. */
function resolutionProjection(
  resolution: WorkItemState["resolutions"][number] | undefined,
): ProjectJiraResolution | null {
  return resolution === undefined
    ? null
    : {
        code: resolution.code,
        summary: displayText(resolution.summaryRef, ""),
        evidenceIds: [...resolution.evidenceIds],
        checkVersions: { ...resolution.checkVersions },
      };
}




/** Extracts display text after the first reference prefix, using the fallback when that text is empty. */
function displayText(reference: string, fallback: string): string {
  const separator = reference.indexOf(":");
  const value =
    separator >= 0 ? reference.slice(separator + 1).trim() : reference.trim();
  return value || fallback;
}

/** Sorts Tasks by work-item key. */
function compareJiraItems(left: ProjectJiraWorkListItem, right: ProjectJiraWorkListItem): number {
  return left.key.localeCompare(right.key);
}

/** The Task a checkpoint binds (ADR-267, ADR-270): a flat Task is its own scope; truncated projections are unavailable. */
export function taskCheckpointScope(jira: ProjectJiraProjection, taskId: string): {
  readonly task: ProjectJiraItem;
  readonly feature: ProjectJiraItem;
  readonly iteration: ProjectJiraItem;
} | undefined {
  const task = jira.items.find(({ id }) => id === taskId);
  if (jira.truncated || task === undefined) return undefined;
  return { task, feature: task, iteration: task };
}
