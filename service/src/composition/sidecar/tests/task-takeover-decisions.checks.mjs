// ADR-319: the human's answer to a takeover request hands the Task over or leaves it with the Agent, posts the answer as the human's message and wakes the Agent once.
import assert from "node:assert/strict";
import { createTaskTakeoverDecisions } from "../../../../dist/composition/sidecar/task-takeover-decisions.js";
import { agentTakeoverAvailable, spawnSubagentId, taskTakeoverReasonRef } from "../../../../dist/domain/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const project = { id: "project-1", name: "Sample", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager" }, consultants: [] } };
const contract = { action: "work", artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Core flows work end to end"], evidenceRequirements: ["A build"],
  stopCondition: "Complete the assigned outcome.", git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work", sharedCheckout: "request-1" } };
/** A Task waiting on the human's answer to the Agent's request for a fresh worker-b subagent. */
const waiting = (extra = {}) => ({ id: "task-1", projectId: "project-1", key: "SAMPLE-1", titleRef: "title:Core flows", kind: "implementation", version: 7,
  lifecycle: "IN_PROGRESS", waitKind: "APPROVAL", attention: "NEEDS_INPUT", waitReasonRef: taskTakeoverReasonRef("worker-b", "The build stalled for an hour."),
  assignments: [{ generation: 1, owner: { kind: "agent", id: "worker-a.sub-111111111111" }, responsibilityAssignmentId: "r", assignedAt: "2026-09-30T10:00:00.000Z", active: true }],
  submissions: [], executionContract: contract, ...extra });

/** Fake dependencies that record every call; receipts accumulate like the command journal. */
function harness(state = waiting(), overrides = {}) {
  const calls = { prepare: [], apply: [], post: [], wake: [], trace: [] };
  const receipts = [];
  let pending = true;
  const decisions = createTaskTakeoverDecisions({
    read: async () => state ?? undefined,
    receipts: async (_project, sourceId) => receipts.filter(receipt => sourceId === undefined || receipt.sourceId === sourceId),
    prepare: async (_project, current) => { calls.prepare.push(current.id); },
    apply: async (_project, sourceId, actions, responsibilityAssignmentId) => {
      calls.apply.push({ sourceId, actions, responsibilityAssignmentId });
      const made = actions.map(action => ({ sourceId, clientRef: action.clientRef, action: action.action, workItemId: action.workItemId, status: "committed",
        expectedVersion: action.expectedVersion, currentVersion: action.expectedVersion + 1, reason: action.reason }));
      receipts.push(...made);
      return made;
    },
    post: async (_project, idempotencyKey, content) => { calls.post.push({ idempotencyKey, content }); return `message:${idempotencyKey}`; },
    // Attention is pending once; a replayed message finds it already recorded.
    attention: async () => { const was = pending; pending = false; return was; },
    wake: (_project, messageId, content) => { calls.wake.push({ messageId, content }); },
    trace: event => { calls.trace.push(event); },
    ...overrides,
  });
  return { decisions, calls, receipts };
}

/** Verify each answer's Task change, message, wake-up and refusals. */
export async function verifyContract() {
  await assertContractCase("PM-125: both automatic takeover paths require opt-in at decision and commit, never interrupt work", async () => {
    for (const decision of ["agent", "allow"]) {
      const state = decision === "agent" ? waiting({ waitKind: "NONE", waitReasonRef: undefined })
        : waiting({ waitReasonRef: taskTakeoverReasonRef("lead", "Stalled") });
      const input = { workItemId: state.id, expectedVersion: 7, decision, idempotencyKey: "authorized", byDefault: { minutes: 10 } };
      const unset = harness(state);
      await assert.rejects(unset.decisions.decide(project, input), /TASK_AUTOMATIC_TAKEOVER_NOT_AUTHORIZED/);
      assert.equal(unset.calls.prepare.length, 0);
      let enabled = true;
      const revoked = harness(state, { automaticAllowed: async () => enabled, prepare: async () => { enabled = false; } });
      await assert.rejects(revoked.decisions.decide(project, input), /TASK_AUTOMATIC_TAKEOVER_NOT_AUTHORIZED/);
      assert.deepEqual(revoked.calls.apply, []);
      assert.deepEqual(revoked.calls.wake, []);
      if (decision === "agent") {
        const active = harness(state, { automaticAllowed: async () => true, running: () => true,
          stop: async () => assert.fail("a default must never cancel an active turn") });
        await assert.rejects(active.decisions.decide(project, input), /TASK_TAKEOVER_TURN_STOPPING/);
        const ok = harness(state, { automaticAllowed: async (_project, _state, quota) => quota,
          prepare: async (_project, _state, target) => assert.equal(target, project.team.manager.id) });
        await ok.decisions.decide(project, input);
        assert.match(ok.calls.post[0].content, /Automatic Manager takeover/);
        assert.deepEqual(ok.calls.apply[0].actions[0].git, contract.git);
      }
    }
  });
  await assertContractCase("ADR-319: Allow hands the same Task to a fresh subagent from the named profile in one change and wakes the Agent once", async () => {
    const { decisions, calls } = harness();
    const result = await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "allow-1" });
    assert.deepEqual(result, { version: 8 });
    assert.deepEqual(calls.prepare, ["task-1"], "the stalled attempt is checked and quiesced before the handover");
    assert.equal(calls.apply.length, 1);
    const [{ sourceId, actions: [action], responsibilityAssignmentId }] = calls.apply;
    const fresh = spawnSubagentId("worker-b", "takeover", "task-1", "task-takeover:allow-1");
    assert.equal(sourceId, "task-takeover:allow-1");
    assert.equal(action.action, "handover");
    assert.equal(action.agentId, fresh);
    assert.equal(action.clearsTakeoverWait, true, "the wait ends in the same change");
    assert.equal(action.expectedVersion, 7);
    assert.equal(action.taskAction, "work");
    assert.deepEqual([action.acceptanceCriteria, action.git, action.artifactPolicy], [contract.acceptanceCriteria, contract.git, contract.artifactPolicy],
      "the same contract and checkout");
    assert.equal(responsibilityAssignmentId, `responsibility:task-1:${fresh}`);
    assert.deepEqual(calls.post, [{ idempotencyKey: "task-takeover:allow-1", content: "Allowed a fresh subagent to take over “Core flows” with its work so far." }]);
    assert.deepEqual(calls.wake.map(({ messageId }) => messageId), ["message:task-takeover:allow-1"]);
    assert.deepEqual(calls.trace.map(({ code, outcome, stage }) => [code, outcome, stage]), [["TASK_TAKEOVER_DECIDED", "succeeded", "taskTakeover:allow"]]);
    assert.doesNotMatch(JSON.stringify(calls.trace), /Core flows|stalled|build/u, "traces carry no Task text");
  });
  await assertContractCase("ADR-319: a retried click finishes delivery without a second handover or wake-up", async () => {
    const { decisions, calls } = harness();
    await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "allow-1" });
    // The Task has moved on; the committed receipt under the same key settles the replay.
    const replay = await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "allow-1" });
    assert.deepEqual(replay, { version: 8 });
    assert.equal(calls.apply.length, 1, "no second handover");
    assert.equal(calls.prepare.length, 1);
    assert.equal(calls.post.length, 2, "the message post is idempotent under the same key");
    assert.equal(calls.wake.length, 1, "the Agent is woken once");
  });
  await assertContractCase("PM-136/ADR-319: activation finishes a committed answer after lost delivery without another handover", async () => {
    let failPost = true;
    const recovered = [], posted = new Map();
    const h = harness(waiting(), {
      readAtVersion: async () => waiting(),
      answer: async (_p, key) => posted.get(key),
      post: async (_p, key, content) => {
        if (failPost) throw new Error("CHANNEL_APPEND_UNAVAILABLE");
        posted.set(key, { messageId: "saved-answer", content });
        return "saved-answer";
      },
      recover: async (_p, receipt) => { recovered.push(receipt.currentVersion); },
    });
    await assert.rejects(() => h.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "lost-answer" }),
      /CHANNEL_APPEND_UNAVAILABLE/u);
    assert.equal(h.receipts.length, 1, "the decision committed before the acknowledgement failed");
    failPost = false;
    await h.decisions.reconcile(project);
    assert.equal(h.calls.apply.length, 1, "reconciliation finishes the accepted decision");
    assert.equal(h.calls.prepare.length, 1, "the old writer is not prepared twice");
    assert.equal(posted.size, 1);
    assert.equal(h.calls.wake.length, 1);
    assert.deepEqual(recovered, [8]);
    // Already delivered answers keep their wording after a retitle or a new Manager.
    await h.decisions.reconcile({ ...project, team: { ...project.team, manager: { id: "new-lead" } } });
    assert.equal(posted.size, 1);
    assert.equal(h.calls.wake.length, 1);
  });
  await assertContractCase("PM-136/ADR-319: a timed default retains its exact answer after lost delivery and later Task or Manager edits", async () => {
    const frozen = new Map(), delivered = [];
    let current = waiting(), failPost = true;
    const h = harness(undefined, {
      automaticAllowed: async () => true,
      read: async () => current,
      readAtVersion: async () => waiting(),
      remember: async (_p, key, content) => { frozen.set(key, { content }); },
      answer: async (_p, key) => frozen.get(key),
      post: async (_p, _key, content) => {
        if (failPost) throw new Error("CHANNEL_APPEND_UNAVAILABLE");
        delivered.push(content); return "default-answer";
      },
    });
    await assert.rejects(() => h.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "default-answer",
      byDefault: { minutes: 5 } }), /CHANNEL_APPEND_UNAVAILABLE/u);
    current = waiting({ version: 9, titleRef: "title:Renamed flow" });
    failPost = false;
    await h.decisions.reconcile({ ...project, team: { ...project.team, manager: { id: "new-lead" } } });
    assert.deepEqual(delivered, ["No answer in 5 minutes, so a fresh subagent takes over “Core flows” by default, with its work so far."]);
    assert.equal(h.calls.apply.length, 1);
  });
  await assertContractCase("PM-136/ADR-319: historical answers use one bulk conversation snapshot per activation", async () => {
    let snapshots = 0;
    const h = harness(waiting({ version: 10 }), {
      answers: async (_p, ids) => { snapshots++; return new Map(ids.map(id => [id, { messageId: id, content: "Original answer." }])); },
      answer: async () => { throw new Error("UNEXPECTED_INDIVIDUAL_CONVERSATION_READ"); },
      readAtVersion: async () => { throw new Error("DELIVERED_ANSWER_NEEDS_NO_HISTORICAL_TASK_READ"); },
    });
    h.receipts.push(...["first", "second"].map((key, index) => ({ sourceId: "task-takeover:" + key, clientRef: "takeover-allow", action: "handover",
      status: "committed", workItemId: "task-1", expectedVersion: 7 + index, currentVersion: 8 + index })));
    await h.decisions.reconcile(project);
    assert.equal(snapshots, 1);
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.apply.length, 0);
  });
  await assertContractCase("PM-136/ADR-319: failed receipt or bulk answer reads never block ordinary project activation", async () => {
    for (const phase of ["receipts", "answers"]) {
      let unavailable = true;
      const h = harness(waiting(), {
        receipts: async () => { if (unavailable && phase === "receipts") throw new Error("RECEIPT_READ_UNAVAILABLE"); return h.receipts; },
        answers: async () => { if (unavailable && phase === "answers") throw new Error("CHANNEL_READ_UNAVAILABLE"); return new Map(); },
      });
      h.receipts.push({ sourceId: "task-takeover:kept-answer", clientRef: "takeover-allow", action: "handover", status: "committed",
        workItemId: "task-1", expectedVersion: 7, currentVersion: 8 });
      await h.decisions.reconcile(project);
      assert.equal(h.calls.post.length, 0);
      assert.equal(h.calls.apply.length, 0);
      assert.equal(h.calls.trace.at(-1).stage, "taskTakeover:reconcile");
      unavailable = false;
      await h.decisions.reconcile(project);
      assert.equal(h.calls.post.length, 1, "the durable decision remains available for a later reconciliation");
      assert.equal(h.calls.apply.length, 0, "the handover is never repeated");
    }
  });
  await assertContractCase("PM-136/ADR-319: runtime reconstruction failure does not reject a recorded answer or stop other answer delivery", async () => {
    const h = harness(waiting(), { recover: async () => { throw new Error("TASK_RECOVERY_WORKSPACE_UNAVAILABLE"); } });
    assert.deepEqual(await h.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "recorded" }), { version: 8 });
    await h.decisions.reconcile(project);
    assert.equal(h.calls.apply.length, 1);
    assert.equal(h.calls.wake.length, 1);
    assert.equal(h.calls.trace.filter(v => v.code === "TASK_TAKEOVER_RECOVERY_FAILED").length, 2);
  });
  await assertContractCase("ADR-319: Decline ends the wait and leaves the Task with the Agent", async () => {
    const { decisions, calls } = harness();
    await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "decline", idempotencyKey: "decline-1" });
    assert.deepEqual(calls.prepare, [], "nothing to quiesce when nothing changes hands");
    assert.deepEqual(calls.apply.map(({ actions }) => actions.map(({ action, clientRef, expectedVersion }) => [action, clientRef, expectedVersion])),
      [[["clearBlock", "takeover-decline", 7]]]);
    assert.deepEqual(calls.post.map(({ content }) => content), ["Declined handing “Core flows” to a fresh subagent; it stays with the Agent."]);
    assert.equal(calls.wake.length, 1);
  });
  await assertContractCase("ADR-358: the answers to the Agent's own rescue name the Agent, and a retried click words them the same", async () => {
    // Only the Agent's rescue still asks; the request names the Agent's own profile.
    const rescue = (extra = {}) => waiting({ waitReasonRef: taskTakeoverReasonRef("lead", "Every builder model failed this build."), ...extra });
    // After the answer commits, the request is gone; an Allow leaves the rescuer as the Task's owner.
    const answered = (rescuer) => rescue({ version: 8, waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined,
      assignments: rescuer === undefined ? waiting().assignments : [{ ...waiting().assignments[0], active: false },
        { generation: 2, owner: { kind: "agent", id: rescuer }, responsibilityAssignmentId: "r2", assignedAt: "2026-09-30T11:00:00.000Z", active: true }] });
    const rescuer = spawnSubagentId("lead", "takeover", "task-1", "task-takeover:rescue-allow");
    const allowed = harness(undefined, { read: async () => allowed.calls.apply.length === 0 ? rescue() : answered(rescuer) });
    await allowed.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "rescue-allow" });
    assert.equal(allowed.calls.apply[0].actions[0].agentId, rescuer, "a fresh subagent of the Agent's own profile");
    await allowed.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "rescue-allow" });
    assert.equal(allowed.calls.apply.length, 1, "a retried click hands nothing over again");
    assert.deepEqual(allowed.calls.post.map(({ content }) => content), ["Allowed the Agent to take over “Core flows” with its work so far.",
      "Allowed the Agent to take over “Core flows” with its work so far."], "the retried post repeats the same words, so it stays idempotent");
    const declined = harness(undefined, { read: async () => declined.calls.apply.length === 0 ? rescue() : answered(undefined) });
    await declined.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "decline", idempotencyKey: "rescue-decline" });
    assert.equal(declined.calls.apply[0].actions[0].reason, "The human declined the Agent's takeover.");
    await declined.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "decline", idempotencyKey: "rescue-decline" });
    assert.deepEqual(declined.calls.post.map(({ content }) => content), ["Declined letting the Agent take over “Core flows”.",
      "Declined letting the Agent take over “Core flows”."]);
    const byDefault = harness(rescue(), { automaticAllowed: async () => true });
    await byDefault.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "rescue-default", byDefault: { minutes: 10 } });
    assert.deepEqual(byDefault.calls.post.map(({ content }) => content),
      ["No answer in 10 minutes, so the Agent takes over “Core flows” by default, with its work so far."]);
    // A request for a subagent profile, recorded before ADR-358, keeps its words.
    const earlier = harness(undefined, { read: async () => earlier.calls.apply.length === 0 ? waiting() : answered(undefined) });
    await earlier.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "decline", idempotencyKey: "earlier-decline" });
    await earlier.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "decline", idempotencyKey: "earlier-decline" });
    assert.deepEqual(earlier.calls.post.map(({ content }) => content), ["Declined handing “Core flows” to a fresh subagent; it stays with the Agent.",
      "Declined handing “Core flows” to a fresh subagent; it stays with the Agent."]);
  });
  await assertContractCase("ADR-319: an answer to a Task that changed, has no waiting request, is missing or cannot be handed over is refused and changes nothing", async () => {
    const refused = async (state, input, overrides) => {
      const { decisions, calls } = harness(state, overrides);
      const error = await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "k", ...input })
        .then(() => undefined, value => value);
      assert.ok(error instanceof Error);
      assert.deepEqual(calls.apply, [], "a refused answer changes nothing");
      assert.deepEqual(calls.post, [], "and posts nothing");
      return { error, calls };
    };
    const stale = await refused(waiting(), { expectedVersion: 6 });
    assert.deepEqual([stale.error.message, stale.error.statusCode], ["TASK_TAKEOVER_NOT_PENDING", 409]);
    assert.deepEqual(stale.calls.trace.map(({ code, reasonCode }) => [code, reasonCode]), [["TASK_TAKEOVER_REFUSED", "TASK_TAKEOVER_NOT_PENDING"]]);
    const answered = await refused(waiting({ waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined }), {});
    assert.equal(answered.error.message, "TASK_TAKEOVER_NOT_PENDING");
    const blocked = await refused(waiting({ waitReasonRef: "reason:Waiting on the vendor" }), {});
    assert.equal(blocked.error.message, "TASK_TAKEOVER_NOT_PENDING", "an ordinary approval wait is not a takeover");
    const missing = await refused(null, {});
    assert.deepEqual([missing.error.message, missing.error.statusCode], ["TASK_TAKEOVER_NOT_FOUND", 404]);
    const running = await refused(waiting(), {}, { prepare: async () => { throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING"); } });
    assert.deepEqual([running.error.message, running.error.statusCode], ["TASK_RETRY_ATTEMPT_STILL_RUNNING", 409]);
    const rejected = harness(waiting(), { apply: async (_project, sourceId, actions) => actions.map(action => ({ sourceId, clientRef: action.clientRef,
      status: "rejected", reasonCode: "WORK_ITEM_VERSION_CONFLICT" })) });
    await assert.rejects(rejected.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "allow", idempotencyKey: "k" }),
      error => error.message === "WORK_ITEM_VERSION_CONFLICT" && error.statusCode === 409);
    assert.deepEqual(rejected.calls.post, []);
  });

  await assertContractCase("ADR-356: the human hands a subagent's Task to a fresh subagent of the Agent, with or without a pending request", async () => {
    // No request pending: a plain handover to the Agent's profile, as the human's command.
    const working = waiting({ waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined });
    assert.equal(agentTakeoverAvailable(working), true);
    const { decisions, calls } = harness(working);
    assert.deepEqual(await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "agent", idempotencyKey: "agent-1" }), { version: 8 });
    assert.deepEqual(calls.prepare, ["task-1"], "the subagent's attempt is quiesced and its saved work checked first");
    const [{ sourceId, actions: [action], responsibilityAssignmentId }] = calls.apply;
    const fresh = spawnSubagentId("lead", "takeover", "task-1", "task-takeover:agent-1");
    assert.equal(sourceId, "task-takeover:agent-1");
    assert.deepEqual([action.action, action.agentId, action.expectedVersion, action.clientRef], ["handover", fresh, 7, "takeover-agent"]);
    assert.equal("clearsTakeoverWait" in action, false, "nothing was waiting");
    assert.deepEqual([action.git, action.acceptanceCriteria], [contract.git, contract.acceptanceCriteria], "the same contract and checkout");
    assert.equal(responsibilityAssignmentId, `responsibility:task-1:${fresh}`);
    assert.deepEqual(calls.post, [{ idempotencyKey: "task-takeover:agent-1", content: "Handed “Core flows” to the Agent with its work so far." }]);
    assert.deepEqual(calls.wake.map(({ messageId }) => messageId), ["message:task-takeover:agent-1"], "the Agent is woken once");
    assert.deepEqual(calls.trace.map(({ code, stage }) => [code, stage]), [["TASK_TAKEOVER_DECIDED", "taskTakeover:agent"]]);
    // A retried click finishes delivery only.
    await decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "agent", idempotencyKey: "agent-1" });
    assert.equal(calls.apply.length, 1);
    assert.equal(calls.wake.length, 1);
    // With the Agent's request for worker-b pending, the human picks the Agent instead and the wait ends in the same change.
    const instead = harness(waiting());
    await instead.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "agent", idempotencyKey: "agent-2" });
    assert.equal(instead.calls.apply[0].actions[0].clearsTakeoverWait, true);
    assert.equal(instead.calls.apply[0].actions[0].agentId, spawnSubagentId("lead", "takeover", "task-1", "task-takeover:agent-2"));
  });
  await assertContractCase("ADR-356: a running turn is stopped first; one that is still stopping refuses, and so do Tasks that cannot be handed over", async () => {
    const working = waiting({ waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined });
    let live = true;
    const stops = [], pauses = [];
    const stopping = harness(working, { running: () => live, stop: async (projectId, workItemId, key) => { stops.push([projectId, workItemId, key]); },
      pause: async (milliseconds) => { pauses.push(milliseconds); if (pauses.length === 3) live = false; } });
    await stopping.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "agent", idempotencyKey: "agent-stop" });
    assert.deepEqual(stops, [["project-1", "task-1", "task-takeover:agent-stop"]], "the subagent's turn is asked to stop under the decision's key");
    assert.deepEqual(pauses, [250, 250, 250], "the handover waits for the turn to end, without sleeping in tests");
    assert.equal(stopping.calls.apply.length, 1, "then it hands over");
    const stuck = harness(working, { running: () => true, stop: async () => undefined, pause: async () => undefined });
    await assert.rejects(stuck.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "agent", idempotencyKey: "agent-stuck" }),
      error => error.message === "TASK_TAKEOVER_TURN_STOPPING" && error.statusCode === 409);
    assert.deepEqual([stuck.calls.prepare, stuck.calls.apply, stuck.calls.post], [[], [], []], "a turn that has not stopped keeps the Task");
    for (const [state, why] of [[waiting({ waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined, lifecycle: "VERIFYING" }), "submitted"],
      [waiting({ waitReasonRef: "reason:Waiting on the vendor" }), "an ordinary approval wait"],
      [waiting({ waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined, executionContract: { ...contract, remoteExecution: { routeId: "remote:desk" } } }), "run elsewhere"],
      [waiting({ waitKind: "NONE", attention: "NORMAL", waitReasonRef: undefined, kind: "feature" }), "not a Task"]]) {
      assert.equal(agentTakeoverAvailable(state), false, why);
      const refused = harness(state);
      await assert.rejects(refused.decisions.decide(project, { workItemId: "task-1", expectedVersion: 7, decision: "agent", idempotencyKey: "agent-no" }),
        error => error.message === "TASK_TAKEOVER_NOT_AVAILABLE" && error.statusCode === 409, why);
      assert.deepEqual(refused.calls.apply, [], why);
    }
    const stale = harness(working);
    await assert.rejects(stale.decisions.decide(project, { workItemId: "task-1", expectedVersion: 6, decision: "agent", idempotencyKey: "agent-stale" }),
      error => error.message === "TASK_TAKEOVER_NOT_AVAILABLE");
  });
}
