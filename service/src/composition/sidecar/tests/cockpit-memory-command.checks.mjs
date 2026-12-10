// Verifies cockpit memory preview and curation commands through composed services.
import assert from "node:assert/strict";
import { CockpitMemoryCommandPort } from "../../../../dist/composition/sidecar/cockpit-memory-command.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  const authority = {
    tenantId: "local",
    projectId: "project-1",
    actorId: "human-1",
    actorKind: "human",
    correlationId: "correlation-1",
    classification: ["internal"],
  };

  const inspector = {
    memoryInspector: {
      projectId: "project-1",
      turnId: "turn-1",
      delivered: [],
      knownExclusions: [],
      nonportableContext: [],
      completenessNotice: "Shows what was delivered, not everything considered.",
    },
  };

  // Builds the human command used to preview a memory curation.
  function previewCommand(overrides = {}) {
    return {
      kind: "memoryPreview",
      recordId: "memory-1",
      expectedVersion: 3,
      verb: "contradict",
      projectId: "project-1",
      authorizationGeneration: "auth-1",
      idempotencyKey: "preview-command-1",
      ...overrides,
    };
  }

  // Builds the matching commit command with an explicit preview fence.
  function curationCommand(overrides = {}) {
    return {
      kind: "memoryCuration",
      recordId: "memory-1",
      expectedVersion: 3,
      verb: "contradict",
      actionHash: "preview-token-1",
      eventPosition: "42",
      policyVersion: "memory-curation-v1",
      projectId: "project-1",
      authorizationGeneration: "auth-1",
      idempotencyKey: "curation-command-1",
      ...overrides,
    };
  }

  await assertContractCase("MEM-111/ADR-044: exact human preview becomes a server projection before commit", async () => {
    const invalidated = [];
    const port = new CockpitMemoryCommandPort({
      collaboration: {

        // Returns a deterministic preview without mutating memory.
        async previewCuration() {
          return {
            recordId: "memory-1",
            verb: "contradict",
            atVersion: 3,
            permitted: true,
            deliversBefore: true,
            deliversAfter: false,
            invalidation: {
              snapshots: ["snapshot-1"],
              caches: ["cache-1"],
              handoffs: ["handoff-1"],
              agents: ["agent-1"],
            },
            policyVersion: "memory-curation-v1",
            eventPosition: "42",
            previewToken: "preview-token-1",
          };
        },

        // Fails if the preview route attempts a write.
        async curateMemory() {
          throw new Error("not called");
        },

        // Supplies the current record version to the command handler.
        async readMemory() {
          return { version: 3 };
        },
      },

      // Grants the fixture's authenticated human authority.
      async authorize() {
        return authority;
      },

      // Records projection invalidation after a committed command.
      invalidate(projectId) {
        invalidated.push(projectId);
      },
    });

    const receipt = await port.dispatch({
      tenantId: "local",
      subjectId: "human-1",
      command: previewCommand(),
    });
    assert.deepEqual(receipt, { commandId: "preview-command-1" });
    assert.deepEqual(invalidated, ["project-1"]);
    assert.deepEqual(port.decorate("project-1", inspector).memoryInspector.preview, {
      recordId: "memory-1",
      recordVersion: 3,
      verb: "contradict",
      actionHash: "preview-token-1",
      eventPosition: "42",
      policyVersion: "memory-curation-v1",
      snapshotIds: ["snapshot-1"],
      cacheKeys: ["cache-1"],
      handoffIds: ["handoff-1"],
      nextTurnAgentIds: ["agent-1"],
      extendsBeyondViewerAuthority: false,
    });
  });

  await assertContractCase("MEM-111/ADR-078: commit forwards only the selected exact command and projects pending truth", async () => {
    let release;
    const committed = [];
    const invalidated = [];
    const port = new CockpitMemoryCommandPort({
      collaboration: {

        // Returns the preview that the subsequent commit must fence against.
        async previewCuration() {
          return {
            recordId: "memory-1",
            verb: "contradict",
            atVersion: 3,
            permitted: true,
            deliversBefore: true,
            deliversAfter: false,
            invalidation: { snapshots: [], caches: [], handoffs: [], agents: [] },
            policyVersion: "memory-curation-v1",
            eventPosition: "42",
            previewToken: "preview-token-1",
          };
        },

        // Captures and pauses the committed curation to expose concurrency behavior.
        async curateMemory(command, observedAuthority) {
          committed.push({ command, authority: observedAuthority });
          await new Promise((resolve) => {
            release = resolve;
          });
          return { recordId: command.recordId };
        },

        // Supplies the version used by the commit precondition.
        async readMemory() {
          return { version: 3 };
        },
      },

      // Grants the fixture's authenticated human authority.
      async authorize() {
        return authority;
      },

      // Records cache invalidation after the curation settles.
      invalidate(projectId) {
        invalidated.push(projectId);
      },
    });
    await port.dispatch({
      tenantId: "local",
      subjectId: "human-1",
      command: previewCommand(),
    });
    await assert.rejects(
      port.dispatch({
        tenantId: "local",
        subjectId: "human-1",
        command: curationCommand({ policyVersion: "stale-policy" }),
      }),
      /MEMORY_PREVIEW_CHANGED/u,
    );

    const pending = port.dispatch({
      tenantId: "local",
      subjectId: "human-1",
      command: curationCommand(),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      port.decorate("project-1", inspector).memoryInspector.pendingActionHash,
      "preview-token-1",
    );
    assert.deepEqual(committed, [{
      command: {
        recordId: "memory-1",
        verb: "contradict",
        expectedHeadVersion: 3,
        idempotencyKey: "curation-command-1",
        previewToken: "preview-token-1",
      },
      authority,
    }]);
    release();
    assert.deepEqual(await pending, { commandId: "curation-command-1" });
    assert.equal(port.decorate("project-1", inspector).memoryInspector.preview, undefined);
    assert.deepEqual(invalidated, ["project-1", "project-1", "project-1"]);
  });

  await assertContractCase("MEM-111: the adapter refuses hidden verbs, non-human authority, and unrelated commands", async () => {
    const port = new CockpitMemoryCommandPort({
      collaboration: {

        // Proves unauthorized requests cannot reach collaboration reads.
        async previewCuration() {
          throw new Error("not called");
        },

        // Proves unauthorized requests cannot reach collaboration writes.
        async curateMemory() {
          throw new Error("not called");
        },

        // Proves authorization precedes memory lookup.
        async readMemory() {
          throw new Error("not called");
        },
      },

      // Grants only the expected human subject.
      async authorize(input) {
        return input.subjectId === "human-1" ? authority : undefined;
      },

      // No invalidation is expected in the rejected path.
      invalidate() {},
    });

    await assert.rejects(
      port.dispatch({
        tenantId: "local",
        subjectId: "human-1",
        command: previewCommand({ verb: "propose" }),
      }),
      /MEMORY_CURATION_VERB_INVALID/u,
    );
    await assert.rejects(
      port.dispatch({
        tenantId: "local",
        subjectId: "agent-1",
        command: previewCommand(),
      }),
      /RESOURCE_NOT_FOUND/u,
    );
    await assert.rejects(
      port.dispatch({
        tenantId: "local",
        subjectId: "human-1",
        command: {
          kind: "approvalDecision",
          approvalId: "approval-1",
          expectedVersion: 1,
          decision: "approve",
          idempotencyKey: "approval-command-1",
        },
      }),
      /COCKPIT_COMMAND_NOT_AVAILABLE/u,
    );
  });
}
