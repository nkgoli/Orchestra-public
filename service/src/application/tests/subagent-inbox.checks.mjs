/** P10QUEUES-01/ADR-382: each subagent's inbox holds the Agent's decisions until its turn ends, then applies them in order. */
import assert from "node:assert/strict";
import { SubagentInbox } from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Let queued promise continuations run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** One decision for a subagent of project p. */
const decision = (agentId, sourceId) => ({ projectId: "p", agentId, workItemId: `task-${agentId}`, sourceId });

/** Run every subagent-inbox contract. */
export async function verifyContract() {
  await assertContractCase("P10QUEUES-01/ADR-382/PM-124: a decision waits for its subagent's turns, then the subagent's decisions apply once and in order", async () => {
    const turns = new Map([["a1", Promise.withResolvers()], ["a2", Promise.withResolvers()]]);
    const applied = [];
    const inbox = new SubagentInbox({
      idle: async (_projectId, agentId) => { await turns.get(agentId).promise; },
      apply: async ({ sourceId }) => { applied.push(sourceId); return "applied"; },
      failed: async () => { throw new Error("no decision fails here"); },
    });
    assert.equal(inbox.queue(decision("a1", "review")), true);
    assert.equal(inbox.queue(decision("a1", "retry")), true);
    assert.equal(inbox.queue(decision("a2", "takeover")), true);
    assert.equal(inbox.queue(decision("a1", "review")), false, "a decision already waiting is kept once");
    await settle();
    assert.deepEqual(applied, [], "nothing applies while the subagents' turns run");
    assert.equal(inbox.busy("p"), true);
    turns.get("a2").resolve();
    await settle();
    assert.deepEqual(applied, ["takeover"], "another subagent's decision does not wait for this one's turn");
    turns.get("a1").resolve();
    await Promise.all(inbox.pending());
    assert.deepEqual(applied, ["takeover", "review", "retry"], "one subagent's decisions apply in the order the Agent made them");
    await settle();
    assert.equal(inbox.busy("p"), false);
  });

  await assertContractCase("P10QUEUES-01/ADR-382/PM-124: a decision waits again when another turn started first, and past its waits it goes back to the Agent", async () => {
    let idles = 0;
    const outcomes = ["busy", "applied"];
    const failed = [];
    const inbox = new SubagentInbox({
      idle: async () => { idles += 1; },
      apply: async () => outcomes.shift() ?? "busy",
      failed: async (item, error) => { failed.push([item.sourceId, error.message]); },
      turnWaits: 2,
    });
    inbox.queue(decision("a1", "applies-second-time"));
    await Promise.all(inbox.pending());
    assert.equal(idles, 2, "it waited for the turn that started before it could apply");
    assert.deepEqual(failed, []);
    inbox.queue(decision("a1", "never-free"));
    await Promise.all(inbox.pending());
    assert.deepEqual(failed, [["never-free", "TASK_RETRY_ATTEMPT_STILL_RUNNING"]], "the Agent hears why, instead of a silent wait");
  });

  await assertContractCase("P10QUEUES-01/ADR-382/PM-124: a decision that cannot apply goes back to the Agent and the next decision still applies", async () => {
    const applied = [];
    const failed = [];
    const inbox = new SubagentInbox({
      idle: async () => {},
      apply: async ({ sourceId }) => {
        if (sourceId === "superseded") throw Object.assign(new Error("MANAGER_TOOL_QUEUED_DECISION_SUPERSEDED"), { orchestraReasonCode: "MANAGER_TOOL_QUEUED_DECISION_SUPERSEDED" });
        applied.push(sourceId);
        return "applied";
      },
      failed: async (item, error) => { failed.push([item.sourceId, error.orchestraReasonCode]); },
    });
    inbox.queue(decision("a1", "superseded"));
    inbox.queue(decision("a1", "next"));
    await Promise.all(inbox.pending());
    assert.deepEqual(failed, [["superseded", "MANAGER_TOOL_QUEUED_DECISION_SUPERSEDED"]]);
    assert.deepEqual(applied, ["next"]);
    assert.equal(inbox.queue(decision("a1", "superseded")), true, "a settled decision may be queued again, as a restart's read-back does");
    await Promise.all(inbox.pending());
  });

  await assertContractCase("P10QUEUES-01/ADR-382/NFR-REL-001: shutdown stops the waits; a waiting decision is neither applied nor refused and nothing new is queued", async () => {
    const turn = Promise.withResolvers();
    const applied = [], failed = [];
    const inbox = new SubagentInbox({
      idle: async () => { await turn.promise; },
      apply: async ({ sourceId }) => { applied.push(sourceId); return "applied"; },
      failed: async ({ sourceId }) => { failed.push(sourceId); },
    });
    inbox.queue(decision("a1", "waiting"));
    await settle();
    inbox.close();
    await Promise.all(inbox.pending());
    assert.deepEqual([applied, failed], [[], []], "the command journal keeps it for the restart");
    assert.equal(inbox.queue(decision("a1", "after-close")), false);
    turn.resolve();
    await settle();
    assert.deepEqual(applied, []);
  });
}
