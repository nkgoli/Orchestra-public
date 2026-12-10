/** Task manifest and result invariants; these pure validators bind reported evidence to runner-owned workspace coordinates. */
import { isLocalGitBranchName } from "./task-git-contract.js";

export const AGENT_TASK_MANIFEST_VERSION = "orchestra.agent-task-manifest.v1";

/** Runner-issued execution contract carrying workspace custody, required checks and result budgets for one attempt. */
export interface AgentTaskManifest {
  readonly schemaVersion: typeof AGENT_TASK_MANIFEST_VERSION;
  readonly manifestId: string;
  readonly manifestDigest: string;
  readonly objective: string;
  readonly acceptanceCriteria: readonly string[];
  readonly contextReceiptId: string;
  /** Exact runner-owned workspace. The backend may adopt it, never replace it. */
  readonly workspace: {
    readonly repository: string;
    readonly executionRoot: string;
    readonly worktreePath: string;
    /** Exact linked-worktree metadata issued by trusted local custody. */
    readonly gitDirectory?: string;
    readonly gitCommonDirectory?: string;
    readonly attemptId: string;
    readonly fence: number;
    readonly branch: string;
    /** Local Task checkout opt-in: branch is the initial name, result records actual named HEAD. */
    readonly branchSelection?: "agent";
    /** Exact Lead-authored work-result policy, issued only to a local writable Git Task. */
    readonly historyPolicy?: "preserve" | "rewrite";
    readonly baseSha: string;
    readonly initialHead: string;
    readonly readPaths: readonly string[];
    readonly writePaths: readonly string[];
  };
  readonly allowedActions: readonly string[];
  readonly requiredChecks: readonly {
    readonly key: string;
    readonly command: string;
  }[];
  readonly budgets: {
    readonly wallClockMs: number;
    readonly maxOutputBytes: number;
    readonly maxArtifactBytes: number;
  };
  readonly expectedEvidence: {
    /** Conversational Git turns observe custody and the committed head, not incidental files. */
    readonly gitScope?: "committedHead";
    readonly workspaceChange: boolean;
    readonly artifactKinds: readonly string[];
  };
}

/** Reported workspace outcome and evidence references; manifest validation is required before accepting it for a Task. */
export interface AgentTaskResultEvidence {
  readonly manifestId: string;
  readonly manifestDigest: string;
  readonly workspace: {
    readonly worktreePath: string;
    readonly branch: string;
    readonly baseSha: string;
    readonly initialHead: string;
    readonly headSha: string;
    /** Absent for the original full-workspace capture. */
    readonly observation?: "committedHead";
    /** A full status digest, or "not-observed" for an explicit committed-head observation. */
    readonly statusPorcelainV2Digest: string;
  };
  /** Exact observed head commit; null when no committed result was observed. */
  readonly commitSha: string | null;
  /** Exact residual worktree patch, when one exists. */
  readonly patch: {
    readonly digest: string;
    readonly sizeBytes: number;
  } | null;
  readonly checks: readonly {
    readonly key: string;
    readonly outcome: "passed" | "failed" | "notRun";
    readonly evidenceRefs: readonly string[];
  }[];
  readonly artifacts: readonly {
    readonly artifactRef: string;
    readonly kind: string;
    readonly mediaType: string;
    readonly digest: string;
    readonly sizeBytes: number;
  }[];
}

/** Distinguishes malformed or mismatched execution evidence from backend transport failures. */
export class AgentTaskEvidenceInvariantError extends Error {
  override readonly name = "AgentTaskEvidenceInvariantError";
}

