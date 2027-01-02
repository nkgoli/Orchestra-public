/** PM-125/126/134, FR-GIT-001–004: exact Task-scoped Git intent, never a workflow selector. */
import { parseProjectGitUpstreamSource, type ProjectGitUpstreamSource } from "./project-git-upstream.js";

/** Exact repository generation and base for local work, with optional submitted sources and target observations. */
export interface TaskGitContract {
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly baseCommit: string;
  /**
   * `work` is the current contract. `integration` remains readable for historical
   * Tasks. Current work admits its source before settlement integrates it. Explicit
   * native delivery remains observable without publishing the same result again.
   */
  readonly operation: "work" | "integration";
  /** Non-publishing work-result custody only. Omission preserves ancestry. */
  readonly historyPolicy?: "preserve" | "rewrite";
  /** Exact submitted result used as this work's base, including after its Task reopens. */
  readonly baseCandidate?: { readonly candidateId: string; readonly workItemVersion: number };
  readonly sourceCandidates?: readonly {
    readonly candidateId: string;
    readonly commitSha: string;
    /** Records the source Task version when it is explicitly continued. */
    readonly workItemVersion?: number;
  }[];
  /** An explicitly admitted local-source revision, never a Task submission. */
  readonly upstreamSource?: ProjectGitUpstreamSource;
  /** Optional target observation for current native work; exact publication target for legacy integration. */
  readonly targetRef?: string;
  /** Compare-and-swap value for targetRef; it must equal baseCommit. */
  readonly expectedTargetCommit?: string;
  /** ADR-284: repository-relative files or folders this Task owns while parallel writers run. */
  readonly ownedPaths?: readonly string[];
  /** Shared feature or request identity. Physical membership still requires Git custody. */
  readonly sharedCheckout?: string;
}

/** True for a service-issued feature group. Older request groups remain request scoped. */
export function isFeatureCheckout(value: string | undefined): value is string {
  return value !== undefined && /^feature-[a-f0-9]{32}$/u.test(value);
}

export const MAX_OWNED_PATHS = 64;
export const MAX_TASK_GIT_SOURCE_CANDIDATES = 16;

/** ADR-284: a normalized repository-relative POSIX path; no roots, drives, dot segments or empty segments. */
export function isOwnedPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\\") &&
    !value.includes(":") && !value.includes("\0") && !value.startsWith("/") &&
    value.replace(/\/$/u, "").split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** Match a submitted Git path to a grant, retaining exact spelling and segment boundaries. */
export function ownsRepositoryPath(ownedPaths: readonly string[], path: string): boolean {
  return isOwnedPath(path) && ownedPaths.some(base => {
    const root = base.replace(/\/$/u, "");
    return path === root || path.startsWith(root + "/");
  });
}

/** Conservatively detect intersecting writer claims even on case-insensitive volumes.
 * Comparing aliases for exclusion must never broaden submission authority. */
