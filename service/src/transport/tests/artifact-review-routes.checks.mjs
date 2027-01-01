/** Review routing, sealed-file authorization, exact approval and persistence using the real service and disposable GLBs. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactReviewService, ProjectOutputService, readArtifactReviews, reviewedAssetInput } from "../../../dist/application/index.js";
import { pinReviewedAssets, reviewedAssetDetails, reviewedFormat } from "../../../dist/application/manager-reviewed-assets.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { ProjectOutputFileReader } from "../../../dist/infrastructure/runtime/index.js";
import { buildHttpServer, registerArtifactReviewRoutes } from "../../../dist/transport/index.js";
import { FakeEventStore, FakeProjectOutputCustody, FakeArtifactReviewFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

function triangle(uri, name = "Scout") {
  const json = JSON.stringify({ asset: { version: "2.0" }, buffers: [{ byteLength: 36, uri }],
    bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ componentType: 5126, count: 3, type: "VEC3",
      bufferView: 0, min: [0, 0, 0], max: [1, 1, 0] }], nodes: [{ name, mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], scene: 0, scenes: [{ nodes: [0] }] });
  const length = Math.ceil(json.length / 4) * 4;
  const bytes = Buffer.alloc(length + 64);
  bytes.write("glTF"); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(length, 12); bytes.write("JSON", 16); bytes.write(json.padEnd(length), 20);
  bytes.writeUInt32LE(36, 20 + length); bytes.write("BIN", 24 + length);
  bytes.writeFloatLE(1, 28 + length + 12); bytes.writeFloatLE(1, 28 + length + 28);
  return bytes;
}
const digest = data => createHash("sha256").update(data).digest("hex");
const projectId = "game", tenantId = "local", fixture = new FakeArtifactReviewFactory();

/** Check project authorization, one history across restarts, atomic approvals, and isolation from untrusted files. */
export async function verifyContract() {
  for (const backend of ["fake", "sqlite"]) await assertContractCase("UI-160/FR-TOOL-004: artifact reviews " + backend, async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-artifact-reviews-"));
    const open = () => backend === "fake" ? new FakeEventStore() : new SqliteEventStore({ dbPath: join(root, "reviews.db") });
    const custody = new FakeProjectOutputCustody();
    let events = open(), ordinal = 0, reads = 0, changes = 0;
    const common = { clock: { now: () => "2026-12-12T00:00:00.000Z" },
      ids: { nextId: () => "00000000-0000-4000-8000-" + String(++ordinal).padStart(12, "0") }, digest };
    const source = fixture.source({ path: "model.glb" });
    const second = fixture.source({ path: "new.glb", outputRevision: "b".repeat(64), submissionId: "submission:update" });
    const task = { projectId, tenantId, id: source.workItemId, kind: "task", titleRef: "title:Scout robot", submissions:
      [source, second].map(({ submissionId: id, outputRevision: rev }, index) => ({ id,
        artifactRefs: ["artifact:project-output-revision:" + (index ? rev : rev.slice(0, 32))], submittedAt: "date" + index })) };
    custody.stage(projectId, { revision: source.outputRevision, files: ["model.glb", "render.png", "scene.json", "godot/model.glb"], root });
    custody.stage(projectId, { revision: second.outputRevision, files: ["new.glb", "new.json", "new.jpg"], root });
    const tasks = [task];
    const service = () => new ArtifactReviewService({ ...common, events, tenantId, manifests: custody,
      outputs: new ProjectOutputService({ ...common, events, custody, readTask: async (_tenant, _project, id) => tasks.find(item => item.id === id) }),
      tasks: async () => tasks, async readFile(project, dir, actual) {
        reads++;
        return new ProjectOutputFileReader(() => dir).readReviewFile(project, actual.path, actual);
      } });
    const server = await buildHttpServer({
      authenticator: { async authenticate({ localSessionHeader: method }) {
        return method ? { status: "authenticated", subject: { method, tenantId, subjectId: "human" } } : { status: "denied" };
      } }, requestIds: { nextId: () => "request:review" }, correlationIds: { nextId: () => "correlation:review" },
      registerRoutes(instance) {
        registerArtifactReviewRoutes(instance, { get reviews() { return service(); }, changed() { changes++; },
          gameBuilds: {
            list: async id => { assert.equal(id, projectId); return [{ outputRevision: second.outputRevision }]; },
            inspect: async (id, revision) => {
              assert.equal(id, projectId);
              assert.equal(revision, second.outputRevision);
              return [{ name: "Minnows", count: 15, png: Buffer.from([1, 2, 3]) }];
            },
          },
          authorize: async (_, id) => id === projectId });
      },
    });
    const call = (payload, suffix = "", method = "localSession", id = projectId) => server.inject({
      method: payload ? "POST" : "GET", url: "/projects/" + id + "/artifact-reviews" + suffix,
      headers: method ? { "x-orchestra-session": method } : {}, ...(payload && { payload }),
    });
    const file = (overrides = {}, method) => call(null, "/file?" + new URLSearchParams({ ...source, ...overrides }), method);
    const register = fixture.register({ source });
    try {
      const original = triangle();
      await writeFile(join(root, source.path), original);
      await writeFile(join(root, second.path), triangle(undefined, "Second"));
      await writeFile(join(root, "render.png"), Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex"));
      assert.equal((await call(null, "", "")).statusCode, 401);
      for (const method of ["agentAttempt", "agentRead", "oidc"]) {
        assert.notEqual((await call(register, "", method)).statusCode, 200);
        assert.notEqual((await file({}, method)).statusCode, 200);
      }
      assert.equal((await call(register, "", "localSession", "other")).statusCode, 404);
      assert.equal((await call({ ...register, actor: "human" })).statusCode, 400);
      assert.equal((await file({ path: "../model.glb" })).statusCode, 400);
      assert.equal((await file({ path: "notes.png" })).statusCode, 404);
      assert.equal((await file({ path: "missing.glb" })).statusCode, 404);
      assert.equal((await file({ submissionId: second.submissionId })).statusCode, 404);
      const inspect = { outputRevision: second.outputRevision };
      assert.equal((await call(null, "/games", "")).statusCode, 401);
      assert.equal((await call(inspect, "/games", "agentAttempt")).statusCode, 404);
      assert.equal((await call(inspect, "/games", "localSession", "other")).statusCode, 404);
      assert.equal((await call({ ...inspect, url: "http://localhost" }, "/games")).statusCode, 400);
      assert.equal((await call({ outputRevision: "latest" }, "/games")).statusCode, 400);
      assert.deepEqual((await call(null, "/games")).json(), { builds: [inspect] });
      assert.deepEqual((await call(inspect, "/games")).json(), { models: [{ name: "Minnows", count: 15, png: "AQID" }] });
      assert.equal(changes, 0, "viewing a game cannot approve or register files");
      const listing = (await call()).json();
      assert.equal(listing.version, 0);
      assert.deepEqual(listing.candidates.map(item => [item.path, item.recipe, item.thumbnail]),
        [["new.glb", "new.json", "new.jpg"], ["model.glb", "scene.json", "render.png"]]);
      assert.equal(reads, 0, "discovery and malformed requests never read the model");
      custody.failNext("revision", "PROJECT_OUTPUT_REVIEW_REVISION_UNAVAILABLE");
      assert.equal((await file()).statusCode, 404);
      custody.failNext("revision", "PROJECT_OUTPUT_REVISION_CHANGED");
      assert.equal((await file()).statusCode, 409);
      const media = await file();
      assert.deepEqual(media.rawPayload, original);
      assert.match(media.headers["content-type"], /model\/gltf-binary/u);
      assert.equal(media.headers["x-content-type-options"], "nosniff");
      assert.equal((await file({ path: "render.png" })).headers["content-type"], "image/png");
      const reader = new ProjectOutputFileReader(() => root);
      await assert.rejects(reader.readMedia(projectId, source.path, undefined, source), /FORMAT_UNSUPPORTED/);
      await assert.rejects(reader.readReviewFile(projectId, source.path), /FORMAT_UNSUPPORTED/);
      await writeFile(join(root, source.path), triangle("https://unavailable.invalid/model"));
      await assert.rejects(reader.readReviewFile(projectId, source.path, source), /FORMAT_UNSUPPORTED/);
      await writeFile(join(root, source.path), original);
      const one = (await call(register)).json();
      assert.equal(one.version, 1);
      assert.equal(one.candidates.length, 1);
      tasks.push({ ...task, id: "task:shared", submissions: [{ id: "submission:shared", submittedAt: "later",
        artifactRefs: ["artifact:project-output-revision:" + source.outputRevision] }] });
      assert.deepEqual((await call()).json().candidates, one.candidates, "a shared receipt cannot resurrect the saved model");
      tasks.pop();
      assert.equal(one.assets[0].revisions[0].sha256, digest(original));
      const assetId = one.assets[0].id;
      assert.equal(changes, 1);
      const readCount = reads;
      assert.deepEqual((await call(register)).json(), one);
      assert.equal(reads, readCount, "lost acknowledgement does not repeat a sealed read");
      assert.equal((await call({ ...register, name: "Other" })).statusCode, 409);
      assert.equal((await call({ ...register, clientRef: "stale" })).statusCode, 409);
      const pair = { assetId, revision: 1 };
      const note = { ...pair, action: "feedback", point: fixture.point(), text: "Widen visor", expectedVersion: 1, clientRef: "note" };
      assert.equal((await call({ ...note, point: fixture.point({ camera: ["bad", 1, 2] }) })).statusCode, 400);
      assert.equal((await call({ ...note, point: fixture.point({ location: "extra" }) })).statusCode, 400);
      assert.equal((await call({ ...note, point: fixture.point({ light: "unknown" }) })).statusCode, 400);
      assert.deepEqual((await call(note)).json().assets[0].feedback[0].point, fixture.point());
      const approval = { action: "approve", selections: [pair], expectedVersion: 2, clientRef: "approve" };
      assert.equal((await call({ ...approval, selections: [pair, pair] })).statusCode, 400);
      assert.equal((await call({ ...approval, selections: [pair, { ...pair, assetId: "missing" }] })).statusCode, 404);
      await writeFile(join(root, source.path), triangle(undefined, "Tampered"));
      assert.equal((await call(approval)).statusCode, 409);
      await writeFile(join(root, source.path), original);
      assert.equal((await call(approval)).json().assets[0].approvedRevision, 1);
      assert.equal((await call({ action: "revise", assetId, expectedVersion: 3, clientRef: "new", source: second })).statusCode, 200);
      if (backend === "sqlite") { await events.close(); events = open(); }
      const durable = await readArtifactReviews(events, tenantId, projectId);
      assert.equal(durable.version, 4);
      assert.equal((await readArtifactReviews(events, tenantId, projectId, 3)).assets[0].revisions.length, 1);
      assert.equal((await readArtifactReviews(events, tenantId, projectId, 2)).assets[0].approvedRevision, undefined);
      for (const invalid of [5, -1, 1.1]) await assert.rejects(readArtifactReviews(events, tenantId, projectId, invalid), /VERSION_CONFLICT/);
      assert.equal(durable.assets[0].approvedRevision, 1);
      assert.deepEqual(durable.assets[0].feedback[0].point, fixture.point());
      assert.equal(durable.assets[0].revisions[1].recipe, "new.json");
      assert.equal((await readArtifactReviews(events, tenantId, "other")).assets.length, 0);
      const restored = (await call({ ...pair, action: "restore", expectedVersion: 4, clientRef: "restore" })).json();
      assert.equal(restored.assets[0].approvedRevision, 1);
      assert.deepEqual(restored.assets[0].revisions.map(item => item.path), ["model.glb", "new.glb", "model.glb"]);
      const alt = (await call({ ...register, name: "Friend", clientRef: "another", expectedVersion: 5 })).json();
      const batch = await call({ ...approval, expectedVersion: 6, clientRef: "batch", selections: [
        { assetId, revision: 2 }, { assetId: alt.assets[1].id, revision: 1 },
      ] });
      assert.deepEqual(batch.json().assets.map(asset => asset.approvedRevision), [2, 1]);

      // Requests from two windows holding the same observed head must not both commit.
      const race = await Promise.all(["first", "second"].map(clientRef => call({ ...note, clientRef, expectedVersion: 7 })));
      assert.deepEqual(race.map(reply => reply.statusCode).sort(), [200, 409]);
      assert.equal((await readArtifactReviews(events, tenantId, projectId)).version, 8);

      // Discovery and approval use the same sealed revision for stills, audio and movies.
      const mediaSource = fixture.media("art.png");
      const box = (type, ...body) => {
        const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...body]);
        bytes.writeUInt32BE(bytes.length, 0);
        return bytes;
      };
      const header = Buffer.alloc(84);
      header.writeUInt32BE(65536, 76);
      header.writeUInt32BE(65536, 80);
      const mp4 = Buffer.concat([box("ftyp", Buffer.from("isom0000")),
        box("moov", box("trak", box("tkhd", header), box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from("vide"))))),
        box("mdat", Buffer.from([1]))]);
      const wav = Buffer.from("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000", "hex");
      const ogg = Buffer.alloc(47);
      ogg.write("OggS"); ogg[5] = 2; ogg[26] = 1; ogg[27] = 19; ogg.write("OpusHead", 28);
      const files = { "art.png": Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex"),
        "audio.wav": wav, "audio.ogg": ogg, "video.mp4": mp4, "art.json": "{}", "audio.json": "{}", "storyboard.json": "{}" };
      for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
      custody.stage(projectId, { revision: mediaSource.outputRevision, files: Object.keys(files), root });
      task.submissions.push({ id: mediaSource.submissionId, submittedAt: "media",
        artifactRefs: ["artifact:project-output-revision:" + mediaSource.outputRevision] });
      const items = (await call()).json().candidates;
      assert.deepEqual(items.slice(0, 4).map(item => [item.path, item.recipe]), [["art.png", "art.json"],
        ["audio.wav", "audio.json"], ["audio.ogg", "audio.json"], ["video.mp4", "storyboard.json"]]);
      assert.deepEqual(items.slice(0, 4).map(item => item.title),
        ["Image 1 · Scout robot", "Audio 1 · Scout robot", "Audio 2 · Scout robot", "Video 1 · Scout robot"]);
      for (const path of ["audio.wav", "audio.ogg"]) {
        await assert.rejects(reader.readMedia(projectId, path, undefined, mediaSource), /FORMAT_UNSUPPORTED/);
        await writeFile(join(root, path), Buffer.from("invalid"));
        await assert.rejects(reader.readReviewFile(projectId, path, mediaSource), /FORMAT_UNSUPPORTED/);
        await writeFile(join(root, path), files[path]);
      }
      assert.equal((await file(fixture.media("audio.ogg"))).headers["content-type"], "audio/ogg");
      assert.equal((await file(fixture.media("audio.wav"))).headers["content-type"], "audio/wav");
      assert.equal((await file(fixture.media("video.mp4"))).headers["content-type"], "video/mp4");
      assert.equal((await file(fixture.media("art.json"))).statusCode, 400);
      let version = 8;
      const decision = async (command, expected = 200) => {
        const response = await call({ ...command, expectedVersion: version, clientRef: "media-" + version });
        assert.equal(response.statusCode, expected, response.payload);
        if (expected === 200) version++;
        return response.json();
      };
      const style = { visual: "Deep blue, warm light", audio: "Gentle chimes" };
      await decision({ action: "style", style: { ...style, visual: "x".repeat(501) } }, 400);
      assert.deepEqual((await decision({ action: "style", style })).style, style);
      for (const [name, category, kind] of [["art.png", "sprite", "image"], ["audio.wav", "sound", "audio"], ["video.mp4", "video", "video"]]) {
        const saved = (await decision({ action: "register", name, category, source: fixture.media(name) })).assets.at(-1);
        assert.equal(saved.kind, kind);
        const selection = { assetId: saved.id, revision: 1 };
        const feedback = { action: "feedback", ...selection, text: "Softer" };
        await decision({ ...feedback, anchor: { kind: "image", x: 1.5, y: 0 } }, 400);
        await decision({ ...feedback, anchor: { kind: "time", seconds: -1 } }, 400);
        await decision({ ...feedback, point: fixture.point() }, 400);
        await decision({ ...feedback, anchor: kind === "image" ? { kind: "time", seconds: 0 } : { kind: "image", x: 0, y: 1 } }, 400);
        const anchor = kind === "image" ? { kind: "image", x: .25, y: .7 } : { kind: "time", seconds: .137 };
        assert.deepEqual((await decision({ ...feedback, anchor })).assets.at(-1).feedback[0].anchor, anchor);
        await decision({ action: "revise", assetId: saved.id, source }, 400);
        await decision({ action: "reject", ...selection });
        await decision({ action: "approve", selections: [selection] }, 400);
        await decision({ action: "restore", ...selection });
        await decision({ action: "approve", selections: [{ ...selection, revision: 2 }] });
        await decision({ action: "reject", ...selection, revision: 2 }, 400);
      }
      if (backend === "sqlite") { await events.close(); events = open(); }
      const recovered = await readArtifactReviews(events, tenantId, projectId);
      assert.equal(recovered.version, version);
      assert.deepEqual(recovered.style, style);
      assert.equal((await call()).json().candidates.find(item => item.path === "audio.ogg").title, "Audio 2 · Scout robot",
        "saving the first sound keeps the second sound's label stable");
      assert.equal((await readArtifactReviews(events, tenantId, projectId, 8)).style, undefined);
      assert.deepEqual(recovered.assets.at(-1).rejectedRevisions, [1]);
      assert.equal(recovered.assets.at(-1).approvedRevision, 2);

      await checkStudioReviews({ tasks, root, custody, file, call, decision, service: service(), readCount: () => reads });

      // The discovery picker is bounded and cached. Exact lookups still work after a result has aged out of the picker.
      const active = service();
      for (let i = 0; i < 129; i++) {
        const revision = digest("asset-" + i);
        custody.stage(projectId, { revision, files: ["model.glb"], root });
        task.submissions.push({ id: "submission:new-" + i, submittedAt: "recent-" + String(i).padStart(3, "0"),
          artifactRefs: ["artifact:project-output-revision:" + revision] });
      }
      const start = custody.observations.length;
      const request = { requestId: "r", title: "Robot", stageId: "picnic", planTaskId: "animation" };
      const picker = await active.library(projectId, [
        ...tasks.map(state => ({ state, ...(state.id === task.id && { request }) })),
        { state: { ...task, id: "task:unrelated", submissions: [] }, request },
        { state: { ...task, projectId: "unrelated" }, request },
      ]);
      assert.deepEqual(picker.phaseLinks, [{ workItemId: task.id, stageId: "picnic", planTaskId: "animation" }]);
      assert.equal(picker.candidates.length, 128);
      assert.equal(picker.candidates[0].submissionId, "submission:new-128");
      assert.equal(picker.truncated, true);
      assert.equal(picker.assets[0].approvedRevision, 2);
      await active.library(projectId);
      assert.equal(custody.observations.length - start, 128);
      assert.equal((await active.file(projectId, source)).sha256, digest(original));
      const readBatch = {}, beforeBatch = custody.observations.length;
      await active.file(projectId, source, readBatch);
      await active.file(projectId, source, readBatch);
      assert.equal(custody.observations.length - beforeBatch, 1, "one bundle check per preparation");
      await active.file(projectId, source, {});
      assert.equal(custody.observations.length - beforeBatch, 2, "the next preparation rechecks custody");
      await checkVerifiedDeliveries({ ...common, events });
    } finally {
      await server.close();
      if (backend === "sqlite") await events.close();
      await rm(root, { force: true, recursive: true });
    }
  });
}

