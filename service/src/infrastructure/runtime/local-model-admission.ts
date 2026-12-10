/** Bind local-model evaluation evidence to exact model artifacts, hardware, harness and policy versions, and validate stored admissions. */
import { createHash } from "node:crypto";

import {
  AGENT_CAPABILITY_ADMISSION_VERSION,
  AgentBackendInvariantError,
  validateAgentCapabilityAdmissionEvidence,
  type AgentCapabilityAdmissionEvidence,
} from "../../domain/index.js";

export interface LocalModelWorkerHardwareBinding {
  readonly profileId: string;
  readonly evidenceDigest: string;
}

export interface LocalModelAgentAdmission {
  readonly provider: string;
  readonly modelId: string;
  readonly harnessId: string;
  readonly harnessVersion: string;
  readonly policyVersion: string;
  readonly evidence: AgentCapabilityAdmissionEvidence;
}

export interface LocalModelAgentAdmissionInput {
  readonly provider: string;
  readonly modelId: string;
  readonly harnessId: string;
  readonly harnessVersion: string;
  readonly policyVersion: string;
  readonly evidenceId: string;
  readonly evaluatedAt: string;
  readonly expiresAt: string;
  readonly model: AgentCapabilityAdmissionEvidence["model"];
  readonly quality: AgentCapabilityAdmissionEvidence["quality"];
  readonly toolUse: AgentCapabilityAdmissionEvidence["toolUse"];
  readonly context: AgentCapabilityAdmissionEvidence["context"];
  readonly hardware: AgentCapabilityAdmissionEvidence["hardware"];
}

/** Binds a local model to the exact coding-agent harness that was evaluated. */
export function createLocalModelAgentAdmission(
  input: LocalModelAgentAdmissionInput,
): LocalModelAgentAdmission {
  const selector = selectorFrom(input);
  validateSelector(selector);
  const unsignedEvidence = {
    schemaVersion: AGENT_CAPABILITY_ADMISSION_VERSION,
    evidenceId: input.evidenceId,
    evaluatedAt: input.evaluatedAt,
    expiresAt: input.expiresAt,
    model: structuredClone(input.model),
    quality: structuredClone(input.quality),
    toolUse: structuredClone(input.toolUse),
    context: structuredClone(input.context),
    hardware: structuredClone(input.hardware),
  } as const;
  const evidence: AgentCapabilityAdmissionEvidence = {
    ...unsignedEvidence,
    evidenceDigest: digest({ selector, evidence: unsignedEvidence }),
  };
  validateAgentCapabilityAdmissionEvidence(evidence);
  return structuredClone({ ...selector, evidence });
}

/** Validate evidence shape, recompute its content binding and reject duplicate selectors before catalog use. */
export function validateLocalModelAgentAdmissions(
  admissions: readonly LocalModelAgentAdmission[],
): void {
  const seen = new Set<string>();
  for (const admission of admissions) {
    validateSelector(selectorFrom(admission));
    validateAgentCapabilityAdmissionEvidence(admission.evidence);
    const expected = createLocalModelAgentAdmission({
      ...selectorFrom(admission),
      evidenceId: admission.evidence.evidenceId,
      evaluatedAt: admission.evidence.evaluatedAt,
      expiresAt: admission.evidence.expiresAt,
      model: admission.evidence.model,
      quality: admission.evidence.quality,
      toolUse: admission.evidence.toolUse,
      context: admission.evidence.context,
      hardware: admission.evidence.hardware,
    });
    if (expected.evidence.evidenceDigest !== admission.evidence.evidenceDigest) {
      throw new AgentBackendInvariantError(
        "local model admission evidence digest does not match its content",
      );
    }
    const key = selectorKey(admission);
    if (seen.has(key)) {
      throw new AgentBackendInvariantError("duplicate local model admission");
    }
    seen.add(key);
  }
}

/** Extract the five identity fields that scope one model evaluation. */
function selectorFrom(input: {
  readonly provider: string;
  readonly modelId: string;
  readonly harnessId: string;
  readonly harnessVersion: string;
  readonly policyVersion: string;
}) {
  return {
    provider: input.provider,
    modelId: input.modelId,
    harnessId: input.harnessId,
    harnessVersion: input.harnessVersion,
    policyVersion: input.policyVersion,
  };
}

/** Reject empty selector fields before generating an admission digest. */
function validateSelector(selector: ReturnType<typeof selectorFrom>): void {
  for (const [name, value] of Object.entries(selector)) {
    if (value.trim().length === 0) {
      throw new AgentBackendInvariantError(`${name} must not be empty`);
    }
  }
}

/** Build an exact selector lookup key with separators between identity fields. */
function selectorKey(selector: ReturnType<typeof selectorFrom>): string {
  return [
    selector.provider,
    selector.modelId,
    selector.harnessId,
    selector.harnessVersion,
    selector.policyVersion,
  ].join("\u0000");
}

/** Hash the constructed selector/evidence JSON for content integrity, not authentication. */
function digest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex")}`;
}
