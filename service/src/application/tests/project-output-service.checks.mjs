// Verifies output selection, custody reads, optimistic concurrency, and crash recovery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindTaskWorkReport } from "../../../dist/domain/index.js";
import { dependencyOutput } from "../../../dist/application/dependency-output.js";
import { availableReviewAssets, ProjectOutputService, readProjectOutputSelection } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { FakeEventStore, FakeProjectOutputCustody } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const NOW = "2026-09-12T00:00:00.000Z";

/** Hash fixture identities with the same shape as production digests. */
const digest = (value) => createHash("sha256").update(value).digest("hex");

/** A completed One shot producer and the private build that requires its original file layout. */
function outputDependency(folder = "fish") {
  const revision = digest("sealed pond"), submissionId = "submission:" + digest("fish");
  const task = (id, lifecycle) => ({
    id, tenantId: "tenant", projectId: "project", lifecycle, kind: "implementation", reconciliationRequired: false,
    links: [], checks: [], evidence: [], invalidations: [], resolutions: [], submissions: [],
    executionContract: { action: "work", artifactPolicy: "projectOutput",
      git: { operation: "work", repositoryId: "repository:pond", repositoryGeneration: 1, baseCommit: "a".repeat(40) } },
  });
  const producer = task("task:fish", "CLOSED"), consumer = task("task:pond", "IN_PROGRESS");
  consumer.links.push({ kind: "depends_on", hard: true, sourceId: consumer.id, targetId: producer.id });
  const paths = [folder + "/model.glb", folder + "/scene.blend", folder + "/scene.json", "pond/index.html", "pond/mobile.png"];
  const files = paths.map(path => ({ path: "output/" + path, digest: "sha256:" + digest(path), referenceId: "file:" + digest("ref/" + path) }));
  const check = { name: "creative-3d", required: true, outcome: "passed", files: files.map(file => file.path),
    referenceId: "scene-mcp:v1:" + digest("preview") };
  const browser = { name: "visual-layout", kind: "browser", required: true, outcome: "passed",
    files: ["output/pond/index.html", "output/pond/mobile.png"], referenceId: "owner-check:" + digest("mobile") };
  const submission = { id: submissionId, submittedBy: { kind: "agent", id: "agent:builder" }, submittedAt: NOW,
    artifactRefs: ["artifact:project-output-revision:" + revision], evidenceRefs: files.map(file => file.referenceId),
    checkRefs: [check.referenceId, browser.referenceId], workReport: { source: "taskOwner", taskId: producer.id, files, checks: [check, browser] } };
  producer.submissions.push(submission);
  producer.resolutions.push({ code: "COMPLETED", policyDecisionId: "task-owner-self-reported-v1", evidenceIds: [...submission.evidenceRefs] });
  const source = { revision: 1, sha256: digest(paths[0]), path: paths[0], verifiedOutput: true,
    workItemId: producer.id, submissionId, outputRevision: revision };
  const asset = { id: "aca0664e-7d1c-47d7-9ea2-54e43340be78", kind: "model3d", revisions: [source], feedback: [] };
  const ledger = { version: 1, mode: "oneShot", assets: [asset] };
  const tasks = [consumer, producer], manual = new Set();
  const resolve = () => dependencyOutput("project", "tenant", consumer.id, tasks, availableReviewAssets(ledger, ledger.mode), manual, digest);
  return { producer, consumer, tasks, ledger, manual, source, asset, submission, resolve, expected: {
    workItemId: producer.id, submissionId, revision, files: paths.map(path => ({ path, digest: "sha256:" + digest(path) })),
  } };
}

const exportRoot = "three-d/cb5d88f5-dae5-45fe-97ee-4c4afe8504c2";
const reviewRoot = "three-d/50f5dfca-976b-4c26-bc79-49c019049ebe";
const sceneReceipt = "scene-mcp:v1:" + digest("reviewed Blender job");

