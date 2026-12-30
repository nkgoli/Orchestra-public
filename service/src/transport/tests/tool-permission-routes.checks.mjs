import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { projectDecisionInbox } from "../../../dist/composition/sidecar/decision-inbox.js";
import { parseProjectDecisionInbox, parseProjectToolPermissionState } from "@orchestra/schemas/wire/tool-permissions";
import { NativeToolPermissionDirectory } from "../../../dist/infrastructure/runtime/native-tool-permissions.js";
import { registerToolPermissionRoutes } from "../../../dist/transport/tool-permission-routes.js";
import { createNativeToolPermissions } from "../../../../integrations/acp/runtime-host/native-tool-permissions.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

export async function verifyContract() {
  await assertContractCase("UI-132 the decision inbox skips only immediate One shot reviews even while paused", () => {
    const decidesAt = "2026-11-06T22:00:00.000Z";
    const reviews = [
      { stageId: "first", approvalId: "routine", summary: "Prototype" },
      { stageId: "second", approvalId: "manual", summary: "Release" },
      { stageId: "third", approvalId: "timed", summary: "Preview" },
    ];
    for (const paused of [false, true]) {
      const inbox = projectDecisionInbox({
        projectId: "project-a", paused, plan: { stages: [], reviews }, questions: [], tasks: [], yourTasks: [],
        needsYou: new Set(), permissions: [], agentName: () => "Maya",
        deadlines: [
          { kind: "review", id: "routine", decidesAt, immediate: true },
          { kind: "takeover", id: "manual", decidesAt, immediate: true },
          { kind: "review", id: "timed", decidesAt },
        ],
      });
      assert.deepEqual(parseProjectDecisionInbox(inbox, "project-a").items, [
        { kind: "review", id: "manual", title: "Release", owner: "Maya" },
        { kind: "review", id: "timed", title: "Preview", owner: "Maya", ...(paused ? {} : { deadline: decidesAt }) },
      ]);
    }
  });
  await verifyPermissionRoutes();
  await verifyHelperPermissions();
  await verifyDefaultApproval();
  await verifyBackgroundApproval();
  await verifyProjectApproval();
  await verifyPermissionWake();
  await verifyOverlappingProjectPoll();
}

