/**
 * ADR-345 / ADR-368 / FR-REMOTE-010: opt-in source qualification over actual loopback HTTP.
 * The gateway, desktop bridge and SQLite-backed sidecar run together; only the
 * Agent's model turn and the native key vault are scripted. No provider account,
 * user project or cloud host is contacted. This does not qualify installed Windows
 * or cellular access.
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { startSidecar } from "../service/dist/composition/sidecar/runtime.js";
import { buildRemoteChatGateway } from "../service/dist/transport/remote-chat-gateway.js";
import { RemoteChatDesktopBridge } from "../service/dist/infrastructure/remote-chat/desktop-bridge.js";
import { createRemoteChatAccessBridge } from "../service/dist/composition/remote-chat/bridge-launch.js";
import { FakeOperationalDiagnostics, FakeProjectRegistryFactory, FakeRemoteChatIds, FakeRemoteChatKeys, FakeRemoteChatSecrets } from "../testkit/src/index.mjs";

const PROJECT_ID = "remote-chat-local-smoke";
const FIRST_INPUT = "Confirm this chat is running on the paired computer.";
const UNCERTAIN_INPUT = "Record the local request whose HTTP response will be lost.";
const ENROLLMENT = "fixture-local-smoke-enrollment-only";
const PHONE_KEY = { credentialRef: "6f1c2a8e-0b7d-4c3e-9a21-5d4f3b2c1a09", vaultVersion: 1 };
const deadline = AbortSignal.timeout(30_000);
const nativeFetch = globalThis.fetch.bind(globalThis);

/** Reserve an OS-selected loopback port briefly so the gateway can enforce its exact public origin. */
async function unusedLoopbackPort() {
  const reservation = createServer();
  try {
    await new Promise((resolve, reject) => {
      reservation.once("error", reject);
      reservation.listen({ host: "127.0.0.1", port: 0 }, resolve);
    });
    const address = reservation.address();
    assert.ok(address !== null && typeof address === "object", "loopback reservation has a TCP address");
    return address.port;
  } finally {
    if (reservation.listening) await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  }
}

/** Read a bounded condition through real HTTP without letting a failed smoke hang the process. */
async function until(read, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    deadline.throwIfAborted();
    const result = await read();
    if (result) return result;
    await wait(10, undefined, { signal: deadline });
  }
  throw new Error(`Remote chat smoke did not observe ${label}`);
}

/** Keep failures content-free: credentials and response bodies are never printed. */
async function jsonResponse(response, expectedStatus, label) {
  assert.equal(response.status, expectedStatus, `${label}: HTTP status`);
  return response.json();
}