/** Exercise verification and automatic event attribution independently from the manual picker. */
async function checkVerifiedDeliveries({ events, clock, ids }) {
  const projectId = "asset-sync", tasks = [], contents = new Map(), reads = [];
  const custody = new FakeProjectOutputCustody();
  const outputs = new ProjectOutputService({ events, clock, ids, digest, custody,
    readTask: async (_tenant, _project, id) => tasks.find(task => task.id === id) });
  const service = (overrides = {}) => new ArtifactReviewService({ events, tenantId, clock, ids, digest, outputs, manifests: custody,
    tasks: async () => tasks, manualReviewIds: async () => new Set(["task:manual"]), readFile: async (_, root, source) => {
      reads.push(source.path);
      return { content: contents.get(root)[source.path], mediaType: "image/png" };
    }, ...overrides });
  const commitTask = (id, expectedVersion) => events.append({ expectedVersion, idempotencyKey: id + expectedVersion,
    idempotencyFingerprint: digest(id + expectedVersion), event: { id: "event-" + ids.nextId(),
      schema: "orchestra.workItem.created.v1", tenantId, projectId, aggregateType: "workItem", aggregateId: id,
      occurredAt: clock.now(), actor: { kind: "agent", id: "owner" }, correlationId: id, classification: ["internal"], payload: {} } });
  async function seed(name, media, options = {}) {
    const id = "task:" + name, revision = digest(name);
    const files = Object.keys(media).filter(path => path !== "unreported.png").map(path => ({
      path: "output/" + path, digest: "sha256:" + digest(path === "mismatch.png" ? "different" : media[path]),
    }));
    contents.set(revision, media);
    custody.stage(projectId, { revision, files: Object.keys(media), root: revision });
    const task = { id, projectId, tenantId, version: 1, titleRef: "title:Scout", kind: "design", lifecycle: "CLOSED",
      executionContract: { action: "work", artifactPolicy: "projectOutput" }, resolutions: [{ code: "COMPLETED", policyDecisionId: "orchestra-owner-submission-v1" }],
      submissions: [{ id: "submission:" + name, submittedAt: clock.now(), submittedBy: { kind: "agent", id: "owner" },
        artifactRefs: ["artifact:project-output-revision:" + revision.slice(0, 32)],
        workReport: { source: "taskOwner", taskId: id, files, checks: [{ kind: "browser", files: ["output/page.png"] }] } }],
      ...options };
    tasks.push(task);
    await commitTask(id, 0);
    return task;
  }
  const library = () => readArtifactReviews(events, tenantId, projectId);
  const sync = () => service().syncOutputs(projectId);
  const save = async (clientRef, action) => service().save(projectId, "human", { ...action, clientRef: "sync-" + clientRef, expectedVersion: (await library()).version });
  const png = Buffer.from("png-content"), model = triangle();
  await seed("first", { "textures/koi.png": png, "model.glb": model, "model.png": png, "render.png": png, "scene.json": "{}",
    "draft.png": png, "preview.mp4": png, "screenshot.png": png, "page.png": png, "tests/evidence.jpg": png,
    "unreported.png": png, "mismatch.png": png, "studio/one/art.png": png, "godot/model.glb": model });
  await seed("unfinished", { "unfinished.wav": png }, { lifecycle: "VERIFYING" });
  await seed("foreign", { "foreign.png": png }, { projectId: "other" });
  await seed("source", { "source.png": png }, { executionContract: { action: "work", artifactPolicy: "workspaceChanges" } });
  await commitTask((await seed("reopened", { "stale.png": Buffer.from("stale") })).id, 1);
  await service().library(projectId);
  assert.equal(reads.length, 0, "library discovery is read-only");
  await Promise.all([sync(), sync()]);
  const initial = await library();
  assert.equal(initial.version, 2, "concurrent scans append each delivery once, excluding an already reopened Task");
  assert.deepEqual(initial.assets.map(asset => asset.revisions[0].path), ["textures/koi.png", "model.glb"]);
  assert.ok(initial.assets.every(asset => asset.approvedRevision === undefined && asset.revisions[0].verifiedOutput === true));
  assert.deepEqual([...new Set(reads)].sort(), ["mismatch.png", "model.glb", "stale.png", "textures/koi.png"]);
  const stream = await events.loadAggregate({ tenantId, aggregateType: "project_artifact_review", aggregateId: projectId });
  assert.deepEqual(stream.map(event => event.actor.kind), ["service", "service"]);
  const [texture, mesh] = initial.assets;
  const pair = { assetId: texture.id, revision: 1 };
  await save("feedback", { action: "feedback", ...pair, text: "Use softer light" });
  await save("approve", { action: "approve", selections: [pair] });
  await save("reject", { action: "reject", assetId: mesh.id, revision: 1 });
  await seed("duplicate", { "copy.png": png, "renamed.glb": model });
  await seed("next", { "textures/koi.png": Buffer.from("updated") });
  await sync();
  await sync();
  const revised = await library();
  assert.equal(revised.version, 6, "deduplicates bytes even across other receipts and rejected versions");
  assert.equal(revised.assets.length, 2);
  assert.ok(!(await service().library(projectId)).candidates.some(item => item.workItemId === "task:duplicate"),
    "a repeated receipt cannot offer rejected bytes as a fresh asset");
  assert.equal(revised.assets[0].approvedRevision, 1);
  assert.equal(revised.assets[0].feedback.length, 1);
  assert.equal(revised.assets[0].revisions[1].verifiedOutput, true);
  assert.deepEqual(revised.assets[1].rejectedRevisions, [1]);
  await save("restore", { action: "restore", ...pair });
  assert.equal((await library()).assets[0].revisions[2].verifiedOutput, undefined, "a human restore is a draft");
  assert.deepEqual(await readArtifactReviews(events, tenantId, projectId, 2), initial);

  // These results belong in the library, but must never acquire permission for automatic reuse.
  const contract = { action: "work", artifactPolicy: "projectOutput" };
  await seed("manual", { "manual.wav": Buffer.from("manual") });
  await seed("human", { "human.wav": Buffer.from("human") }, { executionContract: { ...contract, humanDirection: { actorId: "owner" } } });
  await seed("review", { "review.wav": Buffer.from("review") }, { executionContract: { ...contract, reviewTask: { kind: "consolidatedReview" } } });
  await seed("explicit", { "explicit.wav": Buffer.from("explicit") }, {
    resolutions: [{ code: "COMPLETED", policyDecisionId: "project-lead-explicit-acceptance-v1" }],
  });
  await sync();
  const held = (await library()).assets.slice(2);
  assert.equal(held.length, 4);
  assert.ok(held.every(asset => asset.approvedRevision === undefined && asset.revisions[0].verifiedOutput === undefined));
  await seed("edit", { "art/random-export/art.png": Buffer.from("new image") }, { executionContract: {
    ...contract, reviewedAssets: [{ ...pair, purpose: "revision", sha256: digest(png), reviewVersion: 2 }],
  } });
  await sync();
  const edited = (await library()).assets[0];
  assert.equal(edited.revisions[3].workItemId, "task:edit", "an exact revision pin survives a generated filename change");
  assert.equal(edited.approvedRevision, 1);
  // A required browser check cites the exports it exercised alongside the actual screenshots.
  const models = ["three-d/first/model.glb", "three-d/second/model.glb"];
  const artwork = ["art/first/art.png", "art/first/art.json", "art/first/art.svg"];
  const integrated = await seed("integrated", {
    [models[0]]: triangle(undefined, "First"), [models[1]]: triangle(undefined, "Second"),
    "splash.ogg": "sound", "pond.mp4": "film", "mobile.png": "screenshot", "capture.mp4": "recording",
    "preview.glb": "auxiliary", "other.glb": "unbound", "unconfirmed.wav": "optional",
    [artwork[0]]: "bitmap", [artwork[1]]: "{}", [artwork[2]]: "<svg/>", "art/second/art.png": "incomplete",
  });
  const submission = integrated.submissions[0];
  const check = (name, paths) => ({ name, required: true, outcome: "passed", files: paths.map(path => "output/" + path),
    referenceId: (name === "creative-3d" ? "scene-mcp:v1:" : "owner-check:") + digest(JSON.stringify([name, paths])) });
  submission.workReport.checks = [
    { ...check("creative-integration", []), kind: "browser", files: submission.workReport.files.map(file => file.path) },
    check("creative-3d", [...models, "preview.glb", "mobile.png"]),
    check("creative-art", [...artwork, "mobile.png", "art/second/art.png"]),
    check("creative-audio", ["splash.ogg"]), check("creative-video", ["pond.mp4"]),
    { ...check("creative-audio", ["unconfirmed.wav"]), required: false },
  ];
  submission.checkRefs = submission.workReport.checks.map(row => row.referenceId);
  submission.workReport.checks.push(check("creative-3d", ["other.glb"]));
  await seed("evidence", { "clip.mp4": "proof" }, { executionContract: { action: "verifyPreview", artifactPolicy: "evidenceOnly" } });
  await sync();
  await sync();
  const registeredMedia = (await library()).assets.filter(asset => asset.revisions[0].workItemId === integrated.id);
  assert.deepEqual(registeredMedia.map(asset => asset.revisions[0].path), [...models, "splash.ogg", "pond.mp4", artwork[0]]);
  assert.ok(registeredMedia.every(asset => asset.revisions[0].verifiedOutput && asset.approvedRevision === undefined));
  assert.ok(!reads.includes("clip.mp4"), "an evidence-only task cannot deliver media");

  await seed("paired", { "paired.glb": triangle(undefined, "Paired"), "paired.png": "separate cover" });
  const pairedReads = () => custody.observations.filter(row => row.operation === "revision" &&
    digest("paired").startsWith(row.revision)).length;
  await sync();
  assert.equal(pairedReads(), 1);
  assert.equal((await library()).assets.at(-1).revisions[0].thumbnail, "paired.png");
  await sync();
  assert.equal(pairedReads(), 1, "a paired cover never needs a second full-bundle check to rediscover it");

  // An oversized earlier receipt must not suppress later deliveries or create an unverified asset.
  const oversized = await seed("large", { "large.png": Buffer.from("large") });
  const later = await seed("later", { "later.png": Buffer.from("later") });
  const skipped = [];
  const limited = service({
    outputs: { async read(tenant, project, ref) {
      if (ref.workItemId === oversized.id) throw new Error("PROJECT_OUTPUT_REVISION_BYTE_LIMIT");
      return outputs.read(tenant, project, ref);
    } },
    onOutputLimit: async (...args) => { skipped.push(args); },
  });
  await limited.syncOutputs(projectId);
  assert.deepEqual(skipped, [[projectId, oversized.id, "PROJECT_OUTPUT_REVISION_BYTE_LIMIT"]]);
  const registered = (await library()).assets.flatMap(asset => asset.revisions.map(revision => revision.workItemId));
  assert.ok(registered.includes(later.id));
  assert.ok(!registered.includes(oversized.id));
  await sync();
  assert.ok((await library()).assets.some(asset => asset.revisions[0].workItemId === oversized.id),
    "the skipped receipt is still eligible after the limit changes");
  await assert.rejects(service({ outputs: { async read() { throw new Error("CUSTODY_UNAVAILABLE"); } } }).syncOutputs(projectId),
    /CUSTODY_UNAVAILABLE/u, "unexpected failures remain visible");
  const history = await events.loadAggregate({ tenantId, aggregateType: "project_artifact_review", aggregateId: projectId });
  // Service attribution is permitted only for registration. No receipt grants service approval authority.
  const tampered = { loadAggregate: async () => history.map((event, i) => i === 3 ? { ...event, actor: history[0].actor } : event) };
  await assert.rejects(readArtifactReviews(tampered, tenantId, projectId), /ARTIFACT_REVIEW_DAMAGED/u);
}

