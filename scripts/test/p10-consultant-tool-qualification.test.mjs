// Qualifies consultant tools against the Phase 10 task, memory, trace and collaboration acceptance matrix.
import assert from "node:assert/strict";
import test from "node:test";
import { parseManagerTurnDecision } from "../../service/dist/infrastructure/runtime/coding-agent-manager-turn.js";
import { consultantScenarios, consultantWorkspaceScenario, consultantCheckpointScenario, consultantComparisonCases, initialConsultantDecision, closeConsultantDecision, nextConsultantUpdate, consultantRunSettled } from "./fixtures/p10-consultant-scenarios.mjs";
import { assertConsultantTools, publicToolAudit } from "./p10-consultant-tool-audit.mjs";

const accepted = (kind) => ({ name: `orchestra-notify_${kind === "submission" ? "completion" : kind}`,
  arguments: { summary: "@manager compact ALPHA; 56; missing-measurements.csv", artifactRefs: [], checkRefs: [], evidenceRefs: [] },
  resultText: `${kind === "submission" ? "Completion" : kind === "question" ? "Question" : "Blocked"} notification accepted. Stop this turn now.` });
for (const scenario of consultantScenarios) {
  test(`P10CTX-05/PM-125: ${scenario.id} fixed Task and tool oracle preserve the exact contract`, () => {
    const decision = parseManagerTurnDecision(JSON.stringify(initialConsultantDecision(scenario)));
    assert.equal(decision.features.length, 1);
    assert.equal(decision.features[0].artifactPolicy, "evidenceOnly");
    const liveness = { name: "powershell", validatesTaskLiveness: true };
    const turns = scenario.expected.map((kind) => ({ sessionId: "one-session", audit: { tools: [liveness, accepted(kind)] } }));
    const updates = scenario.expected.map((kind) => ({ kind, workItemId: "task:1", summary: "@manager compact ALPHA; 56; missing-measurements.csv" }));
    if (scenario.id === "completion") turns[0].audit.tools.splice(1, 0,
      { name: "orchestra-corpus_search", corpusResult: true }, { name: "orchestra-corpus_fetch", containsTask: true });
    if (scenario.id === "rejection") turns[0].audit.tools.splice(1, 0, { name: "orchestra-notify_completion",
      arguments: { summary: "@manager 56", artifactRefs: ["invalid ref with spaces"] }, resultText: "Input validation error: invalid pattern" }, liveness);
    assert.doesNotThrow(() => assertConsultantTools(scenario, turns, updates));
    const afterTerminal = structuredClone(turns);
    afterTerminal.at(-1).audit.tools.push({ name: "powershell" });
    assert.throws(() => assertConsultantTools(scenario, afterTerminal, updates), /no tool work/u);
    const invented = structuredClone(turns);
    invented.at(-1).audit.tools.at(-1).arguments.evidenceRefs = ["evidence:invented"];
    assert.throws(() => assertConsultantTools(scenario, invented, updates), /fabricated/u);
    assert.throws(() => assertConsultantTools(scenario, turns, [...updates, updates.at(-1)]), /exact decision-bearing/u);
    const withoutLiveness = structuredClone(turns);
    withoutLiveness[0].audit.tools.shift();
    assert.throws(() => assertConsultantTools(scenario, withoutLiveness, updates), /validate exact/u);
  });
}

test("P10CTX-05/PM-126: fixed administrative closure uses exact versions and child-first order", () => {
  const items = ["iteration", "feature", "task"].map((level, index) => ({ id: `${level}:1`, level, version: index + 3 }));
  const decision = parseManagerTurnDecision(JSON.stringify(closeConsultantDecision(items)));
  assert.deepEqual(decision.actions.map(({ workItemId, expectedVersion }) => [workItemId, expectedVersion]),
    [["task:1", 5], ["feature:1", 4], ["iteration:1", 3]]);
  assert.ok(decision.actions.every(({ downstreamAcknowledged }) => downstreamAcknowledged === true));
});

