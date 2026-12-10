/** Checks remote context grants and package receipts with deterministic fake cryptography. */

import assert from "node:assert/strict";
import {
  acknowledgeRemoteProjectPackageChunk,
  createRemoteContextExpansionRequest,
  createRemoteProjectContextGrant,
  createRemoteProjectPackageManifest,
  denyRemoteContextExpansion,
  normalizeRemoteProjectPath,
  validateRemoteProjectContextGrant,
} from "../../../dist/domain/index.js";
import { FakeRemoteProjectContextCryptography } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies independent authority limits, signed-content tampering, safe paths, resumable chunk receipts, and bounded expansion requests. */
export async function verifyContract() {
  const BASE = 1_788_000_000_000;
  const crypto = new FakeRemoteProjectContextCryptography();
  const bytes = new TextEncoder().encode("export const answer = 42;\n");
  const chunkSha256 = crypto.digest(bytes);

  const budgets = {
    inputTokenLimit: 32_000,
    outputTokenLimit: 8_000,
    durationLimitMs: 3_600_000,
    cpuTimeLimitMs: 600_000,
    memoryLimitBytes: 4_000_000_000,
    diskLimitBytes: 1_000_000_000,
    transferLimitBytes: 10_000_000,
    resultLimitBytes: 10_000_000,
    monetaryCurrency: "USD",
    monetaryDecimalLimit: "5.00",
  };

  const policy = {
    policyVersion: "policy-1",
    allowedModes: ["partial", "fullProject", "gitNative", "incremental"],
    allowedRepositoryIds: ["repo-1"],
    allowedClassifications: ["internal"],
    allowedResidencies: ["us-west"],
    allowedWorkerNodeIds: ["node-1"],
    allowedReadPathPrefixes: ["src", "README.md"],
    allowedWritePathPrefixes: ["src"],
    allowedTools: ["shell", "file-edit"],
    allowedNetworkTargets: ["registry.npmjs.org"],
    allowedSecretReferenceIds: ["secret-ref-1"],
    allowedCheckIds: ["check:test"],
    allowedActionCapabilities: ["projectPackage:retrieve", "context:requestExpansion"],
    allowedArtifactPolicies: ["workspaceChanges"],
    maximumBudgets: budgets,
    maximumDeadlineUnixMs: BASE + 100_000,
    maximumFileCount: 100,
    maximumFileBytes: 1_000_000,
    maximumTotalBytes: 10_000_000,
    maximumChunkBytes: 64 * 1024,
  };

  /** Builds a policy-checked single-file package bound to the fixture attempt, worker, lease, and grant. */
  function manifest(overrides = {}) {
    return createRemoteProjectPackageManifest({
      manifest: {
        manifestId: "manifest-1",
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        assignmentGeneration: 1,
        workerPeerId: "peer-1",
        runtimeId: "runtime-1",
        leaseId: "lease-1",
        leaseGeneration: 1,
        contextGrantId: "grant-1",
        contextGrantVersion: 1,
        baseRepositoryId: "repo-1",
        baseRevision: "commit-1",
        entries: [{
          normalizedRelativePath: "src/index.ts",
          byteLength: bytes.byteLength,
          contentSha256: crypto.digest(bytes),
          chunkSha256: [chunkSha256],
          executable: false,
          classification: "internal",
        }],
        chunkByteLimit: 64 * 1024,
        policyVersion: "policy-1",
        ...overrides,
      },
      policy,
      cryptography: crypto,
    });
  }

  /** Signs a partial context grant against the supplied package while keeping each capability and budget explicit. */
  function grant(packageManifest, overrides = {}) {
    return createRemoteProjectContextGrant({
      grant: {
        organizationId: "org-1",
        projectId: "project-1",
        taskId: "task-1",
        workItemId: "TASK-1",
        attemptId: "attempt-1",
        assignmentGeneration: 1,
        projectLeadAgentId: "agent-manager",
        workerNodeId: "node-1",
        workerPeerId: "peer-1",
        runtimeId: "runtime-1",
        leaseId: "lease-1",
        leaseGeneration: 1,
        grantId: "grant-1",
        grantVersion: 1,
        parentGrantSha256: null,
        expansionRequestMessageId: null,
        mode: "partial",
        contextModeReasonRef: "decision:bounded-source",
        baseRepositoryId: "repo-1",
        baseRevision: "commit-1",
        gitAttemptRef: null,
        gitCapabilityRef: null,
        packagePaths: ["src/index.ts"],
        readPaths: ["src/index.ts"],
        writePaths: ["src/index.ts"],
        allowedTools: ["file-edit"],
        allowedNetworkTargets: [],
        secretReferenceIds: [],
        requiredCheckIds: ["check:test"],
        actionCapabilities: ["projectPackage:retrieve", "context:requestExpansion"],
        taskPacketId: "packet-1",
        taskPacketSha256: crypto.digest("task-packet"),
        taskObjectiveRef: "objective-1",
        acceptanceCriterionRefs: ["AC-1"],
        evidenceRequirementRefs: ["evidence:test"],
        artifactPolicy: "workspaceChanges",
        stopConditionRef: "stop:on-terminal-notification",
        outputContractRef: "output:changed-files",
        budgets,
        classification: "internal",
        residency: "us-west",
        deadlineUnixMs: BASE + 50_000,
        projectPackageManifestId: packageManifest.manifestId,
        projectPackageManifestSha256: packageManifest.manifestSha256,
        policyVersion: "policy-1",
        compilerVersion: "compiler-1",
        createdAtUnixMs: BASE,
        expiresAtUnixMs: BASE + 60_000,
        ...overrides,
      },
      manifest: packageManifest,
      policy,
      cryptography: crypto,
    });
  }

  await assertContractCase("FR-REMOTE-005: signed partial grant binds exact package, Lease, and independent authority", () => {
    const packageManifest = manifest();
    const contextGrant = grant(packageManifest);
    validateRemoteProjectContextGrant({
      grant: contextGrant,
      manifest: packageManifest,
      policy,
      cryptography: crypto,
      observedAtUnixMs: BASE + 1,
    });
    assert.match(contextGrant.grantSha256, /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(contextGrant.allowedTools, ["file-edit"]);
    assert.deepEqual(contextGrant.allowedNetworkTargets, []);
    assert.deepEqual(contextGrant.secretReferenceIds, []);
  });

  await assertContractCase("full-project data scope does not widen write, tool, network, secret, or action authority", () => {
    const packageManifest = manifest();
    const contextGrant = grant(packageManifest, {
      mode: "fullProject",
      writePaths: [],
      allowedTools: [],
      actionCapabilities: ["projectPackage:retrieve"],
    });
    assert.equal(contextGrant.mode, "fullProject");
    assert.deepEqual(contextGrant.writePaths, []);
    assert.deepEqual(contextGrant.allowedTools, []);
    assert.deepEqual(contextGrant.allowedNetworkTargets, []);
    assert.deepEqual(contextGrant.secretReferenceIds, []);
  });

  await assertContractCase("grant policy rejects independently widened paths, tools, and budgets", () => {
    const packageManifest = manifest();
    assert.throws(() => grant(packageManifest, { writePaths: ["docs/private.md"] }), /write path exceeds policy/);
    assert.throws(() => grant(packageManifest, { allowedTools: ["admin-shell"] }), /tool exceeds policy/);
    assert.throws(() => grant(packageManifest, {
      budgets: { ...budgets, transferLimitBytes: budgets.transferLimitBytes + 1 },
    }), /transferLimitBytes exceeds policy/);
  });

  await assertContractCase("tampered signed grant and unsafe paths fail closed", () => {
    const packageManifest = manifest();
    const contextGrant = grant(packageManifest);
    assert.throws(() => validateRemoteProjectContextGrant({
      grant: { ...contextGrant, allowedTools: ["shell"] },
      manifest: packageManifest,
      policy,
      cryptography: crypto,
      observedAtUnixMs: BASE + 1,
    }), /signature or digest is invalid/);
    for (const path of [
      "../secret",
      "C:/Users/name/key",
      ".git/config",
      "src\\index.ts",
      "NUL",
      "con.txt",
      "nested/COM1.log",
      "report.",
      "report ",
      "src/file.txt:stream",
    ]) {
      assert.throws(() => normalizeRemoteProjectPath(path), /project path/);
    }
  });

  await assertContractCase("content receipt is resumable, idempotent, and completes only after declared chunks", () => {
    const packageManifest = manifest();
    let receipt = {
      receiptId: "receipt-1",
      manifestId: packageManifest.manifestId,
      manifestSha256: packageManifest.manifestSha256,
      contextGrantSha256: crypto.digest("grant"),
      organizationId: "org-1",
      projectId: "project-1",
      attemptId: "attempt-1",
      workerPeerId: "peer-1",
      runtimeId: "runtime-1",
      leaseId: "lease-1",
      leaseGeneration: 1,
      classification: "internal",
      destinationWorkerNodeId: "node-1",
      committedChunkSha256: [],
      state: "offered",
      version: 1,
      offeredAtUnixMs: BASE,
      completedAtUnixMs: null,
    };
    receipt = acknowledgeRemoteProjectPackageChunk({
      receipt,
      manifest: packageManifest,
      chunkSha256,
      acknowledgedAtUnixMs: BASE + 1,
    });
    assert.equal(receipt.state, "complete");
    assert.equal(acknowledgeRemoteProjectPackageChunk({
      receipt,
      manifest: packageManifest,
      chunkSha256,
      acknowledgedAtUnixMs: BASE + 2,
    }).version, receipt.version);
    assert.throws(() => acknowledgeRemoteProjectPackageChunk({
      receipt: { ...receipt, state: "offered", committedChunkSha256: [], completedAtUnixMs: null },
      manifest: packageManifest,
      chunkSha256: crypto.digest("undeclared"),
      acknowledgedAtUnixMs: BASE + 2,
    }), /undeclared/);
  });

  await assertContractCase("content-addressed manifests permit repeated chunk hashes without duplicate transfer", () => {
    const repeated = createRemoteProjectPackageManifest({
      manifest: {
        manifestId: "manifest-repeated",
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        assignmentGeneration: 1,
        workerPeerId: "peer-1",
        runtimeId: "runtime-1",
        leaseId: "lease-1",
        leaseGeneration: 1,
        contextGrantId: "grant-repeated",
        contextGrantVersion: 1,
        baseRepositoryId: "repo-1",
        baseRevision: "commit-1",
        entries: [{
          normalizedRelativePath: "src/repeated.bin",
          byteLength: 8,
          contentSha256: crypto.digest("same-same"),
          chunkSha256: [chunkSha256, chunkSha256],
          executable: false,
          classification: "internal",
        }],
        chunkByteLimit: 4,
        policyVersion: "policy-1",
      },
      policy,
      cryptography: crypto,
    });
    assert.deepEqual(repeated.entries[0].chunkSha256, [chunkSha256, chunkSha256]);
  });

  await assertContractCase("context expansion is a bounded question and denial contains no package disclosure", () => {
    const request = createRemoteContextExpansionRequest({
      organizationId: "org-1",
      projectId: "project-1",
      attemptId: "attempt-1",
      workerPeerId: "peer-1",
      runtimeId: "runtime-1",
      leaseId: "lease-1",
      leaseGeneration: 1,
      currentGrantId: "grant-1",
      currentGrantVersion: 1,
      questionMessageId: "message-question-1",
      requestedResourceRefs: ["resource:interface-a"],
      boundedReasonCode: "MISSING_INTERFACE",
      requestedAtUnixMs: BASE,
    });
    const denial = denyRemoteContextExpansion({
      organizationId: request.organizationId,
      projectId: request.projectId,
      attemptId: request.attemptId,
      requestMessageId: request.questionMessageId,
      decisionMessageId: "message-decision-1",
      projectLeadAgentId: "agent-manager",
      reasonCode: "OUTSIDE_TASK_SCOPE",
      decidedAtUnixMs: BASE + 1,
    });
    assert.deepEqual(Object.keys(denial).filter((key) => /file|path|hash|count|content/iu.test(key)), []);
  });
}