/** Bind the real ordered union of delivered and check-only paths before stamping the producer's check. */
function sceneDependency(adjust = () => {}, folder = exportRoot) {
  const fixture = outputDependency(folder);
  const { submission, producer, ledger, source } = fixture;
  const review = reviewRoot + "/review.png";
  ledger.assets.push({ id: "e50d3da4-9111-4687-be30-3711d190c91e", kind: "image", feedback: [],
    revisions: [{ ...source, path: review, sha256: digest(review) }] });
  const files = [...submission.workReport.files.map(file => file.path), "output/" + review];
  const input = { files, reportOnly: false, repositoryChanges: { mode: "keepUncommitted", paths: ["app.js"] },
    checks: [{ name: "creative-3d", details: "Checked the turtle export.", files: [...files], required: true, outcome: "passed" },
      { name: "visual-layout", details: "Checked mobile.", files: files.slice(3, 5), kind: "browser", required: true, outcome: "passed" }] };
  adjust(input);
  const captured = [...new Set([...input.files, ...input.checks.flatMap(check => check.files)])];
  const report = bindTaskWorkReport(input, { taskId: producer.id, attemptId: "attempt:producer", digest,
    workspaceDigest: "sha256:" + digest("workspace"),
    files: captured.map(relativePath => ({ relativePath, digest: "sha256:" + digest(relativePath.slice(7)) })) });
  report.checks[0].referenceId = sceneReceipt;
  submission.workReport = report;
  submission.checkRefs = report.checks.map(check => check.referenceId);
  submission.evidenceRefs = report.files.map(file => file.referenceId);
  producer.resolutions[0].evidenceIds = [...submission.evidenceRefs];
  return { ...fixture, report };
}

