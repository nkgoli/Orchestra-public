/** FR-REMOTE-010/NFR-SEC-001/NFR-REL-001: fixed local routes, current pairing authority and uncertain-effect recovery against deterministic HTTP ports. */
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { cockpitProjectionFixture } from "../../../../../app/src/tests/cockpit-projection-fixture.ts";
import { FakeRemoteChatClock, FakeRemoteChatFetch, FakeRemoteChatIds } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { RemoteChatLocalRouter } from "../../../../dist/infrastructure/remote-chat/local-router.js";
import { RemoteChatDesktopBridge } from "../../../../dist/infrastructure/remote-chat/desktop-bridge.js";
import { remoteGatewayOrigin, localChatOrigin } from "../../../../dist/infrastructure/remote-chat/http.js";
import { createRemoteChatAccessBridge, readRemoteChatLaunchPacket, remoteChatPairingForUi } from "../../../../dist/composition/remote-chat/bridge-launch.js";

const token = "fixture-local-session-token-".padEnd(64, "l");
const enrollment = "fixture-enrollment-token-".padEnd(64, "e");
const computer = "fixture-computer-token-".padEnd(64, "c");
const clockStart = 1_000;
const configuration = { gatewayOrigin: "https://gateway.example/", enrollmentToken: enrollment, installationId: "installation-1", label: "Computer",
  projectId: "project-1", localPort: 4317, localSessionToken: token };
const identity = { instanceId: "instance-1", tenantId: "local", subjectId: "local-user" };
const questionId = `question:${"a".repeat(32)}`;
const image = { imageId: "image-one", position: 1, safeName: "image-one.png", mediaType: "image/png", byteLength: 8,
  contentDigest: "a".repeat(64) };
const imageChunk = { imageId: image.imageId, mediaType: image.mediaType, byteLength: image.byteLength, contentDigest: image.contentDigest,
  offset: 0, nextOffset: 8, complete: true, base64: "iVBORw0KGgo=" };
const delivery = (operation, payload, extra = {}) => ({ requestId: "request-1", sessionId: "session-1", projectId: "project-1", expiresAt: 10_000,
  operation, ...(payload === undefined ? {} : { payload }), ...extra });

/** A valid service projection carries unrelated local views so the test proves they do not cross the relay. */
function projection() {
  const p = cockpitProjectionFixture();
  p.agentActivity = { asOfPosition: "1", rosterCount: 1, activeAgentCount: 1, agents: [{
    agent: { id: "lead", name: "Agent", role: "Product Manager", color: "#7ea8ee" }, responsibility: "manager", status: "responding",
    activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false, control: { agentAttemptId: "attempt-1", version: 1 },
  }] };
  p.agentQuestions = [{ questionId, messageId: "question-message-1", question: "Which option?", choices: ["First", "Second"], askedAt: p.now }];
  p.chatImageGallery = { galleryId: "gallery-one", totalCount: 1, images: [image] };
  p.workHierarchy = { asOfPosition: "1", truncated: false, items: [], plan: { version: 3, goal: "Fixture", guardrails: [], accepted: true,
    activeStageId: "stage-1", waitingOnYou: [], phases: [{ id: "stage-1", number: 1, title: "Phase", goal: "Fixture", doneWhen: [], gate: "human",
      roundLimit: 2, status: "inReview", rounds: 1, progress: { done: 0, total: 0 }, nodes: [] }], decisions: [], progress: { done: 0, total: 0 },
    review: { stageId: "stage-1", approvalId: "approval-1", summary: "Review this phase.", submittedAt: p.now, artifacts: [], criteria: [] },
    proposal: { proposalId: "proposal-1", summary: "A bounded change.", proposedAt: p.now },
    yourTasks: [{ taskId: "your-task-1", stageId: "stage-1", title: "Choose", doneWhen: "Choose an option." }],
  } };
  return p;
}

function fixture({ authorize = async () => true, getImage = () => ({ json: imageChunk }), post = () => ({ status: 202, json: { accepted: true, channel: { channelId: "channel-1", version: 4 } } }) } = {}) {
  const clock = new FakeRemoteChatClock(clockStart);
  const state = { projection: projection(), identity: structuredClone(identity), active: true };
  const handle = ({ url, call }) => {
    const path = new URL(url).pathname;
    if (call.method === "POST") return post(call);
    if (path === "/handshake") return { json: state.identity };
    if (path === "/client/cockpit") return { json: { version: 7, projection: state.projection } };
    if (path === "/phase10/projects/project-1/commands") return { json: { projectId: "project-1", active: state.active } };
    if (path === "/client/cockpit/history") return { json: { requestId: "local-request-1", correlationId: "local-correlation-1", messages: [], history: { hasEarlier: false } } };
    if (path === "/projects/project-1/chat-images/image-one") return getImage(call);
    throw new Error("UNEXPECTED_LOCAL_ROUTE");
  };
  const fetchPort = new FakeRemoteChatFetch(Array.from({ length: 250 }, () => handle));
  const router = new RemoteChatLocalRouter({ port: 4317, sessionToken: token, projectId: "project-1", fetch: fetchPort.fetch, now: () => clock.now(), authorize });
  return { router, fetchPort, state, clock };
}

