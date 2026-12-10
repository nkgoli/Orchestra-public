/** Defines working-set restoration under the current Task assignment, workspace lease and context budget. Missing history, unavailable authority and insufficient capacity remain distinct outcomes. */
import type {
  ManagedWorkAssignment,
  ManagedWorkTaskContext,
} from "./managed-work.js";

/** Reports whether context can be restored without treating authority or capacity failures as an empty working set. */
export type TaskWorkingSetContinuityResult =
  | { readonly status: "absent" }
  | {
      readonly status: "continuityBlocked";
      readonly reason: "CURRENT_AUTHORITY_UNAVAILABLE";
    }
  | {
      readonly status: "restored";
      readonly workingSet: NonNullable<ManagedWorkTaskContext["workingSet"]>;
    }
  | {
      readonly status: "capacityBlocked";
      readonly requiredTokens: number;
      readonly maximumTokens: number;
      /** Exact rehydrated checkpoint for on-disk and paged retrieval when the brief cannot contain it. */
      readonly workingSet?: NonNullable<ManagedWorkTaskContext["workingSet"]>;
    };

/** Restores retained Task context for the supplied execution coordinates; it does not choose a new owner or workspace. */
export interface TaskWorkingSetContinuityPort {
  /** Rehydrates within the supplied token ceiling or returns the exact continuity obstacle. */
  restore(input: {
    readonly task: ManagedWorkTaskContext;
    readonly assignment: ManagedWorkAssignment;
    readonly workspaceRoot: string;
    readonly leaseId: string;
    readonly maximumTokens: number;
  }): Promise<TaskWorkingSetContinuityResult>;
}
