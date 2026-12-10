/** Remote session file persistence with committed event cursors and immutable route authority. */

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileRemoteAgentBackendSessionStore,
} from "../../../../dist/infrastructure/remote/index.js";
import { FakeAgentBackend, agentTaskManifest } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify restart recovery, optimistic versions and refusal of request collisions or lease drift. */
export async function verifyContract() {

  /** Start a fake task session and bind it to a deterministic remote route and request receipt. */
  async function sessionRecord() {
    const manifest = agentTaskManifest();
    const request = {
      requestId: "request-file-store",
      idempotencyKey: "idempotency-file-store",
      capabilityId: "fake-native-coding-agent",
      binding: {
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "task-1",
        attemptId: "attempt-1",
        workReceiptId: "receipt-1",
      },
      receipt: {
        contextReceiptId: manifest.contextReceiptId,
        correlationId: "correlation-1",
        causationId: "event-1",
      },
      manifest,
      instruction: "Complete the bounded task.",
      instructionDigest: `sha256:${"c".repeat(64)}`,
    };
    const session = await new FakeAgentBackend().start(request);
    return {
      session,
      route: {
        organizationId: "org-1",
        projectId: "project-1",
        workerNodeId: "node-1",
        workerPeerId: "peer-1",
        runtimeId: "fake-runtime",
        leaseId: "lease-1",
        leaseGeneration: 1,
        contextGrantSha256: `sha256:${"a".repeat(64)}`,
        capabilityId: "fake-native-coding-agent",
        runtimeConfigurationSha256: `sha256:${"b".repeat(64)}`,
      },
      requestId: request.requestId,
      requestIdempotencyKey: request.idempotencyKey,
      lastCommittedEventSequence: 0,
      version: 1,
    };
  }
  await assertContractCase("FR-REMOTE-007: remote AgentBackend session and committed event cursor survive restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-sessions-"));
    const path = join(root, "sessions.json");
    const record = await sessionRecord();
    const first = new FileRemoteAgentBackendSessionStore(path);
    assert.equal(await first.create(record), "saved");
    assert.equal(await first.create(record), "duplicate");
    const advanced = {
      ...record,
      lastCommittedEventSequence: 7,
      version: 2,
    };
    assert.equal(await first.save({ record: advanced, expectedVersion: 1 }), "saved");

    const reopened = new FileRemoteAgentBackendSessionStore(path);
    assert.deepEqual(await reopened.load(record.session.sessionId), advanced);
    assert.deepEqual(await reopened.loadByRequest({
      requestId: record.requestId,
      idempotencyKey: record.requestIdempotencyKey,
    }), advanced);
    assert.equal(await reopened.save({
      record: { ...advanced, version: 3 },
      expectedVersion: 1,
    }), "versionConflict");
  });

  await assertContractCase("FR-REMOTE-003/007: request collisions and authority drift fail closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-sessions-"));
    const store = new FileRemoteAgentBackendSessionStore(join(root, "sessions.json"));
    const record = await sessionRecord();
    assert.equal(await store.create(record), "saved");
    assert.equal(await store.create({
      ...record,
      requestIdempotencyKey: "changed-idempotency",
    }), "conflict");
    await assert.rejects(store.save({
      record: {
        ...record,
        route: { ...record.route, leaseGeneration: 2 },
        version: 2,
      },
      expectedVersion: 1,
    }), /REMOTE_AGENT_SESSION_MUTATION_INVALID/);
  });
}
