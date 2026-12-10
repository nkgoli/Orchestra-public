// Verifies exact Task requirement resolution from accepted sets or Manager-authored input.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import { CodingAgentTaskContextService, RequirementSetNotFoundError } from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run immutable binding, source-selection, and fail-closed context contracts. */
export async function verifyContract() {
  const base = { objective: "Compare proposals", requirements: [], acceptanceCriteria: ["Recommend cheaper option."], decisionsAndSources: [] };

  /** Hash fixture content exactly as the service binding does. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");

  /** Derive stable fixture identifiers from a scoped value. */
  const uuid = (scope) => uuidv5(scope, uuidv5.URL);

  /** Build either an accepted-set source or its direct Manager journal equivalent. */
  function fixture(direct = false) {
    const requirements = { desiredOutcome: "Comparison", requirements: [
      { clientRef: "R1", text: "Cedar costs 12 units and takes 3 days." },
      { clientRef: "R2", text: "UNLINKED_CANARY" },
    ], assumptions: [], openQuestions: [] };

    const id = (kind, ...scope) => uuid(JSON.stringify(["orchestra", kind, "tenant", "project", ...scope]));
    const journey = `journey:${id("journey", "message")}`;
    const binding = { tenantId: "tenant", projectId: "project",
      requirementSetId: direct ? `requirements:${id("requirements", journey)}` : "set",
      requirementSetVersionId: direct ? `requirements-version:${id("requirements-version", journey)}` : "v1",
      requirementSetOrdinal: 1, requirementSetContentHash: direct ? `sha256:${digest(JSON.stringify(requirements))}` : "hash-v1" };
    const plan = { id: direct ? `plan:${id("plan", journey)}` : "plan", requirementSetBinding: binding,
      content: { templateVersion: direct ? "manager-authored-hierarchy-v2" : "managerAuthored-v1",
        tasks: [{ taskId: "task", requirementKeys: ["R1"] }] } };
    const task = { scope: { tenantId: "tenant", projectId: "project", planVersionId: plan.id, taskId: "task" }, requirementRefs: ["R1"] };
    const state = { id: "set", tenantId: "tenant", projectId: "project", acceptedHead: { versionId: "v2" },
      versions: [{ id: "v1", ordinal: 1, contentHash: "hash-v1", content: {
        functionalRequirements: [{ key: "R1", text: requirements.requirements[0].text }],
        nonfunctionalRequirements: [{ key: "R2", text: "UNLINKED_CANARY" }],
      } }, { id: "v2", ordinal: 2, contentHash: "hash-v2", content: {
        functionalRequirements: [{ key: "R1", text: "LATEST_HEAD_CANARY" }], nonfunctionalRequirements: [],
      } }], standings: [{ versionId: "v1", lifecycle: "superseded" }, { versionId: "v2", lifecycle: "accepted" }] };
    const commands = [{ status: "completed", projectId: "project", command: { tenantId: "tenant", projectId: "project",
      sourceMessageId: "message", decision: { kind: "projectWork", requirements } } }];
    const reads = [];
    const source = { missing: direct, error: undefined };
    const service = new CodingAgentTaskContextService({ digest, uuid,
      requirementSets: {
      /** Load the pinned Requirement Set or expose the configured source condition. */
      async load(tenant, set) {
        reads.push([tenant, set]);
        if (source.error) throw source.error;
        if (source.missing) throw new RequirementSetNotFoundError(set);
        return state;
      } },
      hierarchyJournal: {
        /** Return completed direct Manager commands for the same project. */
        async completed(scope) { reads.push([scope.tenantId, scope.projectId]); return commands; },
      },
    });
    return { service, task, plan, state, commands, reads, source };
  }

  for (const direct of [false, true]) for (const template of ["original", "manager-task-v1", "manager-feature-v1"]) {
    const route = `${direct ? "direct Manager journal" : "accepted Requirement Set"} / ${template}`;

    /** Create an isolated case for the selected hierarchy template. */
    const input = () => {
      const f = fixture(direct);
      if (template !== "original") f.plan.content.templateVersion = template;
      return f;
    };
    await assertContractCase(`REQ-111: ${route} resolves only the exact linked immutable input`, async () => {
      const { service, task, plan } = input();
      const result = await service.resolve(task, plan, base);
      assert.deepEqual(result.requirements, [`${plan.requirementSetBinding.requirementSetVersionId}#R1: Cedar costs 12 units and takes 3 days.`]);
      assert.deepEqual({ ...result, requirements: [] }, base);
      task.requirementRefs = [`${plan.requirementSetBinding.requirementSetVersionId}#R1`];
      assert.deepEqual(await service.resolve(task, plan, base), result);
    });
    for (const [name, mutate, error] of [
      ["cross-tenant", (f) => { f.task.scope.tenantId = "other"; }, "BINDING_MISMATCH"],
      ["cross-project", (f) => { f.task.scope.projectId = "other"; }, "BINDING_MISMATCH"],
      ["wrong plan", (f) => { f.task.scope.planVersionId = "other"; }, "BINDING_MISMATCH"],
      ["wrong Task", (f) => { f.task.scope.taskId = "other"; }, "BINDING_MISMATCH"],
      ["changed content hash", (f) => { f.plan.requirementSetBinding.requirementSetContentHash = "other"; }, "BINDING_MISMATCH"],
      ["wrong ordinal", (f) => { f.plan.requirementSetBinding.requirementSetOrdinal = 2; }, "BINDING_MISMATCH"],
    ]) await assertContractCase(`REQ-111: ${route} rejects ${name}`, async () => {
      const f = input(); mutate(f);
      await assert.rejects(f.service.resolve(f.task, f.plan, base), new RegExp(`^Error: TASK_REQUIREMENT_${error}$`, "u"));
    });
    // P10REPAIR-02/ADR-336: links that do not resolve start the Task with the ones that do and name the rest; nothing stands in for one.
    for (const [name, mutate, delivered, missing] of [
      ["wrong version-qualified link", (f) => { f.task.requirementRefs = ["v-other#R1"]; }, [], ["v-other#R1", "R1"]],
      ["unlinked Requirement", (f) => { f.task.requirementRefs = ["R2"]; }, [], ["R2", "R1"]],
      ["duplicate link", (f) => { f.task.requirementRefs = ["R1", "R1"]; }, ["R1"], []],
      ["omitted link", (f) => { f.task.requirementRefs = []; }, [], ["R1"]],
      ["missing Requirement", (f) => { f.task.requirementRefs = ["absent"]; f.plan.content.tasks[0].requirementKeys = ["absent"]; }, [], ["absent"]],
    ]) await assertContractCase(`REQ-111/ADR-336: ${route} starts with what resolves when ${name}`, async () => {
      const f = input(); mutate(f);
      const version = f.plan.requirementSetBinding.requirementSetVersionId;
      const result = await f.service.resolve(f.task, f.plan, base);
      assert.deepEqual(result.requirements.filter((line) => !line.startsWith("Not available:")),
        delivered.map((key) => `${version}#${key}: Cedar costs 12 units and takes 3 days.`));
      assert.deepEqual(result.requirements.filter((line) => line.startsWith("Not available:")),
        missing.length === 0 ? [] : [`Not available: ${missing.join(", ")}. These requirement links did not resolve to the accepted plan's requirements; continue with the ones above and ask if one is needed.`]);
    });
    await assertContractCase(`REQ-111: ${route} never fabricates requirements for an empty binding`, async () => {
      const f = input(); f.task.requirementRefs = []; f.plan.content.tasks[0].requirementKeys = [];
      assert.deepEqual(await f.service.resolve(f.task, f.plan, base), base);
      assert.deepEqual(f.reads, []);
    });
  }

  await assertContractCase("P10CTX-09/REQ-111: an accepted source resolves even when its construction template names direct work", async () => {
    const f = fixture();
    f.plan.content.templateVersion = "manager-authored-hierarchy-v2";
    assert.deepEqual((await f.service.resolve(f.task, f.plan, base)).requirements, ["v1#R1: Cedar costs 12 units and takes 3 days."]);
    assert.deepEqual(f.reads, [["tenant", "set"]]);
  });

  /** ADR-336: an unavailable source starts the Task without its requirements and names them; no other source stands in. */
  const unavailable = (result) => assert.deepEqual(result.requirements, ["Not available: R1. These requirement links did not resolve to the accepted plan's requirements; continue with the ones above and ask if one is needed."]);

  await assertContractCase("P10CTX-09/REQ-111: a missing pinned aggregate cannot consume an unrelated completed direct command", async () => {
    const f = fixture(); f.source.missing = true;
    unavailable(await f.service.resolve(f.task, f.plan, base));
    assert.deepEqual(f.reads, [["tenant", "set"], ["tenant", "project"]]);
  });

  for (const direct of [false, true]) await assertContractCase(`P10CTX-09/REQ-111: storage failure is not missing-source authority (direct=${direct})`, async () => {
    const f = fixture(direct); f.source.error = new Error("STORAGE_UNAVAILABLE");
    await assert.rejects(f.service.resolve(f.task, f.plan, base), (error) => error === f.source.error);
    assert.equal(f.reads.length, 1, "no journal fallback after a storage failure");
  });

  for (const [name, mutate, error] of [
    ["wrong aggregate", (f) => { f.state.id = "other"; }, "BINDING_MISMATCH"],
    ["wrong tenant", (f) => { f.state.tenantId = "other"; }, "BINDING_MISMATCH"],
    ["wrong project", (f) => { f.state.projectId = "other"; }, "BINDING_MISMATCH"],
    ["missing version", (f) => { f.state.versions = []; }, undefined],
    ["unaccepted version", (f) => { f.state.standings[0].lifecycle = "proposed"; }, undefined],
    ["wrong hash", (f) => { f.state.versions[0].contentHash = "other"; }, "BINDING_MISMATCH"],
    ["wrong ordinal", (f) => { f.state.versions[0].ordinal = 2; }, "BINDING_MISMATCH"],
  ]) await assertContractCase(`P10CTX-09/REQ-111: ${name} in an existing source never falls back to an otherwise matching journal`, async () => {
    const f = fixture(true); f.source.missing = false;
    const binding = f.plan.requirementSetBinding;
    f.state.id = binding.requirementSetId;
    f.state.versions[0].id = binding.requirementSetVersionId;
    f.state.versions[0].contentHash = binding.requirementSetContentHash;
    f.state.standings[0].versionId = binding.requirementSetVersionId;
    mutate(f);
    if (error === undefined) unavailable(await f.service.resolve(f.task, f.plan, base));
    else await assert.rejects(f.service.resolve(f.task, f.plan, base), new RegExp(`TASK_REQUIREMENT_${error}`, "u"));
    assert.equal(f.reads.length, 1, "the matching direct command cannot mask invalid pinned state");
  });

  for (const [name, mutate] of [
    ["wrong source tenant", (f) => { f.state.tenantId = "other"; }],
    ["wrong source project", (f) => { f.state.projectId = "other"; }],
    ["wrong source aggregate", (f) => { f.state.id = "other"; }],
  ]) await assertContractCase(`REQ-111: pinned aggregate rejects ${name}`, async () => {
    const f = fixture(); mutate(f);
    await assert.rejects(f.service.resolve(f.task, f.plan, base), /TASK_REQUIREMENT_BINDING_MISMATCH/u);
  });
  for (const [name, mutate] of [
    ["missing pinned version", (f) => { f.state.versions.shift(); }],
    ["unaccepted pinned version", (f) => { f.state.standings[0].lifecycle = "proposed"; }],
  ]) await assertContractCase(`REQ-111: ${name} cannot silently use latest`, async () => {
    const f = fixture(); mutate(f);
    unavailable(await f.service.resolve(f.task, f.plan, base));
  });
  for (const [name, mutate] of [
    ["missing journal", (f) => { f.commands.length = 0; }],
    ["other tenant", (f) => { f.commands[0].command.tenantId = "other"; }],
    ["other project", (f) => { f.commands[0].command.projectId = "other"; }],
    ["other source message", (f) => { f.commands[0].command.sourceMessageId = "other"; }],
  ]) await assertContractCase(`REQ-111: direct command never stands in for ${name}`, async () => {
    const f = fixture(true); mutate(f);
    unavailable(await f.service.resolve(f.task, f.plan, base));
  });
}
