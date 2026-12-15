/** Checks Work Item records and related Git command/receipt shapes against their published schemas. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import generatedShape from "../wire/cockpit.v1.validator.mjs";
import { parseCockpitSnapshot } from "../wire/cockpit-views.mjs";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";
import { parseCockpitProjection } from "../wire/index.mjs";
import { projectCockpitProjection } from "../wire/project-cockpit.mjs";
import { diffSchema } from "../../scripts/check-schema-compat.mjs";

/** Validates lifecycle fields, checks, resolutions, waits, and bounded commit references while retaining frozen additive compatibility. */
export async function verifyContract() {
  // P0-10 — work-item aggregate + sub-record schema tests (baseline 6.7, 14.9, 14.11).
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example relative to this test module. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));

  const common = load("../common/common.v1.schema.json");
  const workItem = load("../work-item/work-item.v1.schema.json");
  const check = load("../work-item/work-item-check.v1.schema.json");
  const resolution = load("../work-item/work-item-resolution.v1.schema.json");
  const wait = load("../work-item/work-item-wait.v1.schema.json");

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(common); // shared $defs referenced by $id across the aggregate schemas

  await assertContractCase("P10COCKPITCOMPAT-01/UI-106/NFR-COMP-001: frozen phase items survive public selection without internal fields", async () => {
    const item = {
      id: "work:legacy", phaseId: "phase:legacy", title: "Legacy work", ownerRole: "Builder", lifecycle: "closed",
      checks: [{ id: "check:legacy", name: "Review", required: true, outcome: "failed", effectiveOutcome: "waived",
        waiver: { reason: "Approved exception", approvedBy: "Human", expiresAt: "2026-10-15T00:00:00.000Z" },
        evidenceRef: "evidence:legacy", evidenceErased: false }],
      completion: { status: "complete", viaWaiver: true },
      overlays: [{ kind: "waiting", reason: "Awaiting input", elapsed: { minutes: 5, asOf: "2026-10-14T00:00:00.000Z" } }],
      percentComplete: 100, channelId: "channel:legacy",
    };
    const cockpit = {
      scope: { organization: "Local", environment: "Development", projectId: "project:legacy", projectName: "Legacy",
        dataClassification: "internal", authorizationGeneration: "auth:legacy" },
      projects: [{ id: "project:legacy", name: "Legacy", attentionCount: 0 }], registryVersion: 1, projectRevision: 1,
      loadedProjectId: "project:legacy", channels: [{ id: "channel:legacy", name: "Project room", kind: "projectRoom",
        unreadCount: 0, needsDecisionCount: 0 }], selectedChannelId: "channel:legacy", selectedChannelVersion: 1,
      crossProjectAttentionCount: 0, committed: [], provisional: [],
      phases: [{ id: "phase:legacy", name: "Legacy phase", items: [item], percentComplete: 100 }],
      now: "2026-10-14T00:00:00.000Z",
      brief: { projectId: "project:legacy", asOf: "2026-10-14T00:00:00.000Z", segments: [], dropped: [], stale: false },
      intervention: { outcome: { status: "idle" } }, availableInterventions: [],
      dashboard: { cards: [], queue: [], totalAttentionCount: 0 },
    };
    const expected = structuredClone(cockpit);
    for (const object of [item, item.checks[0], item.checks[0].waiver, item.completion, item.overlays[0], item.overlays[0].elapsed]) {
      object.internalOnly = { privateValue: "never publish" };
      object.futureDomainField = "never publish";
    }
    const original = structuredClone(cockpit);
    assert.doesNotThrow(() => parseCockpitProjection(cockpit), "the frozen public parser admits this legacy DTO");
    const projected = projectCockpitProjection(cockpit);
    assert.deepEqual(projected, expected, "all known fields survive and undeclared nested fields stay private");
    assert.doesNotThrow(() => parseCockpitProjection(projected));
    projected.phases[0].items[0].checks[0].waiver.reason = "Changed detached result";
    assert.deepEqual(cockpit, original, "projection and returned objects do not mutate the source");

    for (const completion of [{ status: "incomplete", unsatisfiedRequired: 1 }, { status: "cancelled" }]) {
      const value = structuredClone(expected);
      value.phases[0].items[0].completion = completion;
      assert.doesNotThrow(() => parseCockpitProjection(value));
      assert.deepEqual(projectCockpitProjection(value), value);
    }
    for (const change of [value => { value.lifecycle = "DONE"; }, value => { delete value.id; },
      value => { value.checks[0].required = "yes"; }, value => { delete value.checks[0].waiver.reason; },
      value => { value.completion.viaWaiver = "yes"; }, value => { value.overlays[0].elapsed.minutes = -1; }]) {
      const value = structuredClone(expected);
      change(value.phases[0].items[0]);
      assert.throws(() => parseCockpitProjection(value), /COCKPIT_PROJECTION_INVALID/u);
      assert.throws(() => projectCockpitProjection(value), /COCKPIT_PROJECTION_INVALID/u);
    }
    // P10MANAGERSTATUS-01: the optional active-turn purpose preserves every legacy cockpit and stays content-free.
    const schema = load("../wire/cockpit.v1.schema.json");
    // Compare the generated checks against the original unsplit schema. Every
    // top-level property must still be checked, including optional detail panes.
    const fullShape = new Ajv({ strict: false }).compile(schema);
    const hierarchy = { asOfPosition: "1", truncated: false, items: [], closedTaskCount: 8 };
    const memoryInspector = { projectId: expected.loadedProjectId, turnId: "turn:legacy", hasDeliveredTurn: false,
      observed: [], current: [], delivered: [], knownExclusions: [], nonportableContext: [], completenessNotice: "No turns yet." };
    const combined = { ...expected, workHierarchy: hierarchy, canvases: [], memoryInspector };
    for (const value of [expected, { ...expected, memoryInspector }, { ...expected, workHierarchy: hierarchy }, combined]) {
      assert.equal(fullShape(value), true);
      const loaded = await parseCockpitSnapshot(value);
      assert.deepEqual(loaded, parseCockpitProjection(value));
      assert.notEqual(loaded.projects, value.projects);
    }
    for (const key of [...Object.keys(schema.properties), "unexpectedField"]) {
      const invalid = { ...combined, [key]: null };
      assert.equal(generatedShape(invalid), fullShape(invalid), key);
      if (!fullShape(invalid)) await assert.rejects(parseCockpitSnapshot(invalid), /COCKPIT_PROJECTION_INVALID/u, key);
    }
    for (const invalid of [{ ...combined, workHierarchy: { ...hierarchy, closedTaskCount: -1 } },
      { ...combined, canvases: [{ unexpected: true }] }, { ...expected, dashboard: { ...expected.dashboard, totalAttentionCount: 1 } }]) {
      assert.throws(() => parseCockpitProjection(invalid));
      await assert.rejects(parseCockpitSnapshot(invalid));
    }
    const controller = new AbortController();
    const pending = parseCockpitSnapshot(combined, controller.signal);
    controller.abort();
    await assert.rejects(pending, error => error === controller.signal.reason);
    const changedDuringLoad = structuredClone(expected);
    const changing = parseCockpitSnapshot(changedDuringLoad);
    changedDuringLoad.workHierarchy = {};
    await assert.rejects(changing, /COCKPIT_PROJECTION_INVALID/u);
    const previousViews = structuredClone(schema.properties.loadedViews);
    previousViews.items.enum = ["memory", "review", "output"];
    previousViews.maxItems = 3;
    assert.deepEqual(diffSchema(previousViews, schema.properties.loadedViews), [], "existing pane selections remain valid");
    const previousHierarchy = structuredClone(schema.definitions.WorkHierarchyProjection);
    delete previousHierarchy.properties.closedTaskCount;
    assert.deepEqual(diffSchema(previousHierarchy, schema.definitions.WorkHierarchyProjection), [], "closed counts are optional for legacy work views");
    for (const history of [{}, { loadedViews: [], workHierarchy: { asOfPosition: "1", truncated: false, items: [], closedTaskCount: 8 } },
      { loadedViews: ["workHistory", "agentHistory"], workHierarchy: { asOfPosition: "1", truncated: true, items: [], closedTaskCount: 8 } }]) {
      const value = { ...expected, ...history };
      assert.deepEqual(projectCockpitProjection(value), value, "compact, history and legacy projections survive public selection");
    }
    const legacyContract = structuredClone(schema);
    delete legacyContract.definitions.WorkExecutionContractProjection.properties.designSkill;
    assert.deepEqual(diffSchema(legacyContract, schema), [], "Task design guidance is optional on existing contracts");
    const beforeAssetReview = structuredClone(schema);
    delete beforeAssetReview.definitions.WorkExecutionContractProjection.properties.reviewedAssets;
    assert.deepEqual(diffSchema(beforeAssetReview, schema), [], "reviewed asset pins are optional on existing Tasks");
    const beforeHelperChoices = structuredClone(schema);
    delete beforeHelperChoices.definitions.WorkExecutionContractProjection.properties.helperProfileIds;
    assert.deepEqual(diffSchema(beforeHelperChoices, schema), [], "explicit helper profiles are optional on existing Tasks");
    const previous = structuredClone(schema);
    delete previous.definitions.ManagerCommunicationProjection.properties.activity;
    assert.deepEqual(diffSchema(previous, schema), [], "the purpose is additive to the frozen cockpit contract");
    for (const activity of [undefined, "reviewingCompletedWork", "unknown"]) {
      const value = structuredClone(expected);
      value.managerCommunication = { state: "responding", observedAt: value.now,
        ...(activity === undefined ? {} : { activity }) };
      assert.deepEqual(parseCockpitProjection(value), value, "old and new active statuses remain readable");
      assert.deepEqual(projectCockpitProjection(value), value, "public field selection retains the optional purpose");
    }
    for (const activity of ["private model output", { sourceId: "private" }, null]) {
      const value = structuredClone(expected);
      value.managerCommunication = { state: "responding", observedAt: value.now, activity };
      assert.throws(() => parseCockpitProjection(value), /COCKPIT_PROJECTION_INVALID/u);
    }
    // P10COCKPITFAIL-01/UI-106/UI-157: every runtime admitted by the wire schema
    // must also survive the shared message parser, including custom API results.
    const runtimes = load("../wire/cockpit.v1.schema.json").definitions.AgentAttributionProjection.properties.runtimeKind.enum;
    for (const runtimeKind of runtimes) {
      const value = structuredClone(expected);
      const message = {
        kind: "message", eventId: "event:runtime-result", messageId: "message:runtime-result",
        channelId: value.selectedChannelId, committedAt: value.now, reconcilesProvisionalIds: [],
        author: { kind: "agent", displayName: "Builder", attribution: {
          logicalRole: "Builder", logicalAgentId: "agent:builder", attemptNumber: 1,
          executor: "Orchestra", executionLocation: "local", runtimeKind, configuredModel: "fixture-model",
        } }, body: "The result is saved.",
      };
      value.committed = [message];
      assert.deepEqual(parseCockpitProjection(value), value, `${runtimeKind} messages keep the project readable`);
      assert.deepEqual(projectCockpitProjection(value), value, `${runtimeKind} attribution survives public selection`);
      for (const change of [attribution => { attribution.runtimeKind = "unsupported-runtime"; },
        attribution => { delete attribution.configuredModel; }, attribution => { delete attribution.runtimeKind; }]) {
        const invalid = structuredClone(value);
        change(invalid.committed[0].author.attribution);
        assert.throws(() => parseCockpitProjection(invalid), /COCKPIT_PROJECTION_INVALID/u);
      }
    }
  });

  await assertContractCase("PM-134/UI-159: candidate merge has an empty human command and bounded observed outcome", () => {
    const schema = load("../project-workspace/candidate-merge.v1.schema.json");
    const previous = structuredClone(schema);
    delete previous.$defs.status.properties.mergeConflict;
    delete previous.$defs.mergeConflict;
    assert.deepEqual(diffSchema(previous, schema), [], "P10MERGEREPAIR-01: conflict context only adds optional metadata to the post-freeze merge contract");
    const validate = ajv.compile(schema);
    const status = { candidateId: "candidate:one", targetRef: "refs/heads/main", targetCommit: "a".repeat(40), status: "ready" };
    assert.equal(validate({}), true);
    for (const value of ["ready", "queued", "merging", "merged"]) assert.equal(validate({ ...status, status: value, taskId: "task:merge" }), true);
    assert.equal(validate({ ...status, status: "blocked", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE" }), true);
    const mergeConflict = { targetRef: "refs/heads/main", targetCommit: "a".repeat(40), candidateCommit: "b".repeat(40),
      conflictingPaths: ["package.json", "package-lock.json"] };
    const blocked = { ...status, status: "blocked", reasonCode: "PROJECT_GIT_MERGE_CONFLICT", mergeConflict };
    assert.equal(validate(blocked), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...blocked, targetCommit: "c".repeat(40) }), true,
      "the currently observed target may have moved after the stored conflict");
    assert.equal(validate({ ...blocked, mergeConflict: { ...mergeConflict, pathsTruncated: true } }), true);
    for (const invalid of [{ ...mergeConflict, targetCommit: "HEAD" }, { ...mergeConflict, candidateCommit: "b".repeat(64) },
      { ...mergeConflict, targetRef: "refs/heads/../../other" }, { ...mergeConflict, conflictingPaths: ["../outside"] },
      { ...mergeConflict, conflictingPaths: ["C:/private"] }, { ...mergeConflict, conflictingPaths: ["/private"] },
      { ...mergeConflict, conflictingPaths: ["package.json", "package.json"] }, { ...mergeConflict, conflictingPaths: "package.json" },
      { ...mergeConflict, pathsTruncated: "true" }, { ...mergeConflict, stdout: "private-command-output" }]) {
      assert.equal(validate({ ...blocked, mergeConflict: invalid }), false, "conflict context has a closed, commit-bound shape");
    }
    for (const value of [{ targetRef: "refs/heads/other" }, { agentId: "other" }, { ...status, status: "blocked" },
      { ...status, targetRef: "refs/heads/../../other" }, { ...status, status: "completed" }, { ...status, targetCommit: "HEAD" },
      { ...status, providerProfileId: "substitute" }]) assert.equal(validate(value), false);
  });

  const vItem = ajv.compile(workItem);
  const vCheck = ajv.compile(check);
  const vResolution = ajv.compile(resolution);
  const vWait = ajv.compile(wait);

  /** Clones the valid baseline before applying a case-specific change. */
  const mutate = (base, fn) => { const c = structuredClone(base); fn(c); return c; };

  const exItem = load("../work-item/examples/work-item.valid.json");
  const exCheck = load("../work-item/examples/work-item-check.valid.json");
  const exResolution = load("../work-item/examples/work-item-resolution.valid.json");
  const exWait = load("../work-item/examples/work-item-wait.valid.json");

  await assertContractCase("FR-GIT-001/004/006, NFR-COMP-001: additive local-source refresh schema is closed and commit-bound", () => {
    const validate = ajv.compile(load("../project-workspace/project-git-upstream.v1.schema.json"));
    const command = { repositoryId: "repository:one", repositoryGeneration: 1, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "a".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:one" };
    const receipt = { receiptId: "upstream:one", projectId: "project:one", repositoryId: command.repositoryId,
      repositoryGeneration: 1, sourceRef: command.sourceRef, commitSha: command.expectedSourceCommit,
      importedAt: "2026-09-10T00:00:00.000Z", sourceVersion: 1 };
    const summary = { status: "connected", refs: [{ sourceRef: command.sourceRef, commitSha: command.expectedSourceCommit }],
      version: 1, latestReceipt: receipt };
    assert.equal(validate({ ...summary, refsOmitted: 975 }), true, JSON.stringify(validate.errors));
    for (const refsOmitted of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(validate({ ...summary, refsOmitted }), false);
    assert.equal(validate({ ...summary, status: "missing", refsOmitted: 1 }), false);
    for (const value of [command, receipt, summary, { ...command, sourceRef: "refs/heads/main", expectedSourceCommit: "f".repeat(64) },
      ...["connected", "unavailable", "missing", "notApplicable"].map((status) => ({ status, refs: [], version: 0 }))]) {
      assert.equal(validate(value), true, JSON.stringify(validate.errors));
    }
    for (const value of [command, receipt, summary]) {
      assert.equal(validate({ ...value, sourcePath: "private-canary" }), false);
      for (const field of Object.keys(value)) {
        if (field === "latestReceipt") continue;
        const copy = { ...value }; delete copy[field];
        assert.equal(validate(copy), false, field);
      }
    }
    for (const sourceRef of ["main", "refs/tags/v1", "refs/heads/a//b", "refs/heads/a/", "refs/heads/a.lock",
      "refs/heads/a.lock/b", "refs/heads/a./b", "refs/heads/.secret", "refs/heads/a..b", "refs/heads/a b", "refs/heads/a\\b",
      "refs/heads/" + "a".repeat(246)]) {
      assert.equal(validate({ ...command, sourceRef }), false, sourceRef);
      assert.equal(validate({ ...receipt, sourceRef }), false, sourceRef);
    }
    for (const value of [{ ...command, expectedSourceVersion: -1 }, { ...command, expectedSourceVersion: 0.5 },
      { ...command, repositoryGeneration: 0 }, { ...command, refreshKey: "x".repeat(129) }, { ...command, expectedSourceCommit: "HEAD" },
      { ...receipt, sourceVersion: 0 }, { ...receipt, receiptId: "x".repeat(129) }, { ...receipt, importedAt: "2026-02-30T00:00:00.000Z" },
      { ...summary, reasonCode: "private path" }, { ...summary, refs: Array.from({ length: 101 }, (_, index) => ({
        sourceRef: `refs/heads/branch-${index}`, commitSha: "a".repeat(40) })) }]) assert.equal(validate(value), false);
    assert.equal(vItem({ ...exItem, futureField: { upstreamSource: { receiptId: receipt.receiptId, commitSha: receipt.commitSha } } }), true,
      "the frozen Work Item's additive field compatibility is unchanged");
    assert.equal(vItem({ ...exItem, executionContract: { action: "work", artifactPolicy: "evidenceOnly", gitUpstreamRefresh: command } }), true,
      "the exact Task grant reuses the existing command shape without narrowing frozen Work Item additions");
    assert.equal(vItem({ ...exItem, executionContract: { futureAuthorityField: "opaque" } }), true,
      "the frozen open schema remains open; canonical Task validation owns executable permission");
  });

  await assertContractCase("all four example instances validate", () => {
    assert.equal(vItem(exItem), true, JSON.stringify(vItem.errors, null, 2));
    assert.equal(vCheck(exCheck), true, JSON.stringify(vCheck.errors, null, 2));
    assert.equal(vResolution(exResolution), true, JSON.stringify(vResolution.errors, null, 2));
    assert.equal(vWait(exWait), true, JSON.stringify(vWait.errors, null, 2));
  });

  await assertContractCase("work item: unknown state is rejected", () => {
    assert.equal(vItem(mutate(exItem, (x) => (x.state = "DONE"))), false); // 'DONE' is not a lifecycle state — completion is evidence-gated, not a free label
  });

  await assertContractCase("work item: unknown additive field tolerated", () => {
    assert.equal(vItem(mutate(exItem, (x) => (x.futureField = 1))), true, JSON.stringify(vItem.errors, null, 2));
  });

  for (const f of ["id", "key", "version", "tenantId", "projectId", "state", "ownership", "security", "scheduling"]) {
    await assertContractCase(`work item: missing required '${f}' rejected`, () => {
      assert.equal(vItem(mutate(exItem, (x) => delete x[f])), false);
    });
  }

  await assertContractCase("work item: version must be a positive integer", () => {
    assert.equal(vItem(mutate(exItem, (x) => (x.version = 0))), false);
    assert.equal(vItem(mutate(exItem, (x) => (x.version = 1.5))), false);
  });

  await assertContractCase("work item: money/effort confidence bounded 0..1", () => {
    assert.equal(vItem(mutate(exItem, (x) => (x.scheduling.estimate.confidence = 1.2))), false);
  });

  await assertContractCase("check: phase and state enums enforced", () => {
    assert.equal(vCheck(mutate(exCheck, (x) => (x.phase = "smoke"))), false);
    assert.equal(vCheck(mutate(exCheck, (x) => (x.state = "SKIPPED"))), false);
  });

  await assertContractCase("check: a waiver requires actor, reason and approval (no silent skip)", () => {
    const bad = mutate(exCheck, (x) => { x.state = "WAIVED"; x.waiver = { actor: { kind: "human", id: "u1" } }; });
    assert.equal(vCheck(bad), false); // missing reasonRef + approvalRef
  });

  await assertContractCase("resolution: generation must be >= 1 and code from the closed set", () => {
    assert.equal(vResolution(mutate(exResolution, (x) => (x.generation = 0))), false);
    assert.equal(vResolution(mutate(exResolution, (x) => (x.code = "DONE"))), false);
  });

  await assertContractCase("resolution: verifiedBy is required (evidence-gated, SoD)", () => {
    assert.equal(vResolution(mutate(exResolution, (x) => delete x.verifiedBy)), false);
  });

  await assertContractCase("wait: quorum match requires a quorum count", () => {
    const bad = mutate(exWait, (x) => { x.match = "quorum"; delete x.quorum; });
    assert.equal(vWait(bad), false);
    const ok = mutate(exWait, (x) => { x.match = "quorum"; x.quorum = 2; });
    assert.equal(vWait(ok), true, JSON.stringify(vWait.errors, null, 2));
  });

  await assertContractCase("wait: at least one predicate is required", () => {
    assert.equal(vWait(mutate(exWait, (x) => (x.predicates = []))), false);
  });

  await assertContractCase("wait: predicate field/operator enums enforced", () => {
    assert.equal(vWait(mutate(exWait, (x) => (x.predicates[0].field = "priority"))), false);
    assert.equal(vWait(mutate(exWait, (x) => (x.predicates[0].operator = "gt"))), false);
  });
}
