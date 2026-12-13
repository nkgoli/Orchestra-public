/** Exercise Studio revision and approval against packaged exports. Only the Task records and custody manifest are simulated. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ArtifactReviewService, ProjectOutputService, readArtifactReviews, reviewedAssetInput } from "../../service/dist/application/index.js";
import { pinReviewedAssets, reviewedAssetDetails } from "../../service/dist/application/manager-reviewed-assets.js";
import { ProjectOutputFileReader } from "../../service/dist/infrastructure/runtime/index.js";
import { materializeReviewedAssets, reviewedAssetDirectory, reviewedVideoInputs } from "../../service/dist/infrastructure/runtime/reviewed-asset-materializer.js";
import { FakeEventStore, FakeProjectOutputCustody } from "../../testkit/src/index.mjs";

const projectId = "village", tenantId = "local";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const implement = (snapshot, reviewedAssets) => pinReviewedAssets(snapshot,
  { kind: "implementation", action: "work", artifactPolicy: "workspaceChanges" }, { reviewedAssets });

function reviewStore(output) {
  const events = new FakeEventStore(), custody = new FakeProjectOutputCustody();
  const task = { projectId, tenantId, id: "task:winter", kind: "task", titleRef: "title:Winter routes", submissions: [] };
  const common = { events, ids: { nextId: randomUUID }, clock: { now: () => new Date().toISOString() }, digest };
  const reader = new ProjectOutputFileReader(() => output);
  const service = new ArtifactReviewService({ ...common, tenantId, manifests: custody,
    outputs: new ProjectOutputService({ ...common, custody, readTask: async (_, __, id) => id === task.id ? task : undefined }),
    tasks: async () => [task], readFile: (project, _, source) => reader.readReviewFile(project, source.path, source) });
  const library = () => service.library(projectId);
  const file = source => service.file(projectId, source);
  async function decide(action) {
    await service.save(projectId, "fixture", { expectedVersion: (await library()).version, clientRef: randomUUID(), ...action });
    return library();
  }
  async function submit(receipts) {
    const files = receipts.flatMap(receipt => receipt.files);
    const outputRevision = digest(JSON.stringify(files)), submissionId = "submission:" + randomUUID();
    task.submissions.push({ id: submissionId, submittedAt: common.clock.now(),
      artifactRefs: ["artifact:project-output-revision:" + outputRevision] });
    custody.stage(projectId, { root: output, revision: outputRevision, files: files.map(file => file.path.slice("output/".length)) });
    const { candidates } = await library();
    assert.equal(candidates.length, receipts.length);
    const sources = [];
    for (const receipt of receipts) {
      const recipe = receipt.files.find(file => file.path.endsWith("/recipe.json"));
      assert.ok(recipe, receipt.tool);
      const path = recipe.path.slice("output/".length);
      const source = { workItemId: task.id, submissionId, outputRevision, path };
      assert.ok(candidates.some(item => item.path === path && item.submissionId === submissionId));
      const preview = await file(source);
      assert.equal(preview.mediaType, "application/json");
      assert.equal(preview.sha256, recipe.sha256);
      assert.deepEqual(Buffer.from(preview.content), await readFile(join(output, path)));
      for (const companion of receipt.files.filter(item => item !== recipe)) {
        await assert.rejects(file({ ...source, path: companion.path.slice("output/".length) }), /ARTIFACT_REVIEW_FILE_INVALID/u);
      }
      sources.push(source);
    }
    return sources;
  }
  async function load(project, pin) {
    const snapshot = await readArtifactReviews(events, tenantId, project, pin.reviewVersion);
    return reviewedAssetInput(snapshot, pin, file, () => assert.fail("Studio has no companion recipe"));
  }
  return { submit, decide, file, load };
}

/** Check the entire Task input directory, including the absence of render files and notes from other revisions. */
async function handoff(workspace, load, assets, output, sources) {
  await mkdir(workspace);
  await materializeReviewedAssets(load, { projectId, workspace, assets });
  assert.deepEqual(reviewedVideoInputs(workspace, assets), []);
  const inputs = [];
  for (const [index, pin] of assets.entries()) {
    assert.equal(pin.format, "studio");
    const directory = join(workspace, reviewedAssetDirectory(pin));
    assert.deepEqual((await readdir(directory)).sort(), ["feedback.json", "recipe.json"]);
    const recipe = await readFile(join(directory, "recipe.json"));
    assert.deepEqual(recipe, await readFile(join(output, sources[index].path)));
    const notes = JSON.parse(await readFile(join(directory, "feedback.json"), "utf8"));
    assert.equal(notes.submissionId, sources[index].submissionId);
    assert.equal(notes.assetId, pin.assetId);
    assert.equal(notes.revision, pin.revision);
    inputs.push({ ...JSON.parse(recipe), feedback: notes.feedback.map(note => note.text) });
  }
  return inputs;
}

