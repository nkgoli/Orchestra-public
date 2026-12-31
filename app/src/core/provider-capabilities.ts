/** Parse only the bounded, content-free Settings measurements. They never confer execution privileges. */
const failures = {
  signInRequired: "Sign in and refresh the provider.",
  sessionUnavailable: "The session could not be restored.",
  modelConfiguration: "The model is unavailable with these settings.",
  quotaExhausted: "The provider reported a usage limit.",
  permissionDenied: "The file operation was denied.",
  timeout: "The check timed out.",
  disconnected: "The connection closed.",
  turnFailed: "The provider could not finish the turn.",
  fixtureChanged: "The temporary workspace changed unexpectedly.",
  checkFailed: "The check could not finish.",
  providerUnavailable: "The provider or local model is unavailable.",
  runtimeChanged: "The runtime changed. Refresh the provider.",
} as const;
export type CapabilityState = "verified" | "unproven" | "untested" | "notAdvertised";
export interface CapabilityReport {
  tools: CapabilityState;
  editing: CapabilityState;
  resume: CapabilityState;
  vision: CapabilityState;
  turnsRequested: number;
  reason?: keyof typeof failures;
  stoppedAt?: "provider" | "workspace" | "resume" | "vision";
}
export interface CapabilitySnapshot {
  runtimeKind: string;
  runtimeVersion: string;
  version: number;
  confirmationId?: string;
  storageFailure?: boolean;
  busy?: { runtimeKind: string; modelId: string };
  models: {
    modelId: string;
    testable: boolean;
    measurement?: { checkedAt: string; runtimeVersion: string; stale: boolean; report: CapabilityReport };
  }[];
}
/** Map a validated failure code to guidance without echoing provider errors. */
export const capabilityFailure = (reason: keyof typeof failures) => failures[reason];

/** Reject cross-provider or malformed results before rendering a confirmation or crediting a capability. */
export function parseCapabilities(value: unknown, runtimeKind: string): CapabilitySnapshot {
  const snapshot = value as CapabilitySnapshot;
  const short = (field: unknown) => typeof field === "string" && field.length <= 128;
  const valid = (state: CapabilityState) => ["verified", "unproven", "untested"].includes(state);
  if (snapshot?.runtimeKind === runtimeKind && Number.isSafeInteger(snapshot.version) && short(snapshot.runtimeVersion) &&
      (snapshot.confirmationId === undefined || short(snapshot.confirmationId)) &&
      (snapshot.storageFailure === undefined || typeof snapshot.storageFailure === "boolean") &&
      (snapshot.busy === undefined || (short(snapshot.busy?.runtimeKind) && short(snapshot.busy?.modelId))) &&
      Array.isArray(snapshot.models) && snapshot.models.every(item => {
        if (!short(item?.modelId) || !item.modelId || typeof item.testable !== "boolean") return false;
        const m = item.measurement;
        if (m === undefined) return true;
        const r = m?.report;
        return !!r && short(m.runtimeVersion) && typeof m.stale === "boolean" && short(m.checkedAt) &&
          Number.isFinite(Date.parse(m.checkedAt)) && valid(r.tools) && valid(r.editing) && valid(r.resume) &&
          (valid(r.vision) || r.vision === "notAdvertised") && Number.isInteger(r.turnsRequested) &&
          r.turnsRequested >= 0 && r.turnsRequested <= 3 &&
          (r.reason === undefined || (typeof r.reason === "string" && Object.hasOwn(failures, r.reason))) &&
          (r.stoppedAt === undefined || ["provider", "workspace", "resume", "vision"].includes(r.stoppedAt));
      })) return snapshot;
  throw new Error("INVALID_PROVIDER_MEASUREMENT");
}
