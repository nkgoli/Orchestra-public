/** ADR-052: pure rules for external runtime identity, environment, attribution and admission.
 * Process adapters enforce these decisions at invocation and reconcile effects at the runtime perimeter.
 */
import { canonicalize } from "./action-hash.js";

const RUNTIME_TARGET_PREFIX = "orchestra.external-runtime-target.v1\n";

/** Signals invalid runtime identity or environment input before process execution. */
export class ExternalRuntimeInvariantError extends Error {

  /** Preserves a distinct error name for callers handling invalid external-runtime contracts. */
  constructor(message: string) {
    super(message);
    this.name = "ExternalRuntimeInvariantError";
  }
}

// ---------------------------------------------------------------------------
// §1 — its own executor class, inheriting nothing from the model beneath it
// ---------------------------------------------------------------------------

/** Exact runtime configuration used for conformance identity; underlying model approval does not approve this executor. */
export interface ExternalRuntimeTarget {
  readonly runtimeKind: string;
  readonly packageOrBinaryVersion: string;
  readonly configurationDigest: string;
  /** The model the runtime is configured against — an input to identity, not a source of it. */
  readonly configuredModel: string;
  readonly declaredProtocolVersion: string;
}

/** Binds conformance identity to the runtime version, configuration, model and protocol using a domain-separated canonical preimage. */
export function externalRuntimeTargetPreimage(target: ExternalRuntimeTarget): string {
  for (const [field, value] of Object.entries(target)) {
    if (typeof value !== "string" || value.length === 0) {
      throw new ExternalRuntimeInvariantError(`runtime target field ${field} is required`);
    }
  }
  return `${RUNTIME_TARGET_PREFIX}${canonicalize({
    runtimeKind: target.runtimeKind,
    packageOrBinaryVersion: target.packageOrBinaryVersion,
    configurationDigest: target.configurationDigest,
    configuredModel: target.configuredModel,
    declaredProtocolVersion: target.declaredProtocolVersion,
  })}`;
}

// ---------------------------------------------------------------------------
// §2 — the sanitized, allowlisted child environment
// ---------------------------------------------------------------------------

/** Names permitted in a child environment. Provider API-key variables are intentionally absent; adapters must not inherit the entire parent environment. */
export const CHILD_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TZ",
  // Platform-injected, non-secret coordinates for the run.
  "ORCHESTRA_WORKTREE_ROOT",
  "ORCHESTRA_ATTEMPT_ID",
  "ORCHESTRA_TASK_ID",
  "ORCHESTRA_RUN_DEADLINE",
];

/** Copies only allowlisted parent variables, then applies allowlisted overrides. This helper does not read or manage the runtime's own credentials. */
export function buildChildEnvironment(
  parentEnv: Readonly<Record<string, string | undefined>>,
  injected: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const child: Record<string, string> = {};
  const caseInsensitiveParent = new Map<string, string>();
  for (const [name, value] of Object.entries(parentEnv)) {
    if (typeof value === "string") {
      caseInsensitiveParent.set(name.toUpperCase(), value);
    }
  }
  for (const name of CHILD_ENV_ALLOWLIST) {
    // Windows environment names are case-insensitive, but Node exposes the spelling
    // supplied by the parent process (commonly `Path`, not `PATH`). Canonicalize the
    // output name so the allowlist cannot accidentally remove the executable search
    // path or user profile required by a self-authenticating runtime.
    const value =
      parentEnv[name] ?? caseInsensitiveParent.get(name.toUpperCase());
    if (typeof value === "string") child[name] = value;
  }
  for (const [name, value] of Object.entries(injected)) {
    if (!CHILD_ENV_ALLOWLIST.includes(name)) {
      throw new ExternalRuntimeInvariantError(
        `injected variable ${name} is not on the child allowlist; widening the allowlist is a reviewable change, not a call-site decision`,
      );
    }
    child[name] = value;
  }
  return child;
}

/** Declares the external-runtime credential contract; authentication is owned by the runtime. */
export function orchestraHoldsRuntimeCredential(): false {
  return false;
}