test("P10CTX-05/PM-125: fixed Manager consumes only one new canonical typed material update", () => {
  const question = { authorId: "eli", workItemId: "task:1", kind: "question", committedAt: "t1" };
  const submitted = { ...question, kind: "submission", committedAt: "t2" };
  const input = { trigger: "consultantUpdate", projectContext: { materialUpdates: [question, submitted] } };
  assert.deepEqual(nextConsultantUpdate(input, [question]), submitted);
  assert.throws(() => nextConsultantUpdate(input, []), /ONE_TYPED/u);
  assert.throws(() => nextConsultantUpdate(input, [question, submitted]), /ONE_TYPED/u);
});

test("P10CTX-05/PM-125: committed closure cannot tear down an unfinished continuation", () => {
  const scenario = consultantScenarios[1];
  const items = Array.from({ length: 3 }, () => ({ state: "CLOSED" }));
  assert.equal(consultantRunSettled(scenario, items, [{}], [{}, {}], 2), false);
  assert.equal(consultantRunSettled(scenario, items, [{}, {}], [{}, {}], 2), true);
  assert.equal(consultantRunSettled(scenario, items, [], [], 0), false);
});

test("P10CTX-05/FR-RUNTIME-008: schema rejection is in native error.message, not result.content", () => {
  const events = [{ type: "tool.execution_start", data: { toolCallId: "one", toolName: "orchestra-notify_completion", arguments: {} } },
    { type: "tool.execution_complete", data: { toolCallId: "one", success: false, error: { message: "MCP -32602: Input validation error" } } },
    { type: "tool.execution_start", data: { toolCallId: "two", toolName: "powershell", arguments: { command: "not copied" } } }];
  const audit = publicToolAudit(events, new Set(), new Set(["one"]));
  assert.equal(audit.length, 1);
  assert.equal(audit[0].success, false);
  assert.match(audit[0].resultText, /validation/u);
  assert.deepEqual(publicToolAudit(events, new Set(["one"]), new Set(["one"])), []);
  assert.equal("arguments" in publicToolAudit(events, new Set())[1], false);
});

test("P10CTX-05/PM-125: paired cases preserve exact Tasks and alternate original/compact order", () => {
  const scenarios = [...consultantScenarios, consultantWorkspaceScenario];
  const cases = consultantComparisonCases(scenarios, true);
  assert.equal(cases.length, 10);
  for (let index = 0; index < 5; index += 1) {
    const pair = cases.slice(index * 2, index * 2 + 2);
    assert.equal(pair[0].scenario, pair[1].scenario);
    assert.deepEqual(pair.map(({ variant }) => variant), index % 2 === 0 ? ["original", "compact"] : ["compact", "original"]);
    assert.deepEqual(initialConsultantDecision(pair[0].scenario), initialConsultantDecision(pair[1].scenario));
  }
  const workspace = parseManagerTurnDecision(JSON.stringify(initialConsultantDecision(consultantWorkspaceScenario)));
  assert.equal(workspace.features[0].kind, "implementation");
  assert.equal(workspace.features[0].artifactPolicy, "workspaceChanges");
  assert.equal(workspace.features[0].description, consultantWorkspaceScenario.description);
});

test("P10CTX-05/FR-RUNTIME-008: workspace qualification requires observed successful tests", () => {
  const events = [{ type: "tool.execution_start", data: { toolCallId: "tests", toolName: "powershell", arguments: { command: "node --test" } } },
    { type: "tool.execution_complete", data: { toolCallId: "tests", success: true, result: { content: "# tests 5\n# pass 5\n# fail 0\n" } } }];
  assert.equal(publicToolAudit(events, new Set())[0].nodeTestsPassed, true);
  events[1].data.result.content = "# tests 5\n# pass 4\n# fail 1\n";
  assert.equal(publicToolAudit(events, new Set())[0].nodeTestsPassed, false);
});