/** Qualify local ownership, browser commands, uncertain effects and transient relay state together. */
async function main() {
  const root = await mkdtemp(join(tmpdir(), "orchestra-remote-chat-smoke-"));
  const dataRoot = join(root, "computer");
  const gatewayRoot = join(root, "gateway");
  const originalCwd = process.cwd();
  const turns = [];
  const gatewayCalls = [];
  const privateAgentTokens = [];
  const ids = new FakeRemoteChatIds();
  const secrets = new FakeRemoteChatSecrets();
  const transportAbort = new AbortController();
  let runtime, gateway, bridge, context;
  let disconnectTransport = false;
  let loseNextLocalSendResponse = false;
  let loseNextLocalQuestionResponse = false;
  let localSendCount = 0;
  let localQuestionAnswerCount = 0;
  // ADR-368: the native vault holds the gateway key; the service reads it only by this exact reference.
  const phoneKeys = new FakeRemoteChatKeys();
  phoneKeys.store(PHONE_KEY, ENROLLMENT);
  const phoneGatewayCalls = [];
  /** The service's own phone access bridge: real adapter and transport, with every request inspected first. */
  const phoneAccessBridge = configuration => createRemoteChatAccessBridge(configuration, new RemoteChatDesktopBridge(configuration, {
    now: () => Date.now(), nextId: () => ids.nextId(),
    wait: signal => wait(25, undefined, { signal: AbortSignal.any([signal, deadline]) }),
    async fetch(input, init = {}) {
      const url = new URL(input);
      const localServiceOrigin = `http://127.0.0.1:${configuration.localPort}`;
      assert.ok([configuration.gatewayOrigin, localServiceOrigin].includes(url.origin), "phone access contacts only the gateway and this service");
      if (url.origin === configuration.gatewayOrigin) {
        const fields = JSON.stringify({ headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body });
        assert.equal(fields.includes(configuration.localSessionToken), false, "phone access keeps the local session credential off the gateway");
        if (url.pathname !== "/remote-chat/v1/computers") assert.equal(fields.includes(ENROLLMENT), false, "only enrollment carries the gateway key");
        phoneGatewayCalls.push(`${init.method ?? "GET"} ${url.pathname.replace(/\/computers\/[^/]+/u, "/computers/:id")}`);
      }
      return nativeFetch(url, { ...init, signal: AbortSignal.any([deadline, ...(init.signal == null ? [] : [init.signal])]) });
    },
  }));
  const factory = async input => {
    context = input;
    return {
      executor: {
        async execute() { assert.fail("This conversation smoke authors no Task or provider execution"); },
      },
      managerTurns: {
        async prepare() {},
        async decide(input) {
          assert.equal(input.projectId, PROJECT_ID, "scripted Agent runs for the local project");
          turns.push(input);
          return { kind: "conversation", reply: `Local response: ${input.conversation.at(-1)?.content ?? ""}` };
        },
      },
    };
  };

  try {
    await mkdir(gatewayRoot);
    // Any accidental relative gateway writes land in an isolated, inspected folder.
    process.chdir(gatewayRoot);
    runtime = await startSidecar({ dataRoot, diagnostics: new FakeOperationalDiagnostics(), workExecutorFactory: factory,
      remoteChatAccess: { createBridge: phoneAccessBridge, keys: phoneKeys } });
    const localOrigin = `http://127.0.0.1:${runtime.port}`;
    const localHeaders = { "x-orchestra-session": runtime.sessionToken };
    const local = async (path, method = "GET", body, status = 200) => jsonResponse(await nativeFetch(new URL(path, localOrigin), {
      method, headers: { ...localHeaders, ...(body === undefined ? {} : { "content-type": "application/json" }) }, signal: deadline,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), status, "local service");
    const registry = (await local("/projects")).registry;
    const projectFactory = new FakeProjectRegistryFactory();
    const team = projectFactory.teamOfSize(3);
    team.manager.runtimeKind = "codex-cli";
    await local("/projects", "POST", {
      project: projectFactory.project({ id: PROJECT_ID, team }),
      expectedVersion: registry.version, idempotencyKey: "smoke-create-project",
    }, 201);
    await local(`/projects/${PROJECT_ID}/activate`, "POST");

    const gatewayPort = await unusedLoopbackPort();
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    gateway = await buildRemoteChatGateway({
      publicOrigin: gatewayOrigin, allowInsecureLoopback: true,
      authorizeEnrollment: credential => credential === ENROLLMENT,
      ids, secrets,
      clock: {
        now: () => Date.now(),
        schedule(callback, delayMs) { const timer = setTimeout(callback, delayMs); return () => clearTimeout(timer); },
      },
      limits: { requestTimeoutMs: 5_000, pollTimeoutMs: 1_000, presenceTtlMs: 2_000 },
    });
    await gateway.listen({ host: "127.0.0.1", port: gatewayPort });

    /** Exercise actual sockets and refuse every non-loopback destination; inspect credential separation before sending. */
    const bridgeFetch = async (input, init = {}) => {
      const url = new URL(input);
      assert.ok([gatewayOrigin, localOrigin].includes(url.origin), "bridge never contacts a provider or cloud host");
      const poll = url.origin === gatewayOrigin && url.pathname.endsWith("/poll");
      if (url.origin === gatewayOrigin) {
        const fields = JSON.stringify({ headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body });
        assert.equal(fields.includes(runtime.sessionToken), false, "local session credential never reaches gateway");
        for (const token of privateAgentTokens) assert.equal(fields.includes(token), false, "Agent credential never reaches gateway");
        gatewayCalls.push({ path: url.pathname, method: init.method ?? "GET" });
      }
      if (poll && disconnectTransport) throw new Error("Scripted outbound link is offline");
      const response = await nativeFetch(url, { ...init,
        signal: AbortSignal.any([deadline, ...(init.signal === undefined ? [] : [init.signal]), ...(poll ? [transportAbort.signal] : [])]),
      });
      if (url.origin === localOrigin && url.pathname.startsWith("/phase3/channels/") && init.method === "POST") {
        localSendCount++;
        if (loseNextLocalSendResponse) {
          loseNextLocalSendResponse = false;
          assert.equal(response.status, 202, "local mutation committed before its response was lost");
          await response.arrayBuffer();
          throw new Error("Scripted local response loss after commit");
        }
      }
      if (url.origin === localOrigin && url.pathname.includes("/questions/") && url.pathname.endsWith("/answer") && init.method === "POST") {
        localQuestionAnswerCount++;
        if (loseNextLocalQuestionResponse) {
          loseNextLocalQuestionResponse = false;
          assert.equal(response.status, 200, "local question answer committed before its response was lost");
          await response.arrayBuffer();
          throw new Error("Scripted question answer response loss after commit");
        }
      }
      return response;
    };
    bridge = new RemoteChatDesktopBridge({
      gatewayOrigin, allowInsecureLoopback: true, enrollmentToken: ENROLLMENT,
      installationId: "local-smoke-computer", label: "Local smoke computer", projectId: PROJECT_ID,
      localPort: runtime.port, localSessionToken: runtime.sessionToken,
    }, {
      fetch: bridgeFetch, now: () => Date.now(), nextId: () => ids.nextId(),
      wait: signal => wait(25, undefined, { signal: AbortSignal.any([signal, deadline]) }),
    });
    const invitation = await bridge.start();
    const browser = async (path, method = "GET", body, token, status = 200) => jsonResponse(await nativeFetch(new URL(`/remote-chat/v1${path}`, gatewayOrigin), {
      method, signal: deadline,
      headers: { origin: gatewayOrigin, ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), status, "remote browser");
    const session = await browser("/sessions", "POST", { pairingToken: invitation.pairingToken });
    assert.equal(session.projectId, PROJECT_ID, "browser pairs only the selected local project");
    await until(async () => (await browser("/connection", "GET", undefined, session.sessionToken)).online, "computer presence");
    const remote = async (operation, payload = {}, requestId = ids.nextId(), status = 200, token = session.sessionToken) =>
      browser("/requests", "POST", { requestId, operation, payload }, token, status);
    const snapshot = await remote("snapshot");
    assert.equal(snapshot.status, 200, "remote snapshot carries local status");
    assert.equal(snapshot.body.projection.loadedProjectId, PROJECT_ID, "remote snapshot is project-scoped");
    const localActivity = (await local(`/client/cockpit?projectId=${PROJECT_ID}&views=`)).projection.agentActivity;
    const progress = snapshot.body.projection.agentProgress;
    assert.deepEqual([progress.rosterCount, progress.activeAgentCount], [localActivity.rosterCount, localActivity.activeAgentCount],
      "remote progress preserves service-owned roster and active counts");
    assert.deepEqual(progress.agents.map(agent => [agent.id, agent.name, agent.role, agent.responsibility, agent.status, agent.activeTaskCount, agent.tasks]),
      localActivity.agents.map(agent => [agent.agent.id, agent.agent.name, agent.agent.role, agent.responsibility, agent.status, agent.activeTaskCount, agent.tasks]),
      "remote progress includes the Agent and other profiles in authoritative service order");
    const firstRequestId = ids.nextId();
    const sent = await remote("send", { expectedVersion: snapshot.body.projection.selectedChannelVersion,
      idempotencyKey: "smoke-first-message", content: FIRST_INPUT }, firstRequestId);
    assert.equal(sent.status, 202, "local service accepted the remote command");
    assert.equal(sent.body.accepted, true, "browser sees the bounded local receipt");
    await remote("send", { expectedVersion: snapshot.body.projection.selectedChannelVersion,
      idempotencyKey: "smoke-first-message", content: FIRST_INPUT }, firstRequestId, 409);
    const settled = await until(async () => {
      const next = (await remote("snapshot")).body;
      return next.projection.committed.some(entry => entry.kind === "message" && entry.body === `Local response: ${FIRST_INPUT}`) && next;
    }, "the locally generated reply");

    loseNextLocalSendResponse = true;
    const unknownRequestId = ids.nextId();
    const unknownPayload = { expectedVersion: settled.projection.selectedChannelVersion,
      idempotencyKey: "smoke-uncertain-message", content: UNCERTAIN_INPUT };
    const uncertain = await remote("send", unknownPayload, unknownRequestId);
    assert.equal(uncertain.status, 502, "a committed command with lost response remains uncertain");
    assert.equal(uncertain.body.code, "REMOTE_CHAT_OUTCOME_UNKNOWN", "lost response never claims safe replay");
    await remote("send", unknownPayload, unknownRequestId, 409);
    const history = await until(async () => {
      const result = await remote("history", { limit: 100 });
      assert.equal(result.status, 200, "history carries local status");
      return result.body.messages.some(entry => entry.body === `Local response: ${UNCERTAIN_INPUT}`) && result.body;
    }, "canonical local history after response loss");
    for (const content of [FIRST_INPUT, UNCERTAIN_INPUT]) {
      assert.equal(history.messages.filter(entry => entry.body === content).length, 1, "each remote input is recorded locally once");
    }
    assert.equal(localSendCount, 2, "lost responses and duplicate submissions never repeat local effects");
    assert.equal(turns.length, 2, "two local scripted turns ran without a model provider or Task");

    // The Agent asks over its private local bridge; the paired browser answers
    // through the relay. No Agent credential or direct Agent route is remote.
    const project = await context.loadProject(PROJECT_ID);
    const agentSession = context.managerContextBridge.provision({
      projectId: PROJECT_ID, projectRevision: project.revision, agentId: team.manager.id,
      workspaceRoot: root, runtimeKind: "codex-cli",
    });
    privateAgentTokens.push(agentSession.bearerToken);
    await context.managerContextBridge.activate(agentSession.subjectId, {
      sourceMessageId: "message:remote-smoke-question", attemptId: "manager:remote-smoke-question",
      contextReceiptId: "receipt:remote-smoke-question", contextReceiptHash: "a".repeat(64), inputAttachments: [],
    });
    const askHuman = async (requestId, question, choices) => {
      const asked = await jsonResponse(await nativeFetch(new URL("/agent/v1/manager/ask_human", context.agentBridgeEndpoint()), {
        method: "POST", signal: deadline,
        headers: { authorization: `Bearer ${agentSession.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId, arguments: { question, ...(choices === undefined ? {} : { choices }) } }),
      }), 200, "private local Agent bridge");
      assert.equal(asked.status, "asked", "the local Agent authored the question");
      const current = (await remote("snapshot")).body.projection;
      const projected = current.agentQuestions.find(entry => entry.questionId === asked.questionId);
      assert.deepEqual([projected.messageId, projected.question, projected.choices], [asked.messageId, question, choices],
        "the paired browser receives the exact local question and choices");
      return asked;
    };
    const answeredQuestions = [];
    for (const [name, question, choices, answer, content, loseResponse] of [
      ["choice", "Which local result should we keep?", ["First", "Second"], { kind: "choice", choice: "First", note: "Keep the original." }, "First\n\nKeep the original.", false],
      ["text", "What should this local project be called?", undefined, { kind: "text", text: "Remote companion" }, "Remote companion", true],
      ["skip", "Would you like to choose a theme now?", undefined, { kind: "skip" }, "Skipped this question.", false],
    ]) {
      const asked = await askHuman(`smoke-question-${name}`, question, choices);
      const before = turns.length;
      const requestId = ids.nextId();
      const payload = { questionId: asked.questionId, answer, idempotencyKey: `smoke-answer-${name}` };
      loseNextLocalQuestionResponse = loseResponse;
      const receipt = await remote("question", payload, requestId);
      assert.equal(receipt.status, loseResponse ? 502 : 200, "the relay returns the local answer outcome");
      if (loseResponse) assert.equal(receipt.body.code, "REMOTE_CHAT_OUTCOME_UNKNOWN", "an uncertain answer is never automatically replayed");
      else assert.equal(receipt.body.accepted, true, "the browser receives the bounded question receipt");
      await remote("question", payload, requestId, 409);
      const answered = await until(async () => {
        const current = (await remote("snapshot")).body.projection;
        const reply = current.committed.find(entry => entry.kind === "message" && entry.author.kind === "human" && entry.replyPreview?.messageId === asked.messageId);
        const turn = reply && turns.find(entry => entry.sourceMessageId === reply.messageId);
        return !current.agentQuestions?.some(entry => entry.questionId === asked.questionId) && reply && turn && { reply, turn };
      }, `the local Agent hearing the ${name} answer`);
      assert.equal(answered.reply.body, content, "the durable answer is the human's exact reply");
      const heard = answered.turn.conversation.find(entry => entry.messageId === answered.reply.messageId);
      assert.deepEqual(heard.replyTo, { messageId: asked.messageId, excerpt: question }, "the local Agent sees the answer linked to its question");
      assert.equal(heard.content, content, "the answer is delivered to the local Agent unchanged");
      const stale = await remote("question", payload);
      assert.deepEqual([stale.status, stale.body.code], [409, "AGENT_QUESTION_ALREADY_ANSWERED"], "a fresh stale click cannot create another answer");
      assert.equal(turns.length, before + 1, "one human answer wakes exactly one local Agent turn");
      assert.equal(turns.filter(entry => entry.sourceMessageId === answered.reply.messageId).length, 1, "duplicate requests never wake the Agent twice");
      answeredQuestions.push({ questionMessageId: asked.messageId, answerMessageId: answered.reply.messageId, content });
    }
    assert.equal(localQuestionAnswerCount, 3, "three answers, including a lost response, produce only three local commands");

    const offlineQuestion = await askHuman("smoke-question-offline", "Answer this only while connected.");

    await bridge.revokeSession(session.sessionId);
    await browser("/connection", "GET", undefined, session.sessionToken, 401);
    await remote("snapshot", {}, ids.nextId(), 401);
    const secondInvitation = await bridge.pair();
    const secondSession = await browser("/sessions", "POST", { pairingToken: secondInvitation.pairingToken });
    disconnectTransport = true;
    transportAbort.abort();
    await until(async () => !(await browser("/connection", "GET", undefined, secondSession.sessionToken)).online, "offline presence");
    const offline = await remote("send", { expectedVersion: 1, idempotencyKey: "smoke-offline-command", content: "Never queue this." },
      ids.nextId(), 503, secondSession.sessionToken);
    assert.equal(offline.code, "COMPUTER_OFFLINE", "offline commands are refused immediately");
    assert.equal(localSendCount, 2, "offline refusal sends no local command");
    const offlineAnswer = await remote("question", { questionId: offlineQuestion.questionId, answer: { kind: "skip" }, idempotencyKey: "smoke-offline-answer" },
      ids.nextId(), 503, secondSession.sessionToken);
    assert.equal(offlineAnswer.code, "COMPUTER_OFFLINE", "offline question answers are refused immediately");
    assert.equal(localQuestionAnswerCount, 3, "offline refusal sends no local question answer");
    assert.ok(gatewayCalls.some(call => call.path.endsWith("/results")), "responses traveled through actual gateway HTTP");

    // ADR-368: phone access from the desktop. The service keeps the address and the key's reference,
    // runs its own bridge for the project in view, and the phone pairs from the link the desktop shows.
    const access = async (path, method = "GET", body, status = 200, replayKey) => {
      const response = await nativeFetch(new URL(path, localOrigin), {
        method, signal: deadline,
        headers: { ...localHeaders, ...(replayKey === undefined ? {} : { "idempotency-key": replayKey }),
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(response.status, status, `phone access ${method} ${path}: HTTP status`);
      assert.equal(response.headers.get("cache-control"), "no-store", "phone access is never cached");
      const text = await response.text();
      for (const secret of [ENROLLMENT, runtime.sessionToken]) assert.equal(text.includes(secret), false, "phone access never returns the gateway key or the local session token");
      return JSON.parse(text);
    };
    const unset = await access("/remote-chat/access");
    assert.deepEqual([unset.keyStorage, unset.access.state, unset.gatewayOrigin, unset.key], ["available", "off", undefined, undefined], "phone access starts off and unset");
    await access("/remote-chat/access", "POST", { idempotencyKey: "smoke-phone-early", projectId: PROJECT_ID }, 409, "smoke-phone-early");
    const saved = await access("/remote-chat/access/settings", "PUT",
      { expectedVersion: unset.version, idempotencyKey: "smoke-phone-settings", gatewayOrigin, key: PHONE_KEY }, 200, "smoke-phone-settings");
    assert.deepEqual([saved.gatewayOrigin, saved.key], [gatewayOrigin, PHONE_KEY], "the settings keep the address and only the key's reference");
    const turnedOn = await access("/remote-chat/access", "POST", { idempotencyKey: "smoke-phone-on", projectId: PROJECT_ID }, 200, "smoke-phone-on");
    assert.deepEqual([turnedOn.access.state, turnedOn.access.projectId, turnedOn.access.connected], ["on", PROJECT_ID, true], "phone access is on for the project in view");
    assert.deepEqual(phoneKeys.reads, [PHONE_KEY], "the key was read once, by its exact reference and version");
    const firstLink = new URL(turnedOn.access.pairing.pairingUrl);
    assert.equal(firstLink.origin, gatewayOrigin, "the pairing link opens the gateway's phone page");
    const phoneSession = await browser("/sessions", "POST", { pairingToken: new URLSearchParams(firstLink.hash.slice(1)).get("pairingToken") });
    assert.equal(phoneSession.projectId, PROJECT_ID, "the phone pairs only the project phone access is on for");
    const paired = await until(async () => {
      const view = await access("/remote-chat/access");
      return view.access.pairing === undefined && view.access.phones?.length === 1 && view;
    }, "the paired phone in the desktop's list");
    assert.equal(paired.access.phones[0].sessionId, phoneSession.sessionId, "the desktop lists the phone that paired");
    assert.ok(Number.isFinite(Date.parse(paired.access.phones[0].pairedAt)), "the desktop shows when the phone paired");
    const phoneSnapshot = await remote("snapshot", {}, ids.nextId(), 200, phoneSession.sessionToken);
    assert.equal(phoneSnapshot.body.projection.loadedProjectId, PROJECT_ID, "the phone reads the local chat through the service's bridge");
    const newCode = await access("/remote-chat/access/pairings", "POST", undefined, 200, "smoke-phone-code");
    assert.notEqual(newCode.access.pairing.pairingUrl, turnedOn.access.pairing.pairingUrl, "New code makes another one-time link");
    await access(`/remote-chat/access/phones/${encodeURIComponent(phoneSession.sessionId)}`, "DELETE", undefined, 200, "smoke-phone-disconnect");
    await browser("/connection", "GET", undefined, phoneSession.sessionToken, 401);
    const turnedOff = await access("/remote-chat/access", "DELETE", undefined, 200, "smoke-phone-off");
    assert.equal(turnedOff.access.state, "off", "Turn off ends phone access");
    const unusedLink = new URL(newCode.access.pairing.pairingUrl);
    await browser("/sessions", "POST", { pairingToken: new URLSearchParams(unusedLink.hash.slice(1)).get("pairingToken") }, undefined, 401);
    for (const call of ["POST /remote-chat/v1/computers", "GET /remote-chat/v1/computers/:id/sessions", "DELETE /remote-chat/v1/computers/:id"]) {
      assert.ok(phoneGatewayCalls.includes(call), `phone access used ${call}`);
    }

    await bridge.close(); bridge = undefined;
    await gateway.close();
    assert.equal(gateway.server.listening, false, "gateway shutdown closes admission after an aborted desktop poll");
    const remainingConnections = await new Promise((resolve, reject) => gateway.server.getConnections((error, count) => error ? reject(error) : resolve(count)));
    assert.equal(remainingConnections, 0, "gateway shutdown does not retain HTTP peers");
    gateway = undefined;
    assert.deepEqual(await readdir(gatewayRoot), [], "gateway wrote no chat, project, credential or other persistent files");
    await runtime.close();
    runtime = await startSidecar({ dataRoot, diagnostics: new FakeOperationalDiagnostics(), workExecutorFactory: factory });
    const recovered = await jsonResponse(await nativeFetch(`http://127.0.0.1:${runtime.port}/client/cockpit?projectId=${PROJECT_ID}&views=`, {
      headers: { "x-orchestra-session": runtime.sessionToken }, signal: deadline,
    }), 200, "restarted local service");
    for (const content of [FIRST_INPUT, UNCERTAIN_INPUT]) {
      assert.equal(recovered.projection.committed.filter(entry => entry.kind === "message" && entry.body === content).length, 1,
        "canonical chat survives local restart after the gateway is gone");
    }
    for (const answer of answeredQuestions) {
      const replies = recovered.projection.committed.filter(entry => entry.messageId === answer.answerMessageId);
      assert.equal(replies.length, 1, "each remote answer survives local restart exactly once");
      assert.deepEqual([replies[0].author.kind, replies[0].body, replies[0].replyPreview.messageId], ["human", answer.content, answer.questionMessageId],
        "the canonical answer retains its human attribution and question linkage");
    }
    assert.ok(recovered.projection.agentQuestions.some(entry => entry.questionId === offlineQuestion.questionId), "a refused offline answer leaves the question open after restart");
    assert.equal(turns.length, 5, "restart does not replay settled chat or question-answer turns");
    console.log("Remote chat local HTTP smoke passed: pairing, authoritative progress, send/history, choice/text/skip answers, response loss, stale/duplicate refusal, revocation, offline refusal, desktop phone access and local persistence.");
  } finally {
    disconnectTransport = true;
    transportAbort.abort();
    try { await bridge?.close(); }
    finally {
      try { await gateway?.close(); }
      finally {
        try { await runtime?.close(); }
        finally { process.chdir(originalCwd); await rm(root, { recursive: true, force: true }); }
      }
    }
  }
}

await main().catch(error => {
  console.error(`Remote chat local HTTP smoke failed: ${error instanceof Error ? error.message : "unknown failure"}`);
  process.exitCode = 1;
});
