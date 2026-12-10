/** Checks model quality evidence is bound to the exact harness, model artifact, and worker hardware. */

import assert from "node:assert/strict";
import {
  createLocalModelAgentAdmission,
  validateLocalModelAgentAdmissions,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Validates admission evidence bound to its harness and rejects tampered evidence digests. */
export async function verifyContract() {
  const artifact = {
    provider: "ollama",
    modelId: "qwen2.5-coder:7b",
    artifactDigest: `sha256:${"a".repeat(64)}`,
    configurationDigest: `sha256:${"b".repeat(64)}`,
  };
  const hardware = {
    profileId: "worker-gpu-1",
    evidenceDigest: `sha256:${"c".repeat(64)}`,
  };

  /** Identifies the exact provider, model, harness version, and admission policy under test. */
  function selector() {
    return {
      provider: artifact.provider,
      modelId: artifact.modelId,
      harnessId: "orchestra-local-acp",
      harnessVersion: "0.1.0",
      policyVersion: "local-agent-v1",
    };
  }

  /** Creates digest-bound quality, tool, context, and hardware evidence from fixed fixture values. */
  function createAdmission() {
    return createLocalModelAgentAdmission({
      ...selector(),
      evidenceId: "local-admission-1",
      evaluatedAt: "2026-08-20T09:00:00.000Z",
      expiresAt: "2026-09-20T09:00:00.000Z",
      model: {
        artifactDigest: artifact.artifactDigest,
        configurationDigest: artifact.configurationDigest,
      },
      quality: {
        suiteId: "orchestra.local-coding.v1",
        rating: "certified",
        score: 0.91,
        minimumScore: 0.85,
      },
      toolUse: {
        requiredTools: ["workspace.read", "workspace.write", "process.execute"],
        verifiedTools: ["workspace.read", "workspace.write", "process.execute"],
      },
      context: { requiredTokens: 16_384, verifiedTokens: 32_768 },
      hardware: {
        profileId: hardware.profileId,
        evidenceDigest: hardware.evidenceDigest,
        requirements: {
          memoryBytes: 16 * 1024 ** 3,
          acceleratorMemoryBytes: 8 * 1024 ** 3,
        },
        observed: {
          platform: "windows",
          architecture: "x64",
          logicalProcessors: 16,
          memoryBytes: 32 * 1024 ** 3,
          acceleratorModel: "reviewed-gpu",
          acceleratorMemoryBytes: 12 * 1024 ** 3,
        },
      },
    });
  }

  await assertContractCase("P8-34/FR-RUNTIME-007: local model admission binds the exact agent harness", () => {
    const admission = createAdmission();
    validateLocalModelAgentAdmissions([admission]);
    assert.deepEqual({ ...admission, evidence: undefined }, { ...selector(), evidence: undefined });
    assert.equal(admission.evidence.quality.score, 0.91);
  });

  await assertContractCase("P8-34/FR-RUNTIME-007: altered admission evidence is rejected", () => {
    const admission = createAdmission();
    assert.throws(() => validateLocalModelAgentAdmissions([{
      ...admission,
      evidence: {
        ...admission.evidence,
        quality: { ...admission.evidence.quality, score: 0.99 },
      },
    }]), /digest does not match/u);
  });
}
