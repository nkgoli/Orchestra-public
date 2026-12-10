/** FR-GIT-006: non-secret project connection and closed upstream tool policy. */
import type { JsonObject, JsonValue } from "./platform-event.js";

export const PROJECT_GITHUB_CONNECTION_SCHEMA = "orchestra.projectGithub.connection.v1";
export const PROJECT_GITHUB_INVOCATION_SCHEMA = "orchestra.projectGithub.invocation.v1";
export const GITHUB_OPERATIONS = ["repositoryRead", "issuesRead", "issuesWrite", "pullRequestsRead", "pullRequestsWrite"] as const;
export type GitHubOperation = (typeof GITHUB_OPERATIONS)[number];
export type GitHubWriteOperation = "issuesWrite" | "pullRequestsWrite" | "repositoryPublish";

/** Accepts only the explicitly supported, unique Task write grants; omission does not add a grant. */
export function parseGitHubWriteOperations(value: unknown): readonly GitHubWriteOperation[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 3 || new Set(value).size !== value.length ||
      value.some((operation) => !["issuesWrite", "pullRequestsWrite", "repositoryPublish"].includes(operation))) {
    throw new ProjectGitHubError("GITHUB_TASK_GRANT_INVALID", 400);
  }
  return [...value] as GitHubWriteOperation[];
}

/** Maps the exposed issue and PR mutation tools to the exact grant each requires. */
export function githubToolWriteOperation(name: string): GitHubWriteOperation | undefined {
  if (["issue_write", "add_issue_comment"].includes(name)) return "issuesWrite";
  if (["create_pull_request", "update_pull_request"].includes(name)) return "pullRequestsWrite";
  return undefined;
}
/** Normalized GitHub owner and repository name, independent of any local checkout path. */
export interface GitHubRepository { readonly owner: string; readonly name: string }
/** References either a versioned native-vault entry or one selected GitHub CLI account; secret values never enter this type. */
export type GitHubCredential = {
  readonly credentialRef: string; readonly vaultVersion: number;
  readonly authentication?: never; readonly accountId?: never; readonly accountLogin?: never;
} | {
  readonly authentication: "githubCli"; readonly accountId: string; readonly accountLogin: string;
  readonly credentialRef?: never; readonly vaultVersion?: never;
};
/** Discovery result distinguishes a usable account from required login or unavailable CLI access. */
export type GitHubCliAccount = { readonly status: "available"; readonly accountId: string; readonly accountLogin: string }
  | { readonly status: "loginRequired" | "unavailable" };
/** Versioned project repository/authentication binding; disconnected state carries no remote access coordinates. */
export interface GitHubConnection {
  readonly projectId: string;
  readonly version: number;
  readonly status: "disconnected" | "connected";
  readonly repository?: GitHubRepository;
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly defaultBranch?: string;
  readonly authentication?: "githubCli";
  readonly accountId?: string;
  readonly accountLogin?: string;
}
/** Server tool metadata exposed only after the application applies repository and operation policy. */
export interface GitHubToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly annotations?: JsonObject;
}

export const GITHUB_READ_TOOLS = [
  "get_file_contents", "get_commit", "list_commits", "list_branches", "issue_read", "list_issues",
  "pull_request_read", "list_pull_requests",
] as const;
export const GITHUB_WRITE_TOOLS = ["issue_write", "add_issue_comment", "create_pull_request", "update_pull_request"] as const;
export const GITHUB_TOOL_NAMES: readonly string[] = [...GITHUB_READ_TOOLS, ...GITHUB_WRITE_TOOLS];

/** Preserves stable GitHub boundary reasons and HTTP status for callers and receipts. */
export class ProjectGitHubError extends Error {
  readonly orchestraReasonCode: string;

  /** Sets the shared transport reason without embedding upstream response content. */
  constructor(readonly code: string, readonly statusCode = 409) {
    super(code);
    this.name = "ProjectGitHubError";
    this.orchestraReasonCode = code;
  }
}

/** Validates owner/name syntax and normalizes case; clone URLs and .git suffixes are not accepted. */
export function parseGitHubRepository(value: unknown): GitHubRepository {
  const object = gitHubObject(value);
  gitHubExactKeys(object, ["owner", "name"]);
  if (typeof object["owner"] !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(object["owner"]) ||
      typeof object["name"] !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/u.test(object["name"]) ||
      [".", ".."].includes(object["name"]) || object["name"].endsWith(".git")) gitHubInvalid();
  return { owner: object["owner"].toLowerCase(), name: object["name"].toLowerCase() };
}

