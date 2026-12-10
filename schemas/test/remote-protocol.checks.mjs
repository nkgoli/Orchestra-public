/** Checks the frozen remote protobuf surface, field numbers, and backend-neutral capability metadata. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates protocol structure and round-trip encoding; signature bytes are fixtures, not cryptographic verification. */
export async function verifyContract() {
  // P9-02 — versioned remote protocol contract (FR-REMOTE-003/009).

  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(
    join(here, "../remote/v1/orchestra_remote.proto"),
    "utf8",
  );
  const { root } = protobuf.parse(source, { keepCase: true });
  root.resolveAll();
  const namespace = "orchestra.remote.v1";

  /** Looks up a message type in the versioned remote protocol namespace. */
  const type = (name) => root.lookupType(`${namespace}.${name}`);

  /** Looks up an enum in the versioned remote protocol namespace. */
  const enumType = (name) => root.lookupEnum(`${namespace}.${name}`);

  /** Projects message field names to wire numbers for compatibility assertions. */
  const fieldNumbers = (name) =>
    Object.fromEntries(
      Object.entries(type(name).fields).map(([fieldName, field]) => [
        fieldName,
        field.id,
      ]),
    );

  await assertContractCase("contract parses as protobuf package v1", () => {
    assert.equal(root.lookup(namespace).name, "v1");
    assert.match(source, /^syntax = "proto3";/m);
    assert.match(source, /^package orchestra\.remote\.v1;/m);
  });

  await assertContractCase("every enum reserves zero for an unknown value", () => {
    for (const name of [
      "MessageKind",
      "ReceiptDisposition",
      "OperatingSystem",
      "RuntimeReadiness",
      "ProjectContextMode",
      "AgentOutputKind",
      "TaskNotificationKind",
      "ContentPackageKind",
      "ContentEntryKind",
    ]) {
      const values = enumType(name).values;
      const zeroName = Object.keys(values).find((key) => values[key] === 0);
      assert.ok(zeroName, `${name} must define numeric zero`);
      assert.match(zeroName, /UNKNOWN$/, `${name} zero must be UNKNOWN`);
    }
  });

  await assertContractCase("envelope wire numbers and signed authority fields are frozen", () => {
    assert.deepEqual(fieldNumbers("Envelope"), {
      message_id: 1,
      idempotency_key: 2,
      organization_id: 3,
      project_id: 4,
      sender_peer_id: 5,
      recipient_peer_id: 6,
      correlation_id: 7,
      causation_id: 8,
      sender_sequence: 9,
      issued_at_unix_ms: 10,
      expires_at_unix_ms: 11,
      protocol_version: 12,
      authorization_token: 13,
      message_kind: 14,
      payload: 15,
      payload_sha256: 16,
      signing_key_id: 17,
      signature: 18,
    });
  });

  await assertContractCase("required control and content payload contracts exist", () => {
    for (const name of [
      "NodeHello",
      "CapabilityAdvertisement",
      "TaskOffer",
      "TaskAccepted",
      "TaskDeclined",
      "LeaseGranted",
      "LeaseRenewed",
      "LeaseRevoked",
      "ProjectContextGranted",
      "ContextExpansionRequested",
      "ContextExpansionGranted",
      "ContextExpansionDenied",
      "WorkStarted",
      "AgentOutputEvent",
      "TaskNotification",
      "ManagerAnswer",
      "DiscussionTurnOffer",
      "DiscussionTurnSubmitted",
      "CheckpointCreated",
      "Heartbeat",
      "AttemptCancelled",
      "ContentManifest",
      "ContentManifestOffered",
      "ContentChunkRequested",
      "ContentChunkCommitted",
      "ResultPackageSubmitted",
    ]) {
      assert.equal(type(name).name, name);
    }
  });

  await assertContractCase("context modes include Manager-authored partial, full, Git-native, and incremental", () => {
    assert.deepEqual({ ...enumType("ProjectContextMode").values }, {
      PROJECT_CONTEXT_MODE_UNKNOWN: 0,
      PROJECT_CONTEXT_MODE_PARTIAL: 1,
      PROJECT_CONTEXT_MODE_FULL_PROJECT: 2,
      PROJECT_CONTEXT_MODE_GIT_NATIVE: 3,
      PROJECT_CONTEXT_MODE_INCREMENTAL: 4,
    });
    assert.equal(type("ProjectContextGranted").fields.mode.id, 5);
    assert.equal(type("ProjectContextGranted").fields.lease.resolvedType.name, "LeaseCoordinates");
  });

  await assertContractCase("runtime capability is AgentBackend-neutral and supports readiness truth", () => {
    const fields = type("AgentRuntimeCapability").fields;
    assert.ok(fields.agent_backend_contract_version);
    assert.ok(fields.executable_identity_sha256);
    assert.ok(fields.skill_ids);
    assert.ok(fields.tool_capabilities);
    assert.ok(fields.readiness);
    for (const forbidden of ["acp", "codex", "claude", "ollama", "provider_api_key"])
      assert.equal(fields[forbidden], undefined);
  });

  await assertContractCase("task terminal protocol exposes only question, blocked, and completion", () => {
    assert.deepEqual({ ...enumType("TaskNotificationKind").values }, {
      TASK_NOTIFICATION_KIND_UNKNOWN: 0,
      TASK_NOTIFICATION_KIND_QUESTION: 1,
      TASK_NOTIFICATION_KIND_BLOCKED: 2,
      TASK_NOTIFICATION_KIND_COMPLETION: 3,
    });
  });

  await assertContractCase("content is separately manifest-bound and chunk-addressed", () => {
    const manifest = type("ContentManifest").fields;
    assert.ok(manifest.manifest_sha256);
    assert.ok(manifest.issuer_signature);
    assert.ok(manifest.attempt);
    assert.ok(manifest.lease);
    assert.ok(manifest.entries.repeated);
    const chunk = type("ContentChunkCommitted").fields;
    assert.deepEqual(Object.keys(chunk), [
      "manifest_id",
      "content_sha256",
      "chunk_sha256",
      "chunk_index",
      "chunk_bytes",
    ]);
  });

  await assertContractCase("envelope round trips signed origin-to-worker control data", () => {
    const Envelope = type("Envelope");
    const value = {
      message_id: "message-1",
      idempotency_key: "idem-1",
      organization_id: "organization-1",
      project_id: "project-1",
      sender_peer_id: "origin-peer",
      recipient_peer_id: "worker-peer",
      correlation_id: "correlation-1",
      causation_id: "command-1",
      sender_sequence: 17,
      issued_at_unix_ms: 1000,
      expires_at_unix_ms: 2000,
      protocol_version: { major: 1, minor: 0 },
      authorization_token: Uint8Array.from([1, 2, 3]),
      message_kind: enumType("MessageKind").values.MESSAGE_KIND_TASK_OFFER,
      payload: Uint8Array.from([4, 5]),
      payload_sha256: Uint8Array.from([6, 7]),
      signing_key_id: "origin-signing-key-1",
      signature: Uint8Array.from([8, 9]),
    };
    assert.equal(Envelope.verify(value), null);
    const decoded = Envelope.decode(Envelope.encode(value).finish());
    const plain = Envelope.toObject(decoded, {
      longs: String,
      enums: String,
      bytes: Array,
    });
    assert.equal(plain.message_id, value.message_id);
    assert.equal(plain.sender_sequence, "17");
    assert.equal(plain.message_kind, "MESSAGE_KIND_TASK_OFFER");
    assert.deepEqual(plain.authorization_token, [1, 2, 3]);
  });

  await assertContractCase("unknown decision-bearing enum numbers survive decoding for fail-closed handling", () => {
    const Envelope = type("Envelope");
    const decoded = Envelope.decode(
      Envelope.encode({
        message_id: "future-message",
        message_kind: 65000,
      }).finish(),
    );
    assert.equal(decoded.message_kind, 65000);
  });

  await assertContractCase("worker collaboration protocols and authority-bearing requests are absent", () => {
    for (const forbidden of [
      "DelegationRequest",
      "WorkerCollaboration",
      "WorkerDiscoveryRequest",
      "WorkerAssignmentRequest",
      "WorkerMergeRequest",
      "ConsensusRequest",
    ]) {
      assert.throws(() => type(forbidden), /no such type/i);
      assert.doesNotMatch(source, new RegExp(`message\\s+${forbidden}\\b`));
    }
  });
}
