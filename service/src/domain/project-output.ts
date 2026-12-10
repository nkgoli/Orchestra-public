/** Immutable output references and optimistic-concurrency commands for selecting a project's current deliverable. */
/** ADR-173: immutable submitted output and explicit current-output selection. */
export interface SubmittedOutputReference {
  readonly workItemId: string;
  readonly submissionId: string;
  readonly outputRevision: string;
}

/** Versioned current selection; a null revision means no output has been selected. */
export interface ProjectOutputHead {
  readonly version: number;
  readonly revision: string | null;
  readonly result?: SubmittedOutputReference;
}

/** Selects an exact submission only if both the Task and current project output still match the expected state. */
export interface ProjectOutputPromotion extends SubmittedOutputReference {
  readonly clientRef: string;
  readonly action: "promoteOutput";
  readonly expectedTaskVersion: number;
  readonly expectedOutputVersion: number;
  readonly expectedOutputRevision: string | null;
  readonly reason: string;
}

/** Read-model entry for one submission; unavailable file listings are distinct from an empty list. */
export interface ProjectOutputSubmission extends SubmittedOutputReference {
  readonly taskVersion: number;
  readonly title: string;
  readonly agentId: string;
  readonly submittedAt: string;
  readonly accepted: boolean;
  readonly files: readonly string[];
  readonly fileCount: number;
  readonly filesUnavailable?: boolean;
}

/** Current selection plus a bounded submission history for clients and agent context. */
export interface ProjectOutputContext {
  readonly current: ProjectOutputHead;
  readonly submissions: readonly ProjectOutputSubmission[];
  readonly truncated: boolean;
}

/** Extracts the three stable submission coordinates; command-specific field restrictions belong to the enclosing parser. */
export function parseSubmittedOutputReference(value: unknown): SubmittedOutputReference {
  const record = object(value);
  return { workItemId: coordinate(record.workItemId), submissionId: coordinate(record.submissionId),
    outputRevision: outputRevision(record.outputRevision) };
}

/** Validates the closed promotion payload and expected versions without accepting or publishing the referenced Task. */
export function parseProjectOutputPromotion(value: unknown): ProjectOutputPromotion {
  const record = object(value);
  if (Object.keys(record).some((key) => !["clientRef", "action", "workItemId", "submissionId", "outputRevision",
    "expectedTaskVersion", "expectedOutputVersion", "expectedOutputRevision", "reason"].includes(key)) ||
    record.action !== "promoteOutput" || !Number.isSafeInteger(record.expectedTaskVersion) || Number(record.expectedTaskVersion) < 1 ||
    !Number.isSafeInteger(record.expectedOutputVersion) || Number(record.expectedOutputVersion) < 0 ||
    typeof record.reason !== "string" || !record.reason.trim() || record.reason.length > 2_048 || record.reason.includes("\0")) invalid();
  return { ...parseSubmittedOutputReference(record), clientRef: coordinate(record.clientRef), action: "promoteOutput",
    expectedTaskVersion: Number(record.expectedTaskVersion), expectedOutputVersion: Number(record.expectedOutputVersion),
    expectedOutputRevision: record.expectedOutputRevision === null ? null : outputRevision(record.expectedOutputRevision),
    reason: record.reason };
}

/** Requires a lowercase SHA-256-shaped revision; this syntax check does not verify stored content. */
export function outputRevision(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) invalid();
  return value;
}

/** Rejects null, arrays and primitive payloads before reading command fields. */
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Restricts stored IDs to the bounded portable identifier alphabet. */
function coordinate(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/u.test(value)) invalid();
  return value;
}

/** Keeps malformed output commands on the same typed error path. */
function invalid(): never { throw new Error("PROJECT_OUTPUT_COMMAND_INVALID"); }
