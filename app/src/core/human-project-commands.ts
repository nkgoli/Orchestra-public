/** Define human command context and receipts used by Project Chat Task follow-ups, with exact work versions and service-selected targets. */
import type { WorkHierarchyProjection } from "./work-hierarchy.js";

/** Snapshot the project revision, available work/artifacts and target inventory used to author a human decision. */
export interface HumanProjectCommandContext {
  readonly followupTargets?: readonly HumanFollowupTargets[];
  readonly followupTargetsComplete?: boolean;
  readonly projectOutputs?: import("./project-output.js").ProjectOutputContext;
  readonly projectId: string;
  readonly projectRevision: number;
  readonly active: boolean;
  readonly team: { readonly manager?: { readonly id: string; readonly name: string }; readonly consultants: readonly { readonly id: string; readonly name: string }[] };
  readonly jira: WorkHierarchyProjection;
  readonly requirementSets: readonly HumanVersionedArtifact[];
  readonly plans: readonly HumanVersionedArtifact[];
}
/** Identify an eligible follow-up Task and its expected version and interaction mode. */
export interface HumanFollowupTask { readonly workItemId: string; readonly expectedVersion: number; readonly key: string; readonly title: string; readonly mode: "continue" | "question" | "reply" }
/** Group eligible Tasks by exact agent identity and carry an optional service-authored default. */
export interface HumanFollowupTargets {
  readonly agentId: string;
  readonly tasks: readonly HumanFollowupTask[];
  /** Service-authored unique target; absent when selection is necessary. */
  readonly defaultTaskId?: string;
}
/** Expose stored artifact versions and accepted head separately so editing a proposal cannot silently change acceptance. */
export interface HumanVersionedArtifact {
  readonly id: string;
  readonly version: number;
  readonly versions: readonly { readonly id: string; readonly content: Readonly<Record<string, unknown>>; readonly requirementSetBinding?: { readonly requirementSetId: string; readonly versionId: string } }[];
  readonly acceptedHead?: { readonly versionId: string };
}
/** Return per-action committed or rejected receipts under one durable command identity. */
export interface HumanProjectCommandResult {
  readonly commandId: string;
  readonly receipts: readonly { readonly clientRef: string; readonly action: string; readonly workItemId: string;
    readonly status: "committed" | "rejected"; readonly currentVersion?: number; readonly reasonCode?: string }[];
}
/** Load current context and submit a version-bound human decision with caller-owned idempotency and optional reply attribution. */
export interface HumanProjectCommandsPort {
  load(projectId: string): Promise<HumanProjectCommandContext>;
  submit(projectId: string, projectRevision: number, decision: Readonly<Record<string, unknown>>, idempotencyKey: string, replyToMessageId?: string): Promise<HumanProjectCommandResult>;
}
