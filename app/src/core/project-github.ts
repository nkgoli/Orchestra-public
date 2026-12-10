/** FR-GIT-006/UI-168: project-bound GitHub metadata, never credential bytes. */
export const GITHUB_OPERATIONS = [
  "repositoryRead", "issuesRead", "issuesWrite", "pullRequestsRead", "pullRequestsWrite",
] as const;
export type ProjectGitHubOperation = typeof GITHUB_OPERATIONS[number];
/** Normalized remote owner/name coordinates; this is not the project checkout path. */
export interface GitHubRepository { readonly owner: string; readonly name: string }
/** Service-observed connection and allowed operations, including unavailable credentials without claiming disconnection. */
export interface ProjectGitHubProjection {
  readonly projectId: string;
  readonly version: number;
  readonly status: "disconnected" | "connected" | "credentialUnavailable" | "unavailable";
  readonly repository?: GitHubRepository;
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly authentication?: "githubCli";
  readonly accountId?: string;
  readonly accountLogin?: string;
  readonly operations: readonly ProjectGitHubOperation[];
  readonly notice?: string;
}
/** Optimistic connection version and duplicate-effect key for a user-requested change. */
export interface ProjectGitHubMutation { readonly expectedVersion: number; readonly idempotencyKey: string }
/** Explicit repository plus either a native vault reference or a selected GitHub CLI account. */
export type ProjectGitHubConnect = ProjectGitHubMutation & { readonly repository: GitHubRepository } & (
  { readonly credentialRef: string; readonly vaultVersion: number } |
  { readonly authentication: "githubCli"; readonly accountId: string; readonly accountLogin: string }
);
/** Discovery result preserves unavailable/login-required states without inventing an account. */
export type ProjectGitHubCliAccount =
  | { readonly status: "available"; readonly accountId: string; readonly accountLogin: string }
  | { readonly status: "loginRequired" | "unavailable" };
/** Authenticated service seam for observing and editing the project's remote connection. */
export interface ProjectGitHubClientPort {
  load(projectId: string, signal?: AbortSignal): Promise<ProjectGitHubProjection>;
  cliAccount(projectId: string, signal?: AbortSignal): Promise<ProjectGitHubCliAccount>;
  connect(projectId: string, input: ProjectGitHubConnect, signal?: AbortSignal): Promise<ProjectGitHubProjection>;
  disconnect(projectId: string, input: ProjectGitHubMutation, signal?: AbortSignal): Promise<ProjectGitHubProjection>;
}

/** Validates owner/name input and normalizes case; clone URLs and .git suffixes are excluded. */
export function gitHubRepository(value: unknown): GitHubRepository {
  const item = record(value);
  keys(item, ["owner", "name"], ["owner", "name"]);
  const owner = item["owner"];
  const name = item["name"];
  if (typeof owner !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(owner) ||
    typeof name !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/u.test(name) ||
    name === "." || name === ".." || name.toLowerCase().endsWith(".git")) invalid();
  return { owner: owner.toLowerCase(), name: name.toLowerCase() };
}

/** Validates a versioned UUID vault reference without reading or transporting the credential itself. */
export function gitHubCredential(value: unknown): { readonly credentialRef: string; readonly vaultVersion: number } {
  const item = record(value);
  keys(item, ["credentialRef", "vaultVersion"], ["credentialRef", "vaultVersion"]);
  if (typeof item["credentialRef"] !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(item["credentialRef"]) ||
    !Number.isSafeInteger(item["vaultVersion"]) || (item["vaultVersion"] as number) < 1) invalid();
  return { credentialRef: item["credentialRef"], vaultVersion: item["vaultVersion"] as number };
}

/** Bounds opaque project identifiers used by the client route. */
export function gitHubProjectId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(value)) invalid();
  return value;
}

/** Validates a closed connect/disconnect command and its selected authentication shape before sending it. */
export function gitHubMutation(value: unknown, connect: boolean): ProjectGitHubMutation | ProjectGitHubConnect {
  const item = record(value);
  const cli = connect && item["authentication"] === "githubCli";
  const fields = ["expectedVersion", "idempotencyKey", ...(connect ? ["repository", ...(cli ? ["authentication", "accountId", "accountLogin"] : ["credentialRef", "vaultVersion"])] : [])];
  keys(item, fields, fields);
  if (!Number.isSafeInteger(item["expectedVersion"]) || (item["expectedVersion"] as number) < 0 ||
    typeof item["idempotencyKey"] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(item["idempotencyKey"])) invalid();
  return {
    expectedVersion: item["expectedVersion"] as number, idempotencyKey: item["idempotencyKey"],
    ...(connect ? { repository: gitHubRepository(item["repository"]),
      ...(cli ? { authentication: "githubCli" as const, ...gitHubAccountIdentity(item) }
        : gitHubCredential({ credentialRef: item["credentialRef"], vaultVersion: item["vaultVersion"] })) } : {}),
  };
}

