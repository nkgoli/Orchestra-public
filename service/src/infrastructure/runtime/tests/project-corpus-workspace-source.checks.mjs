/** Corpus contracts for committed Git content, immutable attachments and bound repository lookup. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  CompositeProjectCorpusSource,
  GitProjectCorpusRepository,
  ProjectCorpusWorkspaceSource,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { ManagerContextBridgeService } from "../../../../dist/application/index.js";
import { readGitBlobBatches } from "../../../../dist/infrastructure/runtime/git-blob-batch.js";

/** Verify source selection, citation integrity and branch-pinned reads using fake attachments and temporary Git repositories. */
export async function verifyContract() {

  /** Hash exact fixture bytes for attachment and corpus identity checks. */
  const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

  /** Keep source observation time fixed unless a case explicitly advances it. */
  const now = () => "2026-08-31T12:00:00.000Z";
  const execute = promisify(execFile);

  await assertContractCase("ADR-230/FR-GIT-001: blob batches retain exact bytes and reject truncated or mismatched objects", async () => {
    const bytes = Buffer.from("hello\0world\nπ\n", "utf8"), objectId = "a".repeat(40);
    const files = Array.from({ length: 600 }, () => ({ objectId, sizeBytes: bytes.length }));
    let calls = 0, received = 0;
    for await (const result of readGitBlobBatches(files, async (input, limit) => {
      calls++;
      const names = input.toString().trim().split("\n");
      assert.ok(names.length <= 256);
      const output = Buffer.concat(names.map((name) => Buffer.concat([Buffer.from(`${name} blob ${bytes.length}\n`), bytes, Buffer.from("\n")])));
      assert.ok(output.length <= limit);
      return output;
    })) { assert.deepEqual(result.bytes, bytes); received++; }
    assert.equal(received, 600); assert.equal(calls, 3);
    for (const output of [Buffer.from(`${objectId} missing\n`), Buffer.from(`${objectId} blob ${bytes.length}\nshort`),
      Buffer.concat([Buffer.from(`${"b".repeat(40)} blob ${bytes.length}\n`), bytes, Buffer.from("\n")])]) {
      await assert.rejects(async () => { for await (const _result of readGitBlobBatches(files.slice(0, 1), async () => output)) {} }, /GIT_BLOB_BATCH_INVALID/);
    }
  });

  await assertContractCase("FR-GIT-001: prerequisite reads stay on the admitted commits across search, citation and fetch", async () => {
    const pins = ["a", "b"].map(name => ({ workItemId: name, candidateId: "candidate:" + name, commitSha: name.repeat(40) }));
    const authority = { projectId: "p", repositoryScope: "project", findingsSources: [...pins, pins[0]] };
    const reader = new ProjectCorpusWorkspaceSource({ now, digest,
      projectRepository: async (_, pin) => ({ root: "private", targetRef: pin?.commitSha ?? "main" }),
      repository: {
        snapshot: async (root, revision) => ({ revision, createdAt: now(), files: [
          { relativePath: "a.ts", blobHash: "d".repeat(40), body: revision }] }),
        read: async ({ revision }) => revision,
      },
    });
    const docs = await reader.list(authority, ["repository"]);
    assert.deepEqual(docs.map(doc => doc.body).sort(), pins.map(pin => pin.commitSha));
    for (const { reference, body } of docs) assert.equal((await reader.resolve(authority, reference)).body, body);
    const old = { ...docs[0].reference, locator: { ...docs[0].reference.locator, revision: "f".repeat(40) } };
    assert.equal(await reader.resolve(authority, old), undefined);
    assert.equal(await reader.verifyRepositoryReference(authority, old.locator), undefined);
    const missing = new ProjectCorpusWorkspaceSource({ now, digest, projectRepository: async () => ({ root: "live", targetRef: "main" }) });
    assert.deepEqual((await missing.collect(authority, ["repository"])).unavailableSources,
      [{ sourceKind: "repository", reasonCode: "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" }]);
  });

  const attachments = [
    attachment("attachment:a", "notes.txt", "text/plain", "alpha attachment"),
    attachment("attachment:b", "browser-capture-research.txt", "text/plain", "sealed browser research"),
    attachment("attachment:c", "evidence-run.evidence.txt", "text/plain", "verified evidence body"),
    attachment("attachment:d", "artifact-result.artifact.md", "text/plain", "immutable artifact body"),
    attachment(
      "attachment:e",
      "research.pdf",
      "application/pdf",
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n" +
        "4 0 obj\n<< /Length 37 >>\nstream\nBT (sealed pdf research) Tj ET\nendstream\nendobj\n%%EOF",
    ),
  ];

  /** Create UTF-8 attachment bytes and their immutable version, size and digest reference. */
  function attachment(id, safeName, detectedMediaType, body) {
    const bytes = Buffer.from(body, "utf8");
    return {
      reference: {
        attachmentId: id,
        versionId: `${id}:v1`,
        safeName,
        detectedMediaType,
        byteLength: bytes.byteLength,
        contentDigest: digest(bytes),
      },
      bytes,
    };
  }

  await assertContractCase("ADR-121/FR-ART-001: assigned repository and immutable Task inputs cover every non-aggregate source family", async () => {
    const bytesById = new Map(attachments.map(({ reference, bytes }) => [reference.attachmentId, bytes]));
    const source = new ProjectCorpusWorkspaceSource({
      now,
      digest,
      repository: {

        /** Require the assigned attempt root and expose one committed source file. */
        async snapshot(root) {
          assert.equal(root, "C:\\attempt");
          return {
            revision: "a".repeat(40),
            createdAt: "2026-08-31T11:00:00.000Z",
            files: [{
              relativePath: "src/example.ts",
              blobHash: "b".repeat(40),
              body: "export function exactSymbol() { return 'alpha'; }\n",
            }],
          };
        },

        /** Return the exact source body used by the synthetic committed snapshot. */
        async read() {
          return "export function exactSymbol() { return 'alpha'; }\n";
        },
      },
      attachments: {
        /** Resolve admitted attachment IDs to their original bytes. */
        async readBytes({ attachmentId }) {
          return bytesById.get(attachmentId);
        },
      },
    });
    const authority = {
      tenantId: "tenant:1",
      projectId: "project:1",
      workItemId: "task:1",
      logicalAgentId: "agent:1",
      attemptId: "attempt:1",
      classifications: ["internal"],
      workspaceRoot: "C:\\attempt",
      inputAttachments: attachments.map(({ reference }) => reference),
    };
    const documents = await source.list(authority);
    assert.deepEqual(
      [...new Set(documents.map(({ reference }) => reference.sourceKind))].sort(),
      ["artifact", "attachment", "browserCapture", "evidence", "pdf", "repository"],
    );
    const repository = documents.find(({ reference }) => reference.sourceKind === "repository");
    assert.equal(repository.reference.locator.kind, "repository");
    assert.deepEqual(repository.symbols, ["exactSymbol"]);
    const pdf = documents.find(({ reference }) => reference.sourceKind === "pdf");
    assert.equal(pdf.body, "sealed pdf research");
    assert.equal(pdf.reference.contentHash, attachments.at(-1).reference.contentDigest);
    assert.equal(pdf.bodyHash, digest(pdf.body));
    assert.deepEqual(pdf.reference.locator, {
      kind: "page",
      artifactGeneration: attachments.at(-1).reference.versionId,
      page: 1,
    });
    assert.deepEqual(await source.resolve(authority, repository.reference), repository);
    assert.deepEqual(await source.lanes(authority), {
      available: ["lexical", "metadata", "embedding", "symbol"],
      unavailable: [],
      versions: ["lexical:v1", "metadata:v1", "embedding:hash64-v1", "symbol:verified-declaration-v1"],
    });
  });

  await assertContractCase("ADR-124/MEM-101: memory-only search does not require a usable Git HEAD", async () => {
    let repositorySnapshots = 0;
    let attachmentReads = 0;
    const source = new ProjectCorpusWorkspaceSource({
      now,
      digest,
      repository: {

        /** Fail if memory-only retrieval touches the repository. */
        async snapshot() {
          repositorySnapshots += 1;
          throw new Error("git rev-parse HEAD failed");
        },

        /** Provide no repository body for the memory-only case. */
        async read() {
          return undefined;
        },
      },
      attachments: {

        /** Count any unexpected attachment read during memory-only retrieval. */
        async readBytes() {
          attachmentReads += 1;
          return undefined;
        },
      },
    });
    const authority = {
      tenantId: "tenant:1",
      projectId: "project:empty",
      workItemId: "task:1",
      logicalAgentId: "agent:1",
      attemptId: "attempt:1",
      classifications: ["internal"],
      workspaceRoot: "C:\\empty-project-without-head",
      inputAttachments: [attachments[0].reference],
    };

    assert.deepEqual(await source.list(authority, ["projectMemory"]), []);
    assert.equal(repositorySnapshots, 0);
    assert.equal(attachmentReads, 0);
  });

  await assertContractCase("ADR-121/NFR-SEC-001: attachment drift is unavailable instead of indexed", async () => {
    const reference = attachment("attachment:z", "notes.txt", "text/plain", "expected").reference;
    const source = new ProjectCorpusWorkspaceSource({
      now,
      digest,
      repository: { /** Reject repository access in this attachment-only case. */
      async snapshot() { throw new Error("not used"); }, /** Provide no repository content in the attachment-drift case. */
      async read() { return undefined; } },
      attachments: { /** Return bytes that disagree with the admitted attachment digest. */
      async readBytes() { return Buffer.from("tampered"); } },
    });
    assert.deepEqual(await source.list({
      tenantId: "tenant:1", projectId: "project:1", workItemId: "task:1",
      logicalAgentId: "agent:1", attemptId: "attempt:1", classifications: ["internal"],
      inputAttachments: [reference],
    }), []);
  });

  await assertContractCase("ADR-121/FR-MEM-009: attachment citations survive time but not project-byte deletion", async () => {
    const admitted = attachment("attachment:deletion", "notes.txt", "text/plain", "durable citation");
    let currentBytes = admitted.bytes;
    let observedAt = "2026-08-31T12:00:00.000Z";
    const source = new ProjectCorpusWorkspaceSource({
      now: () => observedAt,
      digest,
      repository: { /** Reject repository access while testing attachment citation lifetime. */
      async snapshot() { throw new Error("not used"); }, /** Provide no repository content in the citation-lifetime case. */
      async read() { return undefined; } },
      attachments: { /** Expose the current attachment bytes, including deletion after citation creation. */
      async readBytes() { return currentBytes; } },
    });
    const authority = {
      tenantId: "tenant:1", projectId: "project:1", workItemId: "task:1",
      logicalAgentId: "agent:1", attemptId: "attempt:1", classifications: ["internal"],
      inputAttachments: [admitted.reference],
    };
    const [document] = await source.list(authority);
    observedAt = "2026-09-01T12:00:00.000Z";
    assert.deepEqual(await source.resolve(authority, document.reference), document);
    currentBytes = undefined;
    assert.equal(await source.resolve(authority, document.reference), undefined);
    assert.deepEqual(await source.list(authority), []);
  });

  await assertContractCase("ADR-121: composite source rejects identity collisions", async () => {
    const document = {
      reference: {
        sourceId: "corpus-source:collision", sourceKind: "attachment", canonicalObjectId: "attachment:x",
        sourceVersion: "v1", contentHash: digest("one"), artifactRef: "attachment:x",
        provenanceRef: "task-input:x", classification: "internal", locality: "project:1",
        locator: { kind: "document", documentId: "attachment:x", versionId: "v1" },
        sourceCreatedAt: now(), observedAt: now(), adapterVersion: "fixture:v1",
        parserVersion: "fixture:v1", standing: "current",
      },
      body: "one",
      bodyHash: digest("one"),
    };
    const first = { /** Expose the first document under the shared source identity. */
    async list() { return [document]; }, /** Resolve the original document for the collision fixture. */
    async resolve() { return document; } };
    const second = { /** Reuse the source identity with different bytes to provoke a collision. */
    async list() { return [{ ...document, body: "two" }]; }, /** Leave the conflicting source unresolved. */
    async resolve() { return undefined; } };
    const composite = new CompositeProjectCorpusSource([first, second]);
    await assert.rejects(composite.list({ projectId: "project:1" }), /PROJECT_CORPUS_SOURCE_COLLISION/u);
  });

  await assertContractCase("ADR-124/MEM-101: composite source preserves the requested source kinds", async () => {
    const observed = [];
    const first = {

      /** Record which source families the composite forwards to its first adapter. */
      async list(_authority, sourceKinds) { observed.push(sourceKinds); return []; },

      /** Return no document from the first source-filter probe. */
      async resolve() { return undefined; },
    };
    const second = {

      /** Record which source families the composite forwards to its second adapter. */
      async list(_authority, sourceKinds) { observed.push(sourceKinds); return []; },

      /** Return no document from the second source-filter probe. */
      async resolve() { return undefined; },
    };
    const composite = new CompositeProjectCorpusSource([first, second]);

    assert.deepEqual(await composite.list({ projectId: "project:1" }, ["projectMemory"]), []);
    assert.deepEqual(observed, [["projectMemory"], ["projectMemory"]]);
  });

  await assertContractCase("ADR-438/FR-GIT-001/FR-MEM-009: pinned source lookup bypasses whole-tree indexing and keeps exact blob custody", verifyPinnedRepositoryLookup);

  await assertContractCase("ADR-121/FR-GIT-001: production repository adapter reads only exact committed blobs", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-corpus-git-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await execute("git", ["init", root]);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "tracked.ts"), "export function committedSymbol() { return 1; }\n", "utf8");
    await execute("git", ["-C", root, "add", "src/tracked.ts"]);
    await execute("git", [
      "-C", root, "-c", "user.name=Orchestra Test", "-c", "user.email=test@example.invalid",
      "commit", "-m", "fixture",
    ], {
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-08-31T11:00:00Z",
        GIT_COMMITTER_DATE: "2026-08-31T11:00:00Z",
      },
    });
    await writeFile(join(root, "src", "tracked.ts"), "dirty working copy must not enter corpus\n", "utf8");
    await writeFile(join(root, "src", "untracked.ts"), "untracked must not enter corpus\n", "utf8");
    const repository = new GitProjectCorpusRepository();
    const snapshot = await repository.snapshot(root);
    assert.equal(snapshot.files.length, 1);
    assert.equal(snapshot.files[0].relativePath, "src/tracked.ts");
    assert.match(snapshot.files[0].body, /committedSymbol/u);
    assert.doesNotMatch(snapshot.files[0].body, /dirty working copy/u);
    assert.equal(await repository.read({
      workspaceRoot: root,
      revision: snapshot.revision,
      blobHash: snapshot.files[0].blobHash,
      relativePath: snapshot.files[0].relativePath,
    }), snapshot.files[0].body);
  });

  await assertContractCase("ADR-230/PM-124/MEM-101: solo Manager reads the bound branch from a non-Git conversation without GitHub", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-corpus-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repositoryRoot = join(root, "repository"), conversationRoot = join(root, "conversation");
    await mkdir(conversationRoot);
    await execute("git", ["init", "--initial-branch=main", repositoryRoot]);
    /** Run Git in this case's temporary repository with a fixture author identity. */
    const git = (args) => execute("git", ["-C", repositoryRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
    await writeFile(join(repositoryRoot, "app.ts"), "export const panel = 'central';\n");
    await git(["add", "."]); await git(["commit", "-m", "fixture"]);
    await git(["checkout", "-b", "unrelated"]);
    await writeFile(join(repositoryRoot, "app.ts"), "export const panel = 'unrelated';\n");
    await git(["commit", "-am", "unrelated branch"]);
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => "solo", digest,
      isCurrent: async () => true,
      capabilities: { issue: () => ({ bearerToken: "test-token", tokenDigest: "test-token" }), matches: (a, b) => a === b } });
    const session = bridge.provision({ projectId: "project:solo", projectRevision: 1, agentId: "manager:solo",
      workspaceRoot: conversationRoot, runtimeKind: "codex-cli", configuredModel: "fixture" });
    await bridge.activate(session.subjectId, { sourceMessageId: "message:solo", attemptId: "attempt:solo",
      contextReceiptId: "receipt:solo", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const { corpus: authority } = await bridge.authority(session.subjectId);
    assert.equal(authority.workspaceRoot, undefined);
    let available = true, lookups = 0;
    const source = new ProjectCorpusWorkspaceSource({ now, digest, attachments: { readBytes: async () => undefined },
      projectRepository: async (projectId) => { lookups++; assert.equal(projectId, "project:solo");
        return available ? { root: repositoryRoot, targetRef: "refs/heads/main" } : undefined; } });
    const composite = new CompositeProjectCorpusSource([source]);
    const documents = await composite.list(authority, ["repository"]);
    assert.equal(documents.length, 1);
    assert.match(documents[0].body, /central/);
    assert.equal((await composite.resolve(authority, documents[0].reference)).body, documents[0].body);
    assert.ok(await composite.verifyRepositoryReference(authority, documents[0].reference.locator));
    available = false;
    const priorLookups = lookups;
    assert.deepEqual(await composite.collect(authority, ["projectMemory"]), { documents: [], unavailableSources: [] });
    assert.equal(lookups, priorLookups, "memory-only search never opens Git");
    const partial = await composite.collect(authority);
    assert.deepEqual(partial.unavailableSources, [{ sourceKind: "repository", reasonCode: "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" }]);
    await assert.rejects(composite.list(authority, ["repository"]), /PROJECT_CORPUS_REPOSITORY_UNAVAILABLE/);
    await assert.rejects(composite.resolve(authority, documents[0].reference), /PROJECT_CORPUS_REPOSITORY_UNAVAILABLE/);
  });

  await assertContractCase("ADR-230/FR-MEM-009: batch corpus reads exceed the old 2,000-file limit and invalidate on branch movement", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-corpus-batch-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await execute("git", ["init", root]);
    /** Run Git in this case's temporary repository with a fixture author identity. */
    const git = (args) => execute("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
    for (let index = 0; index < 2_159; index++) await writeFile(join(root, `file-${index}.ts`), `export const value${index} = ${index};\n`);
    await git(["add", "."]); await git(["commit", "-m", "fixture"]);
    const repository = new GitProjectCorpusRepository();
    const first = await repository.snapshot(root);
    assert.equal(first.files.length, 2_159);
    const unchanged = await repository.snapshot(root);
    assert.deepEqual(unchanged, first);
    unchanged.files[0].body = "caller mutation";
    assert.notEqual((await repository.snapshot(root)).files[0].body, "caller mutation");
    await writeFile(join(root, "file-0.ts"), "export const updated = true;\n");
    await git(["commit", "-am", "advance"]);
    const advanced = await repository.snapshot(root);
    assert.notEqual(advanced.revision, first.revision);
    assert.match(advanced.files.find((file) => file.relativePath === "file-0.ts").body, /updated/);
    const pinned = await repository.snapshot(root, first.revision);
    assert.deepEqual(pinned, first);
  });

  await assertContractCase("ADR-121/NFR-SEC-001: only a resolved object name reaches rev-parse", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-corpus-revsyntax-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await execute("git", ["init", root]);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "tracked.ts"), "export const committed = 1;\n", "utf8");
    await writeFile(join(root, "secrets.env"), "TOKEN=committed-but-not-a-corpus-file\n", "utf8");
    await execute("git", ["-C", root, "add", "src/tracked.ts", "secrets.env"]);
    await execute("git", [
      "-C", root, "-c", "user.name=Orchestra Test", "-c", "user.email=test@example.invalid",
      "commit", "-m", "fixture",
    ], {
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-08-31T11:00:00Z",
        GIT_COMMITTER_DATE: "2026-08-31T11:00:00Z",
      },
    });
    const repository = new GitProjectCorpusRepository();
    const snapshot = await repository.snapshot(root);
    const pinned = snapshot.files.find(({ relativePath }) => relativePath === "src/tracked.ts");
    assert.ok(pinned, "the committed source file is in the snapshot");
    // The snapshot never admits a non-source extension, so the read path must not either.
    assert.equal(snapshot.files.some(({ relativePath }) => relativePath === "secrets.env"), false);

    // Stage an edit so the index and the commit hold different blobs for the same path.
    await writeFile(join(root, "src", "tracked.ts"), "export const staged = 2;\n", "utf8");
    await execute("git", ["-C", root, "add", "src/tracked.ts"]);

    const stagedBlob = (await execute("git", ["-C", root, "rev-parse", ":0:src/tracked.ts"]))
      .stdout.trim();
    assert.notEqual(stagedBlob, pinned.blobHash, "the index really does differ from the commit");

    // `:0` selects the mutable index. Supplying it as the revision must be refused, not
    // served while the citation still claims a pinned immutable revision.
    assert.equal(await repository.read({
      workspaceRoot: root,
      revision: ":0",
      blobHash: stagedBlob,
      relativePath: "src/tracked.ts",
    }), undefined);

    for (const revision of ["HEAD", "HEAD@{0}", "-c", `${snapshot.revision}^{commit}`]) {
      assert.equal(await repository.read({
        workspaceRoot: root,
        revision,
        blobHash: pinned.blobHash,
        relativePath: "src/tracked.ts",
      }), undefined, revision);
    }

    for (const relativePath of ["../secrets.env", "/etc/passwd", "src/../secrets.env", "secrets.env"]) {
      assert.equal(await repository.read({
        workspaceRoot: root,
        revision: snapshot.revision,
        blobHash: pinned.blobHash,
        relativePath,
      }), undefined, relativePath);
    }

    // The pinned commit still reads exactly as before.
    assert.equal(await repository.read({
      workspaceRoot: root,
      revision: snapshot.revision,
      blobHash: pinned.blobHash,
      relativePath: "src/tracked.ts",
    }), pinned.body);
  });
}