test("P10CTX-05/PM-125: an empty search may precede successful exact Task retrieval", () => {
  const scenario = consultantScenarios[0];
  const tools = [{ name: "powershell", validatesTaskLiveness: true },
    { name: "orchestra-corpus_search", corpusResult: false },
    { name: "orchestra-corpus_search", corpusResult: true },
    { name: "orchestra-corpus_fetch", containsTask: true }, accepted("submission")];
  const turns = [{ audit: { tools } }];
  const updates = [{ kind: "submission", summary: "@manager 56", workItemId: "task:1" }];
  assert.doesNotThrow(() => assertConsultantTools(scenario, turns, updates));
  const noResult = structuredClone(turns);
  noResult[0].audit.tools.splice(2, 1);
  assert.throws(() => assertConsultantTools(scenario, noResult, updates), /authorized result/u);
  const outOfOrder = structuredClone(turns);
  [outOfOrder[0].audit.tools[2], outOfOrder[0].audit.tools[3]] =
    [outOfOrder[0].audit.tools[3], outOfOrder[0].audit.tools[2]];
  assert.throws(() => assertConsultantTools(scenario, outOfOrder, updates), /after search/u);
});

test("P10CTX-05/PM-125: saved-run rechecks cannot waive liveness or the stable role address", () => {
  const scenario = consultantScenarios[3];
  const liveness = { name: "powershell", validatesTaskLiveness: true };
  const rejected = { name: "orchestra-notify_completion",
    arguments: { summary: "@manager 56", artifactRefs: ["invalid ref with spaces"] }, resultText: "Invalid schema pattern" };
  const turns = [{ audit: { tools: [liveness, rejected, accepted("submission")] } }];
  const updates = [{ kind: "submission", summary: "@manager 56", workItemId: "task:1" }];
  assert.throws(() => assertConsultantTools(scenario, turns, updates), /after rejected command/u);
  turns[0].audit.tools.splice(2, 0, liveness);
  assert.doesNotThrow(() => assertConsultantTools(scenario, turns, updates));
  turns[0].audit.tools.at(-1).arguments.summary = "56";
  assert.throws(() => assertConsultantTools(scenario, turns, updates), /stable role address/u);
});

test("P10CTX-05/REQ-112: held-out checkpoint Task requires durable continuity followed by completion", () => {
  const decision = parseManagerTurnDecision(JSON.stringify(initialConsultantDecision(consultantCheckpointScenario)));
  assert.equal(decision.features[0].artifactPolicy, "evidenceOnly");
  assert.equal(decision.features[0].kind, "investigation");
  assert.equal(decision.features[0].description, consultantCheckpointScenario.description);
  const tools = [{ name: "powershell", validatesTaskLiveness: true },
    { name: "orchestra-checkpoint_working_set", checkpointAccepted: true, checkpointSequence: 1 }, accepted("submission")];
  const turns = [{ audit: { tools } }], updates = [{ kind: "submission", summary: "@manager 5", workItemId: "task:1" }];
  assert.doesNotThrow(() => assertConsultantTools(consultantCheckpointScenario, turns, updates));
  const noReceipt = structuredClone(turns);
  noReceipt[0].audit.tools[1].checkpointAccepted = false;
  assert.throws(() => assertConsultantTools(consultantCheckpointScenario, noReceipt, updates), /durable non-terminal checkpoint/u);
  const duplicate = structuredClone(turns);
  duplicate[0].audit.tools.splice(1, 0, tools[1]);
  assert.throws(() => assertConsultantTools(consultantCheckpointScenario, duplicate, updates), /durable non-terminal checkpoint/u);
  const noCompletion = structuredClone(turns);
  noCompletion[0].audit.tools.pop();
  assert.throws(() => assertConsultantTools(consultantCheckpointScenario, noCompletion, updates), /accepted typed terminal/u);
});

test("P10CTX-05/FR-RUNTIME-008: checkpoint observer distinguishes durable receipt from tool failure", () => {
  const events = [{ type: "tool.execution_start", data: { toolCallId: "checkpoint", toolName: "orchestra-checkpoint_working_set", arguments: {} } },
    { type: "tool.execution_complete", data: { toolCallId: "checkpoint", success: true,
      result: { content: "Working-set checkpoint checkpoint:one sequence 1 is durable. This is continuity state only." } } }];
  const audit = publicToolAudit(events, new Set())[0];
  assert.equal(audit.checkpointAccepted, true);
  assert.equal(audit.checkpointSequence, 1);
  events[1].data.result.content = "TASK_WORKING_SET_CHECKPOINT_FAILED";
  assert.equal(publicToolAudit(events, new Set())[0].checkpointAccepted, false);
});
