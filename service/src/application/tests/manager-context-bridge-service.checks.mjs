// Verifies revocable, project-bound Manager and consultation context capabilities.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ManagerContextBridgeService, ProjectReadContextBridgeService } from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run read-context, preparation, turn, memory, and Git authority contracts. */
export async function verifyContract() {
  // Consultation sessions expose only project-scoped read capabilities.
  await assertContractCase("ADR-234/PM-125: consultation evidence access is project-bound, revocable and read-only", async () => {
    let current = true, next = 0, release;
    let validation = async () => current;
    const bridge = new ProjectReadContextBridgeService({ tenantId: "tenant:1", nextId: () => String(++next),
      digest: () => "b".repeat(64), isCurrent: binding => validation(binding),
      capabilities: { issue: () => ({ bearerToken: `token-${next + 1}`, tokenDigest: `token-${next + 1}` }), matches: (candidate, expected) => candidate === expected } });
    const binding = { projectId: "project:1", projectRevision: 3, agentId: "agent:1", runtimeKind: "codex-cli",
      consultationId: "consultation:1", contextReceiptId: "receipt:1", round: 1, contextHash: "a".repeat(64) };
    const session = bridge.provision(binding);
    binding.projectId = "forged";
    assert.equal(bridge.authenticate(session.bearerToken).subjectId, session.subjectId);
    const authority = await bridge.authority(session.subjectId);
    assert.equal(authority.corpus.projectId, "project:1");
    assert.equal(authority.corpus.repositoryScope, "project");
    assert.equal(authority.corpus.workspaceRoot, undefined);
    assert.equal(authority.corpus.rootContextReceiptId, "receipt:1");
    assert.equal(authority.memory.actorKind, "agent");
    assert.equal(bridge.command, undefined);
    assert.equal(await bridge.authority("manager-context:1"), undefined);
    current = false;
    await assert.rejects(bridge.authority(session.subjectId), /PROJECT_READ_CONTEXT_AUTHORITY_CHANGED/u);
    current = true;
    validation = () => new Promise(resolve => { release = resolve; });
    const pending = bridge.authority(session.subjectId);
    bridge.revoke(session.subjectId);
    release(true);
    await assert.rejects(pending, /PROJECT_READ_CONTEXT_AUTHORITY_CHANGED/u);
    assert.equal(bridge.authenticate(session.bearerToken), null);
    assert.throws(() => bridge.provision({ ...binding, round: 0 }), /PROJECT_READ_CONTEXT_INVALID/u);
  });
  // The remaining cases share one immutable Manager binding and turn receipt.
  const binding = { projectId: "project:1", projectRevision: 3, agentId: "lead:1",
    workspaceRoot: "C:/manager", runtimeKind: "codex-cli", configuredModel: "model" };
  const turn = { sourceMessageId: "message:1", attemptId: "turn:1", contextReceiptId: "receipt:1",
    contextReceiptHash: "a".repeat(64), inputAttachments: [] };

  await assertContractCase("PM-124/125: repeat status hints follow fresh authority, runtime and recovery reads, scoped to one turn", async () => {
    let next = 0, calls = 0, current = true, phase = "starting", recovery = "retry";
    const diagnostics = [];
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => String(++next),
      digest: value => createHash("sha256").update(value).digest("hex"), isCurrent: async () => current,
      capabilities: { issue: () => ({ bearerToken: "token", tokenDigest: "token" }), matches: (a, b) => a === b },
      command: async (_authority, _turn, command, input) => {
        calls++;
        if (command !== "get_work") return { status: "ok" };
        if (input.arguments.section) return { page: calls };
        return { work: { id: input.arguments.workItemId, version: 9, title: "private-title" },
          execution: { status: phase }, recovery: { next: recovery } };
      } });
    const { subjectId } = bridge.provision(binding);
    await bridge.activate(subjectId, turn);
    const read = (workItemId = "t1", section) => bridge.command(subjectId, "get_work",
      { arguments: { workItemId, section } }, undefined, { record: event => diagnostics.push(event) });
    assert.equal((await read()).unchangedSincePreviousRead, undefined);
    assert.equal((await read("t2")).unchangedSincePreviousRead, undefined);
    const same = await read();
    assert.equal(same.unchangedSincePreviousRead, true);
    assert.equal(same.work.title, "private-title");
    assert.equal(calls, 3, "all three calls reached the authority-checked handler");
    assert.equal(diagnostics.filter(event => event.code === "MANAGER_MCP_STATUS_UNCHANGED").length, 1);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-title/u);
    phase = "working";
    assert.equal((await read()).unchangedSincePreviousRead, undefined);
    recovery = "handover";
    assert.equal((await read()).unchangedSincePreviousRead, undefined);
    assert.deepEqual(await read("t1", "checkout"), { page: 6 });
    await bridge.command(subjectId, "retry_work", {});
    assert.equal((await read()).unchangedSincePreviousRead, undefined);
    phase = "unavailable";
    await read();
    assert.equal((await read()).unchangedSincePreviousRead, undefined);
    phase = "working";
    await read();
    bridge.deactivate(subjectId, turn.attemptId);
    await bridge.activate(subjectId, turn);
    assert.equal((await read()).unchangedSincePreviousRead, undefined, "a new activation starts fresh");
    current = false;
    await assert.rejects(read(), /AUTHORITY_CHANGED/u);
  });

  await assertContractCase("P10DUALAGENTBR-01/PM-124/125: human session reads and forwards with its exact runtime proof but has no project effect grant", async () => {
    let next = 0;
    const calls = [], digest = value => createHash("sha256").update(value).digest("hex");
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => String(++next), digest,
      isCurrent: async () => true,
      capabilities: { issue: () => ({ bearerToken: "token", tokenDigest: "token" }), matches: (a, b) => a === b },
      command: async (...args) => { calls.push(args); return { status: "queued" }; } });
    const human = bridge.provision({ ...binding, sessionKind: "human" });
    const project = bridge.provision(binding);
    await bridge.activate(human.subjectId, turn);
    await bridge.activate(project.subjectId, { ...turn, attemptId: "project-turn" });
    assert.equal((await bridge.authority(human.subjectId)).sessionKind, "human");
    assert.equal((await bridge.commandAuthority(human.subjectId)).sessionKind, "human");
    assert.equal(await bridge.gitUpstreamAuthority(human.subjectId), undefined);
    assert.ok(await bridge.gitUpstreamAuthority(project.subjectId));
    const envelope = { requestId: "handoff", arguments: { summary: "Implement the human's requested change" } };
    const native = { tenantId: "tenant:1", projectId: binding.projectId, taskId: `manager:${binding.agentId}:human`,
      attemptId: `manager:3:${binding.agentId}:mcp-v1:human`, workReceiptId: "manager-receipt:3:human" };
    await bridge.command(human.subjectId, "get_work", { requestId: "read", arguments: {} });
    await bridge.command(human.subjectId, "forward_to_project", envelope, { binding: native, requestDigest: "c".repeat(64) });
    assert.equal(calls[1][0].sessionKind, "human");
    assert.deepEqual(calls[1][4].binding, native);
    assert.equal(calls[1][4].requestIdentityHash, digest(JSON.stringify([native, "POST", "/agent/v1/manager/forward_to_project", "handoff"])));
    for (const command of ["delegate_work", "retry_work", "accept_work", "stop_work", "plan_edit", "design_write", "ask_human"]) {
      await assert.rejects(bridge.command(human.subjectId, command, envelope), /PROJECT_SESSION_REQUIRED/);
    }
    await assert.rejects(bridge.command(project.subjectId, "forward_to_project", envelope), /HUMAN_SESSION_REQUIRED/);
    await assert.rejects(bridge.command(human.subjectId, "forward_to_project", envelope,
      { binding: { ...native, taskId: `manager:${binding.agentId}` }, requestDigest: "c".repeat(64) }), /RUNTIME_BINDING_INVALID/);
    assert.equal(calls.length, 2);
    const grant = await bridge.commandAuthority(human.subjectId);
    bridge.deactivate(human.subjectId, turn.attemptId);
    await assert.rejects(grant.validate(), /AUTHORITY_CHANGED/);
    assert.ok(await bridge.gitUpstreamAuthority(project.subjectId), "human deactivation leaves project authority intact");
  });

  await assertContractCase("P10MANAGERMCPJOURNAL-01/PM-124/125: exact Manager runtime proof never borrows turn identity or a supplied authority", async () => {
    let current = true;
    const calls = [], digest = value => createHash("sha256").update(value).digest("hex");
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => "proof", digest,
      isCurrent: async () => current,
      capabilities: { issue: () => ({ bearerToken: "token", tokenDigest: "token" }), matches: (a, b) => a === b },
      command: async (...args) => { calls.push(args); return { status: "recorded" }; } });
    const session = bridge.provision(binding);
    const runtime = { tenantId: "tenant:1", projectId: binding.projectId, taskId: `manager:${binding.agentId}`,
      attemptId: `manager:3:${binding.agentId}:mcp-v1`, workReceiptId: "manager-receipt:3" };
    const input = { requestId: " request:exact ", arguments: {} }, requestDigest = "c".repeat(64);
    await assert.rejects(bridge.command(session.subjectId, "delegate_work", input, { binding: runtime, requestDigest }), /AUTHORITY_CHANGED/);
    await bridge.activate(session.subjectId, turn);
    await bridge.command(session.subjectId, "delegate_work", input, { binding: runtime, requestDigest });
    assert.equal(calls[0][0].attemptId, turn.attemptId);
    assert.deepEqual(calls[0][4], { kind: "managerCommand", binding: runtime, requestDigest,
      requestIdentityHash: digest(JSON.stringify([runtime, "POST", "/agent/v1/manager/delegate_work", input.requestId])) });
    for (const key of Object.keys(runtime)) {
      await assert.rejects(bridge.command(session.subjectId, "delegate_work", input,
        { binding: { ...runtime, [key]: "forged" }, requestDigest }), /RUNTIME_BINDING_INVALID/);
    }
    for (const changed of [{ ...runtime, extra: "not-authority" }, { ...runtime, attemptId: turn.attemptId }]) {
      await assert.rejects(bridge.command(session.subjectId, "delegate_work", input, { binding: changed, requestDigest }), /RUNTIME_BINDING_INVALID/);
    }
    await assert.rejects(bridge.command(session.subjectId, "list_work", input, { binding: runtime, requestDigest }), /RUNTIME_BINDING_INVALID/);
    await assert.rejects(bridge.command(session.subjectId, "delegate_work", input, { binding: runtime, requestDigest: "bad" }), /RUNTIME_BINDING_INVALID/);
    current = false;
    await assert.rejects(bridge.command(session.subjectId, "delegate_work", input, { binding: runtime, requestDigest }), /AUTHORITY_CHANGED/);
    assert.equal(calls.length, 1, "untrusted or obsolete bindings never enter command journaling");
  });

  // Preparation can inspect configuration but cannot use turn-scoped capabilities.
  await assertContractCase("ADR-239/FR-RUNTIME-008/009: Manager preparation reads configuration without acquiring execution authority", async () => {
    let active = false, preparing = true, release;
    let validateConfiguration = async () => preparing;
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => "1", digest: value => value,
      isCurrent: async () => active, isConfigurationCurrent: () => validateConfiguration(),
      capabilities: { issue: () => ({ bearerToken: "token", tokenDigest: "token" }), matches: (candidate, expected) => candidate === expected } });
    const session = bridge.provision(binding);
    assert.equal(bridge.authenticateMcp(session.bearerToken).subjectId, session.subjectId);
    assert.equal(await bridge.configurationProject(session.subjectId), binding.projectId);
    assert.equal(bridge.authenticate(session.bearerToken), null);
    await assert.rejects(bridge.activate(session.subjectId, turn), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    await assert.rejects(bridge.authority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    await assert.rejects(bridge.gitUpstreamAuthority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    preparing = false;
    assert.equal(await bridge.configurationProject(session.subjectId), undefined);
    active = true;
    await bridge.activate(session.subjectId, turn);
    assert.equal((await bridge.authority(session.subjectId)).corpus.projectId, binding.projectId);
    validateConfiguration = () => new Promise(resolve => { release = resolve; });
    const pending = bridge.configurationProject(session.subjectId);
    bridge.revoke(session.subjectId);
    release(true);
    assert.equal(await pending, undefined, "revocation during validation cannot restore configuration access");
    assert.equal(bridge.authenticateMcp(session.bearerToken), null);
  });

  // Activation binds memory and corpus access to one exact turn.
  await assertContractCase("ADR-151/MEM-103: Manager memory authority is exact, turn-fenced and revocable", async () => {
    let current = true;
    let next = 0;
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => String(++next),
      digest: () => "b".repeat(64), isCurrent: async (candidate) => current && candidate.projectRevision === 3,
      capabilities: { issue: () => ({ bearerToken: `token-${next + 1}`, tokenDigest: `token-${next + 1}` }), matches: (candidate, expected) => candidate === expected } });
    const session = bridge.provision(binding);
    assert.equal(bridge.authenticate(session.bearerToken), null);
    await assert.rejects(bridge.authority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    assert.equal(await bridge.authority("agent-attempt:1"), undefined);
    await bridge.activate(session.subjectId, turn);
    assert.equal(bridge.authenticate(session.bearerToken).subjectId, session.subjectId);
    const authority = await bridge.authority(session.subjectId);
    assert.equal(authority.corpus.projectId, binding.projectId);
    assert.equal(authority.corpus.repositoryScope, "project");
    assert.equal(authority.corpus.workspaceRoot, undefined, "conversation directory is never the repository authority");
    assert.equal(authority.corpus.workItemId, turn.sourceMessageId);
    assert.equal(authority.corpus.rootContextReceiptId, turn.contextReceiptId);
    assert.equal(authority.memory.actorId, binding.agentId);
    assert.equal(authority.memory.actorKind, "agent");
    await assert.rejects(bridge.activate(session.subjectId, { ...turn, attemptId: "turn:2" }), /AUTHORITY_CHANGED/);
    bridge.deactivate(session.subjectId, "wrong-turn");
    assert.ok(await bridge.authority(session.subjectId));
    current = false;
    await assert.rejects(bridge.authority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    current = true;
    bridge.deactivate(session.subjectId, turn.attemptId);
    assert.equal(bridge.authenticate(session.bearerToken), null);
    await bridge.activate(session.subjectId, { ...turn, attemptId: "turn:2" });
    bridge.revoke(session.subjectId);
    assert.equal(bridge.authenticate(session.bearerToken), null);
    await assert.rejects(bridge.authority(session.subjectId), /AUTHORITY_CHANGED/);
  });

  // A late validation result cannot revive a capability revoked while validation waited.
  await assertContractCase("ADR-151: revocation during Manager authority validation cannot resurrect a session", async () => {
    let release;
    const bridge = new ManagerContextBridgeService({ tenantId: "t", nextId: () => "1", digest: (v) => v,
      isCurrent: () => new Promise((resolve) => { release = resolve; }),
      capabilities: { issue: () => ({ bearerToken: "token", tokenDigest: "digest" }), matches: () => true } });
    const session = bridge.provision(binding);
    const activation = bridge.activate(session.subjectId, turn);
    bridge.revoke(session.subjectId);
    release(true);
    await assert.rejects(activation, /AUTHORITY_CHANGED/);
    assert.equal(bridge.authenticate("token"), null);
  });

  // Git refresh authority is revalidated at effect time and contains no workspace secret.
  await assertContractCase("PM-125/FR-GIT-001: local-source refresh authority is Manager-only, exact-turn and effect-time fenced", async () => {
    let current = true;
    let validation;
    let next = 0;
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => String(++next), digest: (v) => v,
      isCurrent: async () => validation === undefined ? current : validation(),
      capabilities: { issue: () => ({ bearerToken: "private-token", tokenDigest: "digest" }), matches: () => true } });
    assert.equal(await bridge.gitUpstreamAuthority("agent-attempt:1"), undefined);
    const session = bridge.provision(binding);
    await assert.rejects(bridge.gitUpstreamAuthority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    await bridge.activate(session.subjectId, turn);
    const authority = await bridge.gitUpstreamAuthority(session.subjectId);
    assert.deepEqual(Object.fromEntries(Object.entries(authority).filter(([key]) => key !== "validate")), {
      tenantId: "tenant:1", subjectId: session.subjectId, projectId: binding.projectId, actorId: binding.agentId,
      attemptId: turn.attemptId, sourceMessageId: turn.sourceMessageId, turnId: "2",
      correlationId: `manager-context:${turn.attemptId}`, classification: ["internal"],
    });
    assert.doesNotMatch(JSON.stringify(authority), /workspaceRoot|C:\/manager|private-token|configuredModel|corpus|memory/);
    await authority.validate();
    current = false;
    await assert.rejects(authority.validate(), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    current = true;
    bridge.deactivate(session.subjectId, turn.attemptId);
    await assert.rejects(authority.validate(), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    await bridge.activate(session.subjectId, { ...turn, attemptId: "turn:2" });
    await assert.rejects(authority.validate(), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    const nextAuthority = await bridge.gitUpstreamAuthority(session.subjectId);
    assert.notEqual(nextAuthority.turnId, authority.turnId, "each activation gets a separate desktop lease identity");
    let release;
    validation = () => new Promise((resolve) => { release = resolve; });
    const checking = nextAuthority.validate();
    bridge.revoke(session.subjectId);
    release(true);
    await assert.rejects(checking, /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
    assert.equal(bridge.authenticate("private-token"), null);
    await assert.rejects(bridge.gitUpstreamAuthority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
  });
}
