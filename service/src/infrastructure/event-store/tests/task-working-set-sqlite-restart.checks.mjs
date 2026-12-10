/** Signed working-set checkpoint persistence and authority rebinding across a SQLite reopen. */

import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TaskWorkingSetCheckpointService,
  TaskWorkingSetContinuityService,
} from "../../../../dist/application/index.js";
import {
  SqliteEventStore,
} from "../../../../dist/infrastructure/event-store/index.js";
import {
  FakeTaskWorkingSetContentInspector,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact checkpoint replay and continuity restoration with a new attempt, lease and authorization generation. */
export async function verifyContract() {
  const createdAt = "2026-08-29T12:00:00.000Z";

  /** Construct a deterministic digest-shaped reference for fixture revisions. */
  const sha = (letter) => `sha256:${letter.repeat(64)}`;
  const subject = {
    referenceKind: "workspaceSnapshot",
    referenceId: "workspace:task-1",
    revision: sha("a"),
    projectId: "project-1",
    taskId: "task-1",
  };
  const policy = {
    policyVersion: "task-working-set-policy-v1",
    allowedClassifications: ["internal"],
    maxWorkUnits: 10,
    maxObservations: 10,
    maxVerifications: 10,
    maxUnresolvedItems: 10,
    maxChangedResources: 10,
    maxReferencesPerItem: 10,
    maxSubjectRevisions: 10,
    maxFieldCharacters: 500,
    maxCheckpointBytes: 100_000,
    maxRetentionMs: 86_400_000,
  };

  /** Return the active task and hierarchy versions required by the saved working set. */
  function exactTask() {
    return {
      workItemId: "task-1",
      workItemKey: "TASK-1",
      lifecycle: "IN_PROGRESS",
      workItemVersion: 4,
      outcomeRef: "description:Continue",
      scope: {
        tenantId: "tenant-1",
        projectId: "project-1",
        journeyId: "journey-1",
        planVersionId: "plan-1",
        taskId: "task-1",
        workKind: "implementation",
      },
      requirementRefs: [],
      acceptanceCriteriaRefs: [],
      dependencyWorkItemIds: [],
      decisionAndSourceRefs: ["ADR-115"],
      expectedArtifactKinds: [],
      requiredCheckKeys: [],
      constraints: ["work-item-scope:task"],
      escalationRef: "@manager",
      projectBaseline: {
        jira: {
          truncated: false,
          items: [
            {
              id: "task-1",
              version: 4,
              level: "task",
              parentId: null,
              iterationId: null,
              hierarchyStatus: "linked",
              checks: [],
              evidence: [],
            },
          ],
        },
      },
    };
  }

  await assertContractCase("ADR-115/FR-MEM-006/REQ-112: SQLite restart restores one signed exact-Task working set", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-working-set-restart-"));
    const dbPath = join(root, "events.db");
    const keys = generateKeyPairSync("ed25519");
    let checkpointOrdinal = 0;
    let eventOrdinal = 0;
    let events;

    /** Wire a checkpoint service to the supplied store using the same test signing keys and policy. */
    const createService = (store) => new TaskWorkingSetCheckpointService({
      events: store,
      clock: { now: () => createdAt },
      checkpointIds: {
        nextId: () => `checkpoint-${++checkpointOrdinal}`,
      },
      eventIds: { nextId: () => `event-${++eventOrdinal}` },
      digest: (preimage) => createHash("sha256")
        .update(preimage, "utf8")
        .digest("hex"),
      integrityProvider: {
        digest: (preimage) => `sha256:${createHash("sha256")
          .update(preimage, "utf8")
          .digest("hex")}`,
        seal: (preimage) => ({
          method: "signature",
          algorithm: "Ed25519",
          issuer: "orchestra-mode-a",
          keyId: "restart-test-key",
          signature: sign(
            null,
            Buffer.from(preimage, "utf8"),
            keys.privateKey,
          ).toString("base64url"),
        }),
        verify: ({ preimage, integrity }) =>
          integrity.method === "signature" &&
          integrity.algorithm === "Ed25519" &&
          integrity.issuer === "orchestra-mode-a" &&
          integrity.keyId === "restart-test-key" &&
          verify(
            null,
            Buffer.from(preimage, "utf8"),
            keys.publicKey,
            Buffer.from(integrity.signature, "base64url"),
          ),
      },
      contextReceiptVerifier: {
        verify: ({ preimage, algorithm, issuer, keyId, signature }) =>
          algorithm === "Ed25519" &&
          issuer === "orchestra-mode-a" &&
          keyId === "restart-test-key" &&
          verify(
            null,
            Buffer.from(preimage, "utf8"),
            keys.publicKey,
            Buffer.from(signature, "base64url"),
          ),
      },
      contentInspector: new FakeTaskWorkingSetContentInspector(),
      policy,
      retentionMs: 60_000,
    });
    const command = {
      idempotencyKey: "restart-checkpoint-1",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: {
        workUnits: [{
          workUnitId: "unit-1",
          workKind: "implementation",
          label: "Continue the bounded restart unit.",
          status: "active",
          subject,
          evidence: [],
        }],
        observations: [],
        verifications: [],
        unresolvedItems: [],
        changedResources: [],
        nextAction: "Run the remaining exact-Task check.",
        stopConditionRef: "stop-condition:restart",
        compactionCoverage: {
          sourceKind: "agentTaskContextReceipt",
          fromSequence: 0,
          throughSequence: 0,
          coveredSourceHash: sha("c"),
          sources: [subject],
        },
      },
    };
    const authority = {
      tenantId: "tenant-1",
      workspaceId: "workspace:project-1",
      projectId: "project-1",
      iterationId: "task-1",
      iterationVersion: 4,
      featureId: "task-1",
      featureVersion: 4,
      taskId: "task-1",
      taskVersion: 4,
      attemptId: "attempt-old",
      attemptVersion: 1,
      assignmentGeneration: 4,
      leaseId: "lease-old",
      leaseGeneration: 4,
      fence: 4,
      logicalAgentId: "agent-1",
      runtimeProfileId: "ollama-local",
      runtimeProfileVersion: "agent-bridge-v1",
      modelProfileId: "gemma4-26b-a4b-32k",
      modelProfileVersion: "agent-bridge-v1",
      contextReceiptId: "receipt-old",
      contextReceiptHash: "b".repeat(64),
      classification: "internal",
      subjectRevisions: [
        {
          referenceKind: "iteration",
          referenceId: "task-1",
          revision: "version:4",
          projectId: "project-1",
          taskId: "task-1",
        },
        {
          referenceKind: "feature",
          referenceId: "task-1",
          revision: "version:4",
          projectId: "project-1",
          taskId: "task-1",
        },
        {
          referenceKind: "task",
          referenceId: "task-1",
          revision: "version:4",
          projectId: "project-1",
          taskId: "task-1",
        },
        subject,
      ],
      actor: {
        kind: "agent",
        id: "agent-1",
        agentAttemptId: "attempt-old",
        executorId: "executor-1",
      },
      correlationId: "restart-journey",
    };

    try {
      events = new SqliteEventStore({ dbPath });
      const firstService = createService(events);
      const first = await firstService.checkpoint(command, authority);
      events.close();
      events = undefined;

      events = new SqliteEventStore({ dbPath });
      const restartedService = createService(events);
      const replay = await restartedService.checkpoint(command, authority);
      assert.equal(replay.recovered, true);
      assert.deepEqual(replay.checkpoint, first.checkpoint);

      const continuity = new TaskWorkingSetContinuityService({
        checkpoints: restartedService,
        clock: { now: () => "2026-08-29T12:00:30.000Z" },

        /** Report the unchanged fixture workspace digest during restoration. */
        async snapshot() { return { digest: sha("a") }; },
      });
      const restored = await continuity.restore({
        task: exactTask(),
        assignment: {
          lineageId: "lineage-1",
          agentId: "agent-2",
          attemptId: "attempt-new",
          executorId: "executor-2",
          fence: 5,
        },
        workspaceRoot: "C:\\workspace",
        leaseId: "lease-new",
        maximumTokens: 8_192,
      });
      assert.equal(restored.status, "restored");
      assert.equal(
        restored.workingSet.binding.checkpointManifestSha256,
        first.checkpoint.checkpointManifestSha256,
      );
      assert.equal(restored.workingSet.binding.authorizationGeneration, 5);
      assert.equal(restored.workingSet.projection.authorityDelta.attemptChanged, true);
      assert.equal(restored.workingSet.projection.authorityDelta.leaseChanged, true);
      assert.deepEqual(restored.workingSet.projection.memberDeltas, []);
    } finally {
      events?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