/** A bundle's only review input is the immutable recipe. No helper creates an actual HTML, PDF, SVG or STL file. */
async function checkStudioReviews({ tasks, root, custody, file, call, decision, service, readCount }) {
  const folder = "studio/aca0664e-7d1c-47d7-9ea2-54e43340be78/";
  const cad = folder.replace("aca0", "bca0"), orphan = folder.replace("aca0", "cca0");
  const path = folder + "recipe.json";
  const source = fixture.source({ path, submissionId: "first", outputRevision: digest("studio") });
  const ref = "artifact:project-output-revision:" + source.outputRevision;
  tasks[0].submissions.push({ id: source.submissionId, artifactRefs: [ref], submittedAt: "new-a" });
  tasks.push({ ...tasks[0], id: "task:again", titleRef: "title:Shared delivery",
    submissions: [{ id: "later", artifactRefs: [ref.slice(0, -32)], submittedAt: "new-b" }] });
  custody.stage(projectId, { revision: source.outputRevision, root, files: [path, folder + "index.html", folder + "document.pdf",
    cad + "recipe.json", cad + "model.stl", cad + "drawing.svg", orphan + "recipe.json", orphan + "model.stl", "recipe.json"] });
  const before = readCount();
  const pending = (await call()).json().candidates.filter(item => item.outputRevision === source.outputRevision);
  assert.deepEqual(pending.map(item => [item.path, item.submissionId, item.title]), [
    [path, "later", "Studio 1 · Shared delivery"], [cad + "recipe.json", "later", "Studio 2 · Shared delivery"],
  ]);
  assert.equal(readCount(), before, "discovery consults only the sealed manifest");
  for (const invalid of ["recipe.json", "output/" + path, path.replace("aca0", "ACA0"), folder + "index.html",
    folder + "document.pdf", cad + "drawing.svg", cad + "model.stl", "file.studio"]) {
    assert.equal((await file({ ...source, path: invalid })).statusCode, 400);
    assert.throws(() => reviewedFormat(invalid));
  }
  assert.equal((await file({ ...source, submissionId: "later" })).statusCode, 404);
  for (const dir of [folder, cad, orphan]) await mkdir(join(root, dir), { recursive: true });
  const model = JSON.stringify({ tool: "cad_create", arguments: { title: "Pad", shape: "plate", width: 20, depth: 10, height: 3 } });
  const document = JSON.stringify({ tool: "document_create", arguments: {
    title: "Guide", pdf: true, sections: [{ heading: "Intro", body: "First steps" }] } }, null, 2) + "\n";
  await writeFile(join(root, orphan, "recipe.json"), model);
  assert.equal((await file({ ...source, path: orphan + "recipe.json" })).statusCode, 404, "a drawing from another folder cannot qualify");
  const primary = join(root, path);
  const register = { action: "register", name: "Guide", category: "studio", source };
  for (const bad of ["{}", Buffer.from([255]), JSON.stringify({ tool: "document_create", arguments: { title: "Missing sections" } })]) {
    await writeFile(primary, bad);
    await assert.rejects(service.save(projectId, "human", { ...register, expectedVersion: (await service.library(projectId)).version,
      clientRef: "bad-studio" }), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
  }
  await writeFile(primary, model);
  await decision(register, 404);
  await writeFile(primary, JSON.stringify({ tool: "presentation_create", arguments: {
    title: "Guide", pdf: true, slides: [{ heading: "Intro", body: "Welcome" }] } }));
  await decision(register, 404); // A different tool's PDF cannot satisfy a requested slides export.
  await writeFile(primary, document);
  await writeFile(join(root, cad, "recipe.json"), model);
  assert.equal((await file({ ...source, path: cad + "recipe.json" })).payload, model);
  const reply = await file(source);
  assert.match(reply.headers["content-type"], /^application\/json(?:;|$)/u);
  assert.equal(reply.headers["content-disposition"], "attachment");
  assert.equal(reply.payload, document, "preserve the exact submitted whitespace and bytes");
  const saved = await decision(register);
  const asset = saved.assets.at(-1);
  assert.equal(asset.kind, "studio");
  assert.equal(asset.category, "studio");
  assert.equal(asset.revisions[0].submissionId, "first", "direct registration preserves the earlier receipt");
  assert.equal(asset.revisions[0].recipe, undefined);
  assert.equal(asset.revisions[0].sha256, digest(document));
  assert.ok(!saved.candidates.some(item => item.path === path));
  const selected = { assetId: asset.id, revision: 1 };
  const feedback = { action: "feedback", ...selected, text: "Shorten the intro" };
  await decision({ ...feedback, point: fixture.point() }, 400);
  await decision({ ...feedback, anchor: { kind: "time", seconds: 0 } }, 400);
  await decision({ ...feedback, anchor: { kind: "image", x: 0, y: 0 } }, 400);
  const draft = await decision(feedback);
  const assignment = { action: "work", kind: "design", artifactPolicy: "projectOutput" };
  const pin = (state, purpose) => pinReviewedAssets(state, assignment, { reviewedAssets: [{ ...selected, purpose }] })[0];
  assert.throws(() => pin(draft, "implementation"));
  const approve = { action: "approve", selections: [selected] };
  await writeFile(primary, document.replace("Guide", "Changed"));
  await decision(approve, 409);
  await writeFile(primary, document);
  const approved = await decision(approve);
  assert.equal(reviewedAssetDetails(approved, selected).editableRecipe, true);
  for (const [state, purpose] of [[draft, "revision"], [approved, "implementation"]]) {
    const binding = pin(state, purpose);
    assert.equal(binding.format, "studio");
    const delivered = await reviewedAssetInput(state, binding, item => service.file(projectId, item),
      () => assert.fail("no separate editing file for a Studio recipe"));
    assert.deepEqual(delivered.model, Buffer.from(document));
    assert.equal(delivered.recipe, undefined);
    assert.equal(JSON.parse(delivered.feedback).feedback[0].text, feedback.text);
  }
  await writeFile(primary, document + " ");
  await assert.rejects(reviewedAssetInput(approved, pin(approved, "implementation"), item => service.file(projectId, item)),
    /REVIEWED_ASSET_CHANGED/u);
}
