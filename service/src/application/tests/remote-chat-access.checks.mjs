/** ADR-368 phone access: the settings record, the bridge's lifecycle, pairing codes, paired phones and repeat-safe controls, against scripted bridges. */
import assert from "node:assert/strict";
import { RemoteChatAccessError, RemoteChatAccessService } from "../../../dist/application/index.js";
import { FakeEventStore, FakeRemoteChatAccessBridge, FakeRemoteChatAccessBridges, FakeRemoteChatKeys } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const KEY = "gateway-enrollment-key-".padEnd(44, "k");
const HANDLE = { credentialRef: "6f1c2a8e-0b7d-4c3e-9a21-5d4f3b2c1a09", vaultVersion: 1 };
const NOW = Date.parse("2026-10-06T12:00:00.000Z");
const pairing = (n, expiresAt = NOW + 120_000) => ({ pairingUrl: `https://gateway.example/chat.html#pairingToken=pairing-${n}`.padEnd(70, "p"), expiresAt });
const phone = (sessionId, pairedAt = NOW) => ({ sessionId, projectId: "project-1", pairedAt, expiresAt: pairedAt + 3_600_000 });

/** A service over a fake event store and scripted bridges; `origin: null` leaves phone access unset, and `advance` moves the service clock. */
async function fixture({ keys = true, origin = "https://gateway.example", stored = true, bridges = [] } = {}) {
  let now = NOW;
  let id = 0;
  const vault = new FakeRemoteChatKeys();
  if (stored) vault.store(HANDLE, KEY);
  const factory = new FakeRemoteChatAccessBridges(bridges);
  const service = new RemoteChatAccessService({ events: new FakeEventStore(), clock: { now: () => new Date(now).toISOString() },
    ids: { nextId: () => `id-${++id}` }, settingsOwner: { tenantId: "tenant-1", subjectId: "user:owner" }, bridges: factory,
    ...(keys ? { keys: vault } : {}) });
  const command = (key) => ({ subjectId: "user:owner", correlationId: `correlation-${key}`, idempotencyKey: key });
  if (origin !== null) await service.saveSettings({ ...command("setup"), expectedVersion: 0, gatewayOrigin: origin, key: HANDLE });
  return { service, factory, vault, command, advance: (ms) => { now += ms; } };
}

const refusal = (code, statusCode) => (error) => error instanceof RemoteChatAccessError && error.code === code && error.statusCode === statusCode;