export function ownedPathsOverlap(left: string, right: string): boolean {
  const key = (path: string) => path.normalize().toUpperCase().split("/").map(part => part.replace(/[ .]+$/u, "")).join("/").replace(/\/$/u, "");
  const a = key(left), b = key(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Stable rejection type for malformed Git intent before native operations begin. */
export class TaskGitContractError extends Error {
  readonly reasonCode = "TASK_GIT_CONTRACT_INVALID";

  /** Preserves the same public reason in both the error message and reasonCode. */
  constructor() {
    super("TASK_GIT_CONTRACT_INVALID");
    this.name = "TaskGitContractError";
  }
}

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u;
const FIELDS = ["repositoryId", "repositoryGeneration", "baseCommit", "operation",
  "sourceCandidates", "upstreamSource", "targetRef", "expectedTargetCommit", "historyPolicy", "baseCandidate", "ownedPaths", "sharedCheckout"];

/** Reject unknown fields and unsafe refs before any filesystem or Git operation. */
export function parseTaskGitContract(value: unknown): TaskGitContract {
  const contract = object(value);
  if (Object.keys(contract).some((key) => !FIELDS.includes(key)) ||
    !matches(contract.repositoryId, ID) ||
    !Number.isSafeInteger(contract.repositoryGeneration) || Number(contract.repositoryGeneration) < 1 ||
    !matches(contract.baseCommit, COMMIT) ||
    (contract.operation !== "work" && contract.operation !== "integration")) invalid();
  if (contract.ownedPaths !== undefined && (!Array.isArray(contract.ownedPaths) || contract.ownedPaths.length === 0 ||
    contract.ownedPaths.length > MAX_OWNED_PATHS || !contract.ownedPaths.every(isOwnedPath) ||
    new Set(contract.ownedPaths).size !== contract.ownedPaths.length)) invalid();
  if (contract.sharedCheckout !== undefined && (contract.operation !== "work" || !matches(contract.sharedCheckout, ID))) invalid();
  const common = {
    repositoryId: contract.repositoryId as string,
    repositoryGeneration: contract.repositoryGeneration as number,
    baseCommit: contract.baseCommit as string,
    ...(contract.ownedPaths === undefined ? {} : { ownedPaths: [...contract.ownedPaths as string[]] }),
    ...(contract.sharedCheckout === undefined ? {} : { sharedCheckout: contract.sharedCheckout as string }),
  };
  /** Target fields select the stricter observed-target contract shape; their presence does not itself execute publication. */
  const publishes = ["upstreamSource", "targetRef", "expectedTargetCommit"]
    .some((key) => Object.hasOwn(contract, key));
  if (contract.operation === "work" && !publishes) {
    if (Object.hasOwn(contract, "historyPolicy") && contract.historyPolicy !== "preserve" && contract.historyPolicy !== "rewrite") invalid();
    const baseCandidate = contract.baseCandidate === undefined ? undefined : object(contract.baseCandidate);
    if (baseCandidate !== undefined && (Object.keys(baseCandidate).length !== 2 || !matches(baseCandidate.candidateId, ID) || !version(baseCandidate.workItemVersion))) invalid();
    // ADR-285: a merging Task combines several submitted results on its own branch without publishing.
    const merged = Object.hasOwn(contract, "sourceCandidates") ? parseSourceCandidates(contract.sourceCandidates) : undefined;
    if (merged !== undefined && (merged.length === 0 || baseCandidate !== undefined || Object.hasOwn(contract, "historyPolicy"))) invalid();
    return { ...common, operation: "work", ...(contract.historyPolicy === undefined ? {} : { historyPolicy: contract.historyPolicy as "preserve" | "rewrite" }),
      ...(baseCandidate === undefined ? {} : { baseCandidate: { candidateId: baseCandidate.candidateId as string, workItemVersion: baseCandidate.workItemVersion as number } }),
      ...(merged === undefined ? {} : { sourceCandidates: merged }) };
  }
  if (Object.hasOwn(contract, "historyPolicy") || Object.hasOwn(contract, "baseCandidate")) invalid();
  const upstreamSource = Object.hasOwn(contract, "upstreamSource") ? parseUpstreamSource(contract.upstreamSource) : undefined;
  if ((contract.sourceCandidates !== undefined && !Array.isArray(contract.sourceCandidates)) ||
    (contract.sourceCandidates === undefined && Object.hasOwn(contract, "sourceCandidates")) ||
    (contract.operation === "integration" && contract.sourceCandidates === undefined && upstreamSource === undefined) ||
    (Array.isArray(contract.sourceCandidates) && (contract.sourceCandidates.length > MAX_TASK_GIT_SOURCE_CANDIDATES ||
      (contract.sourceCandidates.length === 0 && upstreamSource === undefined))) ||
    !safeHeadRef(contract.targetRef) ||
    contract.expectedTargetCommit !== contract.baseCommit) invalid();

  const sourceCandidates = contract.sourceCandidates === undefined ? undefined : parseSourceCandidates(contract.sourceCandidates);
  return { ...common, operation: contract.operation as TaskGitContract["operation"], ...(sourceCandidates === undefined ? {} : { sourceCandidates }),
    ...(upstreamSource === undefined ? {} : { upstreamSource }),
    targetRef: contract.targetRef as string, expectedTargetCommit: contract.expectedTargetCommit as string };
}

/** Parse at most 16 distinct submitted source results. */
function parseSourceCandidates(value: unknown): NonNullable<TaskGitContract["sourceCandidates"]> {
  if (!Array.isArray(value) || value.length > MAX_TASK_GIT_SOURCE_CANDIDATES) invalid();
  const sources = value.map((entry) => {
    const candidate = object(entry);
    if (Object.keys(candidate).some((key) => !["candidateId", "commitSha", "workItemVersion"].includes(key)) || !matches(candidate.candidateId, ID) ||
      !matches(candidate.commitSha, COMMIT) || candidate.workItemVersion !== undefined && !version(candidate.workItemVersion)) invalid();
    return { candidateId: candidate.candidateId as string, commitSha: candidate.commitSha as string,
      ...(candidate.workItemVersion === undefined ? {} : { workItemVersion: candidate.workItemVersion as number }) };
  });
  if (new Set(sources.map(({ candidateId }) => candidateId)).size !== sources.length ||
    new Set(sources.map(({ commitSha }) => commitSha)).size !== sources.length) invalid();
  return sources;
}

/**
 * Whether the contract supplies a target observation. Only legacy integration
 * contracts ask the service to publish at completion.
 */
export function taskGitHasTarget(contract: TaskGitContract): boolean {
  return contract.targetRef !== undefined && contract.expectedTargetCommit !== undefined;
}

/** Normalizes upstream-source validation failures into the enclosing Task Git contract error. */
function parseUpstreamSource(value: unknown): NonNullable<TaskGitContract["upstreamSource"]> {
  try { return parseProjectGitUpstreamSource(value); } catch { invalid(); }
}

/** Validates syntax and, when placement is supplied, restricts history rewriting to local writable work. */
export function validateTaskGitContract(value: TaskGitContract, placement?: {
  readonly action?: string;
  readonly artifactPolicy?: string;
  readonly remoteExecution?: unknown;
}): void {
  parseTaskGitContract(value);
  if (value.historyPolicy === "rewrite" && placement !== undefined &&
      (placement.remoteExecution !== undefined || placement.action !== undefined && placement.action !== "work" ||
        !["workspaceChanges", "projectOutput"].includes(placement.artifactPolicy ?? ""))) invalid();
}

/** FR-GIT-001/004: an agent-selected local branch label, never a filesystem or remote grant. */
export function isLocalGitBranchName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value !== "HEAD" && value !== "@" && !value.startsWith("-") &&
    !/[\s\x00-\x1f\x7f~^:?*\[\\]/u.test(value) && !value.includes("..") && !value.includes("@{") &&
    value.split("/").every((part) => part.length > 0 && !part.startsWith(".") &&
      !part.endsWith(".") && !part.endsWith(".lock"));
}

/** Requires a fully qualified local branch target and rejects unsafe ref syntax. */
function safeHeadRef(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 256 || !value.startsWith("refs/heads/")) return false;
  const name = value.slice("refs/heads/".length);
  return name.length > 0 && !/[\s\x00-\x1f\x7f~^:?*\[\\]/u.test(name) &&
    !name.includes("..") && !name.includes("@{") && name.split("/").every((part) =>
      part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

/** Requires a non-array object before the contract parser examines fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Applies the identifier or commit grammar only to string values. */
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

/** Accepts positive safe integer versions for optimistic concurrency. */
function version(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
/** Routes all contract shape failures through the stable Task Git error type. */
function invalid(): never { throw new TaskGitContractError(); }
