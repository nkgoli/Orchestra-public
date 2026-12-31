/** Project output custody contracts for concurrent sealing, immutable reads and process-termination recovery. */

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, stat, writeFile, realpath, symlink, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { LocalCodingAgentWorkspacePool, ProjectOutputFileReader } from "../../../../dist/infrastructure/index.js";
import { ProjectArtifactCatalog } from "../../../../dist/application/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { recordOutputManifest } from "../../../../dist/infrastructure/runtime/recorded-output-manifest.js";

const NOW = "2026-09-12T00:00:00.000Z";

/** Build a task allocation with a distinct owner and lineage for the supplied fixture ID. */
const input = (id) => ({ projectId: "project", workItemId: `task:${id}`, workKind: "implementation", agentId: `owner:${id}`,
  displayName: id, assignedRole: "Builder", responsibility: "consultant", lineageId: `lineage:${id}`, executorId: "executor", action: "work" });
const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/** Seal independently produced trees, but cite only each owner's files. */
async function handoffSource(pool, id, entries) {
  const lease = await pool.allocate(input(id));
  const dir = join(lease.path, "output");
  const files = [];
  for (const [path, text] of Object.entries(entries)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
    files.push({ path, digest: "sha256:" + createHash("sha256").update(text).digest("hex") });
  }
  await writeFile(join(dir, "uncited.txt"), id);
  const sealed = await pool.sealOutput(lease.assignment.attemptId);
  return { revision: sealed.revision, files, workItemId: lease.workItemId, submissionId: "submission:" + id };
}

