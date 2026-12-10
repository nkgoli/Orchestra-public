/** Checks that the artifact catalog's pages and reads match the Code tab's wire contract, which admits what the service projects (ADR-316 step 2). */

import assert from "node:assert/strict";
import { parseProjectArtifactList, parseProjectArtifactRead } from "@orchestra/schemas/wire/artifacts";
import { ProjectArtifactCatalog } from "../../service/dist/application/index.js";
import { parseProjectDesignDocument, parseProjectDiagramDocument } from "../../service/dist/domain/index.js";
import { FakeProjectDesignFactory, FakeProjectDiagramFactory } from "../../testkit/src/index.mjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates the catalog's real output at the wire, and refuses what the Code tab must not draw. */
export async function verifyContract() {
  const hex = (digit) => digit.repeat(64);
  const input = (digit, safeName, detectedMediaType, byteLength) => ({ attachmentId: `attachment:${hex(digit)}`, versionId: `attachment:${hex(digit)}:v1`,
    safeName, detectedMediaType, byteLength, contentDigest: `sha256:${hex("f")}`, givenAt: `2026-10-06T09:0${digit}:00.000Z` });
  const report = { recordId: "memory:market", agentKey: "market", version: 2, origin: "agentRecorded", factKind: "memoryRecord", title: "Market",
    contentHash: hex("d"), content: "See the report.", provenance: { sourceKind: "toolResult", sourceRef: "tool:1", derivedFrom: [] }, governance: "accepted",
    epistemic: "unverified", trust: "untrusted_data", classification: "internal", freshness: "2026-10-06T09:10:00.000Z",
    report: { kind: "projectReport", path: `Reports/${hex("e")}.md`, title: "Rental market research", summary: "Who rents and why.", sha256: hex("e"), byteLength: 4096 } };
  const saved = (aggregate, name, document, savedAt) => ({ aggregateId: `${aggregate}:${name}`, tenantId: "tenant-1", projectId: "project-1", name, version: 2,
    document, savedAt, savedBy: { kind: "agent", id: "agent:lead" }, createdAt: "2026-10-06T08:00:00.000Z" });
  const sources = {
    inputs: [input("1", "brief.md", "text/markdown", 12), input("2", "home.png", "image/png", 2048)],
    memory: [report],
    diagrams: [saved("diagram", "ideas", parseProjectDiagramDocument(new FakeProjectDiagramFactory().productIdeasMap()), "2026-10-06T09:20:00.000Z")],
    designs: [saved("design", "emberfall", parseProjectDesignDocument(new FakeProjectDesignFactory().gameScreens()), "2026-10-06T09:25:00.000Z")],
    outputs: { current: { version: 1, revision: null }, truncated: false, submissions: [{ workItemId: "task-7", submissionId: "sub-1", outputRevision: hex("9"),
      taskVersion: 3, title: "Landing page", agentId: "dev.sub-1a2b", submittedAt: "2026-10-06T09:30:00.000Z", accepted: true, files: ["index.html", "guide.pdf"],
      fileCount: 2 }] },
  };
  const catalog = new ProjectArtifactCatalog({
    sources: async () => sources,
    readInput: async () => new TextEncoder().encode("# Brief"),
    readReport: async () => "# Rental market research",
    readDiagram: async (_tenantId, _projectId, name) => sources.diagrams.find((state) => state.name === name),
    readDesign: async (_tenantId, _projectId, name) => sources.designs.find((state) => state.name === name),
    readOutputFile: async (_projectId, _reference, path) => {
      if (path === "song.wav") throw Object.assign(new Error("OUTPUT_FILE_FORMAT_UNSUPPORTED"), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      return { content: "<h1>Rentals</h1>", mediaType: "text/html", truncated: true };
    },
  });
  const human = { tenantId: "tenant-1", projectId: "project-1", inputs: "all", authority: "human" };

  await assertContractCase("ADR-316 step 2/UI-173/NFR-COMP-001: every page the catalog lists matches the wire, by type, with its cursor", async () => {
    const all = await catalog.list(human);
    assert.deepEqual(parseProjectArtifactList(all), all);
    assert.deepEqual(all.counts, { input: 2, design: 2, research: 1, asset: 0, deliverable: 1, evidence: 0 });
    for (const type of ["input", "design", "research", "deliverable", "asset", "evidence"]) {
      const page = await catalog.list(human, { type });
      assert.deepEqual(parseProjectArtifactList(page, type), page);
    }
    const media = await catalog.list(human, { type: "input", media: "image" });
    assert.deepEqual(parseProjectArtifactList(media, "input").artifacts.map(({ title }) => title), ["home.png"]);
    const [first] = all.artifacts;
    const paged = { ...all, artifacts: all.artifacts.slice(0, 2), next: all.artifacts[1].id };
    assert.deepEqual(parseProjectArtifactList(paged), paged);
    for (const invalid of [{ ...all, artifacts: [first, first] }, { ...paged, next: first.id }, { ...all, extra: true },
      { ...all, counts: { ...all.counts, evidence: undefined } }, { ...all, artifacts: [{ ...first, id: "Artifacts/x" }] },
      { ...all, artifacts: [{ ...first, title: "x".repeat(121) }] }, { ...all, artifacts: [{ ...first, version: 0 }] },
      { ...all, artifacts: [{ ...first, savedBy: "system" }] }, { ...all, artifacts: [{ ...first, sha256: "abc" }] },
      { ...all, artifacts: [{ ...first, path: "/home/user/secret.md" }] }]) {
      assert.throws(() => parseProjectArtifactList(JSON.parse(JSON.stringify(invalid))), /PROJECT_ARTIFACT_LIST_INVALID/u, JSON.stringify(invalid).slice(0, 160));
    }
    assert.throws(() => parseProjectArtifactList(all, "design"), /PROJECT_ARTIFACT_LIST_INVALID/u);
  });

  await assertContractCase("ADR-316 step 2/UI-173/NFR-COMP-001: every kind of read matches the wire, with one kind of content and its own notes", async () => {
    const reads = [
      await catalog.read(human, "report:memory:market"),
      await catalog.read(human, "diagram:ideas"),
      await catalog.read(human, "design:emberfall"),
      await catalog.read(human, `input:${hex("1")}`),
      await catalog.read(human, `input:${hex("2")}`),
      await catalog.read(human, "deliverable:task-7"),
      await catalog.read(human, "deliverable:task-7", { path: "index.html" }),
      await catalog.read(human, "deliverable:task-7", { path: "song.wav" }),
    ];
    for (const read of reads) assert.deepEqual(parseProjectArtifactRead(read, read.artifact.id), read);
    assert.deepEqual(reads.map((read) => ["content", "outline", "note", "files"].filter((key) => read[key] !== undefined)),
      [["content"], ["outline"], ["outline"], ["content"], ["note"], ["files"], ["content"], ["note"]]);
    const [text, outline, design, , , files, file, song] = reads;
    assert.equal(song.path, "song.wav");
    // ADR-366: a design's read lists its screens, so the preview can ask for each screen's image.
    assert.deepEqual(design.screens.map(({ id, device }) => [id, device]), [["title", "desktop"], ["hud", "desktop"]]);
    assert.equal(outline.screens, undefined);
    for (const invalid of [{ ...text, outline: "both" }, { artifact: text.artifact }, { ...outline, truncated: true }, { ...files, filesOmitted: 2, files: undefined },
      { ...text, mediaType: "text/markdown" }, { ...file, path: undefined }, { ...file, path: "" }, { ...files, files: [""] }, { ...text, extra: true },
      { ...song, mediaType: "audio/wav" }, { ...outline, path: "a.md" }, { ...files, path: "a.md" },
      { ...outline, screens: design.screens }, { ...text, screens: design.screens }, { ...design, screens: [...design.screens, design.screens[0]] },
      { ...design, screens: [] }, { ...design, screens: [{ ...design.screens[0], device: "watch" }] }, { ...design, screens: [{ ...design.screens[0], id: "Title Screen" }] },
      { ...design, screens: [{ ...design.screens[0], url: "http://127.0.0.1/" }] }]) {
      assert.throws(() => parseProjectArtifactRead(JSON.parse(JSON.stringify(invalid))), /PROJECT_ARTIFACT_READ_INVALID/u, JSON.stringify(invalid).slice(0, 160));
    }
    assert.throws(() => parseProjectArtifactRead(text, "report:memory:other"), /PROJECT_ARTIFACT_READ_INVALID/u);
  });
}
