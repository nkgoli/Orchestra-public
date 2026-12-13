/** Windows integration check for packaged creation, review, targeted changes and cross-Task reuse. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ArtifactReviewService, ProjectOutputService, reviewedAssetInput } from "../../service/dist/application/index.js";
import { pinReviewedAssets, reviewedAssetDetails } from "../../service/dist/application/manager-reviewed-assets.js";
import { ProjectOutputFileReader } from "../../service/dist/infrastructure/runtime/index.js";
import { materializeReviewedAssets, reviewedAssetDirectory, reviewedVideoInputs } from "../../service/dist/infrastructure/runtime/reviewed-asset-materializer.js";
import { FakeEventStore, FakeProjectOutputCustody } from "../../testkit/src/index.mjs";
import { withCreativeFixture } from "./creative-fixture.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const projectId = "village", tenantId = "local";

function reviewStore(output, submissions) {
  const events = new FakeEventStore(), custody = new FakeProjectOutputCustody();
  const task = { projectId, tenantId, id: "task:winter", kind: "task", titleRef: "title:Window light", submissions: [] };
  function stage(files) {
    const revision = digest(JSON.stringify(files));
    task.submissions.push({ id: "submission:" + randomUUID(), submittedAt: new Date().toISOString(),
      artifactRefs: ["artifact:project-output-revision:" + revision] });
    custody.stage(projectId, { root: output, revision, files: files.map(file => file.path.slice("output/".length)) });
  }
  submissions.forEach(stage);
  const common = { events, ids: { nextId: randomUUID }, clock: { now: () => new Date().toISOString() }, digest };
  const reader = new ProjectOutputFileReader(() => output);
  const service = new ArtifactReviewService({ ...common, tenantId, manifests: custody,
    outputs: new ProjectOutputService({ ...common, custody, readTask: async (_, __, id) => id === task.id ? task : undefined }),
    tasks: async () => [task], readFile: (project, _, source) => reader.readReviewFile(project, source.path, source) });
  const library = () => service.library(projectId);
  const decide = async action => {
    await service.save(projectId, "fixture", { ...action, expectedVersion: (await library()).version, clientRef: randomUUID() });
    return library();
  };
  const load = snapshot => (project, pin) => reviewedAssetInput(snapshot, pin, ref => service.file(project, ref),
    (ref, path) => reader.read(project, path, undefined, ref));
  return { library, decide, load, addSubmission(files) { stage(files); return library(); } };
}

test("Windows: winter artwork and chime keep their approved bytes through an isolated Task handoff", async () => {
  await withCreativeFixture(async ({ mcp, run, output, stages }) => {
    const catalog = await mcp("connections");
    assert.equal(catalog.builtinComponents.length, 2);
    async function open(prefix, recipe, mime) {
      const { component, connectionId } = catalog.builtinComponents.find(item => item.component === prefix + "-creation");
      const list = await mcp("tools", { component, connectionId });
      assert.ok(list.guidance.includes(prefix + "_export"));
      const call = (op, args) => mcp("call", { component, connectionId, revision: list.revision, name: prefix + "_" + op, arguments: args });
      let ref;
      const keep = draft => { ref = { [prefix + "Id"]: draft[prefix + "Id"], revision: draft.revision }; };
      keep(await call("create", recipe));
      async function job(op) {
        const { jobId } = await call(op, ref);
        for (let i = 0; i < 6; i++) {
          const result = await call("status", { jobId, waitSeconds: 10 });
          if (result.state === "running") continue;
          assert.equal(result.state, "completed", result.code);
          return result;
        }
        assert.fail("Local render did not finish");
      }
      const render = async () => {
        const preview = await job("preview");
        assert.equal(preview.preview.mimeType, mime);
        assert.equal(preview.files?.length ?? 0, 0);
        const saved = await job("export");
        for (const file of saved.files) {
          const bytes = await readFile(join(run, "task", file.path));
          assert.equal(digest(bytes), file.sha256);
        }
        return saved;
      };
      return { render, change: async changes => keep(await call("update", { ...ref, changes })) };
    }

    const tracks = [{ instrument: "bell", gain: 0.5, notes: [{ midi: 76, start: 0.1, duration: 0.8 }] }];
    const [art, audio] = await Promise.all([
      open("art", { title: "Lantern", width: 120, height: 120, layers: [
        { shape: "rect", x: 28, y: 27, width: 64, height: 80, fill: "#203148", radius: 6 },
        { shape: "polygon", points: [[10, 34], [60, 4], [110, 34]], fill: "#c55538" },
        { shape: "rect", x: 36, y: 42, width: 48, height: 55, fill: "#fff08d", fillEnd: "#fc952f" },
      ] }, "image/jpeg"),
      open("audio", { title: "Chime", duration: 1, tracks }, "audio/wav"),
    ]);
    const [lantern, bell] = await Promise.all([art.render(), audio.render()]);
    const files = [...lantern.files, ...bell.files];
    const { library, decide, load, addSubmission } = reviewStore(output, [files]);
    const sourceFor = (state, filename) => {
      const { path, submissionId, workItemId, outputRevision } = state.candidates.find(item => item.path.endsWith("/" + filename));
      return { path, submissionId, workItemId, outputRevision };
    };
    const style = { visual: "Amber windows", audio: "Soft bells" };
    const state = await decide({ action: "style", style });
    const register = (name, filename, category) => ({ action: "register", name, category, source: sourceFor(state, filename) });
    await decide(register("Lantern", "art.png", "illustration"));
    const registered = await decide(register("Bell", "audio.wav", "sound"));
    const identify = name => ({ assetId: registered.assets.find(asset => asset.name === name).id, revision: 1 });
    const selections = [identify("Lantern"), identify("Bell")];
    await decide({ action: "feedback", ...selections[1], text: "Half the volume", anchor: { kind: "time", seconds: 0.1 } });
    const snapshot = await decide({ action: "approve", selections: [selections[0]] });
    const task = { kind: "design", action: "work", artifactPolicy: "projectOutput" };
    assert.throws(() => pinReviewedAssets(snapshot, task, { reviewedAssets: selections }));
    const [edit] = pinReviewedAssets(snapshot, task, { reviewedAssets: [{ ...selections[1], purpose: "revision" }] });
    const draft = await load(snapshot)(projectId, edit);
    assert.equal(JSON.parse(draft.feedback).feedback[0].anchor.seconds, 0.1);
    const score = JSON.parse(draft.recipe);
    score.tracks[0].gain /= 2;
    await audio.change({ tracks: score.tracks });
    const softer = await audio.render();
    assert.ok(Math.abs(softer.peak / bell.peak - 0.5) < 0.01);

    // Surface a second sealed delivery using the same in-memory task and review history.
    const source = await addSubmission(softer.files);
    const updated = await decide({ action: "revise", assetId: selections[1].assetId, source: sourceFor(source, "audio.wav") });
    assert.equal(updated.assets.find(a => a.kind === "image").revisions.length, 1);
    const revised = { ...selections[1], revision: 2 };
    await decide({ action: "approve", selections: [revised] });
    const approved = await library();
    assert.deepEqual(reviewedAssetDetails(approved, {}).style, style);
    const assets = pinReviewedAssets(approved, { ...task, kind: "implementation", artifactPolicy: "workspaceChanges" },
      { reviewedAssets: [selections[0], revised] });
    const workspace = join(run, "game");
    await mkdir(workspace);
    await materializeReviewedAssets(load(approved), { projectId, workspace, assets });
    for (const [i, filename] of ["art.png", "audio.wav"].entries()) {
      const bytes = await readFile(join(workspace, reviewedAssetDirectory(assets[i]), filename));
      assert.equal(digest(bytes), [lantern, softer][i].files.find(file => file.path.endsWith(filename)).sha256);
    }
    // A separate video Task receives only the pinned implementation inputs. The model cannot supply paths.
    await withCreativeFixture(async ({ mcp: video, stages: videoStages }) => {
      const [{ component, connectionId }] = (await video("connections")).builtinComponents;
      const { revision } = await video("tools", { component, connectionId });
      const request = (name, args) => video("call", { component, connectionId, revision, name, arguments: args });
      const scene = { kind: "title", title: "Frostlight", duration: 3, backdrop: true,
        layers: [{ ...selections[0], animation: "float" }], audio: [{ ...revised, role: "effect" }] };
      const created = await request("video_create", { title: "Winter light", scenes: [scene] });
      assert.equal(created.canExport, true);
      const board = await request("video_storyboard", { videoId: created.videoId });
      assert.equal(board.scenes[0].layers[0].assetId, selections[0].assetId);
      assert.equal(board.scenes[0].audio[0].revision, 2);
      assert.ok(videoStages.includes("liveMcp.video_create"));
      assert.ok(videoStages.includes("liveMcp.video_storyboard"));
      assert.ok(!JSON.stringify(board).includes("inputs/reviewed"));
      await assert.rejects(request("video_create", { title: "Earlier draft", scenes: [
        { ...scene, audio: [{ ...selections[1], role: "music" }] },
      ] }), /VIDEO_ASSET_UNAVAILABLE/);
    }, ["bundled:video-creation"], reviewedVideoInputs(workspace, assets));
    assert.equal(stages.filter(stage => stage === "liveMcp.art_export").length, 1);
    assert.equal(stages.filter(stage => stage === "liveMcp.audio_export").length, 2);
  });
});
