/** FR-REMOTE-010 / NFR-REL-001: remote main-chat port fidelity without wall time, network or authority policy. */
import assert from "node:assert/strict";
import {
  FakeRemoteChatClock, FakeRemoteChatFetch, FakeRemoteChatGateway,
  FakeRemoteChatIds, FakeRemoteChatLocalService, FakeRemoteChatSecrets,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Named cases are imported into the existing remote-security-and-recovery scenario. */
export async function verifyContract() {
  await assertContractCase("FR-REMOTE-010: remote clock preserves deadline and registration order with cancellation", () => {
    const clock = new FakeRemoteChatClock(100);
    const observed = [];
    clock.schedule(() => observed.push(["late", clock.now()]), 20);
    clock.schedule(() => {
      observed.push(["first", clock.now()]);
      clock.schedule(() => observed.push(["nested", clock.now()]), 0);
    }, 10);
    clock.schedule(() => observed.push(["second", clock.now()]), 10);
    const cancel = clock.schedule(() => assert.fail("cancelled callback ran"), 9);
    cancel();
    cancel();
    assert.equal(clock.cancellationCount, 1);
    assert.equal(clock.pendingCount, 3);
    clock.advanceBy(9);
    assert.deepEqual(observed, []);
    clock.advanceTo(120);
    assert.deepEqual(observed, [["first", 110], ["second", 110], ["nested", 110], ["late", 120]]);
    assert.equal(clock.now(), 120);
    assert.equal(clock.pendingSchedules, 0);
    cancel();
    assert.equal(clock.cancellationCount, 1);
  });

  await assertContractCase("NFR-REL-001: remote clock retains remaining jobs after a callback failure", () => {
    const clock = new FakeRemoteChatClock(10);
    const failure = new Error("scripted callback failure");
    let completed = false;
    clock.schedule(() => { throw failure; }, 5);
    clock.schedule(() => { completed = true; }, 6);
    assert.throws(() => clock.advanceTo(20), (error) => error === failure);
    assert.equal(clock.now(), 15);
    assert.equal(clock.pendingCount, 1);
    clock.advanceTo(20);
    assert.equal(completed, true);
    assert.equal(clock.pendingCount, 0);
    assert.throws(() => clock.advanceTo(19), /backwards/);
    assert.throws(() => clock.schedule(() => {}, -1), /non-negative/);
    assert.throws(() => clock.advanceBy(0.5), /safe integer/);
    assert.throws(() => new FakeRemoteChatClock(Infinity), /safe integer/);
    assert.throws(() => clock.advanceTo(Number.MAX_SAFE_INTEGER + 1), /safe integer/);
    clock.schedule(() => assert.throws(() => clock.advanceBy(1), /recursively/), 0);
    clock.advanceBy(0);
    assert.equal(clock.pendingCount, 0);
  });

  await assertContractCase("FR-REMOTE-010: identity and secret fixtures are deterministic per instance", () => {
    const ids = new FakeRemoteChatIds();
    const secrets = new FakeRemoteChatSecrets();
    const firstId = ids.nextId();
    const firstToken = secrets.token();
    assert.equal(firstId, new FakeRemoteChatIds().nextId());
    assert.equal(firstToken, new FakeRemoteChatSecrets().token());
    assert.notEqual(firstId, ids.nextId());
    assert.notEqual(firstToken, secrets.token());
    assert.match(firstId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(secrets.digest(firstToken), new FakeRemoteChatSecrets().digest(firstToken));
    assert.notEqual(secrets.digest("fixture-a"), secrets.digest("fixture-b"));
    assert.notEqual(secrets.digest("☃"), secrets.digest("snowman"));
    assert.throws(() => new FakeRemoteChatIds(0), /48-bit/);
    assert.throws(() => secrets.digest(undefined), /string/);
  });

  await assertContractCase("FR-REMOTE-010: fetch fixtures retain command identity and scripted duplicate delivery", async () => {
    const delivery = { requestId: "fixture-request", operation: "chat.message", body: { text: "fixture input" } };
    const gateway = new FakeRemoteChatGateway([{ json: { deliveries: [delivery, delivery] } }]);
    const headers = new Headers({ authorization: "Bearer fixture-local-token", "idempotency-key": "fixture-command" });
    const response = await gateway.fetch(new URL("https://relay.example.test/poll"), { method: "POST", headers, body: "fixture-body" });
    headers.set("idempotency-key", "mutated-later");
    assert.deepEqual((await response.json()).deliveries, [delivery, delivery]);
    assert.equal(gateway.calls[0].headers["idempotency-key"], "fixture-command");
    assert.equal(gateway.calls[0].body, "fixture-body");
    assert.equal(gateway.remainingSteps, 0);
    assert.equal(gateway.pendingRequests, 0);
    const local = new FakeRemoteChatLocalService([({ call }) => {
      assert.equal(call.method, "POST");
      return { status: 201, json: { receipt: "fixture-receipt" } };
    }]);
    const localResponse = await local.fetch(new Request("http://127.0.0.1:4000/chat", { method: "POST", body: "fixture-message" }));
    assert.equal(localResponse.status, 201);
    assert.equal(local.calls[0].body, "fixture-message");
    assert.deepEqual(await localResponse.json(), { receipt: "fixture-receipt" });
    await assert.rejects(local.fetch("http://127.0.0.1:4000/chat"), /SCRIPT_EXHAUSTED/);
  });

  await assertContractCase("NFR-REL-001: deferred fetches preserve lost responses and clean up on cancellation", async () => {
    const fetch = new FakeRemoteChatFetch([{ defer: true }, { defer: true }, { defer: true }]);
    const controller = new AbortController();
    const aborted = fetch.fetch("https://relay.example.test/poll", { signal: controller.signal });
    assert.equal(fetch.pendingRequests, 1);
    controller.abort(new Error("fixture disconnect"));
    await assert.rejects(aborted, /fixture disconnect/);
    assert.equal(fetch.pendingRequests, 0);
    const lost = fetch.fetch("http://127.0.0.1:4000/commands", { method: "POST", body: "fixture-command" });
    const failure = new Error("fixture response lost after commit");
    fetch.rejectNext(failure);
    await assert.rejects(lost, (error) => error === failure);
    assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 1);
    const poll = fetch.fetch("https://relay.example.test/poll");
    fetch.resolveNext({ json: { deliveries: [] } });
    assert.deepEqual(await (await poll).json(), { deliveries: [] });
    assert.equal(fetch.pendingRequests, 0);
    assert.equal(fetch.remainingSteps, 0);
    assert.throws(() => fetch.resolveNext({ json: {} }), /NO_PENDING_REQUEST/);
  });

  await assertContractCase("NFR-REL-001: stream fixtures expose duplicates, read-boundary interruption and cleanup", async () => {
    const failure = new Error("fixture mid-stream disconnect");
    const fetch = new FakeRemoteChatFetch([
      { chunks: ["event-1\n", "event-1\n", "never delivered"], disconnectAt: 2, error: failure },
      { chunks: ["initial"], holdOpen: true },
      { chunks: [], holdOpen: true },
    ]);
    const reader = (await fetch.fetch("https://relay.example.test/events")).body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "event-1\n");
    assert.equal(new TextDecoder().decode((await reader.read()).value), "event-1\n");
    await assert.rejects(reader.read(), (error) => error === failure);
    assert.equal(fetch.streams[0].chunksDelivered, 2);
    assert.equal(fetch.pendingStreams, 0);
    const retained = (await fetch.fetch("https://relay.example.test/events")).body.getReader();
    await retained.read();
    assert.equal(fetch.pendingStreams, 1);
    await retained.cancel("fixture client closed");
    assert.equal(fetch.streams[1].cancelled, true);
    assert.equal(fetch.pendingStreams, 0);
    const controller = new AbortController();
    const interrupted = (await fetch.fetch("https://relay.example.test/events", { signal: controller.signal })).body.getReader();
    const waiting = interrupted.read();
    controller.abort(new Error("fixture aborted stream"));
    await assert.rejects(waiting, /fixture aborted stream/);
    assert.equal(fetch.pendingStreams, 0);
    assert.equal(fetch.pendingRequests, 0);
  });
}
