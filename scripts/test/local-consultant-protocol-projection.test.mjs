// Verifies local consultant prompts expose only the typed Task, authority and notification contract for that attempt.
import assert from "node:assert/strict";
import test from "node:test";

import {
  LOCAL_CONSULTANT_PROTOCOL_FEATURE_MARKER,
  LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER,
  observeLocalConsultantProtocol,
} from "../lib/local-consultant-protocol-projection.mjs";

const options = {
  consultantAgentId: "consultant",
  managerAgentId: "manager",
};

test("P8-76 ADR-095: qualification passes only after the consultant's typed completion notification", () => {
  const cockpit = fixture();
  assert.equal(observeLocalConsultantProtocol(cockpit, options).state, "passed");
});

test("P8-76 ADR-095: an assigned Task without a typed submission remains pending", () => {
  const cockpit = fixture();
  cockpit.jira.items[1].submissions = [];
  cockpit.committed = [];
  assert.deepEqual(observeLocalConsultantProtocol(cockpit, options), {
    state: "pending",
    stage: "submission",
  });
});

test("P8-76 ADR-095: Project Lead Task takeover fails local-consultant qualification", () => {
  const cockpit = fixture();
  cockpit.jira.items[1].assignedTo.id = "manager";
  assert.deepEqual(observeLocalConsultantProtocol(cockpit, options), {
    state: "failed",
    code: "LOCAL_PROTOCOL_MANAGER_TAKEOVER",
  });
});

test("P8-76 P6-62: qualification rejects a second Feature", () => {
  const cockpit = fixture();
  cockpit.jira.items.push({
    id: "feature:extra",
    level: "feature",
    title: "Unrequested split",
    assignedTo: { kind: "agent", id: "manager" },
  });
  assert.deepEqual(observeLocalConsultantProtocol(cockpit, options), {
    state: "failed",
    code: "LOCAL_PROTOCOL_FEATURE_COUNT_INVALID",
  });
});

test("P8-76 PM-123: a submission cannot pass before Task validation", () => {
  const cockpit = fixture();
  cockpit.jira.items[1].state = "IN_PROGRESS";
  assert.deepEqual(observeLocalConsultantProtocol(cockpit, options), {
    state: "failed",
    code: "LOCAL_PROTOCOL_CHILD_NOT_VALIDATED",
  });
});

/** Builds the deterministic inputs used by this script contract. */ function fixture() {
  return {
    jira: {
      items: [
        {
          id: "feature:protocol",
          level: "feature",
          title: LOCAL_CONSULTANT_PROTOCOL_FEATURE_MARKER,
          description: "Protocol qualification",
          assignedTo: { kind: "agent", id: "manager" },
        },
        {
          id: "task:protocol",
          level: "task",
          parentId: "feature:protocol",
          state: "VERIFYING",
          assignedTo: { kind: "agent", id: "consultant" },
          submissions: [
            {
              id: "submission:protocol",
              summary: LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER,
            },
          ],
        },
      ],
    },
    committed: [
      {
        kind: "message",
        author: {
          kind: "agent",
          attribution: { logicalAgentId: "consultant" },
        },
        body: `@manager ${LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER}`,
      },
    ],
  };
}