// ---------------------------------------------------------------------------
// §3 — attribution: the runtime is the agent; the human is the credential-holder
// ---------------------------------------------------------------------------

export interface RuntimeAttribution {
  /** The author of the work. Never the human. */
  readonly performedByAttemptId: string;
  readonly runtimeTargetKey: string;
  /** Recorded separately: the credential-holder and approving authority. */
  readonly credentialHolderPrincipal: string;
  readonly approvedByPrincipal: string;
}

/** Records the executing attempt separately from the credential holder and approving principal. */
export function attributeRuntimeWork(input: {
  readonly attemptId: string;
  readonly target: ExternalRuntimeTarget;
  readonly credentialHolderPrincipal: string;
  readonly approvedByPrincipal: string;
}): RuntimeAttribution {
  return {
    performedByAttemptId: input.attemptId,
    runtimeTargetKey: externalRuntimeTargetPreimage(input.target),
    credentialHolderPrincipal: input.credentialHolderPrincipal,
    approvedByPrincipal: input.approvedByPrincipal,
  };
}

/** Attributes contributions to the executing attempt so credential ownership does not make the human the artifact author. */
export function contributorLineageFor(attribution: RuntimeAttribution): readonly string[] {
  return [attribution.performedByAttemptId];
}

/** Reports a shared credential holder as a lineage fact without collapsing the two runtime attempts. */
export function shareCredentialHolder(a: RuntimeAttribution, b: RuntimeAttribution): boolean {
  return a.credentialHolderPrincipal === b.credentialHolderPrincipal;
}

// ---------------------------------------------------------------------------
// §4 — runtime capabilities sit beneath platform authority
// ---------------------------------------------------------------------------

/** Capabilities remain scoped to the external runtime; their names do not grant corresponding Orchestra authority (FR-QWEN-010). */
export const RUNTIME_SCOPED_CAPABILITIES = [
  "session",
  "memory",
  "subagents",
  "skills",
  "mcpServers",
  "hooks",
  "worktreeHandling",
  "providerConfiguration",
] as const;

export type RuntimeScopedCapability = (typeof RUNTIME_SCOPED_CAPABILITIES)[number];

export type PromotionRefusal = { readonly promoted: false; readonly capability: RuntimeScopedCapability };

/** There is no promotion path. This function exists so the rule has a citable name. */
export function promoteToPlatform(capability: RuntimeScopedCapability): PromotionRefusal {
  return { promoted: false, capability };
}

// ---------------------------------------------------------------------------
// §6 — headless, bounded, cancellable
// ---------------------------------------------------------------------------

export interface InvocationBounds {
  readonly wallClockMs: number;
  /** `null` where the runtime supports no turn or step bound. */
  readonly maxTurns: number | null;
  readonly cancellable: boolean;
  readonly interactive: boolean;
}

export type InvocationAdmission =
  | { readonly admitted: true }
  | {
      readonly admitted: false;
      readonly refusal: "interactiveRefused" | "unbounded" | "notCancellable";
    };

/** Refuses interactive, nonpositive or nonfinite time bounds, and uncancellable execution. Optional turn limits are not checked here. */
export function admitInvocation(bounds: InvocationBounds): InvocationAdmission {
  if (bounds.interactive) return { admitted: false, refusal: "interactiveRefused" };
  if (!Number.isFinite(bounds.wallClockMs) || bounds.wallClockMs <= 0) {
    return { admitted: false, refusal: "unbounded" };
  }
  if (!bounds.cancellable) return { admitted: false, refusal: "notCancellable" };
  return { admitted: true };
}

export type PermissionPromptDisposition =
  | { readonly disposition: "denied" }
  | { readonly disposition: "routedToApprovalAggregate"; readonly approvalRequestId: string };

