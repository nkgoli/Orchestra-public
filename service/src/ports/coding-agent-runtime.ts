/** Execution admission contract for resolving pinned Task context into a self-contained view for a coding runtime. */
import type { PlanVersionRecord } from "../domain/index.js";
import type { ManagedWorkTaskContext } from "./managed-work.js";

/**
 * Human-readable content resolved from the immutable references in a Work Item
 * packet. The reference-bearing packet remains authoritative; this view makes it
 * self-contained for a coding runtime without letting the runtime dereference
 * arbitrary project data (REQ-110/111).
 */
export interface CodingAgentResolvedTaskContext {
  readonly objective: string;
  readonly requirements: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly decisionsAndSources: readonly string[];
  /** Service-verified mapping from a canonical review subject to its immutable output. */
  readonly reviewSubject?: {
    readonly workItemId: string;
    readonly version: number;
    readonly artifactRefs: readonly string[];
    readonly output?: {
      readonly revision: string;
      readonly workspaceRelativePath: "output";
      readonly access: "readOnly";
      readonly integrity: "sha256Verified";
    };
  };
}

/** Enrich already-authorized Task references without opening arbitrary project data to the runtime. */
export interface CodingAgentTaskContextPort {
  /** Enrich already-compiled Task context from only its pinned source binding. */
  resolve(
    taskContext: ManagedWorkTaskContext,
    planVersion: PlanVersionRecord,
    context: CodingAgentResolvedTaskContext,
  ): Promise<CodingAgentResolvedTaskContext>;
}