/** Read one requested file from an unmerged commit without changing the empty root checkout or indexing its tree. */
export async function verifyPinnedRepositoryLookup(t) {
  const execute = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), "orchestra-corpus-pinned-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execute("git", ["init", "--initial-branch=source", root]);
  /** Run fixture Git with local identity; all repository writes finish before the read assertions. */
  const git = (args) => execute("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
  await mkdir(join(root, "src"));
  const body = "export function pinnedClient() { return 'committed'; }\n" +
    "// committed detail remains available at the pinned revision.\n".repeat(3_600);
  assert.ok(Buffer.byteLength(body) > 200 * 1_024 && Buffer.byteLength(body) < 240 * 1_024);
  await writeFile(join(root, "src", "client.ts"), body);
  await writeFile(join(root, "src", "oversized.ts"), "x".repeat(240 * 1_024 + 1));
  await writeFile(join(root, "src", "binary.ts"), Buffer.from([0, 1, 2]));
  await writeFile(join(root, "src", "invalid-utf8.ts"), Buffer.from([0xc3, 0x28]));
  await writeFile(join(root, "secrets.env"), "not a supported source file");
  await git(["add", "."]);
  const blobHash = (await git(["rev-parse", ":0:src/client.ts"])).stdout.trim();
  await git(["update-index", "--add", "--cacheinfo", `120000,${blobHash},src/link.ts`]);
  await git(["update-index", "--add", "--cacheinfo", `100755,${blobHash},src/executable.ts`]);
  await git(["commit", "-m", "unmerged source fixture"]);
  const revision = (await git(["rev-parse", "HEAD"])).stdout.trim();
  const treeHash = (await git(["rev-parse", "HEAD^{tree}"])).stdout.trim();
  await git(["checkout", "--orphan", "main"]);
  await git(["rm", "-rf", "."]);
  await git(["commit", "--allow-empty", "-m", "empty root fixture"]);
  const before = {
    head: (await git(["rev-parse", "HEAD"])).stdout,
    index: (await git(["ls-files", "--stage"])).stdout,
    refs: (await git(["show-ref"])).stdout,
    status: (await git(["status", "--porcelain=v1", "--untracked-files=all"])).stdout,
  };
  assert.equal(before.index, "");
  assert.notEqual(before.head.trim(), revision);
  await assert.rejects(git(["merge-base", "--is-ancestor", revision, "HEAD"]));
  const repository = new GitProjectCorpusRepository({
    /** Deliberately make this tree too large for indexing while retaining a normal byte bound. */
    value: (name) => name === "repositoryFiles" ? 1 : 64,
  });
  await assert.rejects(repository.snapshot(root, revision), /PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED/);
  const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
  const source = new ProjectCorpusWorkspaceSource({
    now: () => "2026-10-23T12:00:00.000Z", digest, repository,
    attachments: { readBytes: async () => undefined },
    projectRepository: async () => ({ root, targetRef: "refs/heads/main" }),
  });
  const authority = { tenantId: "tenant:1", projectId: "project:pinned", workItemId: "task:read",
    logicalAgentId: "agent:read", attemptId: "attempt:read", classifications: ["internal"],
    repositoryScope: "project", workspaceRoot: join(root, "empty-task-scratch") };
  const selector = { kind: "repository", revision, relativePath: "src/client.ts", startLine: 1, endLine: 1 };
  const document = await source.verifyRepositoryReference(authority, selector);
  assert.ok(document, "a pinned file can be verified without a caller-supplied blob hash or repository snapshot");
  assert.deepEqual(document.reference.locator, { ...selector, blobHash });
  assert.equal(document.reference.artifactRef, `repository-blob:${blobHash}`);
  assert.equal(document.body, body.split("\n")[0]);
  assert.equal(document.reference.contentHash, digest(body));
  assert.deepEqual(await source.resolve(authority, document.reference), document);
  assert.deepEqual(await source.verifyRepositoryReference(authority, { ...selector, blobHash }), document);
  assert.equal((await source.verifyRepositoryReference(authority, { ...selector, relativePath: "src/executable.ts" })).body, document.body);
  const wrongHash = blobHash === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
  assert.equal(await source.verifyRepositoryReference(authority, { ...selector, blobHash: wrongHash }), undefined);
  for (const wrongRevision of ["HEAD", revision.slice(0, 12), "f".repeat(40), blobHash, treeHash]) {
    assert.equal(await source.verifyRepositoryReference(authority, { ...selector, revision: wrongRevision }), undefined, wrongRevision);
  }
  for (const relativePath of ["src/missing.ts", "../src/client.ts", "src/../src/client.ts", "src/*.ts",
    "src/link.ts", "src/oversized.ts", "src/binary.ts", "src/invalid-utf8.ts", "secrets.env", "src"]) {
    assert.equal(await source.verifyRepositoryReference(authority, { ...selector, relativePath }), undefined, relativePath);
  }
  assert.equal(await repository.read({ workspaceRoot: root, revision, relativePath: "src/link.ts", blobHash }), undefined);
  assert.equal(await source.verifyRepositoryReference(authority, { ...selector, startLine: 0 }), undefined);
  assert.equal(await source.verifyRepositoryReference(authority, { ...selector, endLine: 4_100 }), undefined);
  assert.equal(await source.verifyRepositoryReference(authority, { ...selector, endLine: 3_601 }), undefined, "selected body remains bounded to 64 KiB");
  assert.equal(await source.verifyRepositoryReference(authority, { ...selector, symbol: "missingSymbol" }), undefined);
  assert.ok(await source.verifyRepositoryReference(authority, { ...selector, symbol: "pinnedClient" }));
  assert.deepEqual({
    head: (await git(["rev-parse", "HEAD"])).stdout,
    index: (await git(["ls-files", "--stage"])).stdout,
    refs: (await git(["show-ref"])).stdout,
    status: (await git(["status", "--porcelain=v1", "--untracked-files=all"])).stdout,
  }, before, "source lookup and citation fetch never change root refs, index or working files");
}
