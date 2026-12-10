/** Requirement fixtures cover authored content, hashing, policy outcomes, and accepted plan bindings. */

import { createHash } from "node:crypto";

/** Deterministic Requirement Set content for domain and service tests. */
export class FakeRequirementSetFactory {
  /** Build linked requirement, source, and acceptance-criterion fixtures with detached overrides. */
  content(overrides = {}) {
    return {
      desiredOutcome: "Ship a user-verifiable Orchestra increment.",
      functionalRequirements: [
        {
          key: "REQ-101",
          text: "Capture an immutable Requirement Set.",
          sourceKeys: ["source:user-1"],
          priority: "must",
          priorityRationale: "The plan needs an accepted contract.",
        },
      ],
      nonfunctionalRequirements: [
        {
          key: "REQ-110",
          text: "Preserve deterministic reconstruction.",
          sourceKeys: ["source:user-1"],
          priority: "must",
          priorityRationale: "Events remain authoritative.",
        },
      ],
      constraints: [],
      exclusions: [],
      priorities: [],
      assumptions: [],
      openQuestions: [],
      acceptanceCriteria: [
        {
          key: "AC-REQ-001",
          text: "Reconstruction matches committed events.",
          sourceKeys: ["source:user-1"],
          requirementKeys: ["REQ-101", "REQ-110"],
          verifierKind: "deterministic",
          evidenceSchemaId: "urn:orchestra:test-evidence:v1",
        },
      ],
      risks: [],
      dependencies: [],
      sources: [
        {
          key: "source:user-1",
          kind: "chatMessage",
          ref: "message:user-1",
          contentHash: `sha256:${"1".repeat(64)}`,
          required: true,
        },
      ],
      extension: {
        kind: "softwareDelivery",
        version: "softwareDelivery-v1",
        repositories: ["repo:orchestra"],
        targetSurfaces: ["desktop"],
        supportedEnvironments: ["windows-11"],
        interfaceConstraints: ["loopback-http-sse"],
        qualityGates: ["service-tests"],
        securityGates: ["authorization"],
        releaseExpectations: ["unsigned-development"],
      },
      ...structuredClone(overrides),
    };
  }
}

/** Stable SHA-256 fake boundary; product code chooses the canonical input. */
export class FakeRequirementHasher {

  /** Hash JSON serialization as supplied; canonical ordering belongs to the caller. */
  hash(value) {
    return `sha256:${createHash("sha256")
      .update(JSON.stringify(value))
      .digest("hex")}`;
  }
}

/** Programmable acceptance-policy observations; defaults block unknown impact but report no other blockers. */
export class FakeRequirementAcceptanceGuard {
  #decision;

  /** Configure policy observations with no missing sources or hold and unknown-impact blocking enabled. */
  constructor(decision = {}) {
    this.#decision = {
      missingRequiredSourceKeys: [],
      invalidCriterionKeys: [],
      policyHold: false,
      requiredApprovalsSatisfied: true,
      unknownImpactBlocks: true,
      ...structuredClone(decision),
    };
  }

  /** Return the configured detached decision without independently inspecting requirements. */
  async evaluate() {
    return structuredClone(this.#decision);
  }
}

/**
 * Deterministic accepted-binding fake. Unknown versions and task mappings fail closed.
 */
export class FakeRequirementSetBindingStore {
  #accepted = new Map();

  /** Record a detached accepted binding and its expected Task mappings. */
  accept(binding, mappings) {
    const key = bindingKey(binding);
    this.#accepted.set(key, {
      binding: structuredClone(binding),
      mappings: structuredClone(mappings),
    });
  }

  /** Require an accepted exact binding and match each supplied Task mapping; omitted expected Tasks are not checked here. */
  async validatePlanBinding(input) {
    const accepted = this.#accepted.get(bindingKey(input.binding));
    if (accepted === undefined) {
      return {
        status: "notAccepted",
        detail: "Requirement Set binding is not accepted by the fake",
      };
    }
    for (const mapping of input.taskMappings) {
      const expected = accepted.mappings.find(
        ({ taskKey }) => taskKey === mapping.taskKey,
      );
      if (expected === undefined) {
        return { status: "unmappedTask", detail: mapping.taskKey };
      }
      if (
        !sameSet(expected.requirementKeys, mapping.requirementKeys)
      ) {
        return {
          status: "unknownRequirement",
          detail: mapping.taskKey,
        };
      }
      if (
        !sameSet(
          expected.acceptanceCriterionKeys,
          mapping.acceptanceCriterionKeys,
        )
      ) {
        return {
          status: "unknownCriterion",
          detail: mapping.taskKey,
        };
      }
    }
    return {
      status: "accepted",
      version: {
        requirementSetId: input.binding.requirementSetId,
        versionId: input.binding.requirementSetVersionId,
        ordinal: input.binding.requirementSetOrdinal,
        contentHash: input.binding.requirementSetContentHash,
      },
    };
  }
}

/** Key accepted bindings by full tenant/project/version identity and content hash. */
function bindingKey(binding) {
  return [
    binding.tenantId,
    binding.projectId,
    binding.requirementSetId,
    binding.requirementSetVersionId,
    binding.requirementSetOrdinal,
    binding.requirementSetContentHash,
  ].join("\0");
}

/** Compare sorted arrays including duplicate multiplicity, without changing the caller's arrays. */
function sameSet(left, right) {
  return (
    left.length === right.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index])
  );
}
