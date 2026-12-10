/** Checks Task checkpoint shape and optional owner reports without granting lifecycle or recovery authority. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { projectCockpitProjection, projectTaskDetail } from "../wire/project-cockpit.mjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates lineage, sequence/predecessor rules, bounded work units, and explicit repository-change reports. */
export async function verifyContract() {
  // ADR-115 / FR-MEM-006 — Task-scoped working-set record contract.

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads the checkpoint schema or example relative to this module. */
  const load = (path) => JSON.parse(readFileSync(join(here, path), "utf8"));
  const schema = load("../task-working-set/task-working-set-checkpoint.v1.schema.json");
  const example = load("../task-working-set/examples/task-working-set-checkpoint.valid.json");
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

  /** Clones the valid checkpoint and applies one case-specific mutation. */
  const mutate = (operation) => {
    const value = structuredClone(example);
    operation(value);
    return value;
  };

  await assertContractCase("ADR-115: the provider-neutral research example validates", () => {
    assert.equal(validate(example), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("ADR-203/NFR-COMP-001: optional owner report preserves the frozen checkpoint shape", () => {
    const cockpit = load("../wire/cockpit.v1.schema.json");
    const wireDelivery = new Ajv2020({ strict: true, allErrors: true }).compile({
      definitions: cockpit.definitions, $ref: "#/definitions/ReviewTaskRepositoryChanges",
    });
    const hash = `sha256:${"a".repeat(64)}`;
    const value = mutate(checkpoint => {
      checkpoint.payload.inputDigest = hash;
      checkpoint.payload.workReport = { source: "taskOwner", reportOnly: true, taskId: checkpoint.taskId, attemptId: checkpoint.attemptId,
        inputDigest: hash, workspaceDigest: hash, files: [{ path: "src/counter, draft.ts", digest: hash, referenceId: `file:${"a".repeat(64)}` }],
        checks: [{ name: "browser interactions", outcome: "passed", details: "Increase and reset passed.", files: ["src/counter, draft.ts"],
          required: false, referenceId: `owner-check:${"b".repeat(64)}` }] };
    });
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
    for (const mode of ["commit", "keepUncommitted"]) {
      const delivery = structuredClone(value);
      delivery.payload.workReport.repositoryChanges = { mode, paths: ["docs/guide.md", "deleted.md"] };
      assert.equal(validate(delivery), true, JSON.stringify(validate.errors));
      assert.equal(wireDelivery(delivery.payload.workReport.repositoryChanges), true, JSON.stringify(wireDelivery.errors));
      delivery.payload.workReport.repositoryChanges.mode = "merge";
      assert.equal(validate(delivery), false);
      delivery.payload.workReport.repositoryChanges = { mode, paths: [] };
      assert.equal(validate(delivery), false);
    }
    for (const commitSha of ["a".repeat(40), "b".repeat(64)]) {
      const delivery = structuredClone(value);
      delivery.payload.workReport.repositoryChanges = { mode: "commit", commitSha };
      assert.equal(validate(delivery), true, JSON.stringify(validate.errors));
      assert.equal(wireDelivery(delivery.payload.workReport.repositoryChanges), true, "the client wire admits commit-only reports");
      delivery.payload.workReport.repositoryChanges.mode = "keepUncommitted";
      assert.equal(validate(delivery), false, "a retained-uncommitted report cannot name a committed result");
      assert.equal(wireDelivery(delivery.payload.workReport.repositoryChanges), false);
      delivery.payload.workReport.repositoryChanges = { mode: "commit", commitSha: "main" };
      assert.equal(validate(delivery), false, "moving refs and abbreviated hashes are not source identity");
      assert.equal(wireDelivery(delivery.payload.workReport.repositoryChanges), false);
    }
    for (const change of [report => { report.source = "certified"; }, report => { delete report.checks[0].details; },
      report => { report.checks[0].outcome = "approved"; }, report => { report.taskId = "task,other"; },
      report => { report.reportOnly = "yes"; }]) {
      const invalid = structuredClone(value);
      change(invalid.payload.workReport);
      assert.equal(validate(invalid), false);
    }
    assert.equal(validate(example), true, "existing checkpoints remain valid without the report");
  });

  await assertContractCase("P10COCKPITLOAD-01/UI-106/NFR-COMP-001: submitted source reports survive public field selection", () => {
    const hash = `sha256:${"a".repeat(64)}`;
    const item = {
      id: "task:source", version: 1, key: "TASK-SOURCE", level: "task", title: "Source", description: "Saved result",
      kind: "implementation", workKind: "implementation", priority: "P1", state: "VERIFYING", waitKind: "NONE",
      attention: "none", waitReason: null, reconciliationRequired: false, assignedTo: null, assignedBy: null,
      parentId: null, iterationId: null, dependencyWorkItemIds: [], hierarchyStatus: "legacyUnlinked",
      progress: { completed: 0, total: 1, percent: 0 }, executionContract: null, checks: [], evidence: [],
      resolutionProposal: null, latestResolution: null,
      submissions: [{ id: "submission:source", summary: "Saved source", artifactRefs: [], checkRefs: [], evidenceRefs: [],
        risks: [], submittedAt: "2026-10-14T00:00:00.000Z", workReport: {
          source: "taskOwner", taskId: "task:source", attemptId: "attempt:source", inputDigest: hash,
          workspaceDigest: hash, files: [], checks: [],
        } }],
    };
    const cockpit = {
      scope: { organization: "Local", environment: "Development", projectId: "project:source", projectName: "Source",
        dataClassification: "internal", authorizationGeneration: "auth:source" },
      projects: [{ id: "project:source", name: "Source", attentionCount: 0 }], registryVersion: 1, projectRevision: 1,
      loadedProjectId: "project:source", channels: [{ id: "channel:source", name: "Project room", kind: "projectRoom",
        unreadCount: 0, needsDecisionCount: 0 }], selectedChannelId: "channel:source", selectedChannelVersion: 1,
      crossProjectAttentionCount: 0, committed: [], provisional: [], phases: [], now: "2026-10-14T00:00:00.000Z",
      brief: { projectId: "project:source", asOf: "2026-10-14T00:00:00.000Z", segments: [], dropped: [], stale: false },
      intervention: { outcome: { status: "idle" } }, availableInterventions: [],
      dashboard: { cards: [], queue: [], totalAttentionCount: 0 },
      workHierarchy: { asOfPosition: "1", truncated: false, items: [item] },
    };
    for (const changes of [
      { mode: "commit", commitSha: "a".repeat(40) }, { mode: "commit", commitSha: "b".repeat(64) },
      { mode: "commit", paths: ["src/source.ts"] }, { mode: "keepUncommitted", paths: ["src/source.ts"] },
      { mode: "commit", commitSha: "a".repeat(40), paths: ["src/source.ts"] },
    ]) {
      item.submissions[0].workReport.repositoryChanges = { ...changes, internalOnly: "never publish" };
      const original = structuredClone(cockpit);
      const selected = projectCockpitProjection(cockpit);
      assert.deepEqual(selected.workHierarchy.items[0].submissions[0].workReport.repositoryChanges, changes);
      assert.deepEqual(projectTaskDetail(item, item.id).item.submissions[0].workReport.repositoryChanges, changes);
      assert.deepEqual(cockpit, original, "projection preserves the durable source report");
    }
    for (const changes of [
      { commitSha: "a".repeat(40) }, { mode: "merge", paths: ["src/source.ts"] },
      { mode: "keepUncommitted", commitSha: "a".repeat(40) }, { mode: "commit" },
    ]) {
      item.submissions[0].workReport.repositoryChanges = changes;
      assert.throws(() => projectCockpitProjection(cockpit), /COCKPIT_PROJECTION_INVALID/u);
      assert.throws(() => projectTaskDetail(item, item.id), /TASK_DETAIL_INVALID/u);
    }
  });

  await assertContractCase("ADR-115: implementation, review, data, and browser work use the same base schema", () => {
    for (const [workKind, referenceKind] of [
      ["implementation", "file"],
      ["codeReview", "module"],
      ["data", "datasetPartition"],
      ["operations", "browserFlow"],
    ]) {
      const value = mutate((checkpoint) => {
        const reference = checkpoint.payload.workUnits[0].subject;
        reference.referenceKind = referenceKind;
        checkpoint.subjectRevisions[0].referenceKind = referenceKind;
        checkpoint.payload.workUnits[0].workKind = workKind;
      });
      assert.equal(validate(value), true, `${workKind}: ${JSON.stringify(validate.errors)}`);
    }
  });

  await assertContractCase("ADR-115: the record cannot carry lifecycle, notification, or code-review authority", () => {
    for (const [name, value] of [
      ["taskNotification", { kind: "completion" }],
      ["recoveryAction", "retry"],
      ["findingDisposition", "accepted"],
      ["jiraTransition", "close"],
    ]) {
      assert.equal(validate(mutate((checkpoint) => {
        checkpoint.payload[name] = value;
      })), false, name);
    }
  });

  await assertContractCase("ADR-115: exact Task lineage, sequence predecessor, and integrity are required", () => {
    for (const field of [
      "projectId",
      "iterationId",
      "featureId",
      "taskId",
      "taskVersion",
      "attemptId",
      "assignmentGeneration",
      "leaseGeneration",
      "fence",
      "contextReceiptId",
      "checkpointManifestSha256",
      "integrity",
    ]) {
      assert.equal(validate(mutate((checkpoint) => {
        delete checkpoint[field];
      })), false, field);
    }
    assert.equal(validate(mutate((checkpoint) => {
      checkpoint.sequence = 2;
    })), false);
    assert.equal(validate(mutate((checkpoint) => {
      checkpoint.predecessorCheckpointId = "checkpoint-0";
    })), false);
  });

  await assertContractCase("ADR-115: bulk and undeclared payload shapes fail the closed v1 boundary", () => {
    assert.equal(validate(mutate((checkpoint) => {
      checkpoint.payload.workUnits[0].rawToolOutput = "not admitted";
    })), false);
    assert.equal(validate(mutate((checkpoint) => {
      checkpoint.payload.workUnits = [];
    })), false);
    assert.equal(validate(mutate((checkpoint) => {
      checkpoint.payload.workUnits[0].label = "x".repeat(4097);
    })), false);
  });
}
