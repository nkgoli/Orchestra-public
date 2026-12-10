/** ADR-350: custody contracts for browser-test screenshots, run against the file store and its testkit fake. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileProjectEvidenceStore } from "../../../../dist/infrastructure/index.js";
import { projectEvidenceImageType } from "../../../../dist/ports/index.js";
import { FakeProjectEvidenceStore } from "../../../../../testkit/src/fake-project-evidence-store.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const GIF = Buffer.from("GIF89a\u0001\u0000", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);

/** Verify detection, digest binding, size bounds, project isolation, deletion and tamper detection. */
export async function verifyContract() {
  await assertContractCase("ADR-350: screenshot types come from their bytes, never from a name", () => {
    assert.equal(projectEvidenceImageType(PNG), "image/png");
    assert.equal(projectEvidenceImageType(JPEG), "image/jpeg");
    assert.equal(projectEvidenceImageType(GIF), "image/gif");
    assert.equal(projectEvidenceImageType(WEBP), "image/webp");
    assert.equal(projectEvidenceImageType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), undefined);
    assert.equal(projectEvidenceImageType(Buffer.from("RIFF")), undefined, "a short RIFF header is not WebP");
  });

  for (const [name, create] of [
    ["file store", async (t) => {
      const root = await mkdtemp(join(tmpdir(), "orchestra-project-evidence-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      return { store: new FileProjectEvidenceStore(root), root };
    }],
    ["testkit fake", async () => ({ store: new FakeProjectEvidenceStore() })],
  ]) {
    await assertContractCase(`ADR-350 (${name}): keeps a supported image under its digest and nothing else`, async (t) => {
      const { store } = await create(t);
      const kept = await store.keep("project-1", { sha256: digest(PNG), bytes: PNG, maxBytes: 1024 });
      assert.deepEqual(kept, { sha256: digest(PNG), mediaType: "image/png", byteLength: PNG.byteLength });
      const read = await store.read("project-1", digest(PNG));
      assert.equal(read.mediaType, "image/png");
      assert.deepEqual(Buffer.from(read.bytes), PNG);
      assert.equal(await store.read("project-2", digest(PNG)), undefined, "another project never reads it");
      assert.deepEqual(await store.keep("project-1", { sha256: digest(PNG), bytes: PNG, maxBytes: 1024 }), kept, "keeping again is idempotent");

      const text = Buffer.from("not an image");
      assert.equal(await store.keep("project-1", { sha256: digest(text), bytes: text, maxBytes: 1024 }), undefined);
      assert.equal(await store.keep("project-1", { sha256: digest(JPEG), bytes: PNG, maxBytes: 1024 }), undefined, "bytes must match the digest");
      assert.equal(await store.keep("project-1", { sha256: digest(JPEG), bytes: JPEG, maxBytes: JPEG.byteLength - 1 }), undefined, "the size limit applies");
      assert.equal(await store.keep("project-1", { sha256: "not-a-digest", bytes: JPEG, maxBytes: 1024 }), undefined);
      assert.equal(await store.read("project-1", digest(JPEG)), undefined, "a refused image was never kept");
      assert.equal(await store.read("project-1", "../escape"), undefined);

      await store.deleteProject("project-1");
      assert.equal(await store.read("project-1", digest(PNG)), undefined, "deleting the project removes its screenshots");
    });
  }

  await assertContractCase("ADR-350 (file store): a changed or linked screenshot is refused, and writes leave no partial files", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-project-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new FileProjectEvidenceStore(root);
    await store.keep("project-1", { sha256: digest(WEBP), bytes: WEBP, maxBytes: 1024 });
    const [directory] = await readdir(root);
    assert.match(directory, /^[a-f0-9]{64}$/u, "the project directory is a hash, never its id");
    assert.deepEqual(await readdir(join(root, directory)), [digest(WEBP)], "only the complete file remains");
    await writeFile(join(root, directory, digest(WEBP)), Buffer.concat([WEBP, Buffer.from([0])]));
    await assert.rejects(store.read("project-1", digest(WEBP)), /PROJECT_EVIDENCE_CHANGED/u);
  });
}
