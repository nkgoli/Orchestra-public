/** FR-GIT-006 / ADR-163: immutable remote-publication intent and bounded receipts. */
export const PROJECT_GITHUB_PUBLICATION_SCHEMA = "orchestra.projectGit.remotePublication.v1";
/** Selects an exact candidate or integrated commit; mutable branch names are not publication sources. */
export type ProjectGitHubPublicationSource =
  | { readonly kind: "candidate"; readonly candidateId: string; readonly commitSha: string }
  | { readonly kind: "integrated"; readonly commitSha: string };
/** Immutable publication intent fenced by connection/repository generations and the observed remote branch head. */
export interface ProjectGitHubPublicationCommand {
  readonly operationId: string;
  readonly expectedConnectionVersion: number;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly source: ProjectGitHubPublicationSource;
  readonly branch: string;
  /** null is an explicit assertion that the exact remote branch does not exist. */
  readonly expectedRemoteCommit: string | null;
}
export type ProjectGitHubPublicationAction = "publish" | "reconcile" | "retry";
/** Explicit recovery request against the current journal version, with its own duplicate-effect key. */
export interface ProjectGitHubPublicationRecovery {
  readonly expectedJournalVersion: number;
  readonly idempotencyKey: string;
}
/** Native observation of whether the exact push took effect, including an explicit unknown outcome. */
export interface ProjectGitHubPublicationNativeReceipt {
  readonly status: "applied" | "alreadyApplied" | "notApplied" | "conflict" | "unknown";
  readonly operationId: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly actualRemoteCommit: string | null;
  readonly reasonCode?: string;
}
/** Public receipt adds project/repository identity and journal version to the native observation. */
export interface ProjectGitHubPublicationReceipt extends Omit<ProjectGitHubPublicationNativeReceipt, "status"> {
  readonly status: ProjectGitHubPublicationNativeReceipt["status"] | "reconciliationRequired";
  readonly projectId: string;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly version: number;
}
/** Carries a bounded public reason and HTTP status across the publication boundary. */
export class ProjectGitHubPublicationError extends Error {

  /** Preserves the publication reason as both the message and structured code. */
  constructor(readonly code: string, readonly statusCode = 409) {
    super(code);
    this.name = "ProjectGitHubPublicationError";
  }

  /** Exposes the same reason through the shared transport-error contract. */
  get orchestraReasonCode(): string { return this.code; }
}

/** Validates a closed publication intent and requires source/expected commit hashes to use the same Git object format. */
export function parseProjectGitHubPublicationCommand(value: unknown): ProjectGitHubPublicationCommand {
  const item = publicationObject(value);
  publicationKeys(item, ["operationId", "expectedConnectionVersion", "repositoryId", "repositoryGeneration", "source", "branch", "expectedRemoteCommit"]);
  const source = publicationObject(item["source"]);
  if (source["kind"] !== "candidate" && source["kind"] !== "integrated") invalid();
  publicationKeys(source, source["kind"] === "candidate" ? ["kind", "candidateId", "commitSha"] : ["kind", "commitSha"]);
  const commitSha = publicationOid(source["commitSha"]);
  const expectedRemoteCommit = item["expectedRemoteCommit"] === null ? null : publicationOid(item["expectedRemoteCommit"]);
  if (expectedRemoteCommit !== null && expectedRemoteCommit.length !== commitSha.length) invalid();
  return {
    operationId: publicationKey(item["operationId"]), expectedConnectionVersion: publicationVersion(item["expectedConnectionVersion"], 1),
    repositoryId: publicationIdentifier(item["repositoryId"]), repositoryGeneration: publicationVersion(item["repositoryGeneration"], 1),
    source: { kind: source["kind"], commitSha, ...(source["kind"] === "candidate" ? { candidateId: publicationIdentifier(source["candidateId"]) } : {}) } as ProjectGitHubPublicationSource,
    branch: publicationBranch(item["branch"]), expectedRemoteCommit,
  };
}

/** Requires a positive expected journal version and bounded recovery idempotency key. */
export function parseProjectGitHubPublicationRecovery(value: unknown): ProjectGitHubPublicationRecovery {
  const item = publicationObject(value);
  publicationKeys(item, ["expectedJournalVersion", "idempotencyKey"]);
  return { expectedJournalVersion: publicationVersion(item["expectedJournalVersion"], 1), idempotencyKey: publicationKey(item["idempotencyKey"]) };
}

/** Binds the native receipt to the issued command and checks that claimed application or nonapplication matches the observed remote head. */
export function parseProjectGitHubPublicationNativeReceipt(value: unknown, command: ProjectGitHubPublicationCommand): ProjectGitHubPublicationNativeReceipt {
  const item = publicationObject(value);
  publicationKeys(item, ["status", "operationId", "commitSha", "branch", "actualRemoteCommit"], ["reasonCode"]);
  if (typeof item["status"] !== "string" || !["applied", "alreadyApplied", "notApplied", "conflict", "unknown"].includes(item["status"]) ||
      item["operationId"] !== command.operationId || item["commitSha"] !== command.source.commitSha || item["branch"] !== command.branch) invalid();
  const actualRemoteCommit = item["actualRemoteCommit"] === null ? null : publicationOid(item["actualRemoteCommit"]);
  if ((["applied", "alreadyApplied"].includes(String(item["status"])) && actualRemoteCommit !== command.source.commitSha) ||
      (item["status"] === "notApplied" && actualRemoteCommit !== command.expectedRemoteCommit)) invalid();
  if (item["reasonCode"] !== undefined && (typeof item["reasonCode"] !== "string" || !/^GITHUB_[A-Z0-9_]{1,80}$/u.test(item["reasonCode"]))) invalid();
  return { status: item["status"] as ProjectGitHubPublicationNativeReceipt["status"], operationId: command.operationId,
    commitSha: command.source.commitSha, branch: command.branch, actualRemoteCommit,
    ...(item["reasonCode"] === undefined ? {} : { reasonCode: item["reasonCode"] as string }) };
}

/** Rejects arrays, null and primitive values before publication fields are inspected. */
export function publicationObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Requires mandatory own fields and rejects keys outside the publication wire contract. */
export function publicationKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))) invalid();
}

/** Checks safe integer connection, repository or journal versions at the supplied minimum. */
export function publicationVersion(value: unknown, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) invalid();
  return value as number;
}

/** Bounds opaque publication source identifiers without interpreting them as filesystem paths. */
export function publicationIdentifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(value)) invalid();
  return value;
}

/** Restricts operation and recovery keys to a compact portable alphabet. */
export function publicationKey(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) invalid();
  return value;
}

/** Accepts exact lowercase SHA-1 or SHA-256 Git object IDs. */
export function publicationOid(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) invalid();
  return value;
}

/** Requires a safe short branch label; fully qualified refs and traversal-like components are rejected. */
export function publicationBranch(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u.test(value) || value.startsWith("refs/") ||
      value.includes("..") || value.includes("//") || value.endsWith("/") || value.endsWith(".") ||
      value.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) invalid();
  return value;
}

/** Reports malformed publication requests as a typed client error. */
function invalid(): never { throw new ProjectGitHubPublicationError("GITHUB_PUBLICATION_REQUEST_INVALID", 400); }
