/** Content-free observations. Never persist synthetic prompts, answers, account data or raw errors. */
export const CHECKABLE_PROVIDERS = ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "ollama-local"] as const;
export type CheckableProvider = typeof CHECKABLE_PROVIDERS[number];
export const CAPABILITY_FAILURES = [
  "signInRequired", "sessionUnavailable", "modelConfiguration", "quotaExhausted", "permissionDenied",
  "timeout", "disconnected", "turnFailed", "fixtureChanged", "checkFailed", "providerUnavailable", "runtimeChanged",
] as const;
export type CapabilityVerdict = "verified" | "unproven" | "untested";
export interface CapabilityReport {
  turnsRequested: number;
  tools: CapabilityVerdict;
  editing: CapabilityVerdict;
  resume: CapabilityVerdict;
  vision: CapabilityVerdict | "notAdvertised";
  stoppedAt?: "provider" | "workspace" | "resume" | "vision";
  reason?: typeof CAPABILITY_FAILURES[number];
}

export interface CapabilityTarget {
  readonly runtimeKind: CheckableProvider;
  readonly runtimeVersion: string;
  readonly modelId: string;
}
export interface CapabilityMeasurement extends CapabilityTarget {
  readonly fingerprint: string;
  readonly checkedAt: string;
  readonly report: CapabilityReport;
}
export interface ProviderCapabilityPort {
  readonly releaseDigest: string;
  /** Hash the selected native installation without probing or exposing local paths. */
  nativeIdentity(kind: CheckableProvider): string | undefined;
  load(): Promise<readonly CapabilityMeasurement[]>;
  save(measurements: readonly CapabilityMeasurement[]): Promise<void>;
  /** Run only for an explicitly confirmed model in an isolated temporary directory. */
  measure(target: CapabilityTarget, nativeIdentity: string): Promise<CapabilityReport>;
}
