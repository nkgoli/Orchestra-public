/** FR-GIT-001/004/006: path-free local source observations, independent of GitHub. */
import { validateProjectWorkspaceInspection, type ProjectWorkspaceInspection } from "./project-workspace-inspection.js";
/** One service-observed local or remote-tracking ref and exact commit. */
export interface ProjectGitSourceRef {
  readonly sourceRef: string;
  readonly commitSha: string;
}
/** Evidence of source admission bound to the project repository generation and upstream version. */
export interface ProjectGitUpstreamReceipt extends ProjectGitSourceRef {
  readonly receiptId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly importedAt: string;
  readonly sourceVersion: number;
}
/** Bounded discovered refs and admission state; unavailable discovery is distinct from a non-Git source. */
export interface ProjectGitUpstreamProjection {
  readonly status: "connected" | "unavailable" | "missing" | "notApplicable";
  readonly refs: readonly ProjectGitSourceRef[];
  readonly refsOmitted?: number;
  readonly version: number;
  readonly latestReceipt?: ProjectGitUpstreamReceipt;
  readonly reasonCode?: string;
}
/** Service-owned workspace binding and observed project head, separate from admitted upstream source refs. */
export interface ProjectGitWorkspaceProjection {
  readonly setupInspection?: ProjectWorkspaceInspection;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly version: 1;
  readonly mode: "managed" | "selected";
  readonly sourceKind: "empty" | "files" | "git";
  readonly integrationRef: string;
  readonly initialCommit: string;
  readonly headCommit: string;
  readonly headUnavailableReason?: string;
  readonly upstream: ProjectGitUpstreamProjection;
}
/** Connects an admitted folder selection to the expected repository generation. */
export interface ProjectGitUpstreamConnect {
  readonly selectionId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
}
/** Loads or explicitly connects local source state through the authenticated service boundary. */
export interface ProjectGitUpstreamClientPort {
  load(projectId: string, signal?: AbortSignal): Promise<ProjectGitWorkspaceProjection | null>;
  connect(projectId: string, input: ProjectGitUpstreamConnect, signal?: AbortSignal): Promise<ProjectGitWorkspaceProjection>;
}

/** Requires a bounded portable project, selection or repository identifier. */
export function projectGitUpstreamId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) invalid();
  return value;
}

/** Validates the closed connection command and positive repository generation. */
export function projectGitUpstreamConnect(value: unknown): ProjectGitUpstreamConnect {
  const item = record(value);
  keys(item, ["selectionId", "repositoryId", "repositoryGeneration"]);
  return { selectionId: projectGitUpstreamId(item["selectionId"]), repositoryId: projectGitUpstreamId(item["repositoryId"]),
    repositoryGeneration: integer(item["repositoryGeneration"], 1) };
}