/** Checks manifest fields, coupled Git metadata, branch/history policy and positive budgets without inspecting the filesystem. */
export function validateAgentTaskManifest(manifest: AgentTaskManifest): void {
  if (manifest.schemaVersion !== AGENT_TASK_MANIFEST_VERSION) {
    throw new AgentTaskEvidenceInvariantError("invalid Task manifest schemaVersion");
  }
  for (const [name, value] of [
    ["manifestId", manifest.manifestId],
    ["manifestDigest", manifest.manifestDigest],
    ["objective", manifest.objective],
    ["contextReceiptId", manifest.contextReceiptId],
    ["workspace.repository", manifest.workspace.repository],
    ["workspace.executionRoot", manifest.workspace.executionRoot],
    ["workspace.worktreePath", manifest.workspace.worktreePath],
    ["workspace.attemptId", manifest.workspace.attemptId],
    ["workspace.branch", manifest.workspace.branch],
    ["workspace.baseSha", manifest.workspace.baseSha],
    ["workspace.initialHead", manifest.workspace.initialHead],
  ] as const) {
    requireText(value, name);
  }
  requirePositiveInteger(manifest.workspace.fence, "workspace.fence");
  if (manifest.workspace.gitDirectory !== undefined || manifest.workspace.gitCommonDirectory !== undefined) {
    requireText(manifest.workspace.gitDirectory ?? "", "workspace.gitDirectory");
    requireText(manifest.workspace.gitCommonDirectory ?? "", "workspace.gitCommonDirectory");
  }
  if (manifest.workspace.branchSelection !== undefined && manifest.workspace.branchSelection !== "agent") {
    throw new AgentTaskEvidenceInvariantError("invalid workspace.branchSelection");
  }
  if (manifest.workspace.branchSelection === "agent" && !safeSelectedBranch(manifest.workspace.branch)) {
    throw new AgentTaskEvidenceInvariantError("invalid workspace.branch");
  }
  if (manifest.workspace.historyPolicy !== undefined &&
      (!["preserve", "rewrite"].includes(manifest.workspace.historyPolicy) ||
        manifest.workspace.branchSelection !== "agent" || !Array.isArray(manifest.workspace.writePaths) ||
        !manifest.workspace.writePaths.includes(manifest.workspace.worktreePath))) {
    throw new AgentTaskEvidenceInvariantError("invalid workspace.historyPolicy");
  }
  requireUniqueText(manifest.acceptanceCriteria, "acceptanceCriteria");
  requireUniqueText(manifest.workspace.readPaths, "workspace.readPaths");
  requireUniqueText(manifest.workspace.writePaths, "workspace.writePaths");
  requireUniqueText(manifest.allowedActions, "allowedActions");
  requireUniqueText(
    manifest.requiredChecks.map(({ key }) => key),
    "requiredChecks.key",
  );
  for (const check of manifest.requiredChecks) {
    requireText(check.command, "requiredChecks.command");
  }
  for (const [name, value] of [
    ["budgets.wallClockMs", manifest.budgets.wallClockMs],
    ["budgets.maxOutputBytes", manifest.budgets.maxOutputBytes],
    ["budgets.maxArtifactBytes", manifest.budgets.maxArtifactBytes],
  ] as const) {
    requirePositiveInteger(value, name);
  }
  if (manifest.expectedEvidence.gitScope !== undefined &&
      (manifest.expectedEvidence.gitScope !== "committedHead" || manifest.expectedEvidence.workspaceChange !== false)) {
    throw new AgentTaskEvidenceInvariantError("invalid expectedEvidence.gitScope");
  }
  if (typeof manifest.expectedEvidence.workspaceChange !== "boolean") {
    throw new AgentTaskEvidenceInvariantError(
      "expectedEvidence.workspaceChange must be boolean",
    );
  }
  requireUniqueText(
    manifest.expectedEvidence.artifactKinds,
    "expectedEvidence.artifactKinds",
  );
}

/** Binds the result to the exact manifest and workspace, requires the declared check set and enforces artifact requirements and total bytes. */
export function validateAgentTaskResultEvidence(
  manifest: AgentTaskManifest,
  result: AgentTaskResultEvidence,
): void {
  validateAgentTaskManifest(manifest);
  validateAgentTaskResultEvidenceEnvelope(result);
  if (
    result.workspace.observation !== manifest.expectedEvidence.gitScope ||
    result.manifestId !== manifest.manifestId ||
    result.manifestDigest !== manifest.manifestDigest ||
    result.workspace.worktreePath !== manifest.workspace.worktreePath ||
    (manifest.workspace.branchSelection === "agent"
      ? !safeSelectedBranch(result.workspace.branch)
      : result.workspace.branch !== manifest.workspace.branch) ||
    result.workspace.baseSha !== manifest.workspace.baseSha ||
    result.workspace.initialHead !== manifest.workspace.initialHead
  ) {
    throw new AgentTaskEvidenceInvariantError(
      "Task result crossed its manifest or workspace boundary",
    );
  }
  if (
    manifest.expectedEvidence.workspaceChange &&
    result.commitSha === null &&
    result.patch === null
  ) {
    throw new AgentTaskEvidenceInvariantError(
      "Task result is missing the required workspace change",
    );
  }

  /** Every required check must be reported exactly once; a valid envelope can still contain a failed or unrun check. */
  const requiredCheckKeys = new Set(
    manifest.requiredChecks.map(({ key }) => key),
  );
  if (
    result.checks.length !== requiredCheckKeys.size ||
    result.checks.some(({ key }) => !requiredCheckKeys.has(key))
  ) {
    throw new AgentTaskEvidenceInvariantError(
      "Task result does not report the exact required check set",
    );
  }

  let artifactBytes = 0;
  for (const artifact of result.artifacts) artifactBytes += artifact.sizeBytes;
  if (artifactBytes > manifest.budgets.maxArtifactBytes) {
    throw new AgentTaskEvidenceInvariantError("Task artifacts exceed their budget");
  }
  const artifactKinds = new Set(result.artifacts.map(({ kind }) => kind));
  if (
    manifest.expectedEvidence.artifactKinds.some(
      (kind) => !artifactKinds.has(kind),
    )
  ) {
    throw new AgentTaskEvidenceInvariantError(
      "Task result is missing required artifact evidence",
    );
  }
}