/** Validates either exact account metadata or a status-only unavailable result. */
export function validateGitHubCliAccount(value: unknown): ProjectGitHubCliAccount {
  const item = record(value);
  if (item["status"] === "available") {
    keys(item, ["status", "accountId", "accountLogin"], ["status", "accountId", "accountLogin"]);
    return { status: "available", ...gitHubAccountIdentity(item) };
  }
  keys(item, ["status"], ["status"]);
  if (item["status"] !== "loginRequired" && item["status"] !== "unavailable") invalid();
  return { status: item["status"] };
}

/** Checks bounded numeric account ID and login syntax used by CLI authentication. */
function gitHubAccountIdentity(item: Record<string, unknown>): { readonly accountId: string; readonly accountLogin: string } {
  if (typeof item["accountId"] !== "string" || !/^[1-9][0-9]{0,31}$/u.test(item["accountId"]) ||
    typeof item["accountLogin"] !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(item["accountLogin"])) invalid();
  return { accountId: item["accountId"], accountLogin: item["accountLogin"] };
}

/** Requires project binding, status/authentication consistency and allowed-operation bounds before exposing remote state. */
export function validateProjectGitHubProjection(value: unknown, projectId: string): ProjectGitHubProjection {
  const item = record(value);
  keys(item, ["projectId", "version", "status", "repository", "credentialRef", "vaultVersion", "authentication", "accountId", "accountLogin", "operations", "notice"], ["projectId", "version", "status", "operations"]);
  if (gitHubProjectId(item["projectId"]) !== projectId || !Number.isSafeInteger(item["version"]) || (item["version"] as number) < 0 ||
    typeof item["status"] !== "string" || !["disconnected", "connected", "credentialUnavailable", "unavailable"].includes(item["status"]) ||
    !Array.isArray(item["operations"]) || item["operations"].length > GITHUB_OPERATIONS.length ||
    new Set(item["operations"]).size !== item["operations"].length ||
    item["operations"].some((operation) => !GITHUB_OPERATIONS.includes(operation))) invalid();
  const cli = item["authentication"] === "githubCli";
  if (cli ? item["credentialRef"] !== undefined || item["vaultVersion"] !== undefined
    : item["authentication"] !== undefined || item["accountId"] !== undefined || item["accountLogin"] !== undefined) invalid();
  const hasBinding = cli || item["repository"] !== undefined || item["credentialRef"] !== undefined || item["vaultVersion"] !== undefined;
  if ((item["status"] === "connected" && !hasBinding) ||
    (item["status"] === "disconnected" && hasBinding) ||
    (item["status"] !== "connected" && item["operations"].length !== 0)) invalid();
  const binding: Partial<ProjectGitHubProjection> = hasBinding ? { repository: gitHubRepository(item["repository"]),
    ...(cli ? { authentication: "githubCli" as const, ...gitHubAccountIdentity(item) }
      : gitHubCredential({ credentialRef: item["credentialRef"], vaultVersion: item["vaultVersion"] })) } : {};
  if (hasBinding && (binding.repository!.owner !== (item["repository"] as GitHubRepository).owner ||
    binding.repository!.name !== (item["repository"] as GitHubRepository).name)) invalid();
  if (item["notice"] !== undefined && (typeof item["notice"] !== "string" || item["notice"].length > 2_000 || /[\x00-\x1f\x7f]/u.test(item["notice"]))) invalid();
  return { projectId, version: item["version"] as number, status: item["status"] as ProjectGitHubProjection["status"],
    operations: [...item["operations"]] as ProjectGitHubOperation[], ...binding,
    ...(item["notice"] === undefined ? {} : { notice: item["notice"] as string }) };
}

/** Requires object-shaped GitHub data before reading projection or command fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Rejects undeclared fields and missing defined mandatory fields. */
function keys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)) || required.some((key) => value[key] === undefined)) invalid();
}

/** Uses one stable reason for malformed client GitHub contracts. */
function invalid(): never { throw new Error("PROJECT_GITHUB_CONTRACT_INVALID"); }