/** Routes a prompt only when approval routing and a request ID are supplied; otherwise denies it. */
export function disposePermissionPrompt(input: {
  readonly routeToApprovals: boolean;
  readonly approvalRequestId: string | null;
}): PermissionPromptDisposition {
  if (!input.routeToApprovals || input.approvalRequestId === null) {
    return { disposition: "denied" };
  }
  return {
    disposition: "routedToApprovalAggregate",
    approvalRequestId: input.approvalRequestId,
  };
}

// ---------------------------------------------------------------------------
// §5 / §7 — perimeter custody and checkpoint grade
// ---------------------------------------------------------------------------

export interface PerimeterBoundary {
  readonly worktreeLeaseId: string;
  readonly isolationProfileId: string | null;
  readonly networkPostureId: string;
  readonly filesystemRoot: string;
}

export type PerimeterAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly refusal: "noAttestedIsolationProfile" | "noWorktreeLease" };

/** Requires a recorded isolation profile and a nonempty worktree lease; adapters resolve and enforce those references. */
export function admitPerimeter(boundary: PerimeterBoundary): PerimeterAdmission {
  if (boundary.isolationProfileId === null) {
    return { admitted: false, refusal: "noAttestedIsolationProfile" };
  }
  if (boundary.worktreeLeaseId.length === 0) {
    return { admitted: false, refusal: "noWorktreeLease" };
  }
  return { admitted: true };
}

/** Marks active provider sessions nonportable; a workspace checkpoint can travel independently of the session. */
export function checkpointDurabilityFor(sessionActive: boolean): string {
  return sessionActive ? "provider_session_nonportable" : "portable_workspace";
}

// ---------------------------------------------------------------------------
// §8 — usage may be genuinely unknown, and unknown is declared
// ---------------------------------------------------------------------------

export type RuntimeUsage =
  | { readonly kind: "reported"; readonly inputTokens: number; readonly outputTokens: number }
  | { readonly kind: "unknown"; readonly reason: "subscriptionAuthenticated" | "notReported" };

/** Preserves numeric token counts when both are reported; otherwise records why usage is unknown instead of estimating it. */
export function normalizeRuntimeUsage(reported: {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly subscriptionAuthenticated: boolean;
}): RuntimeUsage {
  if (typeof reported.inputTokens === "number" && typeof reported.outputTokens === "number") {
    return {
      kind: "reported",
      inputTokens: reported.inputTokens,
      outputTokens: reported.outputTokens,
    };
  }
  return {
    kind: "unknown",
    reason: reported.subscriptionAuthenticated ? "subscriptionAuthenticated" : "notReported",
  };
}

export interface EnforceableBudget {
  readonly wallClockMs: number;
  readonly maxTurns: number | null;
  readonly maxConcurrency: number;
}

/** Requires positive time and concurrency limits independently of token reporting; this predicate does not validate optional turn limits. */
export function budgetIsEnforceable(budget: EnforceableBudget): boolean {
  return budget.wallClockMs > 0 && budget.maxConcurrency > 0;
}

// ---------------------------------------------------------------------------
// §9 — trust comes from probes, not from familiarity
// ---------------------------------------------------------------------------

export const EXTERNAL_RUNTIME_PROBE_AREAS = [
  "protocolNegotiation",
  "versionAndCapabilityNegotiation",
  "permissionSemantics",
  "childAndSubagentVisibility",
  "workspaceOwnership",
  "checkpointGrade",
  "staleSessionFencing",
] as const;

export type ExternalRuntimeProbeArea = (typeof EXTERNAL_RUNTIME_PROBE_AREAS)[number];

export type RuntimeTrustOutcome =
  | { readonly trusted: true }
  | { readonly trusted: false; readonly missing: readonly ExternalRuntimeProbeArea[] };

/** Reports missing required probe areas in their declared order; installation provenance does not affect this decision. */
export function evaluateRuntimeTrust(input: {
  readonly coveredAreas: ReadonlySet<ExternalRuntimeProbeArea>;
}): RuntimeTrustOutcome {
  const missing = EXTERNAL_RUNTIME_PROBE_AREAS.filter((area) => !input.coveredAreas.has(area));
  return missing.length === 0 ? { trusted: true } : { trusted: false, missing };
}