/** Selects one authentication-reference shape and rejects mixed CLI/vault coordinates. */
export function parseGitHubCredential(value: unknown): GitHubCredential {
  const object = gitHubObject(value);
  if (object["authentication"] === "githubCli") {
    if (object["credentialRef"] !== undefined || object["vaultVersion"] !== undefined) gitHubInvalid();
    const account = parseGitHubCliAccount({ status: "available", accountId: object["accountId"], accountLogin: object["accountLogin"] });
    if (account.status !== "available") gitHubInvalid();
    return { authentication: "githubCli", accountId: account.accountId, accountLogin: account.accountLogin };
  }
  if (object["authentication"] !== undefined || object["accountId"] !== undefined || object["accountLogin"] !== undefined) gitHubInvalid();
  if (typeof object["credentialRef"] !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(object["credentialRef"]) ||
      !Number.isSafeInteger(object["vaultVersion"]) || (object["vaultVersion"] as number) < 1) gitHubInvalid();
  return { credentialRef: object["credentialRef"], vaultVersion: object["vaultVersion"] as number };
}

/** Validates a bounded account identity when available, otherwise returns only the explicit unavailable/login state. */
export function parseGitHubCliAccount(value: unknown): GitHubCliAccount {
  const object = gitHubObject(value);
  if (object["status"] === "available") {
    gitHubExactKeys(object, ["status", "accountId", "accountLogin"]);
    if (typeof object["accountId"] !== "string" || !/^[1-9][0-9]{0,31}$/u.test(object["accountId"]) ||
        typeof object["accountLogin"] !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(object["accountLogin"])) gitHubInvalid();
    return { status: "available", accountId: object["accountId"], accountLogin: object["accountLogin"] };
  }
  gitHubExactKeys(object, ["status"]);
  if (object["status"] !== "loginRequired" && object["status"] !== "unavailable") gitHubInvalid();
  return { status: object["status"] };
}

/** Lists the authentication fields required by the selected persisted connection shape. */
export function gitHubAuthenticationKeys(value: Record<string, unknown>): readonly string[] {
  return value["authentication"] === "githubCli" ? ["authentication", "accountId", "accountLogin"] : ["credentialRef", "vaultVersion"];
}

/** Requires exact connected/disconnected fields and validates the selected repository, authentication reference and branch. */
export function parseGitHubConnection(value: unknown): GitHubConnection {
  const object = gitHubObject(value);
  const connected = object["status"] === "connected";
  gitHubExactKeys(object, ["projectId", "version", "status", ...(connected ? ["repository", ...gitHubAuthenticationKeys(object), "defaultBranch"] : [])]);
  if ((!connected && object["status"] !== "disconnected") || typeof object["projectId"] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(object["projectId"]) ||
      !Number.isSafeInteger(object["version"]) || (object["version"] as number) < 0) gitHubInvalid();
  return {
    projectId: object["projectId"], version: object["version"] as number, status: connected ? "connected" : "disconnected",
    ...(connected ? { repository: parseGitHubRepository(object["repository"]), ...parseGitHubCredential(object),
      defaultBranch: gitHubBranch(object["defaultBranch"]) } : {}),
  };
}

