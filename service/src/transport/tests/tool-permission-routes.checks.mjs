import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { parseProjectToolPermissionState } from "@orchestra/schemas/wire/tool-permissions";
import { NativeToolPermissionDirectory } from "../../../dist/infrastructure/runtime/native-tool-permissions.js";
import { registerToolPermissionRoutes } from "../../../dist/transport/tool-permission-routes.js";
import { createNativeToolPermissions } from "../../../../integrations/acp/runtime-host/native-tool-permissions.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

export async function verifyContract() {
  await verifyPermissionRoutes();
  await verifyDefaultApproval();
}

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
    list: (tenantId, projectId) => directory.list(tenantId, projectId),
    autoApprovals: (tenantId, projectId) => directory.autoApprovals(tenantId, projectId),
    stopAutoApproval: (tenantId, projectId, id) => directory.stopAutoApproval(tenantId, projectId, id),
    decide: (tenantId, projectId, id, decision) => directory.decide(tenantId, projectId, id, decision, async observed => {
      assert.deepEqual(observed, binding);
      return waitForAuthority === undefined ? current : waitForAuthority;
    }),
  });
  const route = project => "/projects/" + project + "/tool-permissions";
  const list = await server.inject(route("project-a"));
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers["cache-control"], "no-store");
  const [view] = list.json();
  assert.equal(view.tool, "Edit files");
  assert.equal(view.details, "src/example.js");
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
  await advance(2_000);
  const [prompt] = parseProjectToolPermissionState({ requests: await list(), autoApprovals: [] }).requests;
  assert.equal(prompt.autoApproveAt, new Date(now + waitMs).toISOString());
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