/** Drain promise continuations without wall-clock waits. */
async function until(predicate) {
  for (let step = 0; step < 2_000; step++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Phone access did not reach its expected state");
}

/** Verify phone access never starts on its own, keeps the key in the vault, and reports state the gateway confirmed. */
export async function verifyContract() {
  await assertContractCase("ADR-368/NFR-SEC-001: the settings keep an HTTPS gateway origin and a key reference at the version seen", async () => {
    const { service, command } = await fixture({ origin: null });
    assert.deepEqual(await service.settings(), { version: 0 });
    for (const origin of ["http://gateway.example", "https://gateway.example/chat", "https://user:pw@gateway.example", "https://gateway.example/?a=1",
      "http://localhost:8787", "ftp://gateway.example", "not a url", ""]) {
      await assert.rejects(service.saveSettings({ ...command(`bad-${origin}`), expectedVersion: 0, gatewayOrigin: origin, key: null }),
        refusal("REMOTE_CHAT_GATEWAY_ADDRESS_INVALID", 400), origin);
    }
    for (const key of [{ credentialRef: "not-a-uuid", vaultVersion: 1 }, { ...HANDLE, vaultVersion: 0 }, { ...HANDLE, secret: KEY }, KEY]) {
      await assert.rejects(service.saveSettings({ ...command("bad-key"), expectedVersion: 0, gatewayOrigin: null, key }),
        refusal("REMOTE_CHAT_KEY_REFERENCE_INVALID", 400));
    }
    const saved = await service.saveSettings({ ...command("save-1"), expectedVersion: 0, gatewayOrigin: " https://chat.example.com/ ", key: HANDLE });
    assert.deepEqual(saved, { version: 1, gatewayOrigin: "https://chat.example.com", key: HANDLE });
    assert.deepEqual(await service.saveSettings({ ...command("save-1"), expectedVersion: 0, gatewayOrigin: " https://chat.example.com/ ", key: HANDLE }), saved,
      "a retried save returns the record");
    await assert.rejects(service.saveSettings({ ...command("stale"), expectedVersion: 0, gatewayOrigin: null, key: null }),
      refusal("REMOTE_CHAT_ACCESS_SETTINGS_CHANGED", 409));
    const loopback = await service.saveSettings({ ...command("loopback"), expectedVersion: 1, gatewayOrigin: "http://127.0.0.1:8787", key: null });
    assert.deepEqual(loopback, { version: 2, gatewayOrigin: "http://127.0.0.1:8787" }, "null clears the key reference");
  });

  await assertContractCase("ADR-368: phone access turns on only when asked, with a fresh identity and the key from the vault", async () => {
    const bridge = new FakeRemoteChatAccessBridge({ pairings: [pairing(1)] });
    const { service, factory, vault, command } = await fixture({ bridges: [bridge] });
    assert.deepEqual(await service.state(), { state: "off" }, "nothing starts by itself");
    await service.turnOn({ ...command("on-1"), projectId: "project-1" });
    assert.deepEqual(vault.reads, [HANDLE], "the key is read by its exact reference and version");
    assert.deepEqual(factory.configurations, [{ gatewayOrigin: "https://gateway.example", enrollmentToken: KEY,
      installationId: "orchestra-id-2", label: "Orchestra desktop", projectId: "project-1" }]);
    assert.deepEqual(await service.state(), { state: "on", projectId: "project-1", connected: true, pairing: pairing(1), phones: [], settingsChanged: false });
    await service.turnOn({ ...command("on-again"), projectId: "project-1" });
    assert.equal(factory.configurations.length, 1, "turning on again for the same project keeps the running bridge");
    await service.turnOff(command("off-1"));
    assert.equal(bridge.closed, true, "turning off closes the bridge, which revokes the computer at the gateway");
    assert.deepEqual(await service.state(), { state: "off" });
  });

  await assertContractCase("ADR-368/UI-158: a start that fails says why, and a missing setup or vault is refused before anything starts", async () => {
    const off = await fixture({ origin: null });
    await assert.rejects(off.service.turnOn({ ...off.command("on"), projectId: "project-1" }), refusal("REMOTE_CHAT_ACCESS_NOT_SET_UP", 409));
    const noVault = await fixture({ keys: false });
    await assert.rejects(noVault.service.turnOn({ ...noVault.command("on"), projectId: "project-1" }), refusal("REMOTE_CHAT_KEY_STORAGE_UNAVAILABLE", 503));
    assert.deepEqual(noVault.factory.configurations, []);
    const gone = await fixture({ stored: false });
    await gone.service.turnOn({ ...gone.command("on"), projectId: "project-1" });
    assert.deepEqual(await gone.service.state(), { state: "stopped", projectId: "project-1", reason: "keyUnavailable" });
    assert.deepEqual(gone.factory.configurations, [], "no bridge starts without the key");
    for (const [message, reason] of [["REMOTE_CHAT_ENROLLMENT_REFUSED", "keyRefused"], ["REMOTE_CHAT_LOCAL_UNAVAILABLE", "projectUnavailable"],
      ["REMOTE_CHAT_GATEWAY_UNAVAILABLE", "serverUnreachable"], ["fetch failed", "serverUnreachable"]]) {
      const bridge = new FakeRemoteChatAccessBridge({ startError: new Error(message) });
      const context = await fixture({ bridges: [bridge] });
      await context.service.turnOn({ ...context.command("on"), projectId: "project-1" });
      assert.deepEqual(await context.service.state(), { state: "stopped", projectId: "project-1", reason }, message);
      assert.equal(bridge.closed, true);
    }
  });

  await assertContractCase("ADR-368/UI-174: the code drops once a phone uses it or it expires, and the paired phones are listed", async () => {
    const bridge = new FakeRemoteChatAccessBridge({ pairings: [pairing(1), pairing(2)] });
    const { service, command, advance } = await fixture({ bridges: [bridge] });
    await service.turnOn({ ...command("on"), projectId: "project-1" });
    bridge.sessionList = [phone("session-1")];
    assert.deepEqual(await service.state(), { state: "on", projectId: "project-1", connected: true, phones: [phone("session-1")], settingsChanged: false },
      "a new session means the code was used");
    await service.newCode(command("code-1"));
    await service.newCode(command("code-1"));
    assert.equal(bridge.calls.filter(call => call === "pair").length, 1, "a repeated request makes one code");
    const shown = await service.state();
    assert.deepEqual(shown.pairing, pairing(2));
    assert.deepEqual(shown.phones, [phone("session-1")], "phones paired before the code don't use it up");
    advance(120_000);
    assert.equal((await service.state()).pairing, undefined, "an expired code is not shown");
    bridge.sessionsError = new Error("gateway unreachable");
    bridge.connected = false;
    const unknown = await service.state();
    assert.deepEqual([unknown.connected, unknown.phones], [false, undefined], "unknown phones are left out, not shown as none");
    await service.newCode(command("code-1"));
    assert.equal(bridge.calls.filter(call => call === "pair").length, 1, "a replay returns the first outcome without asking the gateway again");
    await service.disconnect({ ...command("disconnect-1"), sessionId: "session-1" });
    assert.equal(bridge.calls.includes("revoke:session-1"), true);
    await assert.rejects(service.disconnect({ ...command("disconnect-1"), sessionId: "session-2" }), refusal("REMOTE_CHAT_ACCESS_REQUEST_CONFLICT", 409),
      "one replay key names one request");
    await service.turnOff(command("off"));
  });

  await assertContractCase("ADR-368/NFR-REL-001: a gateway restart stops phone access, another project replaces it, and turning off wins a start", async () => {
    const first = new FakeRemoteChatAccessBridge({ pairings: [pairing(1)] });
    const second = new FakeRemoteChatAccessBridge({ pairings: [pairing(2)] });
    const third = new FakeRemoteChatAccessBridge({ pairings: [pairing(3)] });
    const { service, factory, command } = await fixture({ bridges: [first, second, third] });
    await service.turnOn({ ...command("on-1"), projectId: "project-1" });
    first.revokeByGateway();
    await until(() => first.closed);
    assert.deepEqual(await service.state(), { state: "stopped", projectId: "project-1", reason: "serverRestarted" });
    assert.equal(first.closed, true);
    await service.turnOn({ ...command("on-2"), projectId: "project-1" });
    await service.saveSettings({ ...command("change"), expectedVersion: 1, gatewayOrigin: "https://other.example", key: HANDLE });
    assert.equal((await service.state()).settingsChanged, true, "a settings change applies the next time phone access turns on");
    await service.turnOn({ ...command("on-3"), projectId: "project-2" });
    assert.equal(second.closed, true, "one project at a time");
    assert.deepEqual([factory.configurations.at(-1).projectId, factory.configurations.at(-1).gatewayOrigin], ["project-2", "https://other.example"]);
    assert.notEqual(factory.configurations[1].installationId, factory.configurations[2].installationId);
    await assert.rejects(service.newCode(command("on-3")), refusal("REMOTE_CHAT_ACCESS_REQUEST_CONFLICT", 409));
    await service.close();
    assert.equal(third.closed, true, "stopping the service ends phone access");
    assert.deepEqual(await service.state(), { state: "off" });
    await assert.rejects(service.newCode(command("code-after-off")), refusal("REMOTE_CHAT_ACCESS_OFF", 409));

    let release;
    const slow = new FakeRemoteChatAccessBridge({ pairings: [pairing(4)] });
    const start = slow.start.bind(slow);
    slow.start = async () => { await new Promise((resolve) => { release = resolve; }); return start(); };
    factory.enqueue(slow);
    const starting = service.turnOn({ ...command("on-4"), projectId: "project-1" });
    await until(() => release !== undefined);
    assert.deepEqual(await service.state(), { state: "starting", projectId: "project-1" });
    await service.turnOff(command("off-during-start"));
    release();
    await starting;
    assert.equal(slow.closed, true, "a start that finishes after turning off is closed at once");
    assert.deepEqual(await service.state(), { state: "off" });
  });

  await assertContractCase("ADR-368: a loopback gateway is allowed only as plain HTTP on 127.0.0.1, with the bridge's explicit loopback exception", async () => {
    const bridge = new FakeRemoteChatAccessBridge({ pairings: [pairing(1)] });
    const { service, factory, command } = await fixture({ origin: "http://127.0.0.1:8787", bridges: [bridge] });
    await service.turnOn({ ...command("on"), projectId: "project-1" });
    assert.equal(factory.configurations[0].allowInsecureLoopback, true);
    await assert.rejects(service.turnOn({ ...command("bad-project"), projectId: "../project" }), refusal("REMOTE_CHAT_ACCESS_REQUEST_INVALID", 400));
    await service.close();
  });
}