/** Toolsets are not repository authorization. Validate the target outside model prose. */
export function validateGitHubToolCall(input: {
  readonly name: string; readonly arguments: unknown; readonly repository: GitHubRepository;
  readonly readOnly: boolean; readonly defaultBranch: string;
}): JsonObject {
  if (!GITHUB_TOOL_NAMES.includes(input.name) || (input.readOnly && !isGitHubReadTool(input.name))) {
    throw new ProjectGitHubError("GITHUB_OPERATION_FORBIDDEN", 403);
  }
  const args = gitHubObject(input.arguments);
  if (typeof args["owner"] !== "string" || typeof args["repo"] !== "string" ||
      args["owner"].toLowerCase() !== input.repository.owner || args["repo"].toLowerCase() !== input.repository.name) {
    throw new ProjectGitHubError("GITHUB_REPOSITORY_SCOPE_MISMATCH", 403);
  }
  const allowed: Readonly<Record<string, readonly string[]>> = {
    get_file_contents: ["owner", "repo", "path", "ref", "sha"],
    get_commit: ["owner", "repo", "sha", "page", "perPage", "include_diff"],
    list_commits: ["owner", "repo", "sha", "author", "page", "perPage"],
    list_branches: ["owner", "repo", "page", "perPage"],
    issue_read: ["owner", "repo", "method", "issue_number", "page", "perPage"],
    list_issues: ["owner", "repo", "state", "labels", "orderBy", "direction", "perPage", "after"],
    pull_request_read: ["owner", "repo", "method", "pullNumber", "page", "perPage"],
    list_pull_requests: ["owner", "repo", "state", "head", "base", "sort", "direction", "page", "perPage"],
    issue_write: ["owner", "repo", "method", "issue_number", "title", "body"],
    add_issue_comment: ["owner", "repo", "issue_number", "body"],
    create_pull_request: ["owner", "repo", "title", "body", "head", "base", "draft", "maintainer_can_modify"],
    update_pull_request: ["owner", "repo", "pullNumber", "title", "body", "base", "draft", "maintainer_can_modify"],
  };
  if (Object.keys(args).some((key) => !allowed[input.name]!.includes(key))) throw new ProjectGitHubError("GITHUB_ARGUMENT_FORBIDDEN", 403);
  validateJson(args, 0);
  if (JSON.stringify(args).length > 48 * 1024) gitHubInvalid();
  if (input.name === "issue_write" && !["create", "update"].includes(String(args["method"]))) gitHubInvalid();
  if (input.name === "issue_read" && !["get", "get_comments", "get_labels", "get_sub_issues"].includes(String(args["method"]))) gitHubInvalid();
  if (input.name === "pull_request_read" && !["get", "get_diff", "get_files", "get_reviews", "get_review_comments", "get_comments", "get_status"].includes(String(args["method"]))) gitHubInvalid();
  for (const key of ["head", "base"] as const) {
    if (args[key] !== undefined) gitHubBranch(args[key]);
  }
  if (input.name === "create_pull_request") {
    const head = gitHubBranch(args["head"]);
    const base = gitHubBranch(args["base"]);
    if (["main", "master", input.defaultBranch.toLowerCase(), base.toLowerCase()].includes(head.toLowerCase())) {
      throw new ProjectGitHubError("GITHUB_PROTECTED_BRANCH", 403);
    }
  }
  return { ...(args as JsonObject), owner: input.repository.owner, repo: input.repository.name };
}

/** Classifies read capability only from the maintained read-tool allowlist. */
export function isGitHubReadTool(name: string): boolean { return (GITHUB_READ_TOOLS as readonly string[]).includes(name); }

/** Bounds branch syntax before it is forwarded in structured GitHub arguments. */
export function gitHubBranch(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 200 ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value) || value.includes("..") || value.includes("//") ||
      value.endsWith("/") || value.endsWith(".") || value.endsWith(".lock") || value.split("/").some((part) => part.startsWith("."))) gitHubInvalid();
  return value;
}

/** Requires a non-array object at the GitHub wire boundary. */
export function gitHubObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) gitHubInvalid();
  return value as Record<string, unknown>;
}

/** Rejects additional or missing own fields in the selected connection or account shape. */
export function gitHubExactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) gitHubInvalid();
}

/** Returns the stable invalid-request reason as HTTP 400. */
function gitHubInvalid(): never { throw new ProjectGitHubError("GITHUB_REQUEST_INVALID", 400); }

/** Bounds nesting, arrays, fields and strings, rejects nonfinite numbers and known GitHub-token patterns before forwarding tool arguments. */
function validateJson(value: unknown, depth: number): asserts value is JsonValue {
  if (depth > 8) gitHubInvalid();
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (value.length > 32_768 || /\0/u.test(value) || /(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{16,}/u.test(value)) gitHubInvalid();
    return;
  }
  if (typeof value === "number") { if (!Number.isFinite(value)) gitHubInvalid(); return; }
  if (Array.isArray(value)) { if (value.length > 100) gitHubInvalid(); for (const item of value) validateJson(item, depth + 1); return; }
  const object = gitHubObject(value);
  if (Object.keys(object).length > 32) gitHubInvalid();
  for (const [key, item] of Object.entries(object)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key)) gitHubInvalid();
    validateJson(item, depth + 1);
  }
}