/** Reissue each tool from its draft input, then verify both generations under their own explicit approval. */
export async function verifyStudioReview({ run, output, receipts, call }) {
  const { submit, decide, file, load } = reviewStore(output);
  const originals = await submit(receipts);
  const selections = [];
  const title = receipt => "Winter edition · " + receipt.title;
  let draft;
  for (const [index, receipt] of receipts.entries()) {
    const state = await decide({ action: "register", category: "studio", name: receipt.title, source: originals[index] });
    const asset = state.assets.find(item => item.name === receipt.title);
    assert.equal(asset.kind, "studio");
    assert.equal(asset.category, "studio");
    const selection = { assetId: asset.id, revision: 1 };
    assert.throws(() => implement(state, [selection]), /MANAGER_TOOL_ASSET_APPROVAL_REQUIRED/u);
    selections.push(selection);
    draft = await decide({ action: "feedback", ...selection, text: title(receipt) });
  }
  const edits = pinReviewedAssets(draft, { kind: "design", action: "work", artifactPolicy: "projectOutput" },
    { reviewedAssets: selections.map(selection => ({ ...selection, purpose: "revision" })) });
  const inputs = await handoff(join(run, "edit"), load, edits, output, originals);
  const updated = [];
  for (const [index, input] of inputs.entries()) {
    assert.equal(input.tool, receipts[index].tool);
    assert.deepEqual(input.feedback, [title(receipts[index])]);
    const receipt = await call(input.tool, { ...input.arguments, title: input.feedback[0] });
    assert.equal(receipt.state, "completed");
    assert.equal(receipt.title, title(receipts[index]));
    updated.push(receipt);
  }
  const first = await decide({ action: "approve", selections });
  const approved = implement(first, selections);
  const sources = await submit(updated);
  const revisions = selections.map(({ assetId }) => ({ assetId, revision: 2 }));
  for (const [index, revision] of revisions.entries()) {
    const pending = await decide({ action: "revise", assetId: revision.assetId, source: sources[index] });
    const details = reviewedAssetDetails(pending, revision);
    assert.equal(details.editableRecipe, true);
    assert.equal(details.approvedRevision, 1);
    assert.throws(() => implement(pending, [revision]), /MANAGER_TOOL_ASSET_APPROVAL_REQUIRED/u);
  }
  await assert.rejects(decide({ action: "approve", selections: revisions, expectedVersion: first.version }),
    /ARTIFACT_REVIEW_VERSION_CONFLICT/u);
  const latest = await decide({ action: "approve", selections: revisions });
  assert.throws(() => implement(latest, selections), /MANAGER_TOOL_ASSET_APPROVAL_REQUIRED/u);
  const pins = implement(latest, revisions);
  const revised = await handoff(join(run, "implementation"), load, pins, output, sources);
  for (const [index, input] of revised.entries()) {
    assert.equal(input.arguments.title, title(receipts[index]));
    assert.deepEqual(input.feedback, []);
  }
  // A Task queued before the new approvals still receives the bytes and comments it was assigned.
  assert.deepEqual(await handoff(join(run, "retry"), load, approved, output, originals), inputs);

  // Fake custody keeps the submitted manifest stable while the fixture substitutes a different valid recipe.
  const lesson = receipts.findIndex(item => item.tool === "lesson_create");
  const cad = receipts.findIndex(item => item.tool === "cad_create");
  const path = join(output, sources[lesson].path), saved = await readFile(path);
  try {
    await writeFile(path, await readFile(join(output, originals[lesson].path)));
    await assert.rejects(decide({ action: "approve", selections: revisions }), /ARTIFACT_REVIEW_FILE_CHANGED/u);
    await assert.rejects(load(projectId, pins[lesson]), /REVIEWED_ASSET_CHANGED/u);
    await writeFile(path, await readFile(join(output, sources[cad].path)));
    await assert.rejects(file(sources[lesson]), /ARTIFACT_REVIEW_FILE_NOT_FOUND/u);
    await writeFile(path, '{"tool":"studio_get","arguments":{}}');
    await assert.rejects(file(sources[lesson]), /OUTPUT_FILE_FORMAT_UNSUPPORTED/u);
  } finally {
    await writeFile(path, saved);
  }
}
