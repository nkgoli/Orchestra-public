/** Private recovery storage contract for retained Task execution, workspace custody and provider history. Current Jira authority must be checked separately before continuing work. */
import type { CodingAgentResolvedTaskContext } from "./coding-agent-runtime.js";
import type {
  DependencyOutputSource,
  ManagedWorkAssignment,
  ManagedWorkExecutorPort,
  ManagedWorkTaskContext,
} from "./managed-work.js";
import type { ProjectGitWorkspaceAttempt } from "./project-git-workspace.js";
import type { ExecutionFailure } from "./execution-failure.js";

type InheritedOutput = Omit<DependencyOutputSource, "files">;

/** Private execution custody. Jira remains the authority for the current Task contract. */
export interface TaskRuntimeRecoveryRecord {
  readonly schemaVersion: "orchestra.task-runtime-recovery.v1";
  readonly projectId: string;
  readonly workItemId: string;
  readonly assignment: ManagedWorkAssignment;
  readonly phase: "prepared" | "executing" | "waiting" | "terminal" | "failed";
  readonly failure?: ExecutionFailure;
  /** A quota deadline belongs only to the original provider account, even across team edits. */
  readonly providerWaitDigest?: string;
  /** Advisory only. The preceding attempt failed on this same runtime and Task contract with the same typed cause. */
  readonly repeatedRuntimeFailure?: true;
  readonly updatedAt: string;
  /** Provider activity observations, distinct from dispatch/preparation timestamps. */
  readonly firstActivityAt?: string;
  readonly lastActivityAt?: string;
  /** Conversation storage identity, independent of the current execution fence. */
  readonly providerConversation?: {
    readonly attemptId: string;
    readonly workReceiptId: string;
    readonly profileDigest: string;
    /** ADR-394: the digest naming the native conversation this attempt's turn ran in, when the backend names it. */
    readonly conversationIdentity?: string;
  };
  readonly input: Parameters<ManagedWorkExecutorPort["execute"]>[0];
  readonly workspace: {
    readonly path: string;
    readonly leaseId: string;
    /** Exact optional local scratch grant issued before dispatch; legacy packets grant none. */
    readonly scratchDirectory?: string;
    readonly gitAttempt?: ProjectGitWorkspaceAttempt;
    readonly outputBinding: "staging" | "revision" | "none";
    readonly outputBaseRevision?: string;
    readonly inheritedOutput?: InheritedOutput | {
      readonly sources: readonly (InheritedOutput & { readonly selectionDigest: string })[];
    };
    readonly outputRevision?: string;
    readonly outputRevisionPath?: string;
    readonly reviewSubject?: Parameters<
      ManagedWorkExecutorPort["assign"]
    >[0]["reviewSubject"];
  };
  readonly prepared: {
    readonly task: ManagedWorkTaskContext;
    readonly resolved: CodingAgentResolvedTaskContext;
    readonly prompt: string;
    readonly clientTurnId: string;
    readonly wallClockMs: number;
    /** ADR-394: the digest of the repository rules this attempt's conversation holds, sent in full or as unchanged. */
    readonly repositoryDigest?: string;
  };
}

/** Read or persist the current custody packet for one exact work item; storage is not a retry decision. */
export interface TaskRuntimeRecoveryStorePort {
  /** Reads retained execution custody for one work item without admitting a retry. */
  read(workItemId: string): Promise<TaskRuntimeRecoveryRecord | undefined>;
  /** Read-only lookup of an exact historical attempt's immutable packet, without reconstructing current custody or admitting a retry. */
  readByAttempt?(attemptId: string): Promise<TaskRuntimeRecoveryRecord | undefined>;
  /** Persists the latest custody packet, including conversation and workspace identities needed for continuation. */
  write(record: TaskRuntimeRecoveryRecord): Promise<void>;
}