/** Verify sealing never selects output, submissions remain addressable and recovery preserves prior bytes. */
export async function verifyContract() {
  await assertContractCase("Only a live inherited lease can recover current scene evidence from an intact seal", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-scene-source-"));
    let dependency;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
      dependencyOutput: async () => dependency });
    try {
      const path = "three-d/00000000-0000-4000-8000-000000000001/review.png";
      const original = await handoffSource(pool, "model", { [path]: "review sheet" });
      const unrelated = await pool.allocate({ ...input("other"), artifactPolicy: "projectOutput" });
      dependency = original;
      const lease = await pool.allocate({ ...input("build"), artifactPolicy: "projectOutput" });
      const { attemptId } = lease.assignment;
      const verified = { ...original, files: [{ ...original.files[0], sceneReceipt: "scene-mcp:v1:" + "a".repeat(64) }] };
      // A restored lease has only producer coordinates. Look up evidence afresh without changing the binding.
      dependency = verified;
      assert.deepEqual(await pool.inheritedSceneSources(attemptId), verified);
      assert.equal(await pool.inheritedSceneSources("missing"), undefined);
      assert.equal(await pool.inheritedSceneSources(unrelated.assignment.attemptId), undefined);
      assert.doesNotMatch(JSON.stringify(lease.inheritedOutput), /scene-mcp/u);
      for (const stale of [undefined, { ...verified, submissionId: "submission:replacement" },
        { ...verified, files: [{ ...verified.files[0], digest: "sha256:" + "f".repeat(64) }] }]) {
        dependency = stale;
        await assert.rejects(pool.inheritedSceneSources(attemptId), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      }
      dependency = original;
      assert.deepEqual(await pool.inheritedSceneSources(attemptId), original, "old receipts must not survive revocation");
      dependency = verified;
      const sibling = join(root, "project-output", "revisions", original.revision, "uncited.txt");
      await chmod(sibling, 0o600);
      await writeFile(sibling, "changed");
      await assert.rejects(pool.inheritedSceneSources(attemptId), /PROJECT_OUTPUT_REVISION_CHANGED/u);
    } finally { await pool.removeAll(); }
  });
  await assertContractCase("A private continuation starts from cited files only and rechecks the source on submission", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-handoff-"));
    let selected, dependency;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
      selectedOutputRevision: async () => selected, dependencyOutput: async () => dependency });
    try {
      const first = await pool.allocate(input("producer"));
      const dir = join(first.path, "output");
      await mkdir(join(dir, "pond"));
      await writeFile(join(dir, "pond", "index.html"), "working pond");
      await writeFile(join(dir, "fish.blend"), "editable model");
      await writeFile(join(dir, "sibling.png"), "another Task");
      const seal = await pool.sealOutput(first.assignment.attemptId);
      const digest = content => "sha256:" + createHash("sha256").update(content).digest("hex");
      const files = [{ path: "pond/index.html", digest: digest("working pond") },
        { path: "fish.blend", digest: digest("editable model") }];
      const source = { revision: seal.revision, files, workItemId: first.workItemId, submissionId: "submission:one" };
      const allocate = id => pool.allocate({ ...input(id), artifactPolicy: "projectOutput" });
      dependency = { ...source, files: [{ path: "fish.blend", digest: digest("different") }] };
      await assert.rejects(allocate("mismatch"), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      dependency = source;
      const next = await allocate("next");
      assert.equal(next.outputBaseRevision, seal.revision);
      const task = { scope: { projectId: next.projectId }, workItemId: next.workItemId, outcomeRef: "pond" };
      const knowledge = await pool.sourceKnowledge(next, task);
      assert.deepEqual(knowledge.modules.map(file => file.path), ["output/pond/index.html"]);
      assert.equal(knowledge.modules[0].digest, digest("working pond"));
      assert.doesNotMatch(JSON.stringify(next), /pond\/index\.html/u, "transient inventory stays out of recovery records");
      assert.equal(await pool.currentOutputRoot(), undefined);
      const out = join(next.path, "output");
      assert.deepEqual((await readdir(out)).sort(), ["fish.blend", "pond"]);
      assert.equal(await readFile(join(out, "pond", "index.html"), "utf8"), "working pond");
      await writeFile(join(out, "fish.blend"), "new model");
      assert.equal(await readFile(join(seal.path, "fish.blend"), "utf8"), "editable model");
      dependency = undefined;
      await assert.rejects(pool.sealOutput(next.assignment.attemptId), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      dependency = { ...source, submissionId: "submission:two" };
      await assert.rejects(pool.prepareExecution(next, async () => {}), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      dependency = source;
      const finished = await pool.sealOutput(next.assignment.attemptId);
      assert.notEqual(finished.revision, seal.revision);
      assert.equal(await pool.inheritedSceneSources(next.assignment.attemptId), undefined);
      selected = finished.revision;
      const chosen = await allocate("selected");
      assert.equal(await readFile(join(chosen.path, "output", "fish.blend"), "utf8"), "new model");
      assert.equal(chosen.inheritedOutput, undefined);
      assert.equal(await pool.inheritedSceneSources(chosen.assignment.attemptId), undefined);
    } finally { await pool.removeAll(); }
  });
  await assertContractCase("Multiple hard dependencies share only verified files, retain edits on retry and recheck every source", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-combine-"));
    let dependency, saved, selected;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
      selectedOutputRevision: async () => selected, dependencyOutput: async () => dependency,
      recoveryStore: { read: async id => id === saved?.workItemId ? saved : undefined } });
    const allocate = id => pool.allocate({ ...input(id), artifactPolicy: "projectOutput" });
    try {
      const a = await handoffSource(pool, "fish", { "shapes/fish.glb": "fish", "manifest.json": "{}" });
      const b = await handoffSource(pool, "pond", { "audio/water.wav": "water", "manifest.json": "{}" });
      // Two owners may cite disjoint subsets of one shared seal. Uncited siblings still stay out.
      dependency = { sources: [
        { ...a, files: a.files.slice(0, 1) },
        { ...a, files: a.files.slice(1), workItemId: "task:sibling", submissionId: "submission:sibling" },
      ] };
      const shared = await allocate("shared");
      assert.deepEqual((await readdir(join(shared.path, "output"))).sort(), ["manifest.json", "shapes"]);
      dependency = { sources: [a, { ...b, revision: b.revision.slice(0, 32) }] };
      await assert.rejects(allocate("short"), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      dependency = { sources: [a, b] };
      const next = await allocate("build");
      assert.equal(next.outputBaseRevision, undefined);
      assert.equal(await pool.currentOutputRoot(), undefined);
      const out = join(next.path, "output");
      assert.deepEqual((await readdir(out)).sort(), ["audio", "manifest.json", "shapes"]);
      assert.equal(await readFile(join(out, "shapes", "fish.glb"), "utf8"), "fish");
      assert.equal(await readFile(join(out, "audio", "water.wav"), "utf8"), "water");
      dependency = { sources: [b, a] };
      await pool.prepareExecution(next, async () => {});
      await writeFile(join(out, "manifest.json"), "work in progress");
      saved = { projectId: next.projectId, workItemId: next.workItemId, assignment: next.assignment, workspace: next };
      const retry = await allocate("build");
      assert.deepEqual(retry.inheritedOutput, next.inheritedOutput);
      await pool.prepareExecution(retry, async () => {});
      assert.deepEqual(await pool.inheritedSceneSources(retry.assignment.attemptId), dependency);
      assert.equal(await readFile(join(retry.path, "output", "manifest.json"), "utf8"), "work in progress");
      for (const stale of [undefined, a, { sources: [a, { ...b, submissionId: "submission:new" }] },
        { sources: [a, { ...b, files: b.files.slice(1) }] }]) {
        dependency = stale;
        await assert.rejects(pool.inheritedSceneSources(retry.assignment.attemptId), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
        await assert.rejects(pool.prepareExecution(retry, async () => {}), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
        await assert.rejects(pool.sealOutput(retry.assignment.attemptId), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      }
      dependency = { sources: [a, b] };
      const complete = await pool.sealOutput(retry.assignment.attemptId);
      assert.equal(await readFile(join(complete.path, "manifest.json"), "utf8"), "work in progress");
      selected = a.revision;
      const chosen = await allocate("chosen");
      assert.equal(chosen.inheritedOutput, undefined);
      assert.equal(await pool.inheritedSceneSources(chosen.assignment.attemptId), undefined);
      assert.equal(await readFile(join(chosen.path, "output", "manifest.json"), "utf8"), "{}");
      assert.equal((await readdir(join(chosen.path, "output"))).includes("audio"), false);
    } finally { await pool.removeAll(); }
  });

  await assertContractCase("A fresh Git checkout keeps existing files, refuses conflicts before writing and never reseeds edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-git-"));
    let dependency;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
      dependencyOutput: async () => dependency, projectGit: {
        async allocate(input) { return { ...input, workspace: join(root, "checkout") }; },
        async activateAttempt() {},
      } });
    try {
      const a = await handoffSource(pool, "model", { "shapes/model.glb": "fish" });
      const b = await handoffSource(pool, "scene", { "water.wav": "water" });
      dependency = { sources: [a, b] };
      const lease = await pool.allocate({ ...input("build"), artifactPolicy: "projectOutput", git: { operation: "work" } });
      const out = join(lease.path, "output");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "index.html"), "unrelated");
      await writeFile(join(out, "water.wav"), "existing edit");
      await assert.rejects(pool.prepareExecution(lease, async () => {}), /PROJECT_OUTPUT_DEPENDENCY_CONFLICT/u);
      assert.equal(await pool.inheritedSceneSources(lease.assignment.attemptId), undefined);
      assert.equal(await readFile(join(out, "water.wav"), "utf8"), "existing edit");
      assert.deepEqual((await readdir(out)).sort(), ["index.html", "water.wav"]);
      await writeFile(join(out, "water.wav"), "water");
      await pool.prepareExecution(lease, async () => {});
      assert.deepEqual(await pool.inheritedSceneSources(lease.assignment.attemptId), dependency);
      assert.equal(await readFile(join(out, "index.html"), "utf8"), "unrelated");
      assert.equal(await readFile(join(out, "shapes", "model.glb"), "utf8"), "fish");
      await writeFile(join(out, "water.wav"), "new edit");
      await pool.prepareExecution(lease, async () => {});
      assert.equal(await readFile(join(out, "water.wav"), "utf8"), "new edit");
    } finally { await pool.removeAll(); }
  });

  await assertContractCase("A conflicting path, alias or directory never silently wins a private handoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-conflict-"));
    let dependency;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
      dependencyOutput: async () => dependency, projectGit: { async allocate() { assert.fail("writer reserved before handoff check"); } } });
    try {
      const a = await handoffSource(pool, "original", { "fish/model": "fish" });
      const paths = ["fish/model", "Fish/model", "fish/MODEL", "fish", "fish/model/skin"];
      for (const [idx, path] of paths.entries()) {
        const b = await handoffSource(pool, "other" + idx, { [path]: "other" });
        for (const sources of [[a, b], [b, a]]) {
          dependency = { sources };
          await assert.rejects(pool.allocate({ ...input("build"), artifactPolicy: "projectOutput", git: { operation: "work" } }),
            /PROJECT_OUTPUT_DEPENDENCY_CONFLICT/u);
        }
      }
      assert.equal(await pool.currentOutputRoot(), undefined);
    } finally { await pool.removeAll(); }
  });
  await assertContractCase("PM-122/UI-159: verify large historical Output seals without a writable workspace capture", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-saved-output-"));
    try {
      // Reproduce a retained revision from before the current capture limit. Hash the original
      // framing independently, without allocating an entire revision in the test process.
      const hash = createHash("sha256");
      const chunk = Buffer.alloc(1024 * 1024);
      const icon = Buffer.from("image");
      const names = ["01.pdf", "02.pdf", "icons/café.png"];
      for (const name of names) {
        const header = Buffer.alloc(12);
        header.writeUInt32BE(Buffer.byteLength(name), 0);
        header.writeBigUInt64BE(BigInt(name.endsWith(".pdf") ? 32 * chunk.length : icon.length), 4);
        hash.update(header).update(name);
        if (name.endsWith(".pdf")) {
          for (let i = 0; i < 32; i++) hash.update(chunk);
        } else hash.update(icon);
      }
      const revision = hash.digest("hex");
      const directory = join(root, "project-output", "revisions", revision);
      await mkdir(join(directory, "icons"), { recursive: true });
      for (const name of names.slice(0, 2)) {
        const handle = await open(join(directory, name), "wx");
        try { await handle.truncate(32 * chunk.length); } finally { await handle.close(); }
      }
      await writeFile(join(directory, names[2]), icon);
      const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW });
      const saved = await pool.submittedOutput(revision.slice(0, 32));
      assert.equal(saved.revision, revision);
      assert.deepEqual(saved.files, names);
      await assert.rejects(pool.submittedOutput(revision, "snapshot"), /LOCAL_CODING_WORKSPACE_CAPTURE_LIMIT/u);
      const limited = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
        limits: { value(key) { assert.equal(key, "outputVerificationMegabytes"); return 64; } } });
      await assert.rejects(limited.submittedOutput(revision), /PROJECT_OUTPUT_REVISION_BYTE_LIMIT/u);

      // A changed uncited companion invalidates even an intact, tiny review image.
      const companion = await open(join(directory, names[1]), "r+");
      try { await companion.write(Buffer.from([1]), 0, 1, 32 * chunk.length - 1); } finally { await companion.close(); }
      await assert.rejects(pool.submittedOutput(revision), /PROJECT_OUTPUT_REVISION_CHANGED/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await assertContractCase("FR-RUNTIME-004/NFR-REL-001/UI-159: concurrent identical manifests retain one immutable file and reject conflicting metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manifest-publication-"));
    const revision = "a".repeat(64), files = ["shared.csv"], path = join(root, "manifests", `${revision}.json`);
    let reader;
    try {
      await Promise.all([0, 1, 2].map(() => recordOutputManifest(root, revision, files)));
      reader = await open(path, "r");
      const before = await reader.stat({ bigint: true });
      await Promise.all([0, 1, 2].map(() => recordOutputManifest(root, revision, files)));
      assert.equal((await stat(path, { bigint: true })).ino, before.ino, "an identical result does not replace an open manifest");
      await assert.rejects(recordOutputManifest(root, revision, ["other.csv"]), /PROJECT_OUTPUT_MANIFEST_INVALID/u);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { revision, files });
      assert.deepEqual(await readdir(join(root, "manifests")), [`${revision}.json`], "publication leaves no temporary files");
    } finally {
      await reader?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  await assertContractCase("A Preview test may pin one fully cited dependency without selecting, publishing or editing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-verify-dependency-"));
    let selected, dependency;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW,
      selectedOutputRevision: async () => selected, dependencyOutput: async () => dependency });
    const verify = (id, options = {}) => pool.allocate({ ...input(id), workKind: "test",
      action: "verifyPreview", artifactPolicy: "evidenceOnly", ...options });
    try {
      const partial = await handoffSource(pool, "source", {
        "index.html": "original", "main.js": "source", "style.css": "style", "settings.json": "{}",
        "assets/logo.svg": "logo", "assets/title.woff2": "font", "controls.js": "controls", "layout.css": "layout",
      });
      const other = await handoffSource(pool, "unrelated", { "index.html": "unrelated" });
      const source = { ...partial, files: [...partial.files, {
        path: "uncited.txt", digest: "sha256:" + createHash("sha256").update("source").digest("hex"),
      }] };
      for (const [label, value] of [
        ["absent", undefined],
        ["ambiguous", { sources: [source, other] }],
        ["uncited", partial],
        ["mismatch", { ...source, files: [{ ...source.files[0], digest: source.files[1].digest }, ...source.files.slice(1)] }],
        ["duplicate", { ...source, files: [source.files[1], ...source.files.slice(1)] }],
      ]) {
        dependency = value;
        await assert.rejects(verify(label), /PROJECT_OUTPUT_(?:REVISION_MISSING|DEPENDENCY_CHANGED)/u, label);
      }
      dependency = source;
      await assert.rejects(verify("writer", { artifactPolicy: "projectOutput" }), /PROJECT_OUTPUT_REVISION_MISSING/u);
      await assert.rejects(verify("build", { workKind: "implementation" }), /PROJECT_OUTPUT_REVISION_MISSING/u);
      const lease = await verify("check");
      const id = lease.assignment.attemptId;
      const prepare = () => pool.prepareExecution(lease, async () => assert.fail("no predecessor"));
      await prepare();
      assert.equal(lease.outputBinding, "revision");
      assert.equal(await pool.writableOutputRoot(lease), null);
      assert.equal(await readFile(join(lease.path, "output", "index.html"), "utf8"), "original");
      const bound = await pool.requireSealedOutput(id, "verifyPreview");
      assert.equal(bound.revision, source.revision);
      assert.equal(source.files.length, 9);
      assert.deepEqual((await readdir(bound.path, { recursive: true })).sort(), [
        "assets", join("assets", "logo.svg"), join("assets", "title.woff2"), "controls.js",
        "index.html", "layout.css", "main.js", "settings.json", "style.css", "uncited.txt",
      ].sort());
      assert.equal(await pool.currentOutputRoot(), undefined);
      for (const change of [undefined, partial, { ...source, submissionId: "submission:other" }]) {
        dependency = change;
        await assert.rejects(prepare(), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
        await assert.rejects(pool.requireSealedOutput(id, "verifyPreview"), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      }
      assert.equal((await pool.requireSealedOutput(id)).revision, source.revision, "post-submission capture still checks the pinned bytes");
      dependency = source;
      selected = other.revision;
      await assert.rejects(prepare(), /PROJECT_OUTPUT_DEPENDENCY_CHANGED/u);
      const chosen = await verify("selected");
      assert.equal(chosen.outputRevision, other.revision);
      assert.equal(chosen.inheritedOutput, undefined);
      selected = undefined;
      const file = join(root, "project-output", "revisions", source.revision, "index.html");
      await chmod(file, 0o600);
      await writeFile(file, "changed");
      await assert.rejects(verify("tampered"), /PROJECT_OUTPUT_REVISION_CHANGED/u);
      await assert.rejects(pool.requireSealedOutput(id), /PROJECT_OUTPUT_REVISION_CHANGED/u);
    } finally { await pool.removeAll(); }
  });
  await assertContractCase("ADR-207/UI-159: publisher captures its existing input in the same Task; verifier cannot invent an input", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-publish-capture-"));
    let selected;
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW, selectedOutputRevision: async () => selected });
    try {
      await assert.rejects(pool.allocate({ ...input("empty-verifier"), action: "verifyPreview", artifactPolicy: "evidenceOnly" }), /OUTPUT/);
      const publisher = await pool.allocate({ ...input("publisher"), action: "publishPreview", artifactPolicy: "evidenceOnly" });
      assert.notEqual(await pool.writableOutputRoot(publisher), null);
      await writeFile(join(publisher.path, "output", "index.html"), "<h1>Existing authorized result</h1>");
      const sealed = await pool.sealOutput(publisher.assignment.attemptId);
      selected = sealed.revision;
      const verifier = await pool.allocate({ ...input("verifier"), action: "verifyPreview", artifactPolicy: "evidenceOnly" });
      assert.equal(await pool.writableOutputRoot(verifier), null);
      assert.equal((await pool.requireSealedOutput(verifier.assignment.attemptId)).revision, sealed.revision);
      assert.equal(await readFile(join(verifier.path, "output", "index.html"), "utf8"), "<h1>Existing authorized result</h1>");
    } finally { await pool.removeAll(); }
  });

  for (const mode of ["distinct", "identical", "overlap"]) await assertContractCase(`ADR-173/FR-RUNTIME-004: three ${mode} results survive every completion order and concurrent sealing`, async () => {
    for (const order of [...orders, "concurrent"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-parallel-output-"));
      let selected;
      const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW, selectedOutputRevision: async () => selected });
      try {
        const base = await pool.allocate(input("base"));
        await writeFile(join(base.path, "output", "base.md"), "selected baseline");
        const baseline = await pool.sealOutput(base.assignment.attemptId);
        assert.equal(await pool.currentOutputRoot(), undefined);
        // Explicitly scripted selection; sealing itself is never selection authority.
        selected = baseline.revision;
        const leases = await Promise.all([0, 1, 2].map((index) => pool.allocate(input(String(index)))));
        const names = leases.map((_, index) => mode === "distinct" ? `result-${index}.csv` : "shared.csv");
        const contents = leases.map((_, index) => `title,author\n${mode === "identical" ? "same" : index},author\n`);
        await Promise.all(leases.map((lease, index) => writeFile(join(lease.path, "output", names[index]), contents[index])));
        const results = [];

        /** Seal one attempt and retain its result at the matching fixture index. */
        const seal = async (index) => { results[index] = await pool.sealOutput(leases[index].assignment.attemptId); };
        if (order === "concurrent") await Promise.all([0, 1, 2].map(seal));
        else for (const index of order) await seal(index);
        assert.equal(await pool.currentOutputRoot(), baseline.path);
        assert.equal(await pool.legacyOutputRevision(), null);
        assert.deepEqual(await pool.outputFiles(), [join(baseline.path, "base.md")]);
        assert.equal(new Set(results.map(({ revision }) => revision)).size, mode === "identical" ? 1 : 3);
        const restarted = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW, selectedOutputRevision: async () => selected });
        const reader = new ProjectOutputFileReader(async (project, attempt, reference) => {
          assert.equal(project, "project"); assert.equal(attempt, undefined);
          const index = Number(reference.workItemId.slice("task:".length));
          assert.equal(reference.outputRevision, results[index].revision);
          return (await restarted.submittedOutput(reference.outputRevision)).root;
        });
        for (let index = 0; index < 3; index++) {
          assert.deepEqual(await pool.sealOutput(leases[index].assignment.attemptId), results[index]);
          assert.equal(await pool.writableOutputRoot(leases[index]), null);
          const reference = { workItemId: `task:${index}`, submissionId: `submission:${index}`, outputRevision: results[index].revision };
          assert.equal((await reader.read("project", names[index], undefined, reference)).content, contents[index]);
          assert.equal((await restarted.submittedOutput(results[index].revision.slice(0, 32))).revision, results[index].revision);
        }
        selected = results[2].revision;
        assert.equal(await restarted.currentOutputRoot(), results[2].path);
        assert.equal(await readFile(join(results[0].path, names[0]), "utf8"), contents[0], "selection cannot redirect an older result");
      } finally { await pool.removeAll(); }
    }
  });

  for (const stage of ["sealed", "bindingRemoved"]) await assertContractCase(`ADR-173/NFR-REL-001: actual process termination after ${stage} recovers the exact seal`, async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-crash-"));
    const child = fork(fileURLToPath(new URL("./project-output-seal-worker.mjs", import.meta.url)), [root, stage],
      { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW });
    try {
      const [message] = await once(child, "message", { signal: AbortSignal.timeout(30_000) });
      const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
      const record = JSON.parse(await readFile(join(root, "recovery-fixture.json"), "utf8"));
      await pool.restoreRecoveryLease(record);
      /** Seal one attempt and retain its result at the matching fixture index. */
      const seal = await pool.sealOutput(record.assignment.attemptId);
      assert.equal(seal.revision, message.revision);
      assert.equal(await realpath(join(record.workspace.path, "output")), seal.path);
      assert.equal(await readFile(join(seal.path, "books.csv"), "utf8"), "title,author\nA,B\n");
      assert.equal(await pool.currentOutputRoot(), undefined);
      assert.equal((await readdir(join(root, "project-output", "submissions"))).length, 1);
      const additive = structuredClone(record);
      additive.assignment.managerTask = { assignedByAgentId: "manager", kind: "documentation" };
      await pool.restoreRecoveryLease(additive);
      const stale = structuredClone(record); stale.assignment.fence += 1;
      stale.workspace.leaseId = `workspace-lease:${stale.assignment.attemptId}:${stale.assignment.fence}`;
      await assert.rejects(pool.restoreRecoveryLease(stale), /PROJECT_OUTPUT_SEAL_INVALID/u);
      const recovery = await pool.copyRecoveryLease(record);
      const fresh = pool.load(record.workItemId, recovery);
      assert.notEqual(fresh.assignment.attemptId, record.assignment.attemptId);
      assert.notEqual(await pool.writableOutputRoot(fresh), null, "explicit handover gets its own writable copy");
      await writeFile(join(fresh.path, "output", "books.csv"), "recovered edit");
      const successor = await pool.sealOutput(fresh.assignment.attemptId);
      assert.notEqual(successor.revision, seal.revision);
      assert.equal(await readFile(join(seal.path, "books.csv"), "utf8"), "title,author\nA,B\n");
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await pool.removeAll(); }
  });

  await assertContractCase("PM-125/UI-159: mixed reported files and staged Output keep directory order after recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-prefix-"));
    const options = { executionRoot: root, now: () => NOW };
    const pool = new LocalCodingAgentWorkspacePool(options);
    try {
      const lease = await pool.allocate(input("fonts"));
      const { projectId, workItemId, assignment } = lease;
      const record = structuredClone({ projectId, workItemId, assignment, workspace: lease });
      await mkdir(join(lease.path, "output", "fonts"));
      await writeFile(join(lease.path, "output", "fonts", "body.woff2"), "font bytes");
      await writeFile(join(lease.path, "output", "index.html"), '<link rel="stylesheet" href="fonts.css">');
      // A separate workspace file must join the staged tree. Flat path sorting puts
      // fonts.css before fonts/body.woff2, but the directory walk visits fonts first.
      const css = "@font-face { src: url(fonts/body.woff2) }";
      await writeFile(join(lease.path, "fonts.css"), css);
      const reportedFiles = [
        { path: "fonts.css", digest: "sha256:" + createHash("sha256").update(css).digest("hex") },
        { path: "output/fonts/body.woff2", digest: "sha256:" + createHash("sha256").update("font bytes").digest("hex") },
      ];
      // A workspace copy cannot fill a missing Output citation, even when the bytes match.
      await assert.rejects(pool.sealOutput(assignment.attemptId, {
        reportedFiles: [...reportedFiles, { ...reportedFiles[0], path: "output/fonts.css" }],
      }), /PROJECT_OUTPUT_REPORTED_FILE_INVALID/u);
      // A later write by a background build must not acquire an earlier check's receipt.
      const font = join(lease.path, "output", "fonts", "body.woff2");
      await writeFile(font, "newer font");
      await assert.rejects(pool.sealOutput(assignment.attemptId, { reportedFiles }), /PROJECT_OUTPUT_REPORTED_FILE_CHANGED/u);
      await rm(font);
      await assert.rejects(pool.sealOutput(assignment.attemptId, { reportedFiles }), /PROJECT_OUTPUT_REPORTED_FILE_INVALID/u);
      await writeFile(font, "font bytes");
      const sealed = await pool.sealOutput(assignment.attemptId, { reportedFiles });
      const files = ["fonts/body.woff2", "fonts.css", "index.html"];
      assert.deepEqual((await pool.submittedOutput(sealed.revision)).files, files);
      const restarted = new LocalCodingAgentWorkspacePool(options);
      await restarted.restoreRecoveryLease(record);
      const recovered = await restarted.sealOutput(assignment.attemptId, { reportedFiles });
      assert.equal(recovered.revision, sealed.revision);
      assert.deepEqual(await restarted.recordedOutput(sealed.revision), { revision: sealed.revision, files });
      assert.deepEqual((await restarted.submittedOutput(recovered.revision, "snapshot")).files, files);
      assert.equal(await readFile(join(recovered.path, "fonts.css"), "utf8"), css);
      assert.equal(await readFile(join(recovered.path, "fonts", "body.woff2"), "utf8"), "font bytes");
    } finally { await pool.removeAll(); }
  });

  await assertContractCase("ADR-173: legacy selection remains unchanged; altered sealed bytes are refused", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-legacy-output-"));
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW });
    try {
      const first = await pool.allocate(input("legacy"));
      await writeFile(join(first.path, "output", "result.txt"), "legacy");
      const original = await pool.sealOutput(first.assignment.attemptId);
      await symlink(original.path, pool.outputPath(), "junction");
      const later = await pool.allocate(input("later"));
      await writeFile(join(later.path, "output", "result.txt"), "later");
      const next = await pool.sealOutput(later.assignment.attemptId);
      assert.equal(await pool.legacyOutputRevision(), original.revision);
      assert.equal(await pool.currentOutputRoot(), original.path);
      await chmod(join(next.path, "result.txt"), 0o600);
      await writeFile(join(next.path, "result.txt"), "tampered");
      const restarted = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW });
      assert.deepEqual(await restarted.recordedOutput(next.revision), { revision: next.revision, files: ["result.txt"] },
        "ADR-224: restart reads saved Orchestra metadata even when delivered bytes changed");
      assert.deepEqual(await restarted.recordedOutput(next.revision.slice(0, 32)), await restarted.recordedOutput(next.revision));
      assert.equal(await restarted.recordedOutput("f".repeat(64)), undefined);
      await assert.rejects(pool.submittedOutput(next.revision), /PROJECT_OUTPUT_REVISION_CHANGED/u);
      await rm(join(next.path, "result.txt"));
      assert.deepEqual((await restarted.recordedOutput(next.revision)).files, ["result.txt"],
        "opening recorded history does not require source files to exist");
    } finally { await pool.removeAll(); }
  });
  await assertContractCase("ADR-206/ADR-316 step 2/UI-159: the Deliverables folder reads the existing sealed result without a second copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-output-"));
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => NOW });
    try {
      const directory = await pool.ensureOutputDirectory();
      assert.deepEqual(await readdir(directory), []);
      assert.equal(await pool.currentOutputRoot(), undefined, "creating the folder does not invent current output");
      const attempt = await pool.allocate(input("report"));
      await writeFile(join(attempt.path, "output", "result.md"), "# Final result");
      await writeFile(join(attempt.path, "output", "guide.pdf"), "%PDF-1.4\n% guide\n");
      await writeFile(join(attempt.path, "output", "bundle.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
      const sealed = await pool.sealOutput(attempt.assignment.attemptId);
      const { files } = await pool.submittedOutput(sealed.revision);
      const output = { workItemId: "task:report", submissionId: "submission:report", outputRevision: sealed.revision, title: "Report",
        submittedAt: NOW, files, fileCount: files.length };
      /** The sealed revision a submission names, as the Output store returns it. */
      const reader = async (projectId, reference) => {
        assert.equal(projectId, "project"); assert.equal(reference.submissionId, output.submissionId);
        const stored = await pool.submittedOutput(reference.outputRevision);
        return new ProjectOutputFileReader(() => stored.root);
      };
      const catalog = new ProjectArtifactCatalog({
        sources: async () => ({ inputs: [], memory: [], diagrams: [], outputs: { submissions: [output] } }),
        readInput: async () => undefined, readReport: async () => "", readDiagram: async () => undefined, readDesign: async () => undefined,
        readOutputFile: async (projectId, reference, path) => (await reader(projectId, reference)).read(projectId, path),
        readOutputMedia: async (projectId, reference, path) => (await reader(projectId, reference)).readMedia(projectId, path),
      });
      const scope = { tenantId: "tenant", projectId: "project", inputs: "all", authority: {} };
      const { artifacts } = await catalog.list(scope, { type: "deliverable" });
      assert.deepEqual(artifacts.map(({ id, title, files }) => [id, title, files]), [["deliverable:task:report", "Report", 3]]);
      assert.deepEqual([...(await catalog.read(scope, "deliverable:task:report")).files].sort(), ["bundle.zip", "guide.pdf", "result.md"]);
      assert.equal((await catalog.read(scope, "deliverable:task:report", { path: "result.md" })).content, "# Final result");
      // A delivered PDF previews as its bytes; text is read, not previewed, and a path outside the result is refused.
      const media = await catalog.media(scope, "deliverable:task:report", { path: "guide.pdf" });
      assert.deepEqual([media.mediaType, Buffer.from(media.content).toString("utf8")], ["application/pdf", "%PDF-1.4\n% guide\n"]);
      await assert.rejects(catalog.media(scope, "deliverable:task:report", { path: "result.md" }), (error) => error.code === "ARTIFACT_MEDIA_UNAVAILABLE");
      await assert.rejects(catalog.read(scope, "deliverable:task:report", { path: "../outside.md" }), (error) => error.code === "ARTIFACT_PATH_INVALID");
      // An archive is named with a note, and a file the result does not hold is not found.
      const bundle = await catalog.read(scope, "deliverable:task:report", { path: "bundle.zip" });
      assert.deepEqual([bundle.path, bundle.content, /not text/u.test(bundle.note)], ["bundle.zip", undefined, true]);
      await assert.rejects(catalog.read(scope, "deliverable:task:report", { path: "missing.md" }), (error) => error.code === "ARTIFACT_NOT_FOUND");
      await assert.rejects(catalog.media(scope, "deliverable:task:report"), (error) => error.code === "ARTIFACT_PATH_INVALID");
      assert.deepEqual((await readdir(directory)).sort(), ["manifests", "revisions", "staging", "submissions"], "metadata creates no extra deliverable tree");
    } finally { await pool.removeAll(); }
  });

}
