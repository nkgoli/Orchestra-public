/** Checks attachment materialization uses deterministic paths and verifies stored and existing bytes. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeProjectInputs,
  projectInputMaterializationOperationId,
  sceneImageInputs,
} from "../../../../dist/infrastructure/index.js";
import { materializeReviewedAssets, reviewedAssetDirectory, reviewedVideoInputs } from "../../../../dist/infrastructure/runtime/reviewed-asset-materializer.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies idempotent copies, local Git exclusion, bounded diagnostic identities, and rejection of corrupt or invalid inputs. */
export async function verifyContract() {
  await assertContractCase("Only intact sealed 3D inputs are reused in a shared Task workspace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "review-assets-"));
    const files = { model: Buffer.from("scout"), recipe: "{}", feedback: "[]" };
    const binding = { assetId: "aca0664e-7d1c-47d7-9ea2-54e43340be78", revision: 1, reviewVersion: 3,
      purpose: "revision", sha256: createHash("sha256").update(files.model).digest("hex") };
    const projectId = "game";
    const approved = { ...binding, purpose: "implementation" };
    const pins = reviewedVideoInputs(workspace, [binding, { ...approved, format: "mp4" }, { ...approved, format: "studio" }, approved]);
    assert.deepEqual(pins, [{ assetId: approved.assetId, revision: 1, sha256: approved.sha256, format: "glb",
      path: join(workspace, reviewedAssetDirectory(approved), "model.glb") }], "only approved layers are granted");
    assert.throws(() => reviewedVideoInputs(workspace, [{ ...approved, assetId: "../escape" }]), /BINDING_INVALID/u);
    const input = { projectId, workspace, assets: [binding] };
    const stage = () => materializeReviewedAssets(async (project, selected) => {
      assert.equal(project, projectId);
      assert.deepEqual(selected, binding);
      return files;
    }, input);
    try {
      await assert.rejects(materializeReviewedAssets(async () => ({ ...files, model: Buffer.from("wrong") }), input), /REVIEWED_ASSET_CHANGED/u);
      await assert.rejects(materializeReviewedAssets(async () => files, { ...input, assets: [{ ...binding, assetId: "../other" }] }),
        /REVIEWED_ASSET_BINDING_INVALID/u);
      await assert.rejects(materializeReviewedAssets(async () => files, { ...input, assets: [{ ...binding, format: "../escape" }] }), /REVIEWED_ASSET_BINDING_INVALID/u);
      let ledgerVersion = 20;
      for (const [format, name, recipe] of [["png", "art.png", "art.json"], ["jpeg", "art.jpeg", "art.json"],
        ["wav", "audio.wav", "audio.json"], ["ogg", "audio.ogg", "audio.json"], ["mp4", "video.mp4", "storyboard.json"]]) {
        const item = { ...binding, format, reviewVersion: ++ledgerVersion };
        await materializeReviewedAssets(async () => files, { ...input, assets: [item] });
        const dir = join(workspace, reviewedAssetDirectory(item));
        assert.deepEqual(await readFile(join(dir, name)), files.model);
        assert.equal(await readFile(join(dir, recipe), "utf8"), files.recipe);
      }
      const model = Buffer.from(JSON.stringify({ tool: "cad_create", arguments: {
        title: "Plate", shape: "plate", width: 10, depth: 10, height: 1 } }) + "\n");
      const studio = { model, feedback: files.feedback };
      for (const purpose of ["revision", "implementation"]) {
        const item = { ...binding, purpose, format: "studio", reviewVersion: ++ledgerVersion,
          sha256: createHash("sha256").update(model).digest("hex") };
        const selected = { ...input, assets: [item] };
        await assert.rejects(materializeReviewedAssets(async () => ({ ...studio, recipe: "overwrite" }), selected), /BINDING_INVALID/u);
        await materializeReviewedAssets(async () => studio, selected);
        const dir = join(workspace, reviewedAssetDirectory(item));
        assert.deepEqual((await readdir(dir)).sort(), ["feedback.json", "recipe.json"]);
        assert.deepEqual(await readFile(join(dir, "recipe.json")), model);
      }
      await Promise.all([stage(), stage()]);
      const folder = join(workspace, reviewedAssetDirectory(binding));
      assert.deepEqual(await readFile(join(folder, "model.glb")), files.model);
      assert.equal(await readFile(join(folder, "feedback.json"), "utf8"), files.feedback);
      assert.equal(await readFile(join(folder, "scene.json"), "utf8"), files.recipe);
      await stage();
      await writeFile(join(folder, "scene-stale.json"), "unreviewed");
      await assert.rejects(stage(), /REVIEWED_ASSET_INPUT_CONFLICT/u);
      await rm(join(folder, "scene-stale.json"));
      await writeFile(join(folder, "model.glb"), "edits");
      await assert.rejects(stage(), /REVIEWED_ASSET_INPUT_CONFLICT/u);
      assert.equal(await readFile(join(folder, "model.glb"), "utf8"), "edits");
      const game = { ...binding, purpose: "implementation" };
      assert.notEqual(reviewedAssetDirectory(binding), reviewedAssetDirectory(game));
      await symlink(folder, join(workspace, reviewedAssetDirectory(game)), "junction");
      await assert.rejects(materializeReviewedAssets(async () => files, { ...input, assets: [game] }), /REVIEWED_ASSET_INPUT_CONFLICT/u);
      assert.equal(await readFile(join(folder, "model.glb"), "utf8"), "edits");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  const bytes = Buffer.from("user supplied project input", "utf8");
  const attachmentId = `attachment:${"a".repeat(64)}`;
  const reference = {
    attachmentId,
    versionId: `${attachmentId}:v1`,
    safeName: "brief.txt",
    detectedMediaType: "text/plain",
    byteLength: bytes.length,
    contentDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  };

  await assertContractCase("FR-TOOL-004: 3D inputs are bound to assigned images and approved implementation pins", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "orchestra-scene-inputs-"));
    try {
      const images = await materializeProjectInputs({ readBytes: async () => bytes }, { workspace, projectId: "game",
        references: [{ ...reference, safeName: "profile.jpg", detectedMediaType: "image/jpeg" }],
        coordinate: { kind: "attachment" } });
      const [image] = images;
      const approved = { assetId: "aca0664e-7d1c-47d7-9ea2-54e43340be78", revision: 2, reviewVersion: 4,
        purpose: "implementation", format: "png", sha256: reference.contentDigest.slice(7) };
      const reviewed = [{ ...approved, purpose: "revision" }, { ...approved, oneShot: true },
        { ...approved, format: "wav" }, { ...approved, format: undefined }, approved];
      const inputs = sceneImageInputs(workspace, [image, reference, { ...image, detectedMediaType: "image/gif" }], reviewed);
      assert.deepEqual(inputs, [
        { assetId: attachmentId, revision: 1, format: "jpeg", sha256: approved.sha256, path: join(workspace, image.relativePath) },
        { assetId: approved.assetId, revision: 2, format: "png", sha256: approved.sha256,
          path: join(workspace, reviewedAssetDirectory(approved), "art.png") },
      ]);
      assert.deepEqual(sceneImageInputs(workspace, [], []), [], "files already present in a shared checkout grant no access");
      for (const change of [{ relativePath: "../other.png" }, { versionId: "attachment:" + "b".repeat(64) + ":v2" },
        { contentDigest: "invalid" }, { versionId: attachmentId + ":v999999999999999999999" }]) {
        assert.throws(() => sceneImageInputs(workspace, [{ ...image, ...change }], []), /REFERENCE_INVALID/u);
      }
      assert.throws(() => sceneImageInputs(workspace, [], [{ ...approved, assetId: "../escape" }]), /BINDING_INVALID/u);
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });

  await assertContractCase("ADR-069/076: materialization diagnostics use bounded opaque coordinates", () => {
    const sourceMessageId = `message:${"m".repeat(128)}`;
    const attemptId = `attempt:${"t".repeat(128)}`;
    const manager = projectInputMaterializationOperationId(
      "manager",
      sourceMessageId,
      attachmentId,
    );
    const consultant = projectInputMaterializationOperationId(
      "consultant",
      attemptId,
      attachmentId,
    );

    for (const operationId of [manager, consultant]) {
      assert.ok(operationId.length <= 128);
      assert.match(operationId, /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u);
    }
    assert.equal(
      manager,
      projectInputMaterializationOperationId(
        "manager",
        sourceMessageId,
        attachmentId,
      ),
    );
    assert.notEqual(manager, consultant);
    assert.notEqual(
      manager,
      projectInputMaterializationOperationId(
        "manager",
        `${sourceMessageId}:different`,
        attachmentId,
      ),
    );
  });

  await assertContractCase("ADR-076: manager and consultant inputs use deterministic verified relative paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-project-input-"));
    try {
      const store = {
        /** Supplies the case-specific attachment bytes or absence through the storage port. */
        async readBytes({ projectId, attachmentId: requestedId }) {
          assert.equal(projectId, "project-alpha");
          return requestedId === attachmentId ? bytes : undefined;
        },
      };
      const manager = await materializeProjectInputs(store, {
        projectId: "project-alpha",
        workspace: join(root, "manager"),
        references: [reference],
        coordinate: { kind: "message", messageId: "message:source:1" },
      });
      assert.equal(
        manager[0].relativePath,
        `inputs/message%3Asource%3A1/brief-${"a".repeat(64)}.txt`,
      );
      assert.deepEqual(
        await readFile(join(root, "manager", ...manager[0].relativePath.split("/"))),
        bytes,
      );

      const consultant = await materializeProjectInputs(store, {
        projectId: "project-alpha",
        workspace: join(root, "consultant"),
        references: [reference],
        coordinate: { kind: "attachment" },
      });
      assert.equal(
        consultant[0].relativePath,
        `inputs/attachment%3A${"a".repeat(64)}/brief-${"a".repeat(64)}.txt`,
      );
      assert.deepEqual(
        await readFile(
          join(root, "consultant", ...consultant[0].relativePath.split("/")),
        ),
        bytes,
      );

      const retried = await materializeProjectInputs(store, {
        projectId: "project-alpha",
        workspace: join(root, "consultant"),
        references: [reference],
        coordinate: { kind: "attachment" },
      });
      assert.deepEqual(retried, consultant);

      const repositoryWorkspace = join(root, "repository-workspace");
      await mkdir(join(repositoryWorkspace, ".git", "info"), { recursive: true });
      await writeFile(
        join(repositoryWorkspace, ".git", "info", "exclude"),
        "# local excludes\n",
        "utf8",
      );
      await materializeProjectInputs(store, {
        projectId: "project-alpha",
        workspace: repositoryWorkspace,
        references: [reference],
        coordinate: { kind: "attachment" },
      });
      assert.match(
        await readFile(join(repositoryWorkspace, ".git", "info", "exclude"), "utf8"),
        /^\/inputs\/$/mu,
        "repository-backed workspace inputs never enter a captured diff",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-076: same-named attachments keep distinct verified copies across retries", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-project-input-names-"));
    const otherBytes = Buffer.from("a different supplied input", "utf8");
    const otherId = `attachment:${"b".repeat(64)}`;
    const otherReference = {
      ...reference,
      attachmentId: otherId,
      versionId: `${otherId}:v1`,
      byteLength: otherBytes.length,
      contentDigest: `sha256:${createHash("sha256").update(otherBytes).digest("hex")}`,
    };
    const input = {
      projectId: "project-alpha",
      workspace: root,
      references: [reference, otherReference],
      coordinate: { kind: "message", messageId: "message:source:1" },
    };
    const store = {
      async readBytes({ attachmentId: requestedId }) {
        return requestedId === attachmentId ? bytes : requestedId === otherId ? otherBytes : undefined;
      },
    };
    try {
      const first = await materializeProjectInputs(store, input);
      assert.equal(first.length, 2);
      assert.notEqual(first[0].relativePath, first[1].relativePath);
      assert.ok(first.every((item) => item.relativePath.endsWith(".txt")));
      assert.ok(first.every((item) => item.relativePath.includes("/brief-")));
      assert.deepEqual(await readFile(join(root, ...first[0].relativePath.split("/"))), bytes);
      assert.deepEqual(await readFile(join(root, ...first[1].relativePath.split("/"))), otherBytes);
      assert.deepEqual(await materializeProjectInputs(store, input), first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-076: materialization fails closed for missing, corrupt, and modified copies", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-project-input-fail-"));
    try {
      await assert.rejects(
        materializeProjectInputs({ /** Supplies the case-specific attachment bytes or absence through the storage port. */
        async readBytes() { return undefined; } }, {
          projectId: "project-alpha",
          workspace: root,
          references: [reference],
          coordinate: { kind: "attachment" },
        }),
        /PROJECT_INPUT_ATTACHMENT_UNAVAILABLE/,
      );
      await assert.rejects(
        materializeProjectInputs({ /** Supplies the case-specific attachment bytes or absence through the storage port. */
        async readBytes() { return Buffer.from("changed"); } }, {
          projectId: "project-alpha",
          workspace: root,
          references: [reference],
          coordinate: { kind: "attachment" },
        }),
        /PROJECT_INPUT_ATTACHMENT_INTEGRITY_FAILED/,
      );
      const store = { /** Supplies the case-specific attachment bytes or absence through the storage port. */
      async readBytes() { return bytes; } };
      const [copied] = await materializeProjectInputs(store, {
        projectId: "project-alpha",
        workspace: root,
        references: [reference],
        coordinate: { kind: "attachment" },
      });
      await writeFile(join(root, ...copied.relativePath.split("/")), "tampered");
      await assert.rejects(
        materializeProjectInputs(store, {
          projectId: "project-alpha",
          workspace: root,
          references: [reference],
          coordinate: { kind: "attachment" },
        }),
        /PROJECT_INPUT_ATTACHMENT_INTEGRITY_FAILED/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-076: forged Windows device filename references fail closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-project-input-invalid-"));
    try {
      await assert.rejects(
        materializeProjectInputs({ /** Supplies the case-specific attachment bytes or absence through the storage port. */
        async readBytes() { return bytes; } }, {
          projectId: "project-alpha",
          workspace: root,
          references: [{ ...reference, safeName: "CON.txt" }],
          coordinate: { kind: "attachment" },
        }),
        /PROJECT_INPUT_ATTACHMENT_REFERENCE_INVALID/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
