/** Filesystem custody contracts for admitted chat inputs and immutable Markdown reports. */

import { FileProjectReportStore } from "../../../../dist/infrastructure/index.js";
import { FakeProjectReportStore } from "../../../../../testkit/src/fake-project-report-store.mjs";
import { readFile, writeFile, readdir } from "node:fs/promises";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileProjectInputAttachmentStore,
} from "../../../../dist/infrastructure/project-input-attachments/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify attachment screening, actor and project scope, idempotency, deletion and report tamper detection. */
export async function verifyContract() {

  /** Create an attachment vault under an owned temporary directory and register its cleanup. */
  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-project-inputs-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    return new FileProjectInputAttachmentStore(root);
  }

  await assertContractCase("UI-163: admitted chat bytes become immutable project-scoped references", async (t) => {
    const store = await fixture(t);
    const admitted = await store.admit({
      projectId: "project-1",
      sourceActorId: "human-1",
      idempotencyKey: "upload-1",
      displayName: "requirements.md",
      declaredMediaType: "text/markdown",
      bytes: new TextEncoder().encode("# Requirements\n"),
      createdAt: "2026-08-01T12:00:00.000Z",
    });
    assert.equal(admitted.safeName, "requirements.md");
    assert.equal((await store.list("project-1", "human-1"))[0].attachmentId, admitted.attachmentId);
    assert.deepEqual(await store.list("project-1", "other"), []);
    assert.deepEqual(await store.list("empty-project", "human-1"), []);
    assert.match(admitted.contentDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(
      await store.resolveForMessage({
        projectId: "project-1",
        sourceActorId: "human-1",
        attachmentIds: [admitted.attachmentId],
      }),
      [{
        attachmentId: admitted.attachmentId,
        versionId: admitted.versionId,
        safeName: admitted.safeName,
        detectedMediaType: admitted.detectedMediaType,
        byteLength: admitted.byteLength,
        contentDigest: admitted.contentDigest,
      }],
    );
    assert.equal(
      new TextDecoder().decode(await store.readBytes({
        projectId: "project-1",
        attachmentId: admitted.attachmentId,
      })),
      "# Requirements\n",
    );
  });

  await assertContractCase("UI-163/ADR-336: programs stay out; archives, HTML, SVG, other formats and contradictory files are kept as plain files", async (t) => {
    const store = await fixture(t);
    const admit = (displayName, bytes) => store.admit({
      projectId: "project-1",
      sourceActorId: "human-1",
      idempotencyKey: `upload-${displayName}`,
      displayName,
      bytes,
      createdAt: "2026-08-01T12:00:00.000Z",
    });
    for (const displayName of ["payload.exe", "setup.MSI", "run.ps1", "shortcut.lnk", "page.hta"]) {
      await assert.rejects(admit(displayName, new Uint8Array([1, 2, 3])), { message: "ATTACHMENT_TYPE_REFUSED" });
    }
    // P10REVIEW-01: the rest of what Outlook blocks outright, and shell files that act when opened.
    for (const displayName of ["guide.chm", "launch.application", "launch.appref-ms", "console.msc", "widget.gadget", "explorer.scf",
      "app.xbap", "settings.settingcontent-ms", "setup.inf", "page.sct", "script.vb", "script.ws", "component.wsc", "transform.mst",
      "disk.iso", "disk.img", "disk.vhd", "disk.VHDX", "files.cab", "addin.xll", "sandbox.wsb", "tool.pyw", "module.ps1xml",
      "shell.psc1", "monad.msh", "theme.theme", "start.jnlp", "found.library-ms"]) {
      await assert.rejects(admit(displayName, new Uint8Array([1, 2, 3])), { message: "ATTACHMENT_TYPE_REFUSED" }, displayName);
    }
    // Source code stays readable text, as before.
    assert.equal((await admit("game.js", Buffer.from("export const speed = 3;\n"))).detectedMediaType, "text/plain");
    assert.equal((await admit("tools.py", Buffer.from("print('ready')\n"))).detectedMediaType, "text/plain");
    const kept = [
      ["page.html", Buffer.from("<script>alert(1)</script>")],
      ["image.svg", Buffer.from("<svg onload=\"alert(1)\"/>")],
      ["assets.zip", Buffer.from("PK\u0003\u0004ordinary-archive")],
      // An archive merely renamed to an office document, and a PNG name over other bytes.
      ["not-a-document.docx", Buffer.from("PK\u0003\u0004ordinary-archive")],
      ["not-an-image.png", Buffer.from("plain bytes")],
      ["jump.wav", Buffer.from("RIFF....WAVEfmt ")],
      // UTF-16 text from Notepad carries NUL bytes; Latin-1 text is not UTF-8.
      ["notes.txt", Buffer.from("\uFEFFnotes", "utf16le")],
      ["scores.csv", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])],
    ];
    for (const [displayName, bytes] of kept) {
      const admitted = await admit(displayName, bytes);
      assert.equal(admitted.detectedMediaType, "application/octet-stream", displayName);
      assert.equal(admitted.safeName, displayName);
      assert.deepEqual(Buffer.from(await store.readBytes({ projectId: "project-1", attachmentId: admitted.attachmentId })), bytes);
    }
    assert.equal((await admit("valid.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).detectedMediaType, "image/png");
    assert.equal((await admit("plan.json", Buffer.from("{}"))).detectedMediaType, "application/json");
  });

  await assertContractCase("UI-163: Windows device filenames fail before vault admission", async (t) => {
    const store = await fixture(t);
    for (const displayName of ["CON.txt", "nul.pdf", "LPT1.md", "report."]) {
      await assert.rejects(
        store.admit({
          projectId: "project-1",
          sourceActorId: "human-1",
          idempotencyKey: `upload-${displayName}`,
          displayName,
          declaredMediaType: "text/plain",
          bytes: new TextEncoder().encode("safe text"),
          createdAt: "2026-08-01T12:00:00.000Z",
        }),
        { message: "ATTACHMENT_NAME_INVALID" },
      );
    }
  });

  await assertContractCase("UI-163: idempotency and project authorization cannot be rebound", async (t) => {
    const store = await fixture(t);
    const input = {
      projectId: "project-1",
      sourceActorId: "human-1",
      idempotencyKey: "upload-1",
      displayName: "notes.txt",
      bytes: new TextEncoder().encode("first"),
      createdAt: "2026-08-01T12:00:00.000Z",
    };
    const first = await store.admit(input);
    assert.equal((await store.admit(input)).attachmentId, first.attachmentId);
    await assert.rejects(
      store.admit({ ...input, bytes: new TextEncoder().encode("different") }),
      { message: "ATTACHMENT_IDEMPOTENCY_CONFLICT" },
    );
    await assert.rejects(
      store.resolveForMessage({
        projectId: "project-1",
        sourceActorId: "other-human",
        attachmentIds: [first.attachmentId],
      }),
      { message: "ATTACHMENT_NOT_FOUND" },
    );
  });

  await assertContractCase("MEM-105: project deletion removes only the addressed attachment tree", async (t) => {
    const store = await fixture(t);
    const first = await store.admit({
      projectId: "project-1",
      sourceActorId: "human-1",
      idempotencyKey: "upload-first",
      displayName: "first.txt",
      bytes: new TextEncoder().encode("first"),
      createdAt: "2026-08-01T12:00:00.000Z",
    });
    const second = await store.admit({
      projectId: "project-2",
      sourceActorId: "human-1",
      idempotencyKey: "upload-second",
      displayName: "second.txt",
      bytes: new TextEncoder().encode("second"),
      createdAt: "2026-08-01T12:00:00.000Z",
    });

    await store.deleteProject("project-1");
    await store.deleteProject("project-1");

    assert.equal(
      await store.readBytes({ projectId: "project-1", attachmentId: first.attachmentId }),
      undefined,
    );
    assert.equal(
      new TextDecoder().decode(
        await store.readBytes({ projectId: "project-2", attachmentId: second.attachmentId }),
      ),
      "second",
    );
  });
  await assertContractCase("MEM-101/PM-133: Markdown report custody survives restart, detects tampering and scopes deletion", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "project-reports-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const real = new FileProjectReportStore(root);
    for (const store of [real, new FakeProjectReportStore()]) {
      const reference = await store.write("one", "# Findings\n\nA repeatable observation.");
      assert.deepEqual(await store.write("one", "# Findings\n\nA repeatable observation."), reference);
      assert.equal(await store.read("one", reference), "# Findings\n\nA repeatable observation.");
      await assert.rejects(store.read("other", reference));
      await store.write("two", "# Findings\n\nA repeatable observation.");
      await store.deleteProject("one");
      await assert.rejects(store.read("one", reference));
      assert.match(await store.read("two", reference), /observation/);
    }
    const directory = await real.ensureProject("empty");
    assert.deepEqual(await readdir(directory), []);
    const concurrent = await Promise.all(Array.from({ length: 20 }, () => real.write("shared", "# Concurrent\nSame report.")));
    assert.ok(concurrent.every(ref => ref.sha256 === concurrent[0].sha256));
    assert.equal((await readdir(await real.ensureProject("shared"))).length, 1);
    const saved = await real.write("persisted", "# Durable\nEvidence survives restart.");
    assert.match(await new FileProjectReportStore(root).read("persisted", saved), /restart/);
    const path = join(await real.ensureProject("persisted"), saved.sha256 + ".md");
    assert.match(await readFile(path, "utf8"), /restart/);
    await writeFile(path, "tampered");
    await assert.rejects(real.read("persisted", saved), /PROJECT_REPORT_CHANGED/);
    await assert.rejects(real.read("persisted", { ...saved, path: "../elsewhere.md" }), /PROJECT_REPORT_REFERENCE_INVALID/);
  });

}