/** Unwraps the exact HTTP response shape before validating its project-bound workspace. */
export function validateProjectGitWorkspaceResponse(value: unknown, projectId: string): ProjectGitWorkspaceProjection | null {
  const item = record(value);
  keys(item, ["workspace"]);
  return validateProjectGitWorkspaceProjection(item["workspace"], projectId);
}
/** Injected ports are validated too, before any source metadata reaches Settings. */
export function validateProjectGitWorkspaceProjection(value: unknown, projectId: string): ProjectGitWorkspaceProjection | null {
  projectGitUpstreamId(projectId);
  if (value === null) return null;
  const item = record(value);
  keys(item, ["projectId", "repositoryId", "repositoryGeneration", "version", "mode", "sourceKind", "integrationRef", "initialCommit", "headCommit", "upstream"], ["setupInspection", "headUnavailableReason"]);
  const headUnavailableReason = item["headUnavailableReason"];
  if (headUnavailableReason !== undefined && (typeof headUnavailableReason !== "string" || !/^PROJECT_GIT_[A-Z_]{1,96}$/u.test(headUnavailableReason))) invalid();
  if (projectGitUpstreamId(item["projectId"]) !== projectId || item["version"] !== 1 ||
    typeof item["mode"] !== "string" || !["managed", "selected"].includes(item["mode"]) ||
    typeof item["sourceKind"] !== "string" || !["empty", "files", "git"].includes(item["sourceKind"])) invalid();
  const repositoryId = projectGitUpstreamId(item["repositoryId"]);
  const repositoryGeneration = integer(item["repositoryGeneration"], 1);
  const upstream = record(item["upstream"]);
  keys(upstream, ["status", "refs", "version"], ["latestReceipt", "reasonCode", "refsOmitted"]);
  if (typeof upstream["status"] !== "string" || !["connected", "unavailable", "missing", "notApplicable"].includes(upstream["status"]) ||
    !Array.isArray(upstream["refs"]) || upstream["refs"].length > 100 ||
    (upstream["status"] !== "connected" && upstream["refs"].length !== 0) ||
    (item["sourceKind"] === "git") === (upstream["status"] === "notApplicable")) invalid();
  const refs = upstream["refs"].map((value) => {
    const reference = record(value);
    keys(reference, ["sourceRef", "commitSha"]);
    return { sourceRef: sourceRef(reference["sourceRef"]), commitSha: commitSha(reference["commitSha"]) };
  });
  if (new Set(refs.map((reference) => reference.sourceRef)).size !== refs.length) invalid();
  const version = integer(upstream["version"], 0);
  const refsOmitted = upstream["refsOmitted"] === undefined ? undefined : integer(upstream["refsOmitted"], 0);
  if (refsOmitted !== undefined && upstream["status"] !== "connected") invalid();
  let latestReceipt: ProjectGitUpstreamReceipt | undefined;
  if (upstream["latestReceipt"] !== undefined) {
    const receipt = record(upstream["latestReceipt"]);
    keys(receipt, ["receiptId", "projectId", "repositoryId", "repositoryGeneration", "sourceRef", "commitSha", "importedAt", "sourceVersion"]);
    if (receipt["projectId"] !== projectId || receipt["repositoryId"] !== repositoryId || receipt["repositoryGeneration"] !== repositoryGeneration) invalid();
    latestReceipt = { receiptId: projectGitUpstreamId(receipt["receiptId"]), projectId, repositoryId, repositoryGeneration,
      sourceRef: sourceRef(receipt["sourceRef"]), commitSha: commitSha(receipt["commitSha"]),
      importedAt: timestamp(receipt["importedAt"]), sourceVersion: integer(receipt["sourceVersion"], 1) };
    if (latestReceipt.sourceVersion !== version) invalid();
  }
  const reasonCode = upstream["reasonCode"];
  if (reasonCode !== undefined && (typeof reasonCode !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(reasonCode))) invalid();
  const integrationRef = sourceRef(item["integrationRef"]);
  if (!integrationRef.startsWith("refs/heads/")) invalid();
  return { projectId, repositoryId, repositoryGeneration, version: 1,
    ...(item["setupInspection"] === undefined ? {} : { setupInspection: validateProjectWorkspaceInspection(item["setupInspection"]) }),
    mode: item["mode"] as ProjectGitWorkspaceProjection["mode"], sourceKind: item["sourceKind"] as ProjectGitWorkspaceProjection["sourceKind"],
    integrationRef, initialCommit: commitSha(item["initialCommit"]), headCommit: commitSha(item["headCommit"]),
    ...(headUnavailableReason === undefined ? {} : { headUnavailableReason }),
    upstream: { status: upstream["status"] as ProjectGitUpstreamProjection["status"], refs, version,
      ...(refsOmitted === undefined ? {} : { refsOmitted }),
      ...(latestReceipt === undefined ? {} : { latestReceipt }), ...(reasonCode === undefined ? {} : { reasonCode }) } };
}

/** Accepts the local/remote-tracking ref grammar used by this client contract. */
function sourceRef(value: unknown): string {
  if (typeof value !== "string" || value.length > 256 || !/^refs\/(?:heads|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value) ||
    value.includes("..") || value.split("/").some((part) => part === "" || part.endsWith(".lock"))) invalid();
  return value;
}

/** Requires a lowercase SHA-1 or SHA-256 Git commit identifier. */
function commitSha(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) invalid();
  return value;
}

/** Accepts valid UTC instants with up to millisecond precision and rejects dates that normalize to another instant. */
function timestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) || !Number.isFinite(Date.parse(value))) invalid();
  const normalized = value.includes(".") ? value.replace(/\.(\d{1,3})Z$/u, (_, fraction: string) => `.${fraction.padEnd(3, "0")}Z`) : value.replace(/Z$/u, ".000Z");
  if (new Date(value).toISOString() !== normalized) invalid();
  return value;
}

/** Checks safe integer revisions and omitted counts against their required minimum. */
function integer(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) invalid();
  return value;
}

/** Rejects non-object upstream wire data before reading fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Requires defined mandatory fields and rejects undeclared keys. */
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key)) || required.some((key) => value[key] === undefined)) invalid();
}

/** Reports a stable client contract failure instead of displaying inconsistent repository metadata. */
function invalid(): never { throw new Error("PROJECT_GIT_UPSTREAM_CONTRACT_INVALID"); }