const verifyOverlappingProjectPoll = () => assertContractCase(
  "FR-RUNTIME-008: a slow project poll cannot hide a newer permission or resurrect a decision",
  { timeout: 10_000 }, async t => {
    const frozen = () => () => {};
    const active = new Set(["first", "slow"]);
    const current = async () => true;
    const directory = new NativeToolPermissionDirectory(frozen, frozen, () => 0);
    directory.watch(() => active, current);
    const permissions = createNativeToolPermissions({ timeoutMs: 630_000, autoApprovalWaitMs: 600_000,
      schedule: frozen, clear: cancel => cancel(), now: () => 0 });
    const end = permissions.begin("first", new AbortController().signal);
    const binding = { tenantId: "local", projectId: "project", taskId: "task:first",
      attemptId: "first", workReceiptId: "receipt:first" };
    const sent = [];
    const client = { async request(method, input) {
      if (method === "permissions.list") return permissions.list(input);
      sent.push(input);
      return permissions.decide(input);
    } };
    directory.track({ binding, agentId: "first", client });
    let release;
    directory.track({ binding: { ...binding, taskId: "task:slow", attemptId: "slow" },
      agentId: "slow", client: { request: () => new Promise(resolve => { release = () => resolve([]); }) } });
    t.after(() => { release?.(); end(); directory.close(); });
    const poll = () => directory.list("local", "project", active, current);
    const inbox = () => directory.observed("local", "project", active);
    const ask = () => permissions.request({ sessionId: "first", raw: {
      toolCall: { kind: "edit", locations: [{ path: "src/example.ts" }] }, options: [{ kind: "allow_once" }],
    } });
    const flush = () => new Promise(setImmediate);
    const empty = poll();
    await flush();
    const first = ask();
    directory.permissionPending(binding, client);
    await flush();
    const [prompt] = inbox();
    assert.ok(prompt?.autoApproveAt);
    release();
    assert.deepEqual((await empty).map(item => item.permissionId), [prompt.permissionId]);
    assert.deepEqual(inbox(), [prompt], "a stale empty list cannot erase the new prompt or its decision window");

    const beforeAnswer = poll();
    await flush();
    assert.equal(await directory.decide("local", "project", prompt.permissionId, "deny", current), "recorded");
    assert.equal((await first).decision, "deny");
    release();
    assert.deepEqual(await beforeAnswer, []);
    assert.deepEqual(inbox(), [], "a decision fences stale lists even without another read");

    const second = ask();
    const beforeGrant = poll();
    await flush();
    directory.setProjectApproval("local", "project", { enabled: true, version: 1 });
    directory.permissionPending(binding, client);
    await flush();
    assert.equal((await second).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    release();
    assert.deepEqual(await beforeGrant, []);
    await flush();
    assert.deepEqual(inbox(), []);
    assert.deepEqual(sent.map(entry => entry.decision), ["deny", "allow"], "no stale default was scheduled");

    directory.setProjectApproval("local", "project", { enabled: false, version: 2 });
    const anchor = ask();
    directory.permissionPending(binding, client);
    await flush();
    const [{ permissionId }] = inbox();
    assert.equal(await directory.decide("local", "project", permissionId, "allowTurn", current), "recorded");
    assert.equal((await anchor).decision, "allow");
    const followUp = ask();
    const duringGrant = poll();
    await flush();
    directory.permissionPending(binding, client);
    await flush();
    assert.equal((await followUp).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    assert.equal(directory.stopAutoApproval("local", "project", permissionId), "recorded");
    release();
    assert.deepEqual(await duringGrant, [], "stopping a grant cannot expose a prompt already handled by that grant");
    assert.deepEqual(inbox(), []);

    end();
    const next = permissions.begin("first", new AbortController().signal);
    t.after(next);
    const retained = ask();
    release = undefined;
    directory.setProjectApproval("local", "project", { enabled: true, version: 3 });
    await flush();
    assert.equal(typeof release, "function", "slow host is still listing");
    assert.equal(permissions.list().length, 0, "saved grant must not wait for another host or a fresh signal");
    release();
    assert.equal((await retained).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
  });

const verifyPermissionWake = () => assertContractCase(
  "FR-RUNTIME-008/NFR-SEC-001: host wake-ups recheck only live prompts and never replace approval",
  { timeout: 10_000 }, async t => {
    // Freeze all clocks. Every automatic choice below must happen before a poll or the default timer.
    const frozen = () => () => {};
    const directory = new NativeToolPermissionDirectory(frozen, frozen, () => 0);
    const active = new Set();
    let resume, checks = 0;
    const held = new Promise(resolve => { resume = resolve; });
    directory.watch(() => active, async binding => {
      if (binding.taskId === "task:slow") await held;
      return active.has(binding.attemptId);
    });
    t.after(() => { resume(); directory.close(); });
    const grant = version => directory.setProjectApproval("local", "project", { enabled: true, version },
      async () => { checks++; return true; });
    grant(1);
    const flush = () => new Promise(setImmediate);
    function host(id) {
      const binding = { tenantId: "local", projectId: "project", taskId: "task:" + id,
        attemptId: "attempt:" + id, workReceiptId: "receipt:" + id };
      const permissions = createNativeToolPermissions({ timeoutMs: 630_000, autoApprovalWaitMs: 600_000,
        schedule: frozen, clear: cancel => cancel(), now: () => 0 });
      const end = permissions.begin(id, new AbortController().signal);
      const ask = () => permissions.request({ sessionId: id, raw: {
        toolCall: { kind: "edit", locations: [{ path: "src/example.ts" }] }, options: [{ kind: "allow_once" }],
      } });
      const calls = [];
      const client = { async request(method, input) {
        calls.push(method);
        return method === "permissions.list" ? permissions.list(input) : permissions.decide(input);
      } };
      const release = directory.track({ binding, agentId: "owner.sub-aaaa", client });
      t.after(() => { end(); release(); });
      return { binding, client, ask, calls, wake: () => directory.permissionPending(binding, client), release, end };
    }
    const slow = host("slow"), fast = host("fast");
    const pending = slow.ask(), independent = fast.ask();
    slow.wake();
    await flush();
    assert.equal(slow.calls.length, 0, "a retained host cannot start a decision window");
    active.add(slow.binding.attemptId);
    active.add(fast.binding.attemptId);
    directory.permissionPending(slow.binding, fast.client);
    await flush();
    assert.equal(slow.calls.length, 0, "a different controller has no authority");
    slow.wake();
    await flush();
    fast.wake(); fast.wake();
    await flush();
    assert.deepEqual(slow.calls, ["permissions.list"]);
    assert.deepEqual(fast.calls, ["permissions.list", "permissions.decide"], "one live read, no wait for another host");
    assert.equal((await independent).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    assert.equal(checks, 1);
    directory.setProjectApproval("local", "project", { enabled: false, version: 2 });
    resume();
    await flush();
    assert.deepEqual(slow.calls, ["permissions.list"], "revocation wins over a suspended preflight");
    slow.end();
    assert.equal((await pending).decision, "cancel");

    const manual = fast.ask();
    fast.wake();
    await flush();
    const [request] = directory.observed("local", "project", new Set([fast.binding.attemptId]));
    assert.equal(Date.parse(request.autoApproveAt), 600_000, "without a project grant, preserve the full wait");
    assert.equal(await directory.decide("local", "project", request.permissionId, "allowTurn", async () => true), "recorded");
    assert.equal((await manual).reasonCode, "ACP_PERMISSION_HUMAN_ALLOWED");
    const next = fast.ask();
    fast.wake(); fast.wake();
    await flush();
    assert.equal((await next).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    const count = fast.calls.length;
    fast.wake();
    fast.release();
    await flush();
    assert.equal(fast.calls.length, count, "a queued signal cannot outlive its controller");

    slow.release();
    grant(3);
    const overlap = host("overlap");
    active.add(overlap.binding.attemptId);
    const before = directory.list("local", "project", active, async () => true);
    // The list captured an empty snapshot just before the actual prompt arrived.
    const live = overlap.ask();
    overlap.wake(); overlap.wake();
    await before;
    await flush();
    assert.deepEqual(overlap.calls, ["permissions.list", "permissions.list", "permissions.decide"]);
    assert.equal((await live).decision, "allow");
    assert.equal(checks, 2, "every single-use project decision rechecks durable consent");
  });


const verifyHelperPermissions = () => assertContractCase("UI-125: a helper's own approval is visible under the exact active owner attempt", async t => {
  const directory = new NativeToolPermissionDirectory();
  const permissions = createNativeToolPermissions({ timeoutMs: 60_000 });
  const end = permissions.begin("session", new AbortController().signal);
  t.after(() => { end(); directory.close(); });
  const pending = permissions.request({ sessionId: "session", raw: {
    toolCall: { kind: "edit", locations: [{ path: "lib/example.js" }] }, options: [{ kind: "allow_once" }],
  } });
  const binding = { tenantId: "local", projectId: "pid", taskId: "helper:id", workReceiptId: "helper:id", attemptId: "helper:id" };
  let current = false;
  const helperOwner = { agentId: "owner.sub-abcd", taskId: "task:original", attemptId: "owner-attempt", current: async () => current };
  directory.track({ binding, agentId: "profile", helperOwner, client: {
    request: async (method, input) => method === "permissions.list" ? permissions.list(input) : permissions.decide(input),
  } });
  assert.deepEqual(await directory.list("local", "pid", new Set(["stale"])), []);
  const [visible] = await directory.list("local", "pid", new Set([helperOwner.attemptId]));
  assert.equal(visible.agentId, "profile");
  assert.equal(visible.workItemId, helperOwner.taskId);
  const allow = (active) => directory.decide("local", "pid", visible.permissionId, "allow", async (address, agent) => {
    assert.equal(address.taskId, helperOwner.taskId);
    assert.equal(address.attemptId, helperOwner.attemptId);
    assert.equal(agent, helperOwner.agentId);
    return active;
  });
  assert.equal(await allow(true), "stale");
  current = true;
  assert.equal(await allow(false), "stale");
  assert.equal(await allow(true), "recorded");
  assert.equal((await pending).decision, "allow");
});

const verifyPermissionRoutes = () => assertContractCase("UI-125/NFR-SEC-001: the owning local session may decide the original native request once", { timeout: 10_000 }, async t => {
  const permissions = createNativeToolPermissions({ timeoutMs: 60_000 });
  const signal = new AbortController();
  const endTurn = permissions.begin("codex-session", signal.signal);
  const pending = permissions.request({ sessionId: "codex-session", raw: {
    toolCall: { kind: "edit", locations: [{ path: "src/example.js" }] }, options: [{ kind: "allow_once" }],
  } });
  const scheduledApprovals = new Set();
  const directory = new NativeToolPermissionDirectory(run => {
    scheduledApprovals.add(run);
    return () => scheduledApprovals.delete(run);
  });
  const pollApprovals = () => {
    const ready = [...scheduledApprovals];
    scheduledApprovals.clear();
    for (const run of ready) run();
  };
  const binding = { tenantId: "local", projectId: "project-a", workReceiptId: "receipt-a", taskId: "task:a", attemptId: "attempt-a" };
  const untrack = directory.track({ binding, agentId: "codex.sub-aaaa", client: {
    request: async (method, input) => method === "permissions.list" ? permissions.list(input) : permissions.decide(input),
  } });
  const server = Fastify();
  t.after(async () => { endTurn(); untrack(); await server.close(); });
  let current = true;
  let waitForAuthority;
  server.addHook("onRequest", (request, _reply, done) => {
    request.orchestraAuth = { tenantId: "local", subjectId: "owner",
      method: request.headers["x-fixture-agent"] ? "agentAttempt" : "localSession" };
    done();
  });
  registerToolPermissionRoutes(server, {
    authorize: (_subject, project) => ["project-a", "project-b"].includes(project),
    decisionInbox: async (tenantId, projectId) => projectDecisionInbox({
      projectId, paused: projectId === "project-b", permissions: directory.observed(tenantId, projectId), agentName: () => "Maya",
      assetApprovalCount: 27, questions: [{ questionId: "q1", question: "Which version?" }],
      deadlines: [{ kind: "question", id: "q1", decidesAt: "2026-11-06T22:00:00.000Z" }],
      tasks: [{ id: "stalled", title: "Review" }, { id: "waiting", title: "Waiting" },
        { id: "transfer", title: "Reassign", takeover: {} }], needsYou: new Set(["stalled", "transfer"]), yourTasks: [],
    }),
    list: (tenantId, projectId) => directory.list(tenantId, projectId, undefined, async () => true),
    autoApprovals: (tenantId, projectId) => directory.autoApprovals(tenantId, projectId),
    stopAutoApproval: (tenantId, projectId, id) => directory.stopAutoApproval(tenantId, projectId, id),
    decide: (tenantId, projectId, id, decision) => directory.decide(tenantId, projectId, id, decision, async observed => {
      assert.deepEqual(observed, binding);
      return waitForAuthority === undefined ? current : waitForAuthority;
    }),
  });
  const route = project => "/projects/" + project + "/tool-permissions";
  const index = "/projects/project-a/decision-inbox";
  const draftInbox = projectDecisionInbox({ projectId: "project-a", paused: false, assetApprovalCount: 27,
    questions: [], tasks: [], yourTasks: [], needsYou: new Set(), permissions: [], agentName: () => "Maya",
    deadlines: [{ kind: "assets", id: "assets", decidesAt: "2026-11-06T22:00:00.000Z" }] });
  assert.deepEqual(parseProjectDecisionInbox(draftInbox, "project-a").items,
    [{ kind: "assets", id: "assets", title: "27 drafts ready for review" }]);
  assert.throws(() => parseProjectDecisionInbox({ ...draftInbox,
    items: [{ ...draftInbox.items[0], deadline: "2026-11-06T22:00:00.000Z" }] }, "project-a"));
  directory.setProjectApproval("local", "project-a", { enabled: true, version: 1 });
  const unobserved = await server.inject(index);
  assert.equal(unobserved.statusCode, 200);
  assert.equal(unobserved.json().items.some(item => item.kind === "permission"), false,
    "a passive read never lists the host or starts an approval");
  await new Promise(setImmediate);
  assert.equal(permissions.list().length, 1);
  assert.equal(scheduledApprovals.size, 0);
  directory.setProjectApproval("local", "project-a", { enabled: false, version: 2 });
  const list = await server.inject(route("project-a"));
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers["cache-control"], "no-store");
  const [view] = list.json();
  assert.equal(view.tool, "Edit files");
  assert.equal(view.details, "src/example.js");
  assert.deepEqual(directory.observed("local", "project-a", new Set(["other"])), []);
  assert.equal("details" in directory.observed("local", "project-a")[0], false);
  const response = await server.inject(index);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  const { items } = parseProjectDecisionInbox(response.json(), "project-a");
  assert.deepEqual(items.map(item => item.kind), ["question", "recovery", "takeover", "permission"]);
  assert.equal(items[0].deadline, "2026-11-06T22:00:00.000Z");
  assert.equal(items[3].id, view.permissionId);
  assert.equal(response.body.includes("src/example.js"), false);
  assert.throws(() => parseProjectDecisionInbox(response.json(), "project-b"));
  assert.equal((await server.inject("/projects/project-b/decision-inbox")).json().items[0].deadline, undefined);
  assert.equal((await server.inject("/projects/unknown/decision-inbox")).statusCode, 404);
  assert.equal((await server.inject({ url: index, headers: { "x-fixture-agent": "1" } })).statusCode, 404);
  assert.equal(permissions.list().length, 1);
  assert.equal(view.agentId, "codex.sub-aaaa");
  assert.deepEqual((await server.inject(route("project-b"))).json(), []);
  assert.equal((await server.inject({ url: route("project-a"), headers: { "x-fixture-agent": "1" } })).statusCode, 404);
  const decide = (projectId, id, decision, headers = {}) => server.inject({ method: "POST",
    url: route(projectId) + "/" + id + "/decision", payload: { decision }, headers: { "idempotency-key": id, ...headers } });
  assert.equal((await decide("project-a", view.permissionId, "allow", { "x-fixture-agent": "1" })).statusCode, 404);
  assert.equal((await decide("project-a", view.permissionId, "allow", { "idempotency-key": randomUUID() })).statusCode, 400);
  assert.deepEqual((await decide("project-b", view.permissionId, "allow")).json(), { status: "expired" });
  current = false;
  assert.deepEqual((await decide("project-a", view.permissionId, "allow")).json(), { status: "stale" });
  assert.equal(permissions.list().length, 1);
  current = true;
  assert.deepEqual((await decide("project-a", view.permissionId, "allow")).json(), { status: "recorded" });
  assert.deepEqual(directory.observed("local", "project-a"), [], "answered prompts leave the inbox immediately");
  assert.equal((await pending).decision, "allow");
  assert.deepEqual((await decide("project-a", view.permissionId, "allow")).json(), { status: "recorded" });
  assert.deepEqual((await decide("project-a", view.permissionId, "deny")).json(), { status: "conflict" });
  assert.deepEqual((await server.inject(route("project-a"))).json(), []);
  const ask = tool => permissions.request({ sessionId: "codex-session", raw: {
    toolCall: { name: "PowerShell", kind: "execute", rawInput: { command: tool } }, options: [{ kind: "allow_once" }],
  } });
  const stateUrl = route("project-a") + "?includeAutoApprovals=1";
  const stop = (projectId, id, headers = {}) => server.inject({ method: "POST",
    url: route(projectId) + "/" + id + "/auto-approval/stop", headers: { "idempotency-key": id, ...headers } });

  const original = ask("git status");
  const initialState = (await server.inject(stateUrl)).json();
  const [{ permissionId: anchor, approveForTurn }] = initialState.requests;
  assert.equal(approveForTurn, true);
  assert.equal(initialState.requests[0].turnId, undefined);
  assert.deepEqual(initialState.autoApprovals, []);
  assert.equal((await decide("project-a", anchor, "allowTurn", { "x-fixture-agent": "1" })).statusCode, 404);
  assert.deepEqual((await decide("project-b", anchor, "allowTurn")).json(), { status: "expired" });
  assert.deepEqual((await decide("project-a", anchor, "allowTurn")).json(), { status: "recorded" });
  assert.equal((await original).reasonCode, "ACP_PERMISSION_HUMAN_ALLOWED");
  const during = (await server.inject(stateUrl)).json();
  assert.deepEqual(during.autoApprovals, [{ permissionId: anchor, agentId: "codex.sub-aaaa", workItemId: "task:a" }]);
  assert.deepEqual(during.requests, []);
  const followUp = ask("npm test");
  pollApprovals();
  assert.equal((await followUp).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");

  assert.equal((await stop("project-a", anchor, { "x-fixture-agent": "1" })).statusCode, 404);
  assert.deepEqual((await stop("project-b", anchor)).json(), { status: "expired" });
  let releaseAuthority;
  waitForAuthority = new Promise(resolve => { releaseAuthority = resolve; });
  const afterStop = ask("git diff");
  pollApprovals();
  await new Promise(setImmediate);
  assert.deepEqual((await stop("project-a", anchor)).json(), { status: "recorded" });
  releaseAuthority(true);
  waitForAuthority = undefined;
  await new Promise(setImmediate);
  assert.deepEqual((await decide("project-a", anchor, "allowTurn")).json(), { status: "recorded" });
  const stopped = (await server.inject(stateUrl)).json();
  assert.deepEqual(stopped.autoApprovals, [], "replaying the original decision cannot re-enable a stopped approval");
  assert.equal(stopped.requests.length, 1, "the queued request still needs an individual decision");
  assert.deepEqual((await decide("project-a", stopped.requests[0].permissionId, "allowTurn")).json(), { status: "recorded" });
  assert.equal((await afterStop).decision, "allow");

  current = false;
  const stale = ask("git show");
  pollApprovals();
  await new Promise(setImmediate);
  assert.deepEqual((await server.inject(stateUrl)).json().autoApprovals, []);
  assert.equal(permissions.list().length, 1, "lost authority leaves the prompt pending");
  const staleId = permissions.list()[0].permissionId;
  current = true;
  assert.deepEqual((await decide("project-a", staleId, "allowTurn")).json(), { status: "recorded" });
  assert.equal((await stale).decision, "allow");
  endTurn();
  const endNextTurn = permissions.begin("codex-session", signal.signal);
  const later = ask("git log");
  pollApprovals();
  await new Promise(setImmediate);
  const laterState = (await server.inject(stateUrl)).json();
  assert.deepEqual(laterState.autoApprovals, []);
  assert.equal(laterState.requests.length, 1);
  endNextTurn();
  assert.equal((await later).decision, "cancel");
  untrack();
  assert.deepEqual((await decide("project-a", view.permissionId, "allow")).json(), { status: "expired" });
});

const verifyDefaultApproval = () => assertContractCase("UI-125/NFR-SEC-001: an unanswered prompt enables approval only for its live turn", { timeout: 10_000 }, async t => {
  const waitMs = 600_000;
  let now = 0;
  const timers = new Map();
  const schedule = (run, delay) => {
    timers.set(run, now + delay);
    return run;
  };
  const advance = async ms => {
    now += ms;
    for (const [run, due] of timers) {
      if (due > now) continue;
      timers.delete(run);
      run();
    }
    await new Promise(setImmediate);
  };
  const permissions = createNativeToolPermissions({ timeoutMs: waitMs + 30_000, autoApprovalWaitMs: waitMs,
    now: () => now, schedule, clear: timer => timers.delete(timer) });
  const directory = new NativeToolPermissionDirectory(run => {
    const timer = schedule(run, 750);
    return () => timers.delete(timer);
  }, (run, delay) => {
    const timer = schedule(run, delay);
    return () => timers.delete(timer);
  }, () => now);
  const binding = { tenantId: "local", projectId: "project", workReceiptId: "receipt", taskId: "task:a", attemptId: "attempt" };
  const agentId = "claude.sub-aaaa";
  const untrack = directory.track({ binding, agentId, client: {
    request: async (method, input) => method === "permissions.list" ? permissions.list(input) : permissions.decide(input),
  } });
  let end = permissions.begin("session", new AbortController().signal);
  t.after(() => { end(); untrack(); });
  let authority = true;
  let concurrentChoice;
  const current = async (observed, agent) => {
    assert.deepEqual(observed, binding);
    assert.equal(agent, agentId);
    return concurrentChoice ?? authority;
  };
  const list = () => directory.list(binding.tenantId, binding.projectId, undefined, current);
  const decide = (id, decision) => directory.decide(binding.tenantId, binding.projectId, id, decision, current);
  const approvals = () => directory.autoApprovals(binding.tenantId, binding.projectId);
  const ask = () => permissions.request({ sessionId: "session", raw: {
    toolCall: { name: "PowerShell", kind: "execute", rawInput: { command: "npm test" } }, options: [{ kind: "allow_once" }],
  } });

  const pending = ask();
  const timerCount = timers.size;
  assert.deepEqual(directory.observed("local", "project"), []);
  assert.equal(timers.size, timerCount, "the inbox never starts a permission timer");
  await advance(2_000);
  const [prompt] = parseProjectToolPermissionState({ requests: await list(), autoApprovals: [] }).requests;
  assert.equal(prompt.autoApproveAt, new Date(now + waitMs).toISOString());
  const scheduled = timers.size;
  assert.equal(directory.observed("local", "project")[0].autoApproveAt, prompt.autoApproveAt);
  assert.equal(timers.size, scheduled, "a passive read cannot reschedule the decision");
  assert.deepEqual(await list(), [prompt], "refreshes preserve the original timer");
  const [{ turnId }] = permissions.list({ includeTurn: true });
  assert.deepEqual(permissions.decide({ permissionId: prompt.permissionId, turnId, decision: "allowTurn", automatic: true }),
    { status: "expired" }, "the host independently checks the minimum wait");
  await advance(waitMs - 1);
  assert.equal(permissions.list().length, 1);
  assert.deepEqual(approvals(), []);
  await advance(1);
  assert.equal((await pending).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
  assert.equal(approvals()[0].permissionId, prompt.permissionId);

  const followUp = ask();
  await advance(750);
  assert.equal((await followUp).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
  assert.equal(directory.stopAutoApproval(binding.tenantId, binding.projectId, prompt.permissionId), "recorded");
  const afterStop = ask();
  const [stoppedPrompt] = await list();
  assert.equal(stoppedPrompt.autoApproveAt, undefined);
  await advance(waitMs);
  assert.deepEqual(approvals(), []);
  assert.equal(await decide(stoppedPrompt.permissionId, "deny"), "recorded");
  assert.equal((await afterStop).reasonCode, "ACP_PERMISSION_HUMAN_DENIED");

  end();
  end = permissions.begin("session", new AbortController().signal);
  const rejected = ask();
  const [rejectedPrompt] = await list();
  let release;
  concurrentChoice = new Promise(resolve => { release = resolve; });
  await advance(waitMs);
  assert.equal(await decide(rejectedPrompt.permissionId, "deny"), "recorded");
  release(true);
  concurrentChoice = undefined;
  await advance(0);
  assert.equal((await rejected).reasonCode, "ACP_PERMISSION_HUMAN_DENIED");
  assert.deepEqual(approvals(), [], "a human answer during the authority check wins");

  const stale = ask();
  authority = false;
  assert.ok((await list())[0].autoApproveAt);
  await advance(waitMs);
  assert.deepEqual(approvals(), []);
  assert.equal(permissions.list().length, 1, "a stale attempt cannot be approved");
  end();
  assert.equal((await stale).decision, "cancel");

  end = permissions.begin("session", new AbortController().signal, undefined, now + waitMs);
  const short = ask();
  assert.equal((await list())[0].autoApproveAt, undefined, "a shorter turn cannot shorten the decision window");
  await advance(waitMs);
  assert.equal((await short).reasonCode, "ACP_PERMISSION_TURN_DEADLINE");
});

const verifyProjectApproval = () => assertContractCase(
  "UI-125/NFR-SEC-001: project approval sends single live decisions, fences revocation and never grants a turn",
  { timeout: 10_000 }, async t => {
    const timers = new Map(), sent = [];
    let now = 0, authority = true, checking, listing, loseReceipt = false;
    const schedule = (run, delay) => { timers.set(run, now + delay); return () => timers.delete(run); };
    const advance = async delay => {
      now += delay;
      for (const [run, due] of timers) if (due <= now) { timers.delete(run); run(); }
      await new Promise(setImmediate);
    };
    const directory = new NativeToolPermissionDirectory(run => schedule(run, 750), schedule, () => now);
    const binding = { tenantId: "local", projectId: "first", taskId: "task:a", attemptId: "attempt", workReceiptId: "receipt" };
    const current = async (observed, agent) => observed === binding && agent === "tester.sub-aaaa" && (checking ?? authority);
    const permissions = createNativeToolPermissions({ timeoutMs: 630_000, autoApprovalWaitMs: 600_000,
      now: () => now, schedule, clear: cancel => cancel() });
    let end = permissions.begin("session", new AbortController().signal);
    t.after(() => { end(); directory.close(); });
    const ask = () => permissions.request({ sessionId: "session", raw: {
      toolCall: { kind: "edit", locations: [{ path: "src/example.ts" }] }, options: [{ kind: "allow_once" }],
    } });
    const active = new Set(["attempt"]);
    directory.watch(() => active, current);
    const list = () => directory.list("local", "first", active, current);
    const set = (enabled, version, verify) => directory.setProjectApproval("local", "first", { enabled, version }, verify);
    const decide = (prompt, decision) => directory.decide("local", "first", prompt.permissionId, decision, current);
    directory.track({ binding, agentId: "tester.sub-aaaa", client: {
      async request(method, input) {
        if (method === "permissions.list") {
          if (listing) await listing;
          return permissions.list(input);
        }
        sent.push(input);
        if (loseReceipt) throw new Error("FIXTURE_RECEIPT_UNAVAILABLE");
        return permissions.decide(input);
      },
    } });
    const pending = ask();
    set(true, 0);
    directory.setProjectApproval("remote", "first", { enabled: true, version: 20 });
    directory.setProjectApproval("local", "second", { enabled: true, version: 20 });
    await advance(3_000);
    assert.equal(sent.length, 0, "other tenants and projects cannot authorize an existing prompt");
    let reads = 0;
    set(true, 1, async () => { reads++; return true; });
    await advance(0);
    assert.equal(sent.length, 1, "enabling the project picks up its already waiting prompt without the UI");
    assert.equal((await pending).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    assert.equal(sent[0].decision, "allow");
    assert.equal(sent[0].automatic, true);
    assert.ok(sent[0].turnId);
    assert.deepEqual(directory.autoApprovals("local", "first"), []);

    const next = ask();
    await advance(750);
    assert.equal(sent.length, 2, "new prompt discovered even without listing it in the UI");
    assert.equal((await next).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    assert.equal(reads, 2, "the saved grant is checked immediately before each choice");
    let release;
    checking = new Promise(resolve => { release = resolve; });
    const first = ask(), second = ask();
    const [one, two] = await list();
    await list();
    assert.equal(await decide(two, "deny"), "recorded");
    release(true);
    checking = undefined;
    await advance(0);
    assert.equal((await first).decision, "allow");
    assert.equal((await second).reasonCode, "ACP_PERMISSION_HUMAN_DENIED");
    assert.deepEqual(sent.slice(2).map(item => item.permissionId), [two.permissionId, one.permissionId],
      "one choice per prompt despite concurrent lists and a human denial");

    checking = new Promise(resolve => { release = resolve; });
    const revoked = ask(), queued = ask();
    const prompts = await list();
    await advance(0);
    set(false, 2);
    set(true, 1);
    release(true);
    checking = undefined;
    await advance(0);
    assert.equal((await list()).every(item => item.autoApproveAt === undefined), true);
    await advance(600_000);
    assert.equal(sent.length, 4, "neither the in-flight authority check nor the queued prompt falls back to a timed grant");
    for (const prompt of prompts) assert.equal(await decide(prompt, "deny"), "recorded");
    assert.equal((await revoked).decision, "deny");
    assert.equal((await queued).decision, "deny");

    const delayedRead = ask();
    listing = new Promise(resolve => { release = resolve; });
    set(true, 3);
    set(false, 4);
    release();
    listing = undefined;
    await advance(0);
    const [unseen] = await list();
    assert.equal(unseen.autoApproveAt, undefined, "revoking while discovering a request also leaves it manual");
    await decide(unseen, "deny");
    assert.equal((await delayedRead).decision, "deny");

    const manual = ask();
    const [anchor] = await list();
    assert.ok(anchor.autoApproveAt, "fresh prompts use the normal policy after disable");
    await decide(anchor, "allowTurn");
    assert.equal((await manual).decision, "allow");
    assert.equal(directory.stopAutoApproval("local", "first", anchor.permissionId), "recorded");
    const stopped = ask();
    set(true, 5);
    await advance(750);
    assert.equal(permissions.list().length, 1, "a stopped turn stays manual");
    end();
    assert.equal((await stopped).decision, "cancel");

    end = permissions.begin("session", new AbortController().signal);
    authority = false;
    const paused = ask();
    await advance(750);
    assert.equal(permissions.list().length, 1, "paused or stale work cannot be approved");
    const beforeResume = sent.length;
    await advance(750);
    assert.equal(sent.length, beforeResume, "failed authority checks do not reach the host");
    authority = true;
    await advance(750);
    assert.equal(sent.length, beforeResume + 1, "the saved project grant resumes without a ten-minute wait");
    assert.equal((await paused).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    end();
    end = permissions.begin("session", new AbortController().signal, undefined, now + 60_000);
    const short = ask();
    await advance(750);
    assert.equal(permissions.list().length, 0, "a new, eligible turn does not have to outlast the fallback timer");
    assert.equal((await short).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    assert.notEqual(sent.at(-1).turnId, sent[0].turnId);
    assert.equal(sent.filter(item => item.decision === "allowTurn").length, 1, "only the human granted a whole turn");
    const uncertain = ask();
    loseReceipt = true;
    await advance(750);
    loseReceipt = false;
    const dispatched = sent.length;
    await advance(750);
    const [unresolved] = await list();
    await advance(0);
    assert.equal(sent.length, dispatched, "a missing host receipt cannot trigger a second decision");
    assert.equal(await decide(unresolved, "deny"), "recorded");
    assert.equal((await uncertain).decision, "deny");

    const storageRetry = ask();
    let checks = 0;
    const dispatchedBefore = sent.length;
    set(true, 6, async () => {
      if (++checks === 1) throw new Error("transient read failure");
      return true;
    });
    await advance(0);
    assert.equal(sent.length, dispatchedBefore, "a failed read grants nothing");
    await advance(750);
    assert.equal(sent.length, dispatchedBefore + 1, "a fresh verified preflight recovers without a user prompt");
    assert.equal((await storageRetry).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");

    const before = sent.length;
    for (const [index, verify] of [async () => false, async () => { throw new Error("saved choice unavailable"); }].entries()) {
      const unavailable = ask();
      set(true, 7 + index, verify);
      await advance(750);
      assert.equal(sent.length, before, "a missing or changed saved choice cannot authorize a tool");
      end();
      assert.equal((await unavailable).decision, "cancel");
      end = permissions.begin("session", new AbortController().signal);
    }
    const verifying = ask();
    set(true, 9, () => new Promise(resolve => { release = resolve; }));
    await advance(0);
    set(false, 10);
    release(true);
    await advance(0);
    assert.equal(sent.length, before, "a late positive storage check cannot restore a revoked grant");
    end();
    assert.equal((await verifying).decision, "cancel");
  });

const verifyBackgroundApproval = () => assertContractCase(
  "UI-125/FR-RUNTIME-008: active turns keep the full approval window without a visible project",
  { timeout: 10_000 }, async t => {
    const wait = 600_000;
    let now = 0;
    const timers = new Map();
    const schedule = (run, ms) => { timers.set(run, now + ms); return () => timers.delete(run); };
    const advance = async ms => {
      now += ms;
      for (const [run, due] of timers) if (due <= now) { timers.delete(run); run(); }
      await new Promise(setImmediate);
    };
    const directory = new NativeToolPermissionDirectory(run => schedule(run, 750), schedule, () => now);
    const binding = { tenantId: "local", projectId: "project", taskId: "task:a", attemptId: "attempt", workReceiptId: "receipt" };
    const permissions = createNativeToolPermissions({ timeoutMs: wait + 30_000, autoApprovalWaitMs: wait,
      now: () => now, schedule, clear: cancel => cancel() });
    let end = permissions.begin("session", new AbortController().signal);
    t.after(() => { end(); directory.close(); });
    const active = new Set();
    let current = true;
    const authorized = async observed => observed === binding && active.has(observed.attemptId) && current;
    directory.watch(projectId => projectId === binding.projectId ? active : new Set(), authorized);
    assert.equal(timers.size, 0, "no background timer without a tracked source");
    let reads = 0;
    let holdRead;
    const source = { binding, agentId: "codex.sub-aaaa", client: {
      async request(method, input) {
        if (method === "permissions.decide") return permissions.decide(input);
        reads++;
        if (holdRead) await holdRead;
        return permissions.list(input);
      },
    } };
    const untrack = directory.track(source);
    const ask = () => permissions.request({ sessionId: "session", raw: {
      toolCall: { kind: "edit", locations: [{ path: "src/example.ts" }] }, options: [{ kind: "allow_once" }],
    } });
    await advance(3_000);
    assert.equal(reads, 0, "a retained idle runtime has no background requests");
    active.add(binding.attemptId);
    const pending = ask();
    await advance(3_000);
    assert.equal(reads, 1);
    await advance(wait - 1);
    assert.equal(permissions.list().length, 1, "the default cannot fire early");
    await advance(1);
    assert.equal((await pending).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    const followUp = ask();
    await advance(750);
    assert.equal((await followUp).reasonCode, "ACP_PERMISSION_AUTO_ALLOWED");
    const [grant] = directory.autoApprovals("local", "project");
    assert.equal(directory.stopAutoApproval("local", "project", grant.permissionId), "recorded");
    const revoked = ask();
    await advance(3_000);
    await advance(wait);
    assert.equal(permissions.list().length, 1, "discovery cannot re-enable a stopped grant");
    end();
    assert.equal((await revoked).decision, "cancel");

    end = permissions.begin("session", new AbortController().signal);
    const stale = ask();
    await advance(3_000);
    current = false;
    await advance(wait);
    end();
    assert.equal((await stale).decision, "cancel", "the default rechecks authority after the full wait");
    current = true;
    end = permissions.begin("session", new AbortController().signal);
    const selected = ask();
    const before = reads;
    let release;
    holdRead = new Promise(resolve => { release = resolve; });
    await advance(3_000);
    const visible = directory.list("local", "project", active, authorized);
    assert.equal(reads, before + 1, "opening the UI shares the in-flight snapshot");
    release();
    const [prompt] = await visible;
    assert.equal(await directory.decide("local", "project", prompt.permissionId, "deny", authorized), "recorded");
    assert.equal((await selected).reasonCode, "ACP_PERMISSION_HUMAN_DENIED");
    untrack();
    assert.equal(timers.size, 0, "untracking cancels discovery and any default");

    directory.track(source);
    const stopping = ask();
    await advance(3_000);
    directory.close();
    await advance(wait);
    end();
    assert.equal((await stopping).decision, "cancel");
    assert.equal(timers.size, 0, "shutdown releases all timers");
  });