/** Structural validation used when a terminal event is observed without its manifest. */
export function validateAgentTaskResultEvidenceEnvelope(
  result: AgentTaskResultEvidence,
): void {
  for (const [name, value] of [
    ["manifestId", result.manifestId],
    ["manifestDigest", result.manifestDigest],
    ["workspace.worktreePath", result.workspace.worktreePath],
    ["workspace.branch", result.workspace.branch],
    ["workspace.baseSha", result.workspace.baseSha],
    ["workspace.initialHead", result.workspace.initialHead],
    ["workspace.headSha", result.workspace.headSha],
    ["workspace.statusPorcelainV2Digest", result.workspace.statusPorcelainV2Digest],
  ] as const) {
    requireText(value, name);
  }
  if (result.workspace.observation !== undefined && result.workspace.observation !== "committedHead") {
    throw new AgentTaskEvidenceInvariantError("invalid workspace observation");
  }
  if (result.workspace.observation === "committedHead"
    ? result.workspace.statusPorcelainV2Digest !== "not-observed" || result.commitSha !== result.workspace.headSha || result.patch !== null
    : result.workspace.statusPorcelainV2Digest === "not-observed") {
    throw new AgentTaskEvidenceInvariantError("invalid workspace observation");
  }
  if (result.commitSha !== null) requireText(result.commitSha, "commitSha");
  if (result.patch !== null) {
    requireText(result.patch.digest, "patch.digest");
    requirePositiveInteger(result.patch.sizeBytes, "patch.sizeBytes");
  }
  requireUniqueText(result.checks.map(({ key }) => key), "checks.key");
  for (const check of result.checks) {
    if (!("passed failed notRun".split(" ") as string[]).includes(check.outcome)) {
      throw new AgentTaskEvidenceInvariantError("invalid check outcome");
    }
    requireUniqueText(check.evidenceRefs, "checks.evidenceRefs");
  }
  requireUniqueText(
    result.artifacts.map(({ artifactRef }) => artifactRef),
    "artifacts.artifactRef",
  );
  for (const artifact of result.artifacts) {
    requireText(artifact.kind, "artifacts.kind");
    requireText(artifact.mediaType, "artifacts.mediaType");
    requireText(artifact.digest, "artifacts.digest");
    requireNonNegativeInteger(artifact.sizeBytes, "artifacts.sizeBytes");
  }
}

/** Accepts either a short local branch name or its refs/heads form for an agent-selected checkout. */
function safeSelectedBranch(value: string): boolean {
  return isLocalGitBranchName(value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : value);
}

/** Rejects blank typed text; digest verification and path containment are separate responsibilities. */
function requireText(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new AgentTaskEvidenceInvariantError(`${name} must not be empty`);
  }
}

/** Compares trimmed entries for duplicates while leaving the original contract values untouched. */
function requireUniqueText(values: readonly string[], name: string): void {
  const normalized = values.map((value) => {
    requireText(value, name);
    return value.trim();
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new AgentTaskEvidenceInvariantError(`${name} must be unique`);
  }
}

/** Requires a safely representable count greater than zero for fences and execution budgets. */
function requirePositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new AgentTaskEvidenceInvariantError(`${name} must be positive`);
  }
}

/** Allows empty artifacts while rejecting negative, fractional or unsafe byte counts. */
function requireNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AgentTaskEvidenceInvariantError(`${name} must be non-negative`);
  }
}
