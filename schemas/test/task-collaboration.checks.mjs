/** Checks peer-question event shapes bind exact endpoints and require evidence for settled states, and how Agent work says why a Task stopped. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { agentActivityProjection } from "../../service/dist/composition/sidecar/project-registry-projection.js";
import { projectTaskOwnerReports } from "../../service/dist/composition/sidecar/project-room.js";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates pending, answered, and escalated forms, plus bounded sequence and assignment-generation fields. */
export async function verifyContract() {
  const ajv = new Ajv2020({ strict: true }); addFormats(ajv);
  const validate = ajv.compile(JSON.parse(readFileSync(new URL("../task-collaboration/task-collaboration.v1.schema.json", import.meta.url))));
  const endpoint = { agentId: "a", workItemId: "t", attemptId: "attempt", assignmentGeneration: 1 };
  const question = { id: "q", projectId: "p", sessionId: "s", contractHash: "hash", sequence: 1,
    from: endpoint, to: { ...endpoint, agentId: "b" }, question: "What is the contract?", askedAt: "2026-09-04T00:00:00Z", deadline: "2026-09-04T00:05:00Z", status: "pending" };
  await assertContractCase("PM-131: event payload retains exact endpoints and settlement evidence", () => {
    assert.equal(validate({ question }), true, JSON.stringify(validate.errors));
    assert.equal(validate({ question: { ...question, status: "answered" } }), false);
    assert.equal(validate({ question: { ...question, status: "answered", answer: "nextCursor", answeredAt: question.askedAt } }), true);
    assert.equal(validate({ question: { ...question, status: "escalated", escalationReason: "disagreement" } }), false);
    assert.equal(validate({ question: { ...question, status: "escalated", escalationReason: "disagreement", managerReceipt: "attention:1" } }), true);
    assert.equal(validate({ question: { ...question, sequence: 9 } }), false);
    assert.equal(validate({ question: { ...question, from: { ...endpoint, assignmentGeneration: 0 } } }), false);
  });

  await assertContractCase("P10AGENTWORK-01/UI-165/NFR-COMP-001: why a stopped Task stopped matches the cockpit wire, which admits what the service projects", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const compile = (name) => new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: `#/definitions/${name}` });
    const validateProjection = compile("AgentActivityProjection"), validateTask = compile("AgentActivityTask");
    const team = { manager: { id: "agent-lead", name: "Lead", role: "Project Manager", color: "#112233" },
      consultants: [{ id: "dev", name: "Dev", role: "Developer", color: "#334455" }] };
    const owner = { kind: "agent", id: "dev.sub-000000000001" };
    const item = (id, extra = {}) => ({ id, version: 1, key: id, level: "task", title: `Task ${id}`, description: "", state: "IN_PROGRESS",
      attention: "NORMAL", waitKind: "NONE", waitReason: null, assignedTo: owner, assignedBy: { kind: "agent", id: "agent-lead" },
      parentId: null, iterationId: null, dependencyWorkItemIds: [], hierarchyStatus: "linked", ...extra });
    const reports = projectTaskOwnerReports([{ messageId: "m1", authorId: owner.id, authorKind: "agent", committedAt: "2026-10-06T19:00:00.000Z",
      body: "Which comparables count?", consultantUpdate: { workItemId: "reported", kind: "question", summary: "Which comparables count? @agent" } }]);
    const projection = agentActivityProjection(team, { asOfPosition: "1", truncated: false, items: [
      item("reported"),
      item("blocked", { attention: "BLOCKED", waitKind: "EXTERNAL_SYSTEM", waitReason: "The staging API is down.",
        overlay: { kind: "blocked", reason: "The staging API is down.", startedAt: "2026-10-06T19:01:00.000Z", elapsed: { minutes: 1, asOf: "2026-10-06T19:02:00.000Z" } } }),
      item("after", { state: "READY", dependencyWorkItemIds: ["blocked"] }),
    ] }, { taskReports: reports });
    assert.equal(validateProjection(projection), true, JSON.stringify(validateProjection.errors));
    const row = (id) => projection.agents.flatMap((entry) => entry.tasks).find((task) => task.id === id);
    const [reported, blocked, after] = [row("reported"), row("blocked"), row("after")];
    assert.deepEqual(reported.timing, { basis: "report", since: reported.report.reportedAt });
    assert.deepEqual(blocked.timing, { basis: "wait", since: "2026-10-06T19:01:00.000Z" });
    assert.equal(validateTask({ ...after, executionPhase: "fictional" }), false);
    assert.equal(validateTask({ ...after, timing: { basis: "unknown", since: "2026-10-06T19:02:00Z" } }), false);
    assert.equal(validateTask({ ...reported, timing: { ...reported.timing, raw: "internal" } }), false);
    const retry = { workItemId: reported.id, expectedVersion: 1, agentId: owner.id, agentAttemptId: "attempt:failed" };
    assert.equal(validateTask({ ...reported, retry }), true);
    for (const invalid of [{ ...retry, expectedVersion: 0 }, { ...retry, expectedVersion: 1.5 }, { ...retry, agentAttemptId: "" },
      { ...retry, ownerOverride: "other" }, { workItemId: reported.id }]) assert.equal(validateTask({ ...reported, retry: invalid }), false);

    assert.deepEqual([reported.report, blocked.wait, after.waitingFor], [
      { kind: "question", summary: "Which comparables count?", reportedAt: "2026-10-06T19:00:00.000Z" },
      { kind: "EXTERNAL_SYSTEM", reason: "The staging API is down." },
      [{ id: "blocked", title: "Task blocked", state: "IN_PROGRESS", ownerName: "Dev" }]]);
    // The wire refuses what the service never sends: other update kinds, unbounded text, authors, unrecorded waits, closed prerequisites.
    for (const invalid of [{ ...reported, report: { ...reported.report, kind: "progress" } }, { ...reported, report: { ...reported.report, summary: "" } },
      { ...reported, report: { ...reported.report, summary: "x".repeat(321) } }, { ...reported, report: { ...reported.report, authorId: owner.id } },
      { ...blocked, wait: { ...blocked.wait, kind: "NONE" } }, { ...blocked, wait: { kind: "TIME" } }, { ...blocked, wait: { ...blocked.wait, reason: "x".repeat(321) } },
      { ...after, waitingFor: [] }, { ...after, waitingFor: Array.from({ length: 9 }, () => after.waitingFor[0]) },
      { ...after, waitingFor: [{ ...after.waitingFor[0], state: "CLOSED" }] }, { ...after, waitingFor: [{ ...after.waitingFor[0], assignedTo: owner }] }]) {
      assert.equal(validateTask(invalid), false, JSON.stringify(invalid));
    }
  });
}
