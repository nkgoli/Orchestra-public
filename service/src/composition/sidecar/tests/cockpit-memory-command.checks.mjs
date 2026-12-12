// Verifies cockpit memory preview and curation commands through composed services.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { FakeMcpConnections, FakeProjectRegistryFactory } from "../../../../../testkit/src/index.mjs";
import { CockpitMemoryCommandPort } from "../../../../dist/composition/sidecar/cockpit-memory-command.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await verifyMemoryComponentSwitch();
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

/** Use the live Settings and chat routes to verify the context supplied to new Manager turns. */
async function verifyMemoryComponentSwitch() {
  await assertContractCase("MEM-103/FR-TOOL-001: changing memory provider updates fresh briefs and preserves accepted local notes", { timeout: 20000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-memory-component-"));
    const projectId = "switch-memory", content = "Release notes should include a canary section.";
    const turns = [], connections = new FakeMcpConnections();
    let dependencies;
    const rejected = Promise.withResolvers();
    const runtime = await startSidecar({ dataRoot, mcpConnections: connections, workExecutorFactory: async ports => {
      dependencies = ports;
      return { managerTurns: { prepare: async () => {}, decide: async turn => {
        const rejection = turn.projectContext.commandReceipts.find(receipt => receipt.action === "memoryWrite" && receipt.status === "rejected");
        if (rejection) rejected.resolve(rejection);
        turns.push({ memory: turn.projectContext.projectMemory, selected: JSON.parse(turn.preparedMcpOverview).knowledge.memory,
          sourceMessageId: turn.sourceMessageId, contextReceiptId: turn.contextReceiptId, contextReceiptHash: turn.contextReceiptHash });
        const memoryWrites = turns.length === 1 ? [{ key: "convention-release-notes", content }]
          : turn.trigger === "humanMessage" && turn.conversation.at(-1)?.content === "Try to save another note."
            ? [{ key: "another-note", content: "This note should never reach the local store." }] : [];
        return { kind: "conversation", reply: "Checked the release notes.", memoryWrites };
      } } };
    } });
    t.after(async () => { await runtime.close(); await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const request = async (path, payload, status = 200) => {
      const response = await fetch("http://127.0.0.1:" + runtime.port + path, {
        method: payload ? "POST" : "GET",
        headers: { "x-orchestra-session": runtime.sessionToken, ...(payload ? { "content-type": "application/json", "idempotency-key": payload.idempotencyKey } : {}) },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    };
    const factory = new FakeProjectRegistryFactory();
    const registry = (await request("/projects")).registry;
    await request("/projects", { project: factory.project({ id: projectId, team: factory.team({ consultants: [] }) }),
      expectedVersion: registry.version, idempotencyKey: "create-switch-memory" }, 201);
    const cockpit = async () => (await request("/client/cockpit?projectId=" + projectId)).projection;
    const chat = async key => {
      const project = await cockpit();
      const sent = await request("/phase3/channels/" + project.selectedChannelId + "/messages", {
        projectId, expectedVersion: project.selectedChannelVersion, idempotencyKey: key, content: "What is the release notes canary convention?",
      }, 202);
      const turnId = sent.channel.messages.at(-1).messageId;
      for (let i = 0; i < 200; i++) {
        const latest = await cockpit();
        if (latest.memoryInspector?.turnId === turnId && latest.memoryInspector.current.length === 1 &&
            turns.length > 0 && latest.selectedChannelVersion > sent.channel.version) return latest.memoryInspector;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("Timed out waiting for committed Manager memory and response: " + key);
    };
    await chat("write-note");
    const saved = (await chat("before-switch")).current[0];
    assert.equal(saved.content, content);
    const intelligence = () => request("/projects/" + projectId + "/intelligence");
    const priorTurns = turns.length;
    assert.ok((await intelligence()).facts.some(item => item.topic === "convention" && item.detail === content));
    assert.equal(turns.length, priorTurns, "reading knowledge never wakes the Agent");
    assert.ok(turns.at(-1).selected.some(note => note.recordId === saved.recordId));
    const { connections: [remote] } = await request("/settings/mcp", {
      expectedVersion: 0, idempotencyKey: "connect-memory", enabled: true, url: "https://memory.example.test/mcp",
    });
    const project = await dependencies.loadProject(projectId), prior = turns.at(-1);
    const session = dependencies.managerContextBridge.provision({ projectId, projectRevision: project.revision,
      agentId: project.team.manager.id, workspaceRoot: dataRoot, runtimeKind: "codex-cli" });
    await dependencies.managerContextBridge.activate(session.subjectId, { sourceMessageId: prior.sourceMessageId,
      attemptId: "memory-component-fetch", contextReceiptId: prior.contextReceiptId, contextReceiptHash: prior.contextReceiptHash, inputAttachments: [] });
    try {
      const corpus = async (operation, payload) => {
        const response = await fetch(dependencies.agentBridgeEndpoint() + "/agent/v1/corpus/" + operation, { method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + session.bearerToken }, body: JSON.stringify(payload) });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      };
      const search = await corpus("search", { idempotencyKey: "prior-search", text: content, sourceKinds: ["projectMemory"],
        canonicalObjectIds: [saved.recordId], resultLimit: 1, maxTokens: 2048 });
      assert.equal(search.results[0]?.source.canonicalObjectId, saved.recordId);
      await request("/settings/mcp/components/memory/provider", { expectedVersion: 1, connectionId: remote.id, idempotencyKey: "select-memory" });
      const recovered = await corpus("fetch", { idempotencyKey: "old-ref", searchOperationId: search.operationId, resultId: search.results[0].resultId });
      assert.equal(recovered.receipt.rootContextReceiptId, prior.contextReceiptId);
      assert.ok(recovered.body.includes(content));
    } finally { dependencies.managerContextBridge.revoke(session.subjectId); }
    assert.ok(!(await intelligence()).facts.some(item => item.detail === content), "external memory does not present built-in notes as current");
    const inspector = await chat("after-switch");
    const replaced = turns.at(-1);
    assert.ok(replaced.memory.some(note => note.factKind === "project"), "canonical project observations remain available");
    assert.ok(!replaced.memory.some(note => note.recordId === saved.recordId));
    assert.ok(!replaced.selected.some(note => note.recordId === saved.recordId));
    assert.equal(inspector.current.find(note => note.recordId === saved.recordId)?.content, content, "the human can inspect the original note");
    assert.equal(connections.calls.filter(call => call.operation === "request").length, 0, "switching never transfers local notes");
    await request("/settings/mcp/components/memory/provider", { expectedVersion: 2, connectionId: null, idempotencyKey: "restore-memory" });
    await chat("after-restore");
    assert.ok((await intelligence()).facts.some(item => item.detail === content));
    assert.ok(turns.at(-1).selected.some(note => note.recordId === saved.recordId && note.content === content));
    await request("/settings/mcp/components/memory/provider", { expectedVersion: 3, connectionId: remote.id, idempotencyKey: "select-memory-again" });
    const current = await cockpit();
    await request("/phase3/channels/" + current.selectedChannelId + "/messages", { projectId,
      expectedVersion: current.selectedChannelVersion, idempotencyKey: "legacy-write", content: "Try to save another note." }, 202);
    assert.equal((await rejected.promise).reasonCode, "MCP_MEMORY_PROVIDER_SELECTED");
    assert.deepEqual((await cockpit()).memoryInspector.current.map(note => note.recordId), [saved.recordId]);
  });
}