/** Drain scheduled promise continuations without wall-clock sleeps or real network traffic. */
async function until(predicate) {
  for (let step = 0; step < 2_000; step++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Deterministic bridge did not reach its expected boundary");
}

export async function verifyContract() {
  await assertContractCase("UI-174/NFR-SEC-001: image reads forward only paired-project catalog entries and revoke before bytes escape", async () => {
    const context = fixture();
    await context.router.initialize();
    const snapshot = await context.router.execute(delivery("snapshot"));
    assert.deepEqual(snapshot.body.projection.chatImageGallery, context.state.projection.chatImageGallery);
    assert.equal(JSON.stringify(snapshot.body).includes(imageChunk.base64), false, "bytes never enter snapshot");
    const read = await context.router.execute(delivery("image", { imageId: image.imageId, offset: 0 }));
    assert.equal(read.status, 200, JSON.stringify(read));
    assert.deepEqual(read.body, imageChunk);
    const imageCalls = () => context.fetchPort.calls.filter(call => new URL(call.url).pathname.includes("/chat-images/"));
    assert.equal(imageCalls().length, 1);
    assert.equal(new URL(imageCalls()[0].url).search, "?offset=0");
    assert.equal(imageCalls()[0].method, "GET");
    for (const [payload, extra] of [
      [{ imageId: "other-project-image", offset: 0 }, {}], [{ imageId: image.imageId, offset: 0 }, { projectId: "other-project" }],
      [{ imageId: image.imageId, offset: -1 }, {}], [{ imageId: image.imageId, offset: 1.5 }, {}], [{ imageId: image.imageId, offset: 8 }, {}],
      [{ imageId: image.imageId, offset: 0, path: "../../private" }, {}], [{ imageId: "https://external.example/image.png", offset: 0 }, {}],
      [{ imageId: image.imageId, offset: 0 }, { expiresAt: clockStart }],
    ]) assert.ok((await context.router.execute(delivery("image", payload, extra))).status >= 400);
    assert.equal(imageCalls().length, 1, "denied selectors do not reach media route");
    assert.equal(context.fetchPort.calls.some(call => call.method === "POST"), false);
    for (const changed of [{ imageId: "other" }, { mediaType: "image/jpeg" }, { contentDigest: "b".repeat(64) },
      { byteLength: 9 }, { offset: 1 }, { nextOffset: 9 }, { base64: "%%%" }]) {
      const invalid = fixture({ getImage: () => ({ json: { ...imageChunk, ...changed } }) });
      await invalid.router.initialize();
      assert.equal((await invalid.router.execute(delivery("image", { imageId: image.imageId, offset: 0 }))).status, 400);
    }
    let checks = 0;
    const revoked = fixture({ authorize: async () => ++checks < 3 });
    await revoked.router.initialize();
    const denied = await revoked.router.execute(delivery("image", { imageId: image.imageId, offset: 0 }));
    assert.equal(denied.status, 403); assert.equal(denied.body.code, "REMOTE_CHAT_SESSION_REVOKED");
    assert.equal(Object.hasOwn(denied.body, "base64"), false);
    context.state.identity.instanceId = "replacement";
    assert.equal((await context.router.execute(delivery("image", { imageId: image.imageId, offset: 0 }))).body.code, "REMOTE_CHAT_LOCAL_IDENTITY_CHANGED");
  });

  await assertContractCase("UI-174/UI-165/NFR-SEC-001: progress preserves local profile and Task truth while excluding runtime authority and raw model output", async () => {
    const context = fixture();
    const activity = context.state.projection.agentActivity;
    activity.rosterCount = 3;
    activity.activeAgentCount = 2;
    activity.agents.push({
      agent: { id: "builder", name: "Builder", role: "Developer", color: "#7ea8ee" }, responsibility: "consultant", status: "working",
      activeTaskCount: 2,
      tasks: [
        { id: "task-z", key: "TASK-2", title: "Build the view", state: "IN_PROGRESS", attention: "NORMAL", execution: "running",
          control: { agentId: "builder.sub-a", agentAttemptId: "attempt-builder", version: 1 } },
        { id: "task-a", key: "TASK-1", title: "Review the next view", state: "IN_PROGRESS", attention: "BLOCKED", execution: "queued" },
      ],
      narrative: [{ narrativeId: "narrative-1", committedAt: context.state.projection.now, body: "The layout is ready for checks.", source: "taskChat", workItemId: "task-z" }],
      narrativeTruncated: true,
      liveStream: [
        { streamId: "private-model", committedAt: context.state.projection.now, kind: "modelOutput", body: "PRIVATE_MODEL_OUTPUT", source: "runtime" },
        { streamId: "public-work", committedAt: context.state.projection.now, kind: "workNote", body: "Checking the layout.", source: "runtime", workItemId: "task-z", agentId: "builder.sub-a" },
        { streamId: "public-tool", committedAt: context.state.projection.now, kind: "toolActivity", body: "Running checks", source: "runtime", status: "working", provisional: true, toolName: "private-tool-name" },
      ], liveStreamTruncated: true,
      control: { agentAttemptId: "attempt-builder", version: 1 },
      workingOutput: { agentAttemptId: "attempt-builder", files: ["PRIVATE_WORKSPACE_PATH"], fileCount: 1 },
    }, {
      agent: { id: "reviewer", name: "Reviewer", role: "Reviewer", color: "#7ea8ee" }, responsibility: "consultant", status: "idle",
      activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false,
    });
    await context.router.initialize();
    const snapshot = await context.router.execute(delivery("snapshot"));
    assert.equal(snapshot.status, 200, JSON.stringify(snapshot));
    const progress = snapshot.body.projection.agentProgress;
    assert.equal(progress.asOfPosition, activity.asOfPosition);
    assert.equal(progress.rosterCount, 3);
    assert.equal(progress.activeAgentCount, 2);
    assert.deepEqual(progress.agents.map(entry => entry.id), ["lead", "builder", "reviewer"]);
    const builder = progress.agents[1];
    assert.equal(builder.color, activity.agents[1].agent.color);
    assert.equal(builder.status, "working");
    assert.equal(builder.activeTaskCount, 2);
    assert.deepEqual(builder.tasks.map(task => [task.id, task.state, task.attention, task.execution]), [
      ["task-z", "IN_PROGRESS", "NORMAL", "running"], ["task-a", "IN_PROGRESS", "BLOCKED", "queued"],
    ]);
    assert.deepEqual(builder.narrative, activity.agents[1].narrative);
    assert.equal(builder.narrativeTruncated, true);
    assert.deepEqual(builder.liveStream.map(entry => entry.streamId), ["public-work", "public-tool"]);
    assert.equal(builder.liveStreamTruncated, true);
    assert.equal(builder.liveStream[0].workItemId, "task-z");
    assert.equal(builder.liveStream[0].agentId, "builder.sub-a");
    for (const excluded of ["PRIVATE_MODEL_OUTPUT", "PRIVATE_WORKSPACE_PATH", "private-tool-name", "attempt-builder"]) {
      assert.equal(JSON.stringify(progress).includes(excluded), false, excluded);
    }
    activity.agents[1].status = "attention";
    activity.agents[1].tasks[0].attention = "NEEDS_INPUT";
    assert.equal((await context.router.execute(delivery("snapshot"))).body.projection.agentProgress.agents[1].status, "attention");
    activity.agents[1].narrative = Array.from({ length: 7 }, (_, index) => ({ narrativeId: `note-${index}`,
      committedAt: context.state.projection.now, body: "x".repeat(2400), source: "taskChat" }));
    activity.agents[1].liveStream = Array.from({ length: 12 }, (_, index) => ({ streamId: `stream-${index}`,
      committedAt: context.state.projection.now, body: "y".repeat(2400), kind: "workNote", source: "runtime" }));
    const bounded = (await context.router.execute(delivery("snapshot"))).body.projection.agentProgress.agents[1];
    assert.deepEqual(bounded.narrative.map(entry => entry.narrativeId), ["note-4", "note-5", "note-6"]);
    assert.deepEqual(bounded.liveStream.map(entry => entry.streamId), ["stream-6", "stream-7", "stream-8", "stream-9", "stream-10", "stream-11"]);
    assert.ok(bounded.narrative.every(entry => entry.body.length === 2000));
    assert.ok(bounded.liveStream.every(entry => entry.body.length === 2000 && entry.truncated));
    assert.equal(bounded.narrativeTruncated, true);
    assert.equal(bounded.liveStreamTruncated, true);
    delete context.state.projection.agentActivity;
    assert.equal(Object.hasOwn((await context.router.execute(delivery("snapshot"))).body.projection, "agentProgress"), false);
  });

  await assertContractCase("FR-REMOTE-010/NFR-SEC-001: main chat has a fixed owner, project and route allowlist", async () => {
    const context = fixture();
    await context.router.initialize();
    const snap = await context.router.execute(delivery("snapshot"));
    assert.equal(snap.status, 200, JSON.stringify(snap));
    assert.equal(snap.body.projection.selectedChannelId, "channel-1");
    assert.equal(snap.body.projection.mainAgent.control.agentAttemptId, "attempt-1");
    for (const field of ["workHierarchy", "agentActivity", "dashboard", "workspaceTeam", "memoryInspector", "canvases", "projects", "registryVersion"]) {
      assert.equal(Object.hasOwn(snap.body.projection, field), false, field);
    }
    const before = context.fetchPort.calls.length;
    assert.equal((await context.router.execute(delivery("snapshot", undefined, { projectId: "other-project" }))).status, 403);
    assert.equal((await context.router.execute(delivery("proxy", { path: "/local/service/stop" }))).status, 400);
    assert.equal(context.fetchPort.calls.length, before);
    for (const [operation, payload] of [
      ["snapshot", { path: "/local/service/stop" }], ["history", { channelId: "restricted-channel" }],
      ["send", { content: "text", expectedVersion: 3, idempotencyKey: "send-1", humanCommand: { kind: "task" } }],
      ["send", { content: "text", expectedVersion: 3, idempotencyKey: "send-1", attachmentIds: ["file-1"] }],
      ["decision", { kind: "outline", text: "author work", expectedVersion: 3, idempotencyKey: "decision-1" }],
      ["stop", { agentId: "consultant", agentAttemptId: "attempt-1", expectedVersion: 1, idempotencyKey: "stop-1" }],
    ]) assert.ok((await context.router.execute(delivery(operation, payload))).status >= 400, operation);
    assert.equal(context.fetchPort.calls.filter(call => call.method === "POST").length, 0);
    context.state.identity.instanceId = "instance-2";
    assert.equal((await context.router.execute(delivery("snapshot"))).body.code, "REMOTE_CHAT_LOCAL_IDENTITY_CHANGED");
  });

  await assertContractCase("FR-REMOTE-010/NFR-REL-001: declared chat commands preserve keys and versions while expiry and revocation refuse before effects", async () => {
    const context = fixture({ post: call => new URL(call.url).pathname.includes("/messages")
      ? { status: 202, json: { channel: { channelId: "channel-1", version: 4 } } }
      : { status: 202, json: { accepted: true, version: 4, messageId: "answer-1" } } });
    await context.router.initialize();
    const commands = [
      ["send", { expectedVersion: 3, idempotencyKey: "same-authored-key", content: "Human's exact instruction" }],
      ["send", { expectedVersion: 3, idempotencyKey: "steer-1", content: "Steer this turn", agentInput: { mode: "steer", agentId: "lead", agentAttemptId: "attempt-1", expectedVersion: 1 } }],
      ["question", { questionId, answer: { kind: "choice", choice: "First", note: "Please proceed" }, idempotencyKey: "answer-1" }],
      ["decision", { kind: "stage", stageId: "stage-1", approvalId: "approval-1", expectedVersion: 3, decision: "approve", idempotencyKey: "approve-1" }],
      ["decision", { kind: "proposal", proposalId: "proposal-1", expectedVersion: 3, decision: "decline", idempotencyKey: "decline-1" }],
      ["decision", { kind: "completeTask", taskId: "your-task-1", expectedVersion: 3, note: "Done", idempotencyKey: "task-1" }],
      ["stop", { agentId: "lead", agentAttemptId: "attempt-1", expectedVersion: 1, idempotencyKey: "stop-1" }],
    ];
    for (const [operation, payload] of commands) assert.equal((await context.router.execute(delivery(operation, payload))).status, 202, operation);
    const posts = context.fetchPort.calls.filter(call => call.method === "POST");
    assert.equal(posts.length, commands.length);
    assert.deepEqual(JSON.parse(posts[0].body), { projectId: "project-1", expectedVersion: 3, content: "Human's exact instruction", idempotencyKey: "same-authored-key" });
    assert.equal(posts[0].headers["idempotency-key"], "same-authored-key");
    assert.equal(new URL(posts.at(-1).url).pathname, "/projects/project-1/agents/lead/attempt-commands");
    assert.equal(JSON.parse(posts.at(-1).body).action, "interrupt");
    const history = await context.router.execute(delivery("history", { limit: 100 }));
    assert.equal(history.status, 200);
    assert.equal(history.body.requestId, "local-request-1");
    assert.equal(history.body.correlationId, "local-correlation-1");
    assert.equal((await context.router.execute(delivery("send", commands[0][1], { expiresAt: clockStart }))).status, 410);
    assert.equal(context.fetchPort.calls.filter(call => call.method === "POST").length, commands.length);
    let authorizations = 0;
    const revoked = fixture({ authorize: async () => ++authorizations === 1 });
    await revoked.router.initialize();
    assert.equal((await revoked.router.execute(delivery("send", commands[0][1]))).status, 403);
    assert.equal(revoked.fetchPort.calls.filter(call => call.method === "POST").length, 0, "revoked after read, before write");
    context.state.active = false;
    assert.equal((await context.router.execute(delivery("send", commands[0][1]))).body.code, "PROJECT_PAUSED_RESUME_REQUIRED");
  });

  await assertContractCase("ADR-359/FR-REMOTE-010: with two phases waiting for review, the remote chat decides each one", async () => {
    const context = fixture();
    const plan = context.state.projection.workHierarchy.plan;
    const second = { stageId: "stage-2", approvalId: "approval-2", summary: "Review the other phase.", submittedAt: plan.review.submittedAt, artifacts: [], criteria: [] };
    plan.phases.push({ ...plan.phases[0], id: "stage-2", number: 2, title: "Other", after: [] });
    plan.activeStageIds = ["stage-1", "stage-2"];
    plan.reviews = [plan.review, second];
    await context.router.initialize();
    const snapshot = await context.router.execute(delivery("snapshot"));
    assert.deepEqual(snapshot.body.projection.planDecisionContext.reviews.map(({ stageId }) => stageId), ["stage-1", "stage-2"]);
    const decide = (stageId, approvalId, key) => context.router.execute(delivery("decision",
      { kind: "stage", stageId, approvalId, expectedVersion: 3, decision: "approve", idempotencyKey: key }));
    assert.equal((await decide("stage-2", "approval-2", "approve-2")).status, 202);
    assert.equal((await decide("stage-2", "approval-1", "mismatched")).body.code, "PLAN_REVIEW_NOT_CURRENT", "an approval decides only its own phase");
    const posts = context.fetchPort.calls.filter(call => call.method === "POST");
    assert.deepEqual(posts.map(call => new URL(call.url).pathname), ["/projects/project-1/plan/stages/stage-2/decision"]);
    assert.equal(JSON.parse(posts[0].body).approvalId, "approval-2");
  });

  await assertContractCase("NFR-SEC-001/FR-REMOTE-010: launch refuses network targets and keeps private local bootstrap out of pairing", async () => {
    for (const gateway of ["http://gateway.example/", "https://name:secret@gateway.example/", "https://gateway.example/arbitrary", "https://gateway.example/?target=local"]) {
      assert.throws(() => remoteGatewayOrigin(gateway, true));
    }
    assert.equal(remoteGatewayOrigin("http://127.0.0.1:8787/", true).hostname, "127.0.0.1");
    assert.throws(() => remoteGatewayOrigin("http://localhost:8787/", true));
    for (const port of [0, 80, 65536, 1234.5]) assert.throws(() => localChatOrigin(port));
    const packet = { gatewayOrigin: configuration.gatewayOrigin, enrollmentToken: enrollment, installationId: "installation-1", label: "Computer", projectId: "project-1" };
    const launch = await readRemoteChatLaunchPacket(Readable.from([`${JSON.stringify(packet)}\n`]), { port: 4317, sessionToken: token });
    assert.equal(launch.localSessionToken, token);
    await assert.rejects(readRemoteChatLaunchPacket(Readable.from([`${JSON.stringify(configuration)}\n`]), { port: 4317, sessionToken: token }));
    const output = remoteChatPairingForUi(launch, { pairingToken: "invitation-token", expiresAt: 10_000 });
    assert.equal(output.pairingUrl, "https://gateway.example/chat.html#pairingToken=invitation-token");
    assert.equal(JSON.stringify(output).includes(token), false);
    assert.equal(JSON.stringify(output).includes(enrollment), false);
  });

  await verifyReconnect();
  await verifyReadRetention();
  await verifyShutdown();
  await verifyPhoneAccess();
}

/** Repeated phone refreshes release read outcomes and cannot consume the bounded mutation receipt budget. */
async function verifyReadRetention() {
  await assertContractCase("NFR-REL-001/FR-REMOTE-010: refreshing chat never exhausts mutation receipts", async () => {
    const source = fixture(), results = [];
    let polls = 0, effects = 0;
    const requests = [delivery("snapshot", undefined, { requestId: "read-1" }), delivery("image", { imageId: image.imageId, offset: 0 }, { requestId: "read-2" }),
      delivery("image", { imageId: image.imageId, offset: 0 }, { requestId: "read-3" }), delivery("send", { expectedVersion: 3, idempotencyKey: "mutation-1", content: "One effect" }, { requestId: "mutation-1" })];
    const handler = ({ url, call }) => {
      const path = new URL(url).pathname;
      if (new URL(url).hostname === "127.0.0.1") {
        if (call.method === "POST") { effects++; return { status: 202, json: { channel: { channelId: "channel-1", version: 4 } } }; }
        if (path === "/handshake") return { json: identity };
        if (path === "/client/cockpit") return { json: { version: 7, projection: source.state.projection } };
        if (path === "/projects/project-1/chat-images/image-one") return { json: imageChunk };
        return { json: { projectId: "project-1", active: true } };
      }
      if (call.method === "DELETE") return { status: 204 };
      if (path.endsWith("/computers")) return { json: { computerId: "computer-1", computerToken: computer } };
      if (path.endsWith("/pairings")) return { json: { pairingToken: "pairing-token-".padEnd(48, "p"), expiresAt: 10_000 } };
      if (path.endsWith("/authorize")) return { json: { authorized: true, projectId: "project-1", expiresAt: 10_000 } };
      if (path.endsWith("/results")) { results.push(JSON.parse(call.body).result); return { json: { accepted: true } }; }
      if (path.endsWith("/poll")) return ++polls === 1 ? { json: { requests } } : { defer: true };
      throw new Error("UNEXPECTED_GATEWAY_ROUTE");
    };
    const fetchPort = new FakeRemoteChatFetch(Array.from({ length: 200 }, () => handler));
    const bridge = new RemoteChatDesktopBridge(configuration, { fetch: fetchPort.fetch, now: () => clockStart,
      nextId: () => "connection-1", wait: async () => {}, maximumRetainedMutationOutcomes: 1 });
    await bridge.start();
    await until(() => results.length === 4);
    assert.equal(results.filter(result => result.status === 200).length, 3);
    assert.equal(results.find(result => result.requestId === "mutation-1").status, 202);
    assert.equal(effects, 1);
    await bridge.close();
  });
}

/** Multiple delivery attempts and a lost post-commit response must not repeat the underlying command. */
async function verifyReconnect() {
  await assertContractCase("NFR-REL-001/FR-REMOTE-010: duplicate deliveries retain an uncertain outcome and never issue a fresh local command", async () => {
    const clock = new FakeRemoteChatClock(clockStart), ids = new FakeRemoteChatIds();
    const source = fixture();
    let pollCount = 0, effects = 0;
    const results = [];
    const request = delivery("send", { expectedVersion: 3, idempotencyKey: "stable-command-1", content: "Run once" });
    const handler = ({ url, call }) => {
      if (new URL(url).hostname === "127.0.0.1") {
        if (call.method === "POST") { effects++; return new Error("connection lost after effect"); }
        const path = new URL(url).pathname;
        if (path === "/handshake") return { json: identity };
        if (path === "/client/cockpit") return { json: { version: 7, projection: source.state.projection } };
        return { json: { projectId: "project-1", active: true } };
      }
      const path = new URL(url).pathname;
      if (call.method === "DELETE") return { status: 204 };
      if (path.endsWith("/computers")) return { status: 201, json: { computerId: "computer-1", computerToken: computer } };
      if (path.endsWith("/pairings")) return { status: 201, json: { pairingToken: "pairing-token-".padEnd(48, "p"), expiresAt: 10_000 } };
      if (path.endsWith("/authorize")) return { json: { authorized: true, projectId: "project-1", expiresAt: 10_000 } };
      if (path.endsWith("/results")) { results.push(JSON.parse(call.body).result); return { json: { accepted: true } }; }
      if (path.endsWith("/poll")) {
        pollCount++;
        return pollCount <= 2 ? { json: { requests: [request] } } : { defer: true };
      }
      throw new Error("UNEXPECTED_GATEWAY_ROUTE");
    };
    const fetchPort = new FakeRemoteChatFetch(Array.from({ length: 200 }, () => handler));
    const bridge = new RemoteChatDesktopBridge(configuration, { fetch: fetchPort.fetch, now: () => clock.now(), nextId: () => ids.nextId(), wait: async () => {} });
    await bridge.start();
    await until(() => results.length === 2);
    assert.equal(effects, 1);
    assert.equal(results[0].status, 502);
    assert.equal(results[0].body.code, "REMOTE_CHAT_OUTCOME_UNKNOWN");
    assert.deepEqual(results[1], results[0]);
    const remoteCalls = fetchPort.calls.filter(call => new URL(call.url).hostname === "gateway.example");
    for (const call of remoteCalls) {
      assert.equal(Object.hasOwn(call.headers, "x-orchestra-session"), false);
      assert.equal(JSON.stringify(call).includes(token), false, "local credential cannot enter gateway request");
    }
    await bridge.close();
    assert.equal(fetchPort.pendingRequests, 0);
    assert.equal(fetchPort.calls.some(call => call.method === "DELETE" && new URL(call.url).pathname === "/remote-chat/v1/computers/computer-1"), true);
  });
}

/** Shutdown closes admission and remote grants while an already accepted local request remains owned by the desktop service. */
async function verifyShutdown() {
  await assertContractCase("FR-REMOTE-010/NFR-SEC-001: desktop shutdown revokes retained browser sessions without cancelling local work", async () => {
    const source = fixture(), results = [];
    let polls = 0, revocations = 0;
    const request = delivery("send", { expectedVersion: 3, idempotencyKey: "accepted-command-1", content: "Continue locally" });
    const handler = ({ url, call }) => {
      const path = new URL(url).pathname;
      if (new URL(url).hostname === "127.0.0.1") {
        if (call.method === "POST") return { defer: true };
        if (path === "/handshake") return { json: identity };
        if (path === "/client/cockpit") return { json: { version: 7, projection: source.state.projection } };
        return { json: { projectId: "project-1", active: true } };
      }
      if (call.method === "DELETE") { revocations++; return { status: 204 }; }
      if (path.endsWith("/computers")) return { json: { computerId: "computer-1", computerToken: computer } };
      if (path.endsWith("/pairings")) return { json: { pairingToken: "pairing-token-".padEnd(48, "p"), expiresAt: 10_000 } };
      if (path.endsWith("/authorize")) return { json: { authorized: true, projectId: "project-1", expiresAt: 10_000 } };
      if (path.endsWith("/results")) { results.push(JSON.parse(call.body)); return { json: { accepted: true } }; }
      if (path.endsWith("/poll")) return ++polls === 1 ? { json: { requests: [request] } } : { defer: true };
      throw new Error("UNEXPECTED_GATEWAY_ROUTE");
    };
    const fetchPort = new FakeRemoteChatFetch(Array.from({ length: 200 }, () => handler));
    const bridge = new RemoteChatDesktopBridge(configuration, { fetch: fetchPort.fetch, now: () => clockStart, nextId: () => "connection-1", wait: async () => {} });
    await bridge.start();
    await until(() => fetchPort.calls.some(call => call.method === "POST" && new URL(call.url).hostname === "127.0.0.1"));
    const shutdown = bridge.close();
    await until(() => revocations === 1 && fetchPort.pendingRequests === 1);
    const localPost = fetchPort.calls.find(call => call.method === "POST" && new URL(call.url).hostname === "127.0.0.1");
    assert.equal(localPost.signal, undefined, "browser/bridge shutdown does not abort the accepted local operation");
    fetchPort.resolveNext({ status: 202, json: { channel: { channelId: "channel-1", version: 4 } } });
    await shutdown;
    assert.equal(results.length, 0, "revoked sessions receive no retained result");
    assert.equal(fetchPort.pendingRequests, 0);
    assert.equal(fetchPort.calls.filter(call => new URL(call.url).pathname.includes("attempt-commands")).length, 0, "shutdown is not chat Stop");
  });
}

/** ADR-368: what the desktop's phone panel reads from the bridge — paired phones, connection, and why a start failed. */
async function verifyPhoneAccess() {
  const local = (source) => ({ url }) => {
    const path = new URL(url).pathname;
    if (path === "/handshake") return { json: identity };
    if (path === "/client/cockpit") return { json: { version: 7, projection: source.state.projection } };
    return { json: { projectId: "project-1", active: true } };
  };
  await assertContractCase("ADR-368/UI-174: the bridge lists this project's paired phones without credentials and reports its connection", async () => {
    const source = fixture();
    let polls = 0;
    const handler = (step) => {
      const { url, call } = step;
      if (new URL(url).hostname === "127.0.0.1") return local(source)(step);
      const path = new URL(url).pathname;
      if (call.method === "DELETE") return { status: 204 };
      if (path.endsWith("/computers")) return { status: 201, json: { computerId: "computer-1", computerToken: computer } };
      if (path.endsWith("/pairings")) return { status: 201, json: { pairingToken: "pairing-token-".padEnd(48, "p"), expiresAt: 10_000 } };
      if (path.endsWith("/sessions") && call.method === "GET") return { json: { sessions: [
        { sessionId: "session-1", projectId: "project-1", pairedAt: 2_000, expiresAt: 3_602_000 },
        { sessionId: "session-other", projectId: "project-2", expiresAt: 3_602_000 },
      ] } };
      if (path.endsWith("/poll")) {
        polls++;
        return polls === 1 ? new Error("gateway unreachable") : { defer: true };
      }
      throw new Error("UNEXPECTED_GATEWAY_ROUTE");
    };
    const fetchPort = new FakeRemoteChatFetch(Array.from({ length: 50 }, () => handler));
    let resumePoll;
    const bridge = new RemoteChatDesktopBridge(configuration, { fetch: fetchPort.fetch, now: () => clockStart, nextId: () => "connection-1",
      wait: () => new Promise((resolve) => { resumePoll = resolve; }) });
    assert.equal(bridge.connected, false, "not connected before it starts");
    await bridge.start();
    await until(() => resumePoll !== undefined);
    assert.equal(bridge.connected, false, "a failed poll reads as reconnecting");
    resumePoll();
    await until(() => polls === 2);
    assert.deepEqual(await bridge.sessions(), [{ sessionId: "session-1", projectId: "project-1", pairedAt: 2_000, expiresAt: 3_602_000 }],
      "another project's session is not this pairing's phone");
    const listing = fetchPort.calls.find(call => call.method === "GET" && new URL(call.url).pathname === "/remote-chat/v1/computers/computer-1/sessions");
    assert.equal(listing.headers.authorization, `Bearer ${computer}`);
    assert.equal(JSON.stringify(listing).includes(token), false, "the local token never reaches the gateway");
    await bridge.close();
    assert.equal(bridge.connected, false);
  });

  await assertContractCase("ADR-368/NFR-SEC-001: a start names a refused key, a down gateway and an unreadable local service apart", async () => {
    const source = fixture();
    const start = async ({ enrollStatus, localHandshake = 200 }) => {
      const handler = (step) => {
        const { url, call } = step;
        if (new URL(url).hostname === "127.0.0.1") {
          if (new URL(url).pathname === "/handshake" && localHandshake !== 200) return { status: localHandshake, json: {} };
          return local(source)(step);
        }
        if (call.method === "DELETE") return { status: 204 };
        return { status: enrollStatus, json: { code: "REFUSED" } };
      };
      const bridge = new RemoteChatDesktopBridge(configuration, { fetch: new FakeRemoteChatFetch(Array.from({ length: 10 }, () => handler)).fetch,
        now: () => clockStart, nextId: () => "connection-1", wait: async () => {} });
      try { await bridge.start(); return "started"; } catch (error) { return error.message; } finally { await bridge.close(); }
    };
    assert.equal(await start({ enrollStatus: 401 }), "REMOTE_CHAT_ENROLLMENT_REFUSED");
    assert.equal(await start({ enrollStatus: 403 }), "REMOTE_CHAT_ENROLLMENT_REFUSED");
    assert.equal(await start({ enrollStatus: 429 }), "REMOTE_CHAT_GATEWAY_UNAVAILABLE");
    assert.equal(await start({ enrollStatus: 502 }), "REMOTE_CHAT_GATEWAY_UNAVAILABLE");
    assert.equal(await start({ enrollStatus: 201, localHandshake: 401 }), "REMOTE_CHAT_LOCAL_UNAVAILABLE");
  });

  await assertContractCase("ADR-368: the service's phone bridge hands the desktop a pairing link, not the raw code", async () => {
    const source = fixture();
    const handler = (step) => {
      const { url, call } = step;
      if (new URL(url).hostname === "127.0.0.1") return local(source)(step);
      const path = new URL(url).pathname;
      if (call.method === "DELETE") return { status: 204 };
      if (path.endsWith("/computers")) return { status: 201, json: { computerId: "computer-1", computerToken: computer } };
      if (path.endsWith("/pairings")) return { status: 201, json: { pairingToken: "pairing-token-".padEnd(48, "p"), expiresAt: 10_000 } };
      return { defer: true };
    };
    const fetchPort = new FakeRemoteChatFetch(Array.from({ length: 20 }, () => handler));
    const bridge = createRemoteChatAccessBridge(configuration, new RemoteChatDesktopBridge(configuration, { fetch: fetchPort.fetch,
      now: () => clockStart, nextId: () => "connection-1", wait: async () => {} }));
    assert.deepEqual(await bridge.start(), { pairingUrl: `https://gateway.example/chat.html#pairingToken=${"pairing-token-".padEnd(48, "p")}`, expiresAt: 10_000 });
    assert.equal(bridge.connected, true);
    await bridge.close();
    assert.equal(bridge.connected, false);
  });
}
