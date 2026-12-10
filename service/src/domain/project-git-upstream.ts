/** FR-GIT-001/004/006, PM-125: closed local-source wire coordinates, never host paths or Git publication authority. */
export interface ProjectGitUpstreamSource {
  readonly receiptId: string;
  readonly commitSha: string;
}

/** Requests one local source capture against an exact repository generation, ref observation and admission version. */
export interface ProjectGitUpstreamRefreshCommand {
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly sourceRef: string;
  readonly expectedSourceCommit: string;
  readonly expectedSourceVersion: number;
  readonly refreshKey: string;
}

/** Durable evidence of the source revision admitted for a project; a receipt does not publish changes. */
export interface ProjectGitUpstreamReceipt {
  readonly receiptId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly sourceRef: string;
  readonly commitSha: string;
  readonly importedAt: string;
  /** Exact admission event aggregate sequence, enforced by the event-owning application. */
  readonly sourceVersion: number;
}

/** Bounded source-ref discovery and latest admission receipt, with explicit unavailable and omitted states. */
export interface ProjectGitUpstreamSummary {
  readonly status: "connected" | "unavailable" | "missing" | "notApplicable";
  readonly refs: readonly { readonly sourceRef: string; readonly commitSha: string }[];
  readonly refsOmitted?: number;
  readonly version: number;
  readonly latestReceipt?: ProjectGitUpstreamReceipt;
  readonly reasonCode?: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export const PROJECT_GIT_UPSTREAM_REF_LIMIT = 100;

/** Allows normalized local or remote-tracking refs; tags and arbitrary revision expressions are excluded. */
export function isProjectGitUpstreamRef(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 &&
    /^refs\/(?:heads|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value) &&
    !value.includes("..") && value.split("/").every((part) =>
      part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

/** Requires only the receipt ID and exact commit hash used to bind a captured source to Task work. */
export function parseProjectGitUpstreamSource(value: unknown): ProjectGitUpstreamSource {
  const code = "PROJECT_GIT_UPSTREAM_SOURCE_INVALID";
  const source = object(value, code);
  keys(source, ["receiptId", "commitSha"], [], code);
  if (!matches(source.receiptId, ID) || !matches(source.commitSha, COMMIT)) invalid(code);
  return { receiptId: source.receiptId as string, commitSha: source.commitSha as string };
}

/** Validates the closed capture command and its optimistic-concurrency coordinates before source access. */
export function parseProjectGitUpstreamRefreshCommand(value: unknown): ProjectGitUpstreamRefreshCommand {
  const code = "PROJECT_GIT_UPSTREAM_COMMAND_INVALID";
  const command = object(value, code);
  keys(command, ["repositoryId", "repositoryGeneration", "sourceRef", "expectedSourceCommit", "expectedSourceVersion", "refreshKey"], [], code);
  if (!matches(command.repositoryId, REPOSITORY_ID) || !version(command.repositoryGeneration, 1) ||
    !isProjectGitUpstreamRef(command.sourceRef) || !matches(command.expectedSourceCommit, COMMIT) ||
    !version(command.expectedSourceVersion, 0) || !matches(command.refreshKey, ID)) invalid(code);
  return { repositoryId: command.repositoryId as string, repositoryGeneration: command.repositoryGeneration as number,
    sourceRef: command.sourceRef as string, expectedSourceCommit: command.expectedSourceCommit as string,
    expectedSourceVersion: command.expectedSourceVersion as number, refreshKey: command.refreshKey as string };
}

/** PM-125/REQ-112: an exact Task grant permits capture only, never a broader Git operation. */
export function parseTaskGitUpstreamRefresh(
  value: unknown,
  action: unknown,
  git?: Pick<ProjectGitUpstreamRefreshCommand, "repositoryId" | "repositoryGeneration">,
  remoteExecution?: unknown,
): ProjectGitUpstreamRefreshCommand | undefined {
  if (value === undefined) return undefined;
  const command = parseProjectGitUpstreamRefreshCommand(value);
  if (remoteExecution !== undefined) invalid("TASK_GIT_UPSTREAM_REMOTE_UNAVAILABLE");
  if (action !== "work" || (git !== undefined &&
      (command.repositoryId !== git.repositoryId || command.repositoryGeneration !== git.repositoryGeneration))) {
    invalid("TASK_GIT_UPSTREAM_GRANT_INVALID");
  }
  return command;
}

/** Checks durable capture coordinates and requires a canonical millisecond UTC admission timestamp. */
export function parseProjectGitUpstreamReceipt(value: unknown): ProjectGitUpstreamReceipt {
  const code = "PROJECT_GIT_UPSTREAM_RECEIPT_INVALID";
  const receipt = object(value, code);
  keys(receipt, ["receiptId", "projectId", "repositoryId", "repositoryGeneration", "sourceRef", "commitSha", "importedAt", "sourceVersion"], [], code);
  if (!matches(receipt.receiptId, ID) || !matches(receipt.projectId, ID) || !matches(receipt.repositoryId, REPOSITORY_ID) ||
    !version(receipt.repositoryGeneration, 1) || !isProjectGitUpstreamRef(receipt.sourceRef) ||
    !matches(receipt.commitSha, COMMIT) || !version(receipt.sourceVersion, 1) ||
    typeof receipt.importedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(receipt.importedAt) ||
    !Number.isFinite(Date.parse(receipt.importedAt)) || new Date(receipt.importedAt).toISOString() !== receipt.importedAt) invalid(code);
  return { receiptId: receipt.receiptId as string, projectId: receipt.projectId as string,
    repositoryId: receipt.repositoryId as string, repositoryGeneration: receipt.repositoryGeneration as number,
    sourceRef: receipt.sourceRef as string, commitSha: receipt.commitSha as string,
    importedAt: receipt.importedAt as string, sourceVersion: receipt.sourceVersion as number };
}

/** Checks bounded unique refs, status consistency and latest-receipt version agreement before exposing source state. */
export function parseProjectGitUpstreamSummary(value: unknown): ProjectGitUpstreamSummary {
  const code = "PROJECT_GIT_UPSTREAM_SUMMARY_INVALID";
  const summary = object(value, code);
  keys(summary, ["status", "refs", "version"], ["latestReceipt", "reasonCode", "refsOmitted"], code);
  if (!["connected", "unavailable", "missing", "notApplicable"].includes(String(summary.status)) ||
    typeof summary.status !== "string" || !version(summary.version, 0) ||
    !Array.isArray(summary.refs) || summary.refs.length > PROJECT_GIT_UPSTREAM_REF_LIMIT ||
    (Object.hasOwn(summary, "reasonCode") && !matches(summary.reasonCode, /^[A-Z][A-Z0-9_]{0,127}$/u))) invalid(code);
  if (Object.hasOwn(summary, "refsOmitted") && (summary.status !== "connected" || !version(summary.refsOmitted, 0))) invalid(code);
  const refs = summary.refs.map((value) => {
    const ref = object(value, code);
    keys(ref, ["sourceRef", "commitSha"], [], code);
    if (!isProjectGitUpstreamRef(ref.sourceRef) || !matches(ref.commitSha, COMMIT)) invalid(code);
    return { sourceRef: ref.sourceRef as string, commitSha: ref.commitSha as string };
  });
  if (new Set(refs.map(({ sourceRef }) => sourceRef)).size !== refs.length) invalid(code);
  if (summary.status !== "connected" && refs.length !== 0) invalid(code);
  let latestReceipt: ProjectGitUpstreamReceipt | undefined;
  if (Object.hasOwn(summary, "latestReceipt")) {
    try { latestReceipt = parseProjectGitUpstreamReceipt(summary.latestReceipt); } catch { invalid(code); }
    if (latestReceipt.sourceVersion !== summary.version) invalid(code);
  }
  return { status: summary.status as ProjectGitUpstreamSummary["status"], refs, version: summary.version as number,
    ...(summary.refsOmitted === undefined ? {} : { refsOmitted: summary.refsOmitted as number }),
    ...(latestReceipt === undefined ? {} : { latestReceipt }),
    ...(summary.reasonCode === undefined ? {} : { reasonCode: summary.reasonCode as string }) };
}

/** Rejects non-object inputs using the error code for the current wire shape. */
function object(value: unknown, code: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(code);
  return value as Record<string, unknown>;
}

/** Requires every mandatory own field and rejects fields outside the declared optional set. */
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], code: string): void {
  if (required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))) invalid(code);
}

/** Applies identifier, commit or reason-code grammar only to strings. */
function matches(value: unknown, pattern: RegExp): value is string { return typeof value === "string" && pattern.test(value); }

/** Validates safe integer generations or sequence numbers at the caller's minimum. */
function version(value: unknown, minimum: number): value is number { return Number.isSafeInteger(value) && Number(value) >= minimum; }

/** Preserves the boundary-specific public rejection code. */
function invalid(code: string): never { throw new Error(code); }
