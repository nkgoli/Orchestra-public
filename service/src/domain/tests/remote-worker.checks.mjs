/** Checks remote worker enrollment, capability generations, and exact Project Lead dispatch admission. */

import assert from "node:assert/strict";
import {
  AGENT_BACKEND_PROTOCOL_VERSION,
  RemoteWorkerInvariantError,
  admitProjectLeadRemoteDispatch,
  approveWorkerEnrollment,
  createProjectWorkerPool,
  discoverWorker,
  peerIdentityPreimage,
  publishRemoteCapabilitySnapshot,
  recordWorkerConnection,
  remoteCapabilityPreimage,
  requestWorkerEnrollment,
  revokeWorkerEnrollment,
  rotatePeerIdentity,
  setProjectWorkerPoolEntry,
  setRemoteDispatchPolicy,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies identity rotation, revocation, project scope, runtime readiness, policy ceilings, and versioned human approvals. */
export async function verifyContract() {
  const NOW = "2026-08-27T18:00:00.000Z";

  /** Builds the fixture peer identity with optional rotation coordinates. */
  function identity(overrides = {}) {
    return {
      peerId: "peer-1",
      algorithm: "ed25519",
      publicKeyDigest: "sha256:peer-key-1",
      generation: 1,
      issuedAt: NOW,
      ...overrides,
    };
  }

  /** Records an unapproved worker with no enrollment or capability authority. */
  function discovered() {
    return discoverWorker({
      nodeId: "node-1",
      organizationId: "org-1",
      ownerPrincipalId: "human:owner",
      displayName: "Remote workstation",
      identity: identity(),
    });
  }

  /** Advances discovery through a human-approved enrollment constrained to the requested scope. */
  function enrolled(scope = { kind: "project", organizationId: "org-1", projectId: "project-1" }) {
    const pending = requestWorkerEnrollment(discovered(), { expectedVersion: 1 });
    return approveWorkerEnrollment(pending, {
      expectedVersion: 2,
      enrollmentId: "enrollment-1",
      scope,
      trustLevel: "organizationManaged",
      approvedProjectIds:
        scope.kind === "organization" ? ["project-1", "project-2"] : [scope.projectId],
      allowedRoleIds: ["softwareEngineer"],
      securityLabels: ["managed"],
      dataResidencies: ["us-west"],
      approvedByHumanId: "human:owner",
      approvalRef: "approval:worker-1",
      approvedAt: NOW,
    });
  }

  /** Advertises one ready runtime with explicit model, tools, skills, and protocol support. */
  function runtime(overrides = {}) {
    return {
      runtimeId: "runtime-1",
      backendProtocolVersion: AGENT_BACKEND_PROTOCOL_VERSION,
      runtimeFamily: "nativeCodingAgent",
      adapterVersion: "1.0.0",
      executableDigest: "sha256:codex-runtime",
      modelIds: ["gpt-5.6-sol"],
      reasoningProfiles: ["high"],
      skillIds: ["browser", "managed-preview"],
      toolCapabilityIds: ["filesystem", "process"],
      sandboxProfileId: "sandbox:windows-v1",
      operatingSystem: "windows",
      architecture: "x64",
      supports: {
        send: true,
        cancel: true,
        resume: true,
        toolEvents: true,
        approvals: true,
        usage: true,
        artifacts: true,
        consultations: true,
      },
      readiness: "runtimeAvailable",
      ...overrides,
    };
  }

  /** Builds one capability generation with worker resource and residency evidence. */
  function snapshot(overrides = {}) {
    return {
      snapshotGeneration: 1,
      snapshotDigest: "sha256:capability-1",
      nodeId: "node-1",
      peerId: "peer-1",
      observedAt: NOW,
      securityLabels: ["managed"],
      dataResidencies: ["us-west"],
      resources: {
        logicalProcessors: 16,
        memoryBytes: 64_000_000_000,
        acceleratorMemoryBytes: 12_000_000_000,
        diskAvailableBytes: 500_000_000_000,
        maxConcurrentAttempts: 2,
      },
      runtimes: [runtime()],
      ...overrides,
    };
  }

  /** Connects an enrolled worker and publishes its first capability snapshot. */
  function onlineCapable() {
    let worker = enrolled();
    worker = recordWorkerConnection(worker, {
      expectedVersion: worker.version,
      peerId: "peer-1",
      peerGeneration: 1,
      connectedAt: NOW,
      state: "online",
    });
    return publishRemoteCapabilitySnapshot(worker, {
      expectedVersion: worker.version,
      snapshot: snapshot(),
    });
  }

  /** Builds the project-specific runtime allowance with concurrency and repository limits. */
  function poolEntry(overrides = {}) {
    return {
      nodeId: "node-1",
      runtimeId: "runtime-1",
      disposition: "preferred",
      allowedRoleIds: ["softwareEngineer"],
      maximumDataClassification: "confidential",
      requiredResidency: "us-west",
      repositoryPermissionIds: ["repo:read", "repo:write-attempt"],
      maximumConcurrentAttempts: 1,
      addedByHumanId: "human:owner",
      approvalRef: "approval:pool-1",
      addedAt: NOW,
      ...overrides,
    };
  }

  /** Supplies approved quantitative limits for the dispatch admission cases. */
  function dispatchPolicy(overrides = {}) {
    return {
      policyVersion: "policy-v1",
      allowedTrustLevels: ["organizationManaged"],
      maximumDataClassification: "confidential",
      allowedResidencies: ["us-west"],
      maximumWorkerWorkload: 2,
      maximumCostMicros: 5_000_000,
      maximumTokenBudget: 200_000,
      maximumExpectedDurationSeconds: 86_400,
      minimumReliabilityPermille: 900,
      maximumFileOverlapCount: 0,
      approvedByHumanId: "human:owner",
      approvalRef: "approval:dispatch-policy-1",
      approvedAt: NOW,
      ...overrides,
    };
  }

  /** Creates a policy-based project pool and adds the exact fixture runtime. */
  function pool(overrides = {}) {
    let value = createProjectWorkerPool({
      organizationId: "org-1",
      projectId: "project-1",
      policy: dispatchPolicy(),
      dispatchMode: "policyBased",
    });
    value = setProjectWorkerPoolEntry(value, {
      expectedVersion: value.version,
      entry: poolEntry(overrides),
    });
    return value;
  }

  /** Builds a Lead-authored selection and evaluation against the fixture pool limits. */
  function decision(overrides = {}) {
    return {
      decisionId: "dispatch-1",
      projectId: "project-1",
      taskId: "task-1",
      attemptId: "attempt-1",
      projectLeadAgentId: "agent:manager",
      mode: "policyBased",
      selectedNodeId: "node-1",
      selectedRuntimeId: "runtime-1",
      requiredRoleId: "softwareEngineer",
      requiredModelId: "gpt-5.6-sol",
      requiredSkillIds: ["managed-preview"],
      requiredToolCapabilityIds: ["filesystem"],
      dataClassification: "internal",
      requiredResidency: "us-west",
      explanation: "The Project Lead selected the exact approved runtime for this Task.",
      significantAlternatives: [
        { nodeId: "node-2", runtimeId: "runtime-2", rejectionReason: "Not in this project pool." },
      ],
      evaluation: {
        workerWorkload: 1,
        costMicros: 1_000_000,
        tokenBudget: 100_000,
        expectedDurationSeconds: 7_200,
        reliabilityPermille: 980,
        fileOverlapCount: 0,
        requiredRepositoryPermissionIds: ["repo:write-attempt"],
      },
      userApprovalRef: null,
      decidedAt: NOW,
      ...overrides,
    };
  }

  await assertContractCase("discovery creates no project authority and enrollment requires a human approval", () => {
    const worker = discovered();
    assert.equal(worker.enrollmentStatus, "discovered");
    assert.equal(worker.enrollment, null);
    assert.equal(worker.capabilitySnapshot, null);
    assert.match(peerIdentityPreimage(worker.identity), /^orchestra\.remote-worker-identity\.v1/);
    assert.throws(
      () => publishRemoteCapabilitySnapshot(worker, { expectedVersion: 1, snapshot: snapshot() }),
      (error) =>
        error instanceof RemoteWorkerInvariantError &&
        error.code === "REMOTE_WORKER_ENROLLMENT_REQUIRED",
    );
  });

  await assertContractCase("project and session enrollment cannot widen their approved project scope", () => {
    const pending = requestWorkerEnrollment(discovered(), { expectedVersion: 1 });
    assert.throws(
      () =>
        approveWorkerEnrollment(pending, {
          expectedVersion: 2,
          enrollmentId: "enrollment-1",
          scope: { kind: "project", organizationId: "org-1", projectId: "project-1" },
          trustLevel: "organizationManaged",
          approvedProjectIds: ["project-1", "project-2"],
          allowedRoleIds: ["softwareEngineer"],
          securityLabels: [],
          dataResidencies: ["us-west"],
          approvedByHumanId: "human:owner",
          approvalRef: "approval-1",
          approvedAt: NOW,
        }),
      RemoteWorkerInvariantError,
    );

    const temporary = enrolled({
      kind: "session",
      organizationId: "org-1",
      projectId: "project-1",
      sessionId: "session-1",
      expiresAt: "2026-08-27T19:00:00.000Z",
    });
    assert.equal(temporary.enrollment.expiresAt, "2026-08-27T19:00:00.000Z");
  });

  await assertContractCase("reconnect and capability publication are fenced by exact peer generations", () => {
    const worker = enrolled();
    assert.throws(
      () =>
        recordWorkerConnection(worker, {
          expectedVersion: worker.version,
          peerId: "peer-impostor",
          peerGeneration: 1,
          connectedAt: NOW,
          state: "online",
        }),
      (error) =>
        error instanceof RemoteWorkerInvariantError &&
        error.code === "REMOTE_WORKER_IDENTITY_MISMATCH",
    );

    const connected = recordWorkerConnection(worker, {
      expectedVersion: worker.version,
      peerId: "peer-1",
      peerGeneration: 1,
      connectedAt: NOW,
      state: "online",
    });
    const capable = publishRemoteCapabilitySnapshot(connected, {
      expectedVersion: connected.version,
      snapshot: snapshot(),
    });
    assert.equal(capable.capabilitySnapshot.runtimes[0].backendProtocolVersion, "orchestra.agent-backend.v1");
    assert.match(
      remoteCapabilityPreimage({ ...snapshot(), snapshotDigest: undefined }),
      /^orchestra\.remote-worker-capabilities\.v1/,
    );
    assert.throws(
      () =>
        publishRemoteCapabilitySnapshot(capable, {
          expectedVersion: capable.version,
          snapshot: snapshot(),
        }),
      (error) =>
        error instanceof RemoteWorkerInvariantError &&
        error.code === "REMOTE_WORKER_CAPABILITY_STALE",
    );
  });

  await assertContractCase("identity rotation clears enrollment and capabilities until the new peer is approved", () => {
    const worker = onlineCapable();
    const rotated = rotatePeerIdentity(worker, {
      expectedVersion: worker.version,
      identity: identity({
        peerId: "peer-2",
        publicKeyDigest: "sha256:peer-key-2",
        generation: 2,
        previousPeerId: "peer-1",
      }),
      approvedByHumanId: "human:owner",
    });
    assert.equal(rotated.enrollmentStatus, "pendingApproval");
    assert.equal(rotated.enrollment, null);
    assert.equal(rotated.capabilitySnapshot, null);
    assert.equal(rotated.connectionState, "offline");
  });

  await assertContractCase("revocation immediately fences connectivity, capabilities, and dispatch", () => {
    const worker = onlineCapable();
    const revoked = revokeWorkerEnrollment(worker, {
      expectedVersion: worker.version,
      revokedAt: NOW,
      approvedByHumanId: "human:owner",
    });
    assert.equal(revoked.enrollmentStatus, "revoked");
    assert.equal(revoked.connectionState, "offline");
    assert.equal(revoked.capabilitySnapshot, null);
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: pool(),
        expectedPoolVersion: 2,
        worker: revoked,
        decision: decision(),
        observedAt: NOW,
      }),
      { admitted: false, reason: "notEnrolled" },
    );
  });

  await assertContractCase("Project Lead-authored dispatch admits only the approved exact runtime", () => {
    const worker = onlineCapable();
    const workerPool = pool();
    const admitted = admitProjectLeadRemoteDispatch({
      pool: workerPool,
      expectedPoolVersion: workerPool.version,
      worker,
      decision: decision(),
      observedAt: NOW,
    });
    assert.equal(admitted.admitted, true);
    assert.equal(admitted.runtime.runtimeId, "runtime-1");
    assert.equal(admitted.capabilitySnapshotDigest, "sha256:capability-1");

    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: workerPool,
        expectedPoolVersion: workerPool.version,
        worker,
        decision: decision({ requiredModelId: "unadvertised-model" }),
        observedAt: NOW,
      }),
      { admitted: false, reason: "modelNotAdvertised" },
    );
  });

  await assertContractCase("pool prohibition, residency, and runtime readiness fail closed", () => {
    const worker = onlineCapable();
    const prohibitedPool = pool({ disposition: "prohibited" });
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: prohibitedPool,
        expectedPoolVersion: prohibitedPool.version,
        worker,
        decision: decision(),
        observedAt: NOW,
      }),
      { admitted: false, reason: "workerProhibited" },
    );

    const noResidencyPool = pool({ requiredResidency: "eu-west" });
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: noResidencyPool,
        expectedPoolVersion: noResidencyPool.version,
        worker,
        decision: decision(),
        observedAt: NOW,
      }),
      { admitted: false, reason: "residencyNotApproved" },
    );

    const starting = {
      ...worker,
      capabilitySnapshot: snapshot({ runtimes: [runtime({ readiness: "startingModel" })] }),
    };
    const workerPool = pool();
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: workerPool,
        expectedPoolVersion: workerPool.version,
        worker: starting,
        decision: decision(),
        observedAt: NOW,
      }),
      { admitted: false, reason: "runtimeNotReady" },
    );
  });

  await assertContractCase("automatic choices require an explanation while manual choices require human approval", () => {
    const worker = onlineCapable();
    const automaticPool = pool();
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: automaticPool,
        expectedPoolVersion: automaticPool.version,
        worker,
        decision: decision({ explanation: "" }),
        observedAt: NOW,
      }),
      { admitted: false, reason: "explanationRequired" },
    );

    const manualPool = createProjectWorkerPool({
      organizationId: "org-1",
      projectId: "project-1",
      policy: dispatchPolicy(),
      dispatchMode: "manual",
    });
    const withWorker = setProjectWorkerPoolEntry(manualPool, {
      expectedVersion: manualPool.version,
      entry: poolEntry(),
    });
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: withWorker,
        expectedPoolVersion: withWorker.version,
        worker,
        decision: decision({ mode: "manual", userApprovalRef: null }),
        observedAt: NOW,
      }),
      { admitted: false, reason: "userApprovalRequired" },
    );
  });

  await assertContractCase("policy ceilings cover workload, cost, tokens, duration, reliability, overlap, and repository rights", () => {
    const worker = onlineCapable();
    const workerPool = pool();
    const cases = [
      ["workerWorkload", 3, "workloadLimitExceeded"],
      ["costMicros", 5_000_001, "costLimitExceeded"],
      ["tokenBudget", 200_001, "tokenLimitExceeded"],
      ["expectedDurationSeconds", 86_401, "durationLimitExceeded"],
      ["reliabilityPermille", 899, "reliabilityBelowMinimum"],
      ["fileOverlapCount", 1, "fileOverlapLimitExceeded"],
    ];

    for (const [field, value, reason] of cases) {
      const base = decision();
      assert.deepEqual(
        admitProjectLeadRemoteDispatch({
          pool: workerPool,
          expectedPoolVersion: workerPool.version,
          worker,
          decision: {
            ...base,
            evaluation: { ...base.evaluation, [field]: value },
          },
          observedAt: NOW,
        }),
        { admitted: false, reason },
      );
    }

    const base = decision();
    assert.deepEqual(
      admitProjectLeadRemoteDispatch({
        pool: workerPool,
        expectedPoolVersion: workerPool.version,
        worker,
        decision: {
          ...base,
          evaluation: {
            ...base.evaluation,
            requiredRepositoryPermissionIds: ["repo:protected-ref"],
          },
        },
        observedAt: NOW,
      }),
      { admitted: false, reason: "repositoryPermissionNotApproved" },
    );
  });

  await assertContractCase("dispatch policy replacement is human-approved and version fenced", () => {
    const workerPool = pool();
    const updated = setRemoteDispatchPolicy(workerPool, {
      expectedVersion: workerPool.version,
      policy: dispatchPolicy({
        policyVersion: "policy-v2",
        maximumCostMicros: 10_000_000,
        approvalRef: "approval:dispatch-policy-2",
      }),
    });
    assert.equal(updated.version, workerPool.version + 1);
    assert.equal(updated.policy.policyVersion, "policy-v2");
    assert.throws(
      () =>
        setRemoteDispatchPolicy(updated, {
          expectedVersion: workerPool.version,
          policy: dispatchPolicy(),
        }),
      (error) =>
        error instanceof RemoteWorkerInvariantError &&
        error.code === "REMOTE_WORKER_VERSION_CONFLICT",
    );
  });
}