/** Run the output-selection contract against both in-memory and SQLite event stores. */
export async function verifyContract() {
  await assertContractCase("One shot carries a verified producer's cited model, editable sources and nested page together", () => {
    const { resolve, expected, asset, source } = outputDependency();
    assert.deepEqual(resolve(), expected);
    assert.equal(asset.approvedRevision, undefined, "private use must not manufacture a human decision");
    // Identical model bytes can be registered by an earlier submission. The new submission still owns the tree.
    source.submissionId = "submission:" + digest("earlier");
    source.outputRevision = digest("earlier");
    assert.deepEqual(resolve(), expected);
    asset.approvedRevision = 1;
    assert.deepEqual(resolve(), expected);
  });

  await assertContractCase("A model grant includes only its recorded cover in the same sealed submission", () => {
    const f = outputDependency();
    const path = "fish/model.png";
    const file = { path: "output/" + path, digest: "sha256:" + digest(path), referenceId: "file:" + digest("ref/" + path) };
    f.submission.workReport.files.push(file);
    f.submission.evidenceRefs.push(file.referenceId);
    f.expected.files.push({ path, digest: file.digest });
    assert.equal(f.resolve(), undefined, "an unregistered image requires its own grant");
    f.source.thumbnail = path;
    assert.deepEqual(f.resolve(), f.expected);
    f.source.submissionId = "submission:" + digest("older");
    assert.equal(f.resolve(), undefined, "an earlier cover does not grant a new file at that path");
    f.source.submissionId = f.submission.id;
    f.ledger.assets.push({ id: "b994532f-1985-40df-a333-cb824cfe7439", kind: "image", feedback: [],
      revisions: [{ ...f.source, path, sha256: digest(path) }], rejectedRevisions: [1] });
    assert.equal(f.resolve(), undefined, "a separately recorded human rejection still wins");
  });

  await assertContractCase("Only exact delivered exports and their separately rendered review carry producer proof", () => {
    const { resolve, expected } = sceneDependency();
    const review = reviewRoot + "/review.png";
    expected.files.push({ path: review, digest: "sha256:" + digest(review) });
    for (const file of expected.files) if (file.path.startsWith("three-d/")) file.sceneReceipt = sceneReceipt;
    assert.deepEqual(resolve(), expected);
    const minimal = sceneDependency(input => {
      delete input.repositoryChanges;
      delete input.reportOnly;
    });
    assert.deepEqual(minimal.resolve(), expected, "omitted optional report fields preserve the original digest");

    const partial = sceneDependency(input => {
      input.files.pop(); // A preexisting managed review cited only as check evidence.
      input.checks[0].files.splice(2, 1); // The recipe is delivered, but not cited under the stamped check.
    });
    assert.deepEqual(partial.resolve().files.filter(file => file.sceneReceipt).map(file => file.path),
      [exportRoot + "/model.glb", exportRoot + "/scene.blend"]);
  });

  await assertContractCase("A producer receipt must prove both delivered model and editable source in one export", () => {
    for (const [label, fixture] of [
      ["optional", sceneDependency(input => { input.checks[0].required = false; })],
      ["unrelated check", sceneDependency(input => { input.checks[0].name = "creative-tools"; })],
      ["malformed job", sceneDependency(undefined, "three-d/" + "a".repeat(36))],
      ["check-only scene", sceneDependency(input => { input.files.splice(1, 1); })],
      ["uncited model", sceneDependency(input => { input.checks[0].files.shift(); })],
      ["different export", sceneDependency(input => {
        input.files[1] = input.checks[0].files[1] = "output/" + reviewRoot + "/scene.blend";
      })],
    ]) assert.equal(fixture.resolve().files.some(file => file.sceneReceipt), false, label);
    for (const ref of ["owner-check:" + digest("legacy"), sceneReceipt.slice(0, -1), sceneReceipt + "0"]) {
      const { report, submission, resolve } = sceneDependency();
      report.checks[0].referenceId = submission.checkRefs[0] = ref;
      assert.equal(resolve().files.some(file => file.sceneReceipt), false, ref);
    }
    const { submission, report, resolve } = sceneDependency();
    submission.checkRefs.shift();
    assert.equal(resolve(), undefined, "a missing required reference blocks the entire dependency");
    submission.checkRefs.unshift(sceneReceipt);
    report.inputDigest = "sha256:" + digest("other report");
    assert.equal(resolve().files.some(file => file.sceneReceipt), false, "unverified top-level paths");
  });

  await assertContractCase("A stale, unverified or held asset prevents implicit reuse of the entire Output", () => {
    for (const [label, alter] of [
      ["feedback", f => f.asset.feedback.push({ revision: 1, text: "Revise the fins" })],
      ["rejection", f => { f.asset.rejectedRevisions = [1]; }],
      ["missing registration", f => { f.ledger.assets = []; }],
      ["missing model listed as browser evidence", f => {
        f.ledger.assets = [];
        f.submission.workReport.checks[1].files.push(f.submission.workReport.files[0].path);
      }],
      ["missing evidence binding", f => { f.submission.evidenceRefs = []; }],
      ["missing check binding", f => { f.submission.checkRefs = []; }],
      ["unverified output", f => { f.source.verifiedOutput = false; }],
      ["changed bytes", f => { f.source.sha256 = digest("other model"); }],
      ["ambiguous seal", f => f.submission.artifactRefs.push("artifact:project-output-revision:" + digest("earlier"))],
      ["unsafe path", f => { f.submission.workReport.files[1].path = "output/../scene.blend"; }],
      ["manual review", f => f.manual.add(f.producer.id)],
      ["failed check", f => { f.submission.workReport.checks[0].outcome = "failed"; }],
      ["unsuccessful closure", f => { f.producer.resolutions[0].code = "WONT_DO"; }],
      ["reconciliation", f => { f.producer.reconciliationRequired = true; }],
      ["quarantined evidence", f => f.producer.evidence.push({ id: f.submission.evidenceRefs[0], quarantined: true })],
    ]) {
      const fixture = outputDependency();
      alter(fixture);
      assert.equal(fixture.resolve(), undefined, label);
    }
  });

  await assertContractCase("One shot combines all eligible direct producers, and a single hold revokes the whole handoff", () => {
    const f = outputDependency();
    const other = structuredClone(f.producer);
    other.id = "task:second";
    const submission = other.submissions[0];
    submission.id = "submission:" + digest("other");
    submission.workReport.taskId = other.id;
    submission.artifactRefs = ["artifact:project-output-revision:" + digest("second seal")];
    const file = submission.workReport.files[2];
    file.path = "output/second/scene.json";
    submission.workReport.checks[0].files[2] = file.path;
    f.tasks.unshift(other);
    f.consumer.links.push({ ...f.consumer.links[0], targetId: other.id });
    const expected = { sources: [f.expected, { workItemId: other.id, submissionId: submission.id,
      revision: digest("second seal"), files: submission.workReport.files.map(file => ({ path: file.path.slice(7), digest: file.digest })) }] };
    assert.deepEqual(f.resolve(), expected);
    f.tasks.reverse();
    assert.deepEqual(f.resolve(), expected);
    f.manual.add(other.id);
    assert.equal(f.resolve(), undefined);
    f.manual.clear();
    submission.evidenceRefs = [];
    assert.equal(f.resolve(), undefined);
    f.consumer.links[1].hard = false;
    assert.deepEqual(f.resolve(), f.expected);
  });

  await assertContractCase("One shot Preview verification requires one eligible direct Output producer and a local evidence-only test", () => {
    const verification = () => {
      const f = outputDependency();
      f.consumer.kind = "test";
      f.consumer.executionContract = { action: "verifyPreview", artifactPolicy: "evidenceOnly" };
      // Browser receipts can cite screenshots beside the sealed tree. Require their
      // references as usual, but only the nine output/ paths authorize a mount.
      const report = f.submission.workReport;
      for (const path of ["main.js", "style.css", "controls.js", "settings.json"]) {
        const file = { path: "output/" + path, digest: "sha256:" + digest(path), referenceId: "file:" + digest("ref/" + path) };
        report.files.push(file);
        f.submission.evidenceRefs.push(file.referenceId);
        f.expected.files.push({ path, digest: file.digest });
      }
      for (let i = 0; i < 9; i++) {
        const path = ".playwright-mcp/view-" + i + ".png";
        const referenceId = "file:" + digest(path);
        report.files.push({ path, referenceId, digest: "sha256:" + digest("capture/" + i) });
        f.submission.evidenceRefs.push(referenceId);
        report.checks[1].files.push(path);
      }
      return f;
    };
    const { resolve, expected, submission, producer } = verification();
    assert.equal(submission.workReport.files.length, 18);
    assert.equal(expected.files.length, 9);
    assert.deepEqual(resolve(), expected, "an ordinary local producer can use Git while its verifier has no checkout");
    delete producer.executionContract.git;
    assert.deepEqual(resolve(), expected, "a local producer without Git grants the same sealed files");
    for (const [label, alter] of [
      ["Guided", f => { f.ledger.mode = "guided"; }],
      ["unsettled", f => { f.producer.lifecycle = "VERIFYING"; }],
      ["manual review", f => f.manual.add(f.producer.id)],
      ["soft link", f => { f.consumer.links[0].hard = false; }],
      ["wrong project", f => { f.producer.projectId = "other"; }],
      ["wrong owner", f => { f.submission.workReport.taskId = "task:other"; }],
      ["withdrawn evidence", f => { f.submission.evidenceRefs.pop(); }],
      ["asset hold", f => { f.asset.rejectedRevisions = [1]; }],
      ["other work", f => { f.consumer.kind = "implementation"; }],
      ["publisher", f => { f.consumer.executionContract.action = "publishPreview"; }],
      ["writer", f => { f.consumer.executionContract.artifactPolicy = "projectOutput"; }],
      ["verifier checkout", f => { f.consumer.executionContract.git = f.producer.executionContract.git; }],
      ["publishing producer", f => { f.producer.executionContract.git.targetRef = "refs/heads/main"; }],
      ["history rewrite", f => { f.producer.executionContract.git.historyPolicy = "rewrite"; }],
      ["remote producer", f => { f.producer.executionContract.remoteExecution = {}; }],
      ["implementation missing checkout", f => {
        f.consumer.kind = "implementation";
        f.consumer.executionContract = { action: "work", artifactPolicy: "projectOutput" };
      }],
      ["remote", f => { f.consumer.executionContract.remoteExecution = {}; }],
      ["human", f => { f.consumer.executionContract.humanDirection = {}; }],
      ["multiple producers", f => {
        const other = structuredClone(f.producer);
        other.id = "task:other";
        other.submissions[0].workReport.taskId = other.id;
        f.tasks.push(other);
        f.consumer.links.push({ ...f.consumer.links[0], targetId: other.id });
      }],
    ]) {
      const fixture = verification();
      alter(fixture);
      assert.equal(fixture.resolve(), undefined, label);
    }
  });

  await assertContractCase("Only hard dependencies on the same private project can supply implicit Output", () => {
    for (const [label, alter] of [
      ["Guided", f => { f.ledger.mode = "guided"; }],
      ["wrong tenant", f => { f.producer.tenantId = "elsewhere"; }],
      ["wrong project", f => { f.producer.projectId = "elsewhere"; }],
      ["repository replaced", f => { f.consumer.executionContract.git.repositoryGeneration++; }],
      ["soft dependency", f => { f.consumer.links[0].hard = false; }],
      ["other relation", f => { f.consumer.links[0].kind = "relates_to"; }],
      ["explicit pins", f => { f.consumer.executionContract.reviewedAssets = [{ assetId: f.asset.id, revision: 1 }]; }],
      ["publication", f => { f.consumer.executionContract.git.targetRef = "refs/heads/main"; }],
      ["remote", f => { f.consumer.executionContract.remoteExecution = {}; }],
      ["missing producer", f => { f.consumer.links.push({ ...f.consumer.links[0], targetId: "task:missing" }); }],
    ]) {
      const fixture = outputDependency();
      alter(fixture);
      assert.equal(fixture.resolve(), undefined, label);
    }
  });

  for (const backend of ["fake", "sqlite"]) await assertContractCase(`ADR-173/PM-134: exact output selection, concurrent writes and lost acknowledgement (${backend})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-output-selection-"));
    let events = backend === "fake" ? new FakeEventStore() : new SqliteEventStore({ dbPath: join(directory, "events.db") });
    const custody = new FakeProjectOutputCustody();
    const tasks = new Map();
    let ordinal = 0, active = true, beforeAppend, afterAppend;
    const eventPort = {
      loadAggregate: (input) => events.loadAggregate(input),
      readIdempotencyReceipt: (input) => events.readIdempotencyReceipt(input),

      // Hooks bracket the atomic append to reproduce authority loss and lost acknowledgements.
      async appendWithPreconditions(...args) {
        await beforeAppend?.();
        const result = await events.appendWithPreconditions(...args);
        await afterAppend?.(result);
        return result;
      },
    };

    /** Recreate the service around shared durable adapters to simulate process restarts. */
    const service = () => new ProjectOutputService({ events: eventPort, custody, clock: { now: () => NOW },
      ids: { nextId: () => `event:${++ordinal}` }, digest,
      readTask: async (tenant, project, id) => tenant === "tenant" && project === "project" ? structuredClone(tasks.get(id)) : undefined });

    /** Seed one closed Task submission and its staged output revision. */
    const seed = async (name) => {
      const revision = name.repeat(64), id = `task:${name}`, submissionId = `submission:${digest(name)}`;
      const task = { id, tenantId: "tenant", projectId: "project", kind: "implementation", version: 1, lifecycle: "CLOSED",
        titleRef: `title:${name}`, classification: ["internal"], reconciliationRequired: false,
        resolutions: [{ code: "COMPLETED" }], submissions: [{ id: submissionId, submittedAt: NOW, submittedBy: { kind: "agent", id: `agent:${name}` },
          artifactRefs: [`artifact:project-output-revision:${name === "a" ? revision.slice(0, 32) : revision}`] }] };
      tasks.set(id, task);
      await events.append({ expectedVersion: 0, idempotencyKey: `seed:${name}`, idempotencyFingerprint: name,
        event: { id: `event:seed:${name}`, schema: "orchestra.workItem.created.v1", tenantId: "tenant", projectId: "project",
          aggregateType: "workItem", aggregateId: id, occurredAt: NOW, actor: { kind: "human", id: "human" },
          correlationId: `seed:${name}`, classification: ["internal"], payload: {} } });
      custody.stage("project", { revision, files: [`${name}.csv`], root: `/private/${revision}` });
      return { clientRef: name, action: "promoteOutput", workItemId: id, submissionId, outputRevision: revision,
        expectedTaskVersion: 1, expectedOutputVersion: 0, expectedOutputRevision: null, reason: `Select result ${name}.` };
    };

    /** Submit a human or Project Lead promotion command with exact idempotency identity. */
    const promote = (command, key = command.clientRef, overrides = {}) => service().promote({ tenantId: "tenant", projectId: "project",
      actor: { kind: "user", id: "human" }, correlationId: key, idempotencyKey: `promote:${key}`, command,
      assertCurrent: () => { if (!active) throw new Error("PROJECT_INACTIVE"); }, ...overrides });
    try {
      const a = await seed("a"), b = await seed("b"), c = await seed("c");
      custody.failNext("revision", "PROJECT_OUTPUT_REVISION_CHANGED");
      const context = await service().context("tenant", "project", [...tasks.keys()]);
      assert.equal(context.submissions.length, 3);
      assert.deepEqual(context.submissions.find(entry => entry.workItemId === a.workItemId).files, ["a.csv"]);
      assert.equal(custody.observations.filter(entry => entry.operation === "revision").length, 0,
        "ADR-224: saved output summaries never verify delivered bytes");
      await assert.rejects(service().read("tenant", "project", a), /PROJECT_OUTPUT_REVISION_CHANGED/u,
        "explicit file access still validates the actual output");
      const recordedRevision = custody.recordedRevision;
      custody.recordedRevision = undefined;
      const legacyContext = await service().context("tenant", "project", [...tasks.keys()]);
      assert.equal(legacyContext.truncated, true, "unresolved legacy short IDs are not guessed");
      assert.equal(legacyContext.submissions.length, 2);
      assert.ok(legacyContext.submissions.every(entry => entry.filesUnavailable && entry.files.length === 0));
      custody.recordedRevision = recordedRevision;
      assert.ok(context.submissions.every(({ accepted }) => accepted));
      assert.deepEqual(context.current, { version: 0, revision: null });
      assert.equal(await readProjectOutputSelection(events, "tenant", "project"), undefined);
      assert.deepEqual((await service().read("tenant", "project", a)).files, ["a.csv"]);
      assert.equal(custody.observations.at(-1).purpose, "files");
      const reads = custody.observations.length;
      await assert.rejects(service().read("tenant", "other", a), /NOT_FOUND/u);
      await assert.rejects(service().read("tenant", "project", { ...a, submissionId: b.submissionId }), /NOT_FOUND/u);
      await assert.rejects(service().read("tenant", "project", { ...a, outputRevision: b.outputRevision }), /NOT_FOUND/u);
      assert.equal(custody.observations.length, reads, "uncommitted/cross-project references never reach custody");
      await assert.rejects(promote(a, "consultant", { actor: { kind: "agent", id: "consultant" }, projectLeadId: "lead" }), /FORBIDDEN/u);
      await assert.rejects(promote(a, "service", { actor: { kind: "service", id: "sidecar" } }), /FORBIDDEN/u);
      await assert.rejects(promote(a, "unknown", { actor: { kind: "unknown", id: "human" } }), /FORBIDDEN/u);

      const duplicates = await Promise.all([promote(a), promote(a)]);
      assert.equal(custody.observations.findLast(entry => entry.operation === "revision").purpose, "snapshot",
        "a promoted workspace baseline must fit the capture budget");
      assert.deepEqual(duplicates[0], duplicates[1]);
      assert.equal(duplicates[0].version, 1);
      assert.equal((await events.loadAggregate({ tenantId: "tenant", aggregateType: "project_output_selection", aggregateId: "project" }))[0].actor.kind, "user", "retain the authenticated desktop human actor");
      assert.equal((await service().head("tenant", "project")).revision, a.outputRevision);
      await assert.rejects(promote({ ...a, reason: "Changed" }), /IDEMPOTENCY_CONFLICT/u);
      await assert.rejects(promote(b, "stale"), /PROMOTION_CONFLICT/u);
      const competing = [b, c].map((command) => ({ ...command, expectedOutputVersion: 1, expectedOutputRevision: a.outputRevision }));
      const race = await Promise.allSettled(competing.map((command) => promote(command)));
      assert.equal(race.filter(({ status }) => status === "fulfilled").length, 1);
      assert.equal(race.filter(({ status }) => status === "rejected").length, 1);
      const selected = await service().head("tenant", "project");
      assert.equal(selected.version, 2);
      assert.equal((await promote(a)).version, 1, "an old acknowledgement is replayed, never reselected");
      assert.deepEqual(await service().head("tenant", "project"), selected);

      const next = { ...a, expectedOutputVersion: 2, expectedOutputRevision: selected.revision };
      beforeAppend = () => { active = false; };
      await assert.rejects(promote(next, "revoked"), /PROJECT_INACTIVE/u);
      beforeAppend = undefined; active = true;
      assert.deepEqual(await service().head("tenant", "project"), selected);
      tasks.get(a.workItemId).reconciliationRequired = true;
      await assert.rejects(promote(next, "reconciliation"), /NOT_ACCEPTED/u);
      tasks.get(a.workItemId).reconciliationRequired = false;
      tasks.get(a.workItemId).lifecycle = "IN_PROGRESS";
      await assert.rejects(promote(next, "reopened"), /NOT_ACCEPTED/u);
      tasks.get(a.workItemId).lifecycle = "CLOSED";

      beforeAppend = async () => {
        beforeAppend = undefined;
        await events.append({ expectedVersion: 1, idempotencyKey: "task-race", idempotencyFingerprint: "task-race",
          event: { id: "event:task-race", schema: "orchestra.workItem.updated.v1", tenantId: "tenant", projectId: "project",
            aggregateType: "workItem", aggregateId: a.workItemId, occurredAt: NOW, actor: { kind: "human", id: "human" },
            correlationId: "task-race", classification: ["internal"], payload: {} } });
        tasks.get(a.workItemId).version = 2;
      };
      await assert.rejects(promote(next, "task-race"), /PROMOTION_CONFLICT/u);
      assert.deepEqual(await service().head("tenant", "project"), selected);

      const durable = { ...next, expectedTaskVersion: 2 };
      afterAppend = () => { afterAppend = undefined; throw new Error("ACK_LOST_AFTER_COMMIT"); };
      await assert.rejects(promote(durable, "crash"), /ACK_LOST/u);
      if (backend === "sqlite") { events.close(); events = new SqliteEventStore({ dbPath: join(directory, "events.db") }); }
      const recovered = await promote(durable, "crash");
      assert.equal(recovered.version, 3);
      assert.deepEqual(await service().head("tenant", "project"), recovered);
      assert.equal((await events.loadAggregate({ tenantId: "tenant", aggregateType: "project_output_selection", aggregateId: "project" })).length, 3);
      const head = { ...b, expectedOutputVersion: 3, expectedOutputRevision: recovered.revision };
      assert.equal((await promote(head, "lead", { actor: { kind: "agent", id: "lead" }, projectLeadId: "lead" })).version, 4);
      assert.equal((await promote({ ...c, expectedOutputVersion: 4, expectedOutputRevision: b.outputRevision }, "human-alias", { actor: { kind: "human", id: "human" } })).version, 5);
    } finally { events.close?.(); await rm(directory, { recursive: true, force: true }); }
  });
}
