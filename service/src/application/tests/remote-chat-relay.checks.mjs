/** ADR-345 deterministic pairing, authority and uncertain-effect checks; no real network or wall-clock waits. */
import assert from "node:assert/strict";
import { RemoteChatRelay } from "../../../dist/application/remote-chat-relay.js";
import { FakeRemoteChatClock, FakeRemoteChatIds, FakeRemoteChatSecrets } from "../../../../testkit/src/fake-remote-chat.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

function fixture(limits = {}) {
  const clock = new FakeRemoteChatClock(1_700_000_000_000);
  const relay = new RemoteChatRelay({ clock, ids: new FakeRemoteChatIds(), secrets: new FakeRemoteChatSecrets(), limits });
  const computer = relay.enroll({ installationId: "installation-one", label: "My computer" });
  const pairing = relay.issuePairing(computer.computerId, computer.computerToken, "project-one");
  const session = relay.redeem(pairing.pairingToken);
  return { clock, relay, computer, session };
}
const errorCode = code => error => error.code === code;
const send = requestId => ({ requestId, operation: "send", payload: { expectedVersion: 7, idempotencyKey: "original-command-key", content: "fixture message" } });

/** Verify only relay safety; local-service execution qualification is separately owned. */
export async function verifyContract() {
  await assertContractCase("UI-174/NFR-REL-001: image reads release receipts and expire with a certain read failure", async () => {
    const { relay, clock, computer, session } = fixture({ maxCommandsPerSession: 1 });
    try {
      for (let index = 0; index < 3; index++) {
        const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
        const response = relay.submit(session.sessionToken, { requestId: "repeatable-image-read", operation: "image", payload: { imageId: "image-one", offset: 0 } });
        const [delivery] = await poll;
        assert.equal(delivery.projectId, session.projectId);
        relay.complete(computer.computerId, computer.computerToken, "connection-one", { sessionId: session.sessionId, requestId: delivery.requestId, status: 200, body: { bounded: true } });
        assert.equal((await response).body.bounded, true);
      }
      const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const response = assert.rejects(relay.submit(session.sessionToken, { requestId: "expired-image", operation: "image", payload: { imageId: "image-one", offset: 0 } }), errorCode("REMOTE_CHAT_REQUEST_EXPIRED"));
      await poll; clock.advanceBy(15_000); await response;
      const mutationPoll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const mutation = relay.submit(session.sessionToken, send("first-mutation"));
      const [delivery] = await mutationPoll;
      relay.complete(computer.computerId, computer.computerToken, "connection-one", { sessionId: session.sessionId, requestId: delivery.requestId, status: 202, body: { accepted: true } });
      assert.equal((await mutation).status, 202, "image reads did not consume mutation capacity");
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });

  await assertContractCase("FR-REMOTE-010: pairing is one-use, expires, and binds the desktop-selected project", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      assert.equal(session.projectId, "project-one");
      const pairing = relay.issuePairing(computer.computerId, computer.computerToken, "project-two");
      assert.equal(relay.redeem(pairing.pairingToken).projectId, "project-two");
      assert.throws(() => relay.redeem(pairing.pairingToken), errorCode("PAIRING_INVALID_OR_EXPIRED"));
      const expired = relay.issuePairing(computer.computerId, computer.computerToken, "project-three");
      clock.advanceBy(120_000);
      assert.throws(() => relay.redeem(expired.pairingToken), errorCode("PAIRING_INVALID_OR_EXPIRED"));
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-SEC-001: computer/session audiences cannot cross installations or projects", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      const other = relay.enroll({ installationId: "installation-two", label: "Other computer" });
      assert.throws(() => relay.issuePairing(other.computerId, computer.computerToken, "project-two"), errorCode("AUTHENTICATION_REQUIRED"));
      assert.throws(() => relay.connection(computer.computerToken), errorCode("AUTHENTICATION_REQUIRED"));
      assert.throws(() => relay.checkComputer(computer.computerId, session.sessionToken), errorCode("AUTHENTICATION_REQUIRED"));
      assert.throws(() => relay.revokeComputerSession(other.computerId, other.computerToken, session.sessionId), errorCode("REMOTE_CHAT_SESSION_DENIED"));
      assert.equal(relay.connection(session.sessionToken).projectId, "project-one");
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-REL-001: offline submission refuses immediately and never appears on later connection", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      assert.throws(() => relay.submit(session.sessionToken, send("offline-command")), errorCode("COMPUTER_OFFLINE"));
      const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      clock.advanceBy(15_000);
      assert.deepEqual(await poll, []);
      clock.advanceBy(5001);
      assert.equal(relay.connection(session.sessionToken).online, false);
      assert.throws(() => relay.submit(session.sessionToken, send("another-offline")), errorCode("COMPUTER_OFFLINE"));
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("FR-REMOTE-010/NFR-REL-001: local command fences and refusal status survive relay; duplicate delivery is refused", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      const polling = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const original = send("command-one");
      const response = relay.submit(session.sessionToken, original);
      const [delivery] = await polling;
      assert.deepEqual(delivery.payload, original.payload);
      assert.equal(delivery.projectId, "project-one");
      assert.equal(delivery.sessionId, session.sessionId);
      assert.throws(() => relay.submit(session.sessionToken, original), errorCode("REMOTE_CHAT_REQUEST_ALREADY_SUBMITTED"));
      assert.equal(relay.authorize(computer.computerId, computer.computerToken, "connection-one", session.sessionId, delivery.requestId).authorized, true);
      relay.complete(computer.computerId, computer.computerToken, "connection-one", { sessionId: session.sessionId, requestId: delivery.requestId, status: 409, body: { code: "VERSION_CONFLICT" } });
      assert.deepEqual(await response, { requestId: "command-one", status: 409, body: { code: "VERSION_CONFLICT" } });
      assert.throws(() => relay.submit(session.sessionToken, original), errorCode("REMOTE_CHAT_REQUEST_ALREADY_SUBMITTED"));
      assert.throws(() => relay.complete(computer.computerId, computer.computerToken, "connection-one", { sessionId: session.sessionId, requestId: delivery.requestId, status: 200, body: {} }), errorCode("REMOTE_CHAT_DELIVERY_AUTHORITY_REVOKED"));
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-REL-001: delivered mutation timeout is uncertain, queued read expires, and neither replays", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const command = assert.rejects(relay.submit(session.sessionToken, send("lost-response")), errorCode("REQUEST_OUTCOME_UNCERTAIN"));
      await poll;
      const read = assert.rejects(relay.submit(session.sessionToken, { requestId: "read-one", operation: "snapshot" }), errorCode("REMOTE_CHAT_REQUEST_EXPIRED"));
      clock.advanceBy(15_000);
      await Promise.all([command, read]);
      assert.throws(() => relay.authorize(computer.computerId, computer.computerToken, "connection-one", session.sessionId, "lost-response"), errorCode("REMOTE_CHAT_DELIVERY_AUTHORITY_REVOKED"));
      const resumed = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      clock.advanceBy(15_000); assert.deepEqual(await resumed, []);
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-SEC-001/NFR-REL-001: revocation fences an already delivered command and future results", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const response = assert.rejects(relay.submit(session.sessionToken, send("revoked-command")), errorCode("REQUEST_OUTCOME_UNCERTAIN"));
      await poll;
      relay.revokeComputerSession(computer.computerId, computer.computerToken, session.sessionId);
      await response;
      assert.throws(() => relay.connection(session.sessionToken), errorCode("AUTHENTICATION_REQUIRED"));
      assert.throws(() => relay.authorize(computer.computerId, computer.computerToken, "connection-one", session.sessionId, "revoked-command"), errorCode("REMOTE_CHAT_DELIVERY_AUTHORITY_REVOKED"));
      assert.deepEqual(relay.sessions(computer.computerId, computer.computerToken), []);
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-SEC-001: matching request IDs in different sessions cannot claim one another's result", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      const other = relay.redeem(relay.issuePairing(computer.computerId, computer.computerToken, "project-two").pairingToken);
      const polling = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const response = relay.submit(session.sessionToken, { requestId: "same-id", operation: "snapshot" });
      await polling;
      assert.throws(() => relay.authorize(computer.computerId, computer.computerToken, "connection-one", other.sessionId, "same-id"), errorCode("REMOTE_CHAT_DELIVERY_AUTHORITY_REVOKED"));
      relay.complete(computer.computerId, computer.computerToken, "connection-one", { sessionId: session.sessionId, requestId: "same-id", status: 200, body: { projectId: "project-one" } });
      assert.equal((await response).body.projectId, "project-one");
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-REL-001: replacement and dropped desktop links invalidate old work instead of reattaching it", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
      const response = assert.rejects(relay.submit(session.sessionToken, send("replace-command")), errorCode("REQUEST_OUTCOME_UNCERTAIN"));
      await poll;
      const abort = new AbortController();
      const replacement = relay.poll(computer.computerId, computer.computerToken, "connection-two", abort.signal);
      await response;
      assert.throws(() => relay.authorize(computer.computerId, computer.computerToken, "connection-one", session.sessionId, "replace-command"), errorCode("REMOTE_CHAT_DELIVERY_AUTHORITY_REVOKED"));
      abort.abort(); assert.deepEqual(await replacement, []);
      assert.equal(relay.connection(session.sessionToken).online, false);
    } finally { relay.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-SEC-001: session expiry and computer revocation remove capabilities, invitations and all timers", async () => {
    const { relay, clock, computer, session } = fixture({ sessionTtlMs: 100 });
    try {
      clock.advanceBy(100);
      assert.throws(() => relay.connection(session.sessionToken), errorCode("AUTHENTICATION_REQUIRED"));
      const invitation = relay.issuePairing(computer.computerId, computer.computerToken, "project-one");
      relay.revokeComputer(computer.computerId, computer.computerToken);
      assert.throws(() => relay.redeem(invitation.pairingToken), errorCode("PAIRING_INVALID_OR_EXPIRED"));
      assert.throws(() => relay.checkComputer(computer.computerId, computer.computerToken), errorCode("AUTHENTICATION_REQUIRED"));
      const renewed = relay.enroll({ installationId: "installation-one", label: "My computer" });
      assert.notEqual(renewed.computerToken, computer.computerToken);
      assert.equal(clock.pendingCount, 0);
    } finally { relay.close(); }
  });
  await assertContractCase("NFR-SEC-001: capacity refuses bounded waiting work and shutdown releases all waiters", async () => {
    const { relay, clock, computer, session } = fixture({ maxPendingRequests: 1 });
    const poll = relay.poll(computer.computerId, computer.computerToken, "connection-one");
    const pending = assert.rejects(relay.submit(session.sessionToken, { requestId: "read-one", operation: "snapshot" }), errorCode("COMPUTER_OFFLINE"));
    await poll;
    assert.throws(() => relay.submit(session.sessionToken, { requestId: "read-two", operation: "history" }), errorCode("REMOTE_CHAT_CAPACITY_REACHED"));
    relay.close(); await pending;
    assert.equal(clock.pendingCount, 0);
  });
  await assertContractCase("ADR-368/UI-174: the computer's session list carries each phone's pairing time and never a credential", async () => {
    const { relay, clock, computer, session } = fixture();
    try {
      clock.advanceBy(5_000);
      const second = relay.redeem(relay.issuePairing(computer.computerId, computer.computerToken, "project-one").pairingToken);
      const sessions = relay.sessions(computer.computerId, computer.computerToken);
      assert.deepEqual(sessions, [
        { sessionId: session.sessionId, projectId: "project-one", pairedAt: 1_700_000_000_000, expiresAt: 1_700_003_600_000 },
        { sessionId: second.sessionId, projectId: "project-one", pairedAt: 1_700_000_005_000, expiresAt: 1_700_003_605_000 },
      ]);
      assert.equal(JSON.stringify(sessions).includes(second.sessionToken), false);
    } finally { relay.close(); }
  });
  await assertContractCase("ADR-368/NFR-REL-001: a full gateway gives way for the computer offline longest, never a connected one", async () => {
    const { relay, clock, computer, session } = fixture({ maxComputers: 3 });
    try {
      // A crashed desktop enrolled once and never polled again.
      const stale = relay.enroll({ installationId: "installation-stale", label: "Crashed desktop" });
      clock.advanceBy(60_000);
      const polls = [relay.poll(computer.computerId, computer.computerToken, "connection-one")];
      const live = relay.enroll({ installationId: "installation-live", label: "Live desktop" });
      polls.push(relay.poll(live.computerId, live.computerToken, "connection-live"));
      const staleInvitation = relay.issuePairing(stale.computerId, stale.computerToken, "project-stale");
      const fresh = relay.enroll({ installationId: "installation-fresh", label: "Fresh desktop" });
      assert.throws(() => relay.checkComputer(stale.computerId, stale.computerToken), errorCode("AUTHENTICATION_REQUIRED"));
      assert.throws(() => relay.redeem(staleInvitation.pairingToken), errorCode("PAIRING_INVALID_OR_EXPIRED"));
      relay.checkComputer(live.computerId, live.computerToken);
      assert.equal(relay.connection(session.sessionToken).computerId, computer.computerId, "the paired phone keeps its computer");
      // Once every computer is connected, a new enrollment is refused rather than displacing one.
      polls.push(relay.poll(fresh.computerId, fresh.computerToken, "connection-fresh"));
      assert.throws(() => relay.enroll({ installationId: "installation-extra", label: "Extra" }), errorCode("REMOTE_CHAT_CAPACITY_REACHED"));
      relay.close();
      assert.deepEqual(await Promise.all(polls), [[], [], []]);
      assert.equal(clock.pendingCount, 0);
    } finally { relay.close(); }
  });
}
