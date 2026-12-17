/** Checks the artifact catalog (ADR-316): one entry per artifact over its store's own record, typed by what it is for, listed and read within the caller's scope; designs are Design artifacts beside diagrams (ADR-360 step 4). */

import assert from "node:assert/strict";
import { PROJECT_ARTIFACT_GUIDANCE, ProjectArtifactCatalog, ProjectArtifactError, citedProjectInputIds, encodeChannelEvent, projectArtifactEntries,
  projectArtifactInputs, projectArtifactMedia, projectArtifactOverview, projectInputCitations } from "../../../dist/application/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, parseProjectDesignDocument, parseProjectDiagramDocument } from "../../../dist/domain/index.js";
import { managerContextOverview } from "../../../dist/application/manager-context-view.js";
import { FakeProjectDesignFactory, FakeProjectDiagramFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed artifact refusal. */
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ProjectArtifactError && error.code === code, code);
}

/** Verifies the catalog over scripted store records. */
export async function verifyContract() {
  const diagrams = new FakeProjectDiagramFactory();
  const hex = (digit) => digit.repeat(64);
  const input = (digit, safeName, detectedMediaType, byteLength, givenAt) => ({ attachmentId: `attachment:${hex(digit)}`, versionId: `attachment:${hex(digit)}:v1`,
    safeName, detectedMediaType, byteLength, contentDigest: `sha256:${hex("f")}`, givenAt });
  const brief = input("a", "brief.md", "text/markdown", 120, "2026-09-30T09:00:00.000Z");
  const screenshot = input("b", "home.png", "image/png", 245_000, "2026-09-30T09:05:00.000Z");
  const data = input("c", "listings.json", "application/json", 80_000, "2026-09-30T09:06:00.000Z");
  const report = { recordId: "memory:market", agentKey: "market-research-report", version: 2, origin: "agentRecorded", factKind: "memoryRecord",
    title: "Market research", contentHash: hex("d"), content: "See the report.", provenance: { sourceKind: "toolResult", sourceRef: "tool:1", derivedFrom: [] },
    governance: "accepted", epistemic: "unverified", trust: "untrusted_data", classification: "internal", freshness: "2026-09-30T09:10:00.000Z",
    report: { kind: "projectReport", path: `Reports/${hex("e")}.md`, title: "Rental market research", summary: `Who rents and why. ${"x".repeat(400)}`, sha256: hex("e"), byteLength: 4096 } };
  const fact = { ...report, recordId: "memory:fact", report: undefined, title: "A short fact" };
  const state = (name, document, version, savedAt, kind = "agent") => ({ aggregateId: `diagram:${name}`, tenantId: "tenant-1", projectId: "project-1", name, version,
    document: document === undefined ? undefined : parseProjectDiagramDocument(document), savedAt, savedBy: { kind, id: kind === "agent" ? "agent:lead" : "human:owner" },
    createdAt: "2026-09-30T08:00:00.000Z" });
  const ideas = state("ideas", diagrams.productIdeasMap({ title: "Rental features", summary: "What the rental app should do." }), 3, "2026-09-30T09:20:00.000Z");
  const removed = state("scratch", undefined, 2, "2026-09-30T09:21:00.000Z", "human");
  const submission = (submissionId, submittedAt, files) => ({ workItemId: "task-7", submissionId, outputRevision: hex("9"), taskVersion: 3, title: "Landing page",
    agentId: "dev.sub-1a2b", submittedAt, accepted: true, files, fileCount: files.length });
  const outputs = { current: { version: 1, revision: null }, truncated: false,
    submissions: [submission("sub-2", "2026-09-30T09:30:00.000Z", ["index.html", "styles.css"]), submission("sub-1", "2026-09-30T09:25:00.000Z", ["index.html"])] };
  const sources = { inputs: [brief, screenshot, data], memory: [report, fact], diagrams: [ideas, removed], outputs };

  await assertContractCase("FR-ART-001/UI-173: each artifact carries the same metadata and the type its origin fixes, newest first", () => {
    const entries = projectArtifactEntries(sources);
    assert.deepEqual(entries.map(({ id, type, version, savedBy }) => [id, type, version, savedBy]), [
      ["deliverable:task-7", "deliverable", 2, "agent"],
      ["diagram:ideas", "design", 3, "agent"],
      ["report:memory:market", "research", 2, "agent"],
      [`input:${hex("c")}`, "input", 1, "human"],
      [`input:${hex("b")}`, "input", 1, "human"],
      [`input:${hex("a")}`, "input", 1, "human"],
    ]);
    // An image and a JSON file you add are both Inputs.
    assert.deepEqual(entries.filter(({ type }) => type === "input").map(({ title, mediaType }) => [title, mediaType]),
      [["listings.json", "application/json"], ["home.png", "image/png"], ["brief.md", "text/markdown"]]);
    const [deliverable, design, research] = entries;
    assert.deepEqual(deliverable, { id: "deliverable:task-7", type: "deliverable", title: "Landing page", sha256: hex("9"), version: 2, savedBy: "agent",
      savedAt: "2026-09-30T09:30:00.000Z", workItemId: "task-7", files: 2, cite: "Artifacts/deliverable:task-7" });
    assert.deepEqual([design.title, design.summary, design.mediaType, design.cite], ["Rental features", "What the rental app should do.", "application/json", "Artifacts/diagram:ideas"]);
    assert.equal(research.title, "Rental market research");
    assert.equal(research.summary.length, 200);
    assert.ok(research.summary.endsWith("…"));
    assert.deepEqual([research.mediaType, research.byteLength, research.sha256], ["text/markdown", 4096, hex("e")]);
    assert.equal(entries.find(({ type }) => type === "input").sha256, hex("f"));
    // An Input names its attachment, which the Agent lists in a Task's attachmentIds to hand it over.
    assert.deepEqual(entries.filter(({ type }) => type === "input").map(({ attachmentId }) => attachmentId), [data, screenshot, brief].map(({ attachmentId }) => attachmentId));
    assert.equal(entries.filter(({ attachmentId }) => attachmentId !== undefined).length, 3);
  });

  await assertContractCase("UI-173/ADR-076: the Inputs are the files the human's messages gave, once each, and nothing a draft or a removed message held", () => {
    const reference = (digit, safeName) => ({ attachmentId: `attachment:${hex(digit)}`, versionId: `attachment:${hex(digit)}:v1`, safeName,
      detectedMediaType: "text/plain", byteLength: 12, contentDigest: `sha256:${hex("f")}` });
    const message = (messageId, committedAt, overrides = {}) => ({ messageId, authorId: "human:owner", authorKind: "human", committedAt, aclGeneration: 1,
      deliveredMemberIds: ["human:owner"], contentHash: `sha256:${messageId}`, body: messageId, ...overrides });
    let position = 0;
    const channel = (channelId, projectId, messages) => {
      const encoded = encodeChannelEvent({ transition: "created", next: { channelId, tenantId: "local", projectId, workItemId: "project-room", version: 1,
        aclGeneration: 1, members: ["human:owner"], messages, legalHold: false } });
      position += 1;
      return { id: `event-${position}`, schema: encoded.schema, tenantId: "local", aggregate: { type: "work_item_channel", id: channelId, sequence: 1 },
        projectFeed: { projectId, position: String(position) }, occurredAt: "2026-09-30T09:00:00.000Z", recordedAt: "2026-09-30T09:00:00.001Z",
        actor: { kind: "human", id: "human:owner" }, correlationId: `correlation-${position}`, classification: ["internal"], payload: encoded.payload };
    };
    const events = [
      channel("channel:room", "project-1", [
        message("m1", "2026-09-30T09:00:00.000Z", { attachments: [reference("a", "brief.md")] }),
        // The same file sent again is still one Input, given when it was first sent.
        message("m2", "2026-09-30T09:05:00.000Z", { attachments: [reference("a", "brief.md"), reference("b", "home.png")] }),
        // A message removed by policy gives nothing; an agent's message gives no Inputs.
        message("m3", "2026-09-30T09:06:00.000Z", { attachments: [reference("c", "secret.txt")], body: undefined,
          tombstone: { actorId: "human:owner", reason: "policy", deletedAt: "2026-09-30T09:07:00.000Z" } }),
        message("m4", "2026-09-30T09:08:00.000Z", { authorId: "agent:lead", authorKind: "agent", attachments: [reference("d", "agent.txt")] }),
      ]),
      // A Task's conversation gives Inputs too; another project's conversation does not.
      channel("channel:task", "project-1", [message("m5", "2026-09-30T09:10:00.000Z", { attachments: [reference("e", "notes.txt")] })]),
      channel("channel:other", "project-2", [message("m6", "2026-09-30T09:11:00.000Z", { attachments: [reference("0", "other.txt")] })]),
    ];
    const given = projectArtifactInputs(events, "project-1");
    assert.deepEqual(given.map(({ safeName, givenAt }) => [safeName, givenAt]).sort(),
      [["brief.md", "2026-09-30T09:00:00.000Z"], ["home.png", "2026-09-30T09:05:00.000Z"], ["notes.txt", "2026-09-30T09:10:00.000Z"]]);
    assert.deepEqual(projectArtifactEntries({ inputs: given, memory: [], diagrams: [] }).map(({ id, title }) => [id, title]),
      [[`input:${hex("e")}`, "notes.txt"], [`input:${hex("b")}`, "home.png"], [`input:${hex("a")}`, "brief.md"]]);
    // A file uploaded to a draft and never sent is in no message, so it is no Input.
    assert.deepEqual(projectArtifactInputs([], "project-1"), []);
  });

  /** A catalog over the scripted sources, recording which reads it made. */
  function catalog(records = sources) {
    const calls = [];
    const service = new ProjectArtifactCatalog({
      sources: async (projectId) => { calls.push(["sources", projectId]); return records; },
      readInput: async (projectId, attachmentId) => {
        calls.push(["readInput", attachmentId]);
        return attachmentId === brief.attachmentId ? new TextEncoder().encode("# Brief\nA rental app.") : new TextEncoder().encode("{}".padEnd(70_000, " "));
      },
      readReport: async (recordId, authority) => { calls.push(["readReport", recordId, authority]); return "# Rental market research"; },
      readDiagram: async (_tenantId, _projectId, name, revision) => (calls.push(["readDiagram", name]), name !== "ideas") ? undefined
        : revision === undefined ? ideas : revision === 1 ? state("ideas", diagrams.productIdeasMap(), 1, "2026-09-30T09:00:00.000Z") : undefined,
      readOutputFile: async (_projectId, reference, path) => { calls.push(["readOutputFile", reference.submissionId, path]); return { content: "<h1>Rentals</h1>", mediaType: "text/html", truncated: false }; },
    });
    return { service, calls };
  }
  const agent = { tenantId: "tenant-1", projectId: "project-1", inputs: "all", authority: "authority:agent" };

  await assertContractCase("UI-173: a short filename only expands inside one complete submitted manifest", async () => {
    const full = "three-d/export/scene.json";
    const id = "deliverable:task-7";
    for (const [files, flags, expected] of [
      [[full, "other/file.txt"], {}, full],
      [[full, "scene.json"], {}, "scene.json"],
      [[full, "second/scene.json"], {}, "scene.json"],
      [[full], { fileCount: 201 }, "scene.json"],
      [[full], { filesUnavailable: true }, "scene.json"],
    ]) {
      const latest = { ...outputs.submissions[0], files, fileCount: files.length, ...flags };
      const { service, calls } = catalog({ ...sources, outputs: { ...outputs, submissions: [latest, outputs.submissions[1]] } });
      const result = await service.read(agent, id, { path: "scene.json" });
      assert.deepEqual(calls.at(-1), ["readOutputFile", "sub-2", expected]);
      assert.equal(result.path, expected);
      if (flags.fileCount) assert.equal((await service.read(agent, id)).filesOmitted, 200);
      await service.read(agent, id, { path: "unknown/scene.json" });
      assert.deepEqual(calls.at(-1), ["readOutputFile", "sub-2", "unknown/scene.json"]);
    }
  });

  await assertContractCase("UI-173: a list pages metadata by type and text, and counts every type", async () => {
    const { service } = catalog();
    const all = await service.list(agent);
    assert.equal(all.artifacts.length, 6);
    assert.deepEqual(all.counts, { input: 3, design: 1, research: 1, asset: 0, deliverable: 1, evidence: 0 });
    assert.equal(all.next, undefined);
    assert.deepEqual((await service.list(agent, { type: "input" })).artifacts.map(({ title }) => title), ["listings.json", "home.png", "brief.md"]);
    assert.deepEqual((await service.list(agent, { text: "RENTAL" })).artifacts.map(({ id }) => id), ["diagram:ideas", "report:memory:market"]);
    assert.deepEqual((await service.list(agent, { after: "diagram:ideas" })).artifacts[0].id, "report:memory:market");
    await rejects(service.list(agent, { type: "image" }), "ARTIFACT_FILTER_INVALID");
    await rejects(service.list(agent, { text: "" }), "ARTIFACT_FILTER_INVALID");
    await rejects(service.list(agent, { after: "../etc" }), "ARTIFACT_ID_INVALID");
  });

  await assertContractCase("UI-173/ADR-076: a subagent sees only the Inputs assigned to its Task, and a reader none", async () => {
    const { service, calls } = catalog();
    const subagent = { ...agent, inputs: [screenshot.attachmentId], authority: "authority:subagent" };
    assert.deepEqual((await service.list(subagent, { type: "input" })).artifacts.map(({ title }) => title), ["home.png"]);
    assert.equal((await service.list(subagent)).counts.input, 1);
    await rejects(service.read(subagent, `input:${hex("a")}`), "ARTIFACT_NOT_FOUND");
    const reader = { ...agent, inputs: [], authority: "authority:reader" };
    assert.deepEqual((await service.list(reader)).counts, { input: 0, design: 1, research: 1, asset: 0, deliverable: 1, evidence: 0 });
    await rejects(service.read(reader, `input:${hex("a")}`), "ARTIFACT_NOT_FOUND");
    assert.equal(calls.some(([name]) => name === "readInput"), false, "no Input bytes were read for a caller that may not see them");
    // ADR-420: a subagent's read of one of its Inputs names where its own workspace holds the copy.
    const placed = { ...subagent, inputCopies: new Map([[screenshot.attachmentId, `inputs/attachment%3A${hex("b")}/home-${hex("b")}.png`]]) };
    assert.equal((await service.read(placed, `input:${hex("b")}`)).note,
      `A image/png file of 245000 bytes. Its copy is at inputs/attachment%3A${hex("b")}/home-${hex("b")}.png in your workspace.`);
  });

  await assertContractCase("UI-163/ADR-420: a Task's words cite Inputs as Artifacts/input:<id>, each once in order, as many as one Task receives", () => {
    const words = [`Build the home screen.\n- Lay it out as Artifacts/input:${hex("b")} shows`, `- Use the copy in \`Artifacts/input:${hex("a")}\``,
      `- Again (Artifacts/input:${hex("b")})`, `- Not cites: xArtifacts/input:${hex("c")}, Artifacts/input:${hex("c")}0, Artifacts/input:${hex("C")},`
      + ` artifacts/input:${hex("c")}, Artifacts/input:${"c".repeat(63)} or attachment:${hex("c")}`];
    assert.deepEqual(projectInputCitations(words), [screenshot.attachmentId, brief.attachmentId]);
    assert.deepEqual(citedProjectInputIds(words), [screenshot.attachmentId, brief.attachmentId]);
    assert.equal(DEFAULT_ADJUSTABLE_LIMITS.value("taskInputCount"), 10);
    const many = Array.from({ length: 12 }, (_, index) => `Artifacts/input:${index.toString(16).repeat(64)}`);
    assert.deepEqual(citedProjectInputIds(many), many.slice(0, 10).map((cite) => `attachment:${cite.slice("Artifacts/input:".length)}`));
    assert.equal(citedProjectInputIds(many, { value: (key) => key === "taskInputCount" ? 3 : DEFAULT_ADJUSTABLE_LIMITS.value(key) }).length, 3);
    assert.deepEqual(projectInputCitations(["No images here; Designs/home and Diagrams/flow are other kinds."]), []);
  });

  await assertContractCase("UI-173: reading returns a report, a diagram's outline, a text Input, a deliverable's files and one of them", async () => {
    const { service, calls } = catalog();
    const readReport = await service.read(agent, "report:memory:market");
    assert.equal(readReport.content, "# Rental market research");
    assert.deepEqual(calls.at(-1), ["readReport", "memory:market", "authority:agent"]);
    const diagram = await service.read(agent, "diagram:ideas");
    assert.equal(diagram.artifact.version, 3);
    assert.match(diagram.outline, /^Diagrams\/ideas, revision 3: Mind map "Rental features"\./u);
    // A diagram keeps its earlier revisions readable (ADR-315); other artifacts read at their current version.
    assert.equal((await service.read(agent, "diagram:ideas", { version: 1 })).artifact.title, "Product ideas");
    await rejects(service.read(agent, "diagram:ideas", { version: 2 }), "ARTIFACT_VERSION_UNAVAILABLE");
    await rejects(service.read(agent, "report:memory:market", { version: 1 }), "ARTIFACT_VERSION_UNAVAILABLE");
    assert.equal((await service.read(agent, "report:memory:market", { version: 2 })).content, "# Rental market research");
    assert.deepEqual(await service.read(agent, `input:${hex("a")}`), { artifact: (await service.list(agent, { text: "brief" })).artifacts[0], content: "# Brief\nA rental app." });
    const json = await service.read(agent, `input:${hex("c")}`);
    assert.equal(json.content.length, 64 * 1024);
    assert.equal(json.truncated, true);
    // A binary Input names where its copy is instead of passing bytes to a model.
    const image = await service.read(agent, `input:${hex("b")}`);
    assert.equal(image.note, `A image/png file of 245000 bytes. A Task that cites it as Artifacts/input:${hex("b")} finds its copy under inputs/ in its workspace;`
      + " the Agent finds the copies of a message's attachments there too.");
    assert.equal(calls.some(([name, id]) => name === "readInput" && id === screenshot.attachmentId), false);
    assert.deepEqual((await service.read(agent, "deliverable:task-7")).files, ["index.html", "styles.css"]);
    const file = await service.read(agent, "deliverable:task-7", { path: "index.html" });
    assert.deepEqual([file.path, file.content, file.mediaType], ["index.html", "<h1>Rentals</h1>", "text/html"]);
    assert.deepEqual(calls.at(-1), ["readOutputFile", "sub-2", "index.html"]);
    for (const path of ["../secrets", "/etc/passwd", "", "a/../../b"]) await rejects(service.read(agent, "deliverable:task-7", { path }), "ARTIFACT_PATH_INVALID");
    await rejects(service.read(agent, "report:memory:market", { path: "x.md" }), "ARTIFACT_PATH_INVALID");
    for (const id of ["Diagrams/ideas", "image:1", "diagram:", "report:../x"]) await rejects(service.read(agent, id), "ARTIFACT_ID_INVALID");
    // A diagram id names a diagram only by a diagram's own name; nothing else reaches the diagram store.
    for (const id of ["diagram:Ideas", "diagram:ideas:other", "diagram:ideas_v2", "diagram:ideas.v2"]) await rejects(service.read(agent, id), "ARTIFACT_ID_INVALID");
    assert.equal(calls.filter(([name]) => name === "readDiagram").every(([, diagram]) => /^[a-z0-9][a-z0-9-]*$/u.test(diagram)), true);
    for (const id of ["diagram:scratch", "report:memory:fact", "deliverable:task-9", `input:${hex("0")}`]) await rejects(service.read(agent, id), "ARTIFACT_NOT_FOUND");
  });

  await assertContractCase("P10REPORTLINKS-01/UI-120/UI-173: report-file reads resolve current project references once and retain canonical metadata, authority and standing", async () => {
    const calls = [], authority = { tenantId: agent.tenantId, projectId: agent.projectId, subjectId: "human:owner" };
    const scope = { ...agent, authority };
    let current = sources, denied;
    const unexpectedRead = async () => { throw new Error("Report links must not open an input, output, diagram or filesystem path"); };
    const service = new ProjectArtifactCatalog({
      sources: async projectId => { calls.push(["sources", projectId]); return projectId === agent.projectId ? current : { inputs: [], memory: [], diagrams: [] }; },
      readReport: async (recordId, actualAuthority) => {
        calls.push(["readReport", recordId, actualAuthority]);
        assert.equal(actualAuthority, authority, "the exact caller's authority reaches the existing report standing check");
        if (denied !== undefined) throw denied;
        return "# Rental market research";
      },
      readInput: unexpectedRead, readDiagram: unexpectedRead, readDesign: unexpectedRead, readOutputFile: unexpectedRead,
    });
    const alias = `report-file:${hex("e")}`;
    const result = await service.read(scope, alias);
    assert.deepEqual(result, { artifact: projectArtifactEntries(sources).find(({ id }) => id === "report:memory:market"), content: "# Rental market research" });
    assert.deepEqual(calls, [["sources", agent.projectId], ["readReport", "memory:market", authority]], "one current source snapshot and one existing authorized body read");
    assert.deepEqual([result.artifact.id, result.artifact.sha256, result.artifact.type, result.artifact.mediaType],
      ["report:memory:market", hex("e"), "research", "text/markdown"]);
    assert.equal((await service.read(scope, alias, { version: 2 })).artifact.version, 2);
    calls.length = 0;
    await rejects(service.read(scope, alias, { version: 1 }), "ARTIFACT_VERSION_UNAVAILABLE");
    assert.deepEqual(calls, [["sources", agent.projectId]], "an alias never reads an older body");
    calls.length = 0;
    for (const options of [{ path: "report.md" }, { path: "../outside.md" }]) await rejects(service.read(scope, alias, options), "ARTIFACT_PATH_INVALID");
    for (const id of [`report-file:${hex("E")}`, `report-file:${"e".repeat(63)}`, `${alias}/other.md`, `report-file:Reports/${hex("e")}.md`,
      "Reports/../private.md", `report-file:${hex("e")}%00`]) await rejects(service.read(scope, id), "ARTIFACT_ID_INVALID");
    assert.deepEqual(calls, [], "malformed aliases and paths reach no store");
    await rejects(service.read(scope, `report-file:${hex("f")}`), "ARTIFACT_NOT_FOUND");
    await rejects(service.read({ ...scope, projectId: "another-project" }, alias), "ARTIFACT_NOT_FOUND");
    assert.equal(calls.some(([name]) => name === "readReport"), false, "another project's or absent digest grants no report read");
    // The old physical file may still exist; only the current memory reference authorizes retrieval.
    current = { ...sources, memory: [{ ...report, report: { ...report.report, sha256: hex("a"), path: `Reports/${hex("a")}.md` }, version: 3 }] };
    calls.length = 0;
    await rejects(service.read(scope, alias), "ARTIFACT_NOT_FOUND");
    assert.equal(calls.some(([name]) => name === "readReport"), false, "superseded bodies stay closed without opening the old file");
    assert.deepEqual((await service.read(scope, `report-file:${hex("a")}`)).artifact.sha256, hex("a"));
    current = { ...sources, memory: [] };
    await rejects(service.read(scope, alias), "ARTIFACT_NOT_FOUND");
    current = { ...sources, memory: [{ ...report, report: { ...report.report, path: `Reports/${hex("f")}.md` } }] };
    await rejects(service.read(scope, alias), "ARTIFACT_NOT_FOUND");
    current = sources;
    denied = Object.assign(new Error("report standing changed"), { code: "REPORT_UNAVAILABLE" });
    await assert.rejects(service.read(scope, alias), error => error === denied, "the existing reader still refuses a revoked, quarantined or deleted report");
    await rejects(service.media(scope, alias), "ARTIFACT_ID_INVALID");
    await rejects(service.list(scope, { after: alias }), "ARTIFACT_ID_INVALID");
    assert.equal((await service.list(scope)).artifacts.some(({ id }) => id.startsWith("report-file:")), false, "aliases do not duplicate or rename catalog entries");
  });

  await assertContractCase("ADR-316 step 2/UI-173: people filter a type by media kind, preview an Input's or a delivered file's image or PDF in place, and see a delivered file that is not text named", async () => {
    // The media kind comes from the detected media type; a deliverable's set of files has none.
    assert.deepEqual(["image/png", "IMAGE/JPEG", "application/pdf", "text/markdown", "text/plain", "application/json", "application/ld+json", "text/csv",
      "application/zip", undefined].map((mediaType) => projectArtifactMedia({ mediaType })),
      ["image", "image", "document", "document", "document", "data", "data", "data", "other", "other"]);
    const pdfBytes = new TextEncoder().encode("%PDF-1.4 abc");
    const spec = input("1", "spec.pdf", "application/pdf", pdfBytes.byteLength, "2026-09-30T09:07:00.000Z");
    const poster = input("2", "poster.png", "image/png", limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "outputMediaMegabytes") + 1, "2026-09-30T09:08:00.000Z");
    const torn = input("3", "torn.gif", "image/gif", 100, "2026-09-30T09:01:00.000Z");
    const upload = input("4", "uploaded.mp4", "video/mp4", 10, "2026-09-30T09:09:00.000Z");
    const latestMedia = submission("sub-2", "2026-09-30T09:30:00.000Z", ["cover.png", "videos/clip/video.mp4"]);
    const withMedia = { ...sources, inputs: [...sources.inputs, spec, poster, torn], outputs: { ...outputs, submissions: [latestMedia, outputs.submissions[1]] } };
    const bytes = new Map([[screenshot.attachmentId, new Uint8Array(screenshot.byteLength)], [spec.attachmentId, pdfBytes], [torn.attachmentId, new Uint8Array(50)]]);
    const reads = [];
    const preview = new ProjectArtifactCatalog({
      sources: async () => withMedia,
      readInput: async (_projectId, attachmentId) => { reads.push(attachmentId); return bytes.get(attachmentId); },
      readReport: async () => "", readDiagram: async () => undefined, readDesign: async () => undefined,
      readOutputFile: async (_projectId, _reference, path) => {
        const refusal = { "song.wav": "OUTPUT_FILE_FORMAT_UNSUPPORTED", "gone.md": "OUTPUT_FILE_NOT_FOUND", "link.md": "OUTPUT_FILE_PATH_REFUSED",
          "busy.md": "OUTPUT_FILE_CHANGED" }[path];
        if (refusal !== undefined) throw Object.assign(new Error(refusal), { name: "ProjectOutputFileError", code: refusal });
        return { content: "", mediaType: "text/plain", truncated: false };
      },
      readOutputMedia: async (_projectId, reference, path) => {
        reads.push(`${reference.submissionId}:${path}`);
        if (path === "videos/clip/video.mp4" || path === "wrong.png") return { content: new Uint8Array([1]), mediaType: "video/mp4" };
        if (path !== "cover.png") throw Object.assign(new Error("OUTPUT_FILE_NOT_FOUND"), { name: "ProjectOutputFileError" });
        return { content: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png" };
      },
    });
    // Within a type, the media kind narrows the list; across types it still holds.
    assert.deepEqual((await preview.list(agent, { type: "input", media: "image" })).artifacts.map(({ title }) => title), ["poster.png", "home.png", "torn.gif"]);
    assert.deepEqual((await preview.list(agent, { type: "input", media: "document" })).artifacts.map(({ title }) => title), ["spec.pdf", "brief.md"]);
    assert.deepEqual((await preview.list(agent, { media: "data" })).artifacts.map(({ id }) => id), ["diagram:ideas", `input:${hex("c")}`]);
    assert.deepEqual((await preview.list(agent, { media: "other" })).artifacts.map(({ id }) => id), ["deliverable:task-7"]);
    assert.equal((await preview.list(agent, { type: "input", media: "image", text: "home" })).artifacts.length, 1);
    await rejects(preview.list(agent, { media: "video" }), "ARTIFACT_FILTER_INVALID");
    // An Input's image or PDF is its own bytes, checked against its recorded length.
    const shot = await preview.media(agent, `input:${hex("b")}`);
    assert.deepEqual([shot.mediaType, shot.content.byteLength], ["image/png", screenshot.byteLength]);
    assert.deepEqual(await preview.media(agent, `input:${hex("1")}`), { content: pdfBytes, mediaType: "application/pdf" });
    // Text, a file over the human's media size, torn bytes, other types and paths are not previewed; nothing too large is read.
    reads.length = 0;
    for (const id of [`input:${hex("a")}`, `input:${hex("c")}`, `input:${hex("2")}`, `input:${hex("3")}`, "report:memory:market", "diagram:ideas"]) {
      await rejects(preview.media(agent, id), "ARTIFACT_MEDIA_UNAVAILABLE");
    }
    withMedia.inputs.push(upload);
    await rejects(preview.media(agent, `input:${hex("4")}`), "ARTIFACT_MEDIA_UNAVAILABLE");
    assert.deepEqual(reads, [torn.attachmentId]);
    await rejects(preview.media(agent, `input:${hex("b")}`, { path: "home.png" }), "ARTIFACT_PATH_INVALID");
    await rejects(preview.media(agent, "Inputs/home.png"), "ARTIFACT_ID_INVALID");
    // A subagent previews only the Inputs assigned to it.
    await rejects(preview.media({ ...agent, inputs: [] }, `input:${hex("b")}`), "ARTIFACT_NOT_FOUND");
    // A delivered file previews through the Output reader at the Task's latest submission; one it cannot read is not previewed.
    assert.deepEqual((await preview.media(agent, "deliverable:task-7", { path: "cover.png" })).mediaType, "image/png");
    assert.equal(reads.at(-1), "sub-2:cover.png");
    assert.equal((await preview.media(agent, "deliverable:task-7", { path: "output/cover.png" })).mediaType, "image/png");
    assert.equal(reads.at(-1), "sub-2:cover.png");
    // A partial list cannot rule out an actual nested output folder. An exact match also wins.
    latestMedia.fileCount++;
    await rejects(preview.media(agent, "deliverable:task-7", { path: "output/cover.png" }), "ARTIFACT_MEDIA_UNAVAILABLE");
    assert.equal(reads.at(-1), "sub-2:output/cover.png");
    latestMedia.files.push("output/cover.png");
    await rejects(preview.media(agent, "deliverable:task-7", { path: "output/cover.png" }), "ARTIFACT_MEDIA_UNAVAILABLE");
    assert.equal(reads.at(-1), "sub-2:output/cover.png");
    assert.equal((await preview.media(agent, "deliverable:task-7", { path: "videos/clip/video.mp4" })).mediaType, "video/mp4");
    assert.equal(reads.at(-1), "sub-2:videos/clip/video.mp4");
    await rejects(preview.media(agent, "deliverable:task-7", { path: "wrong.png" }), "ARTIFACT_MEDIA_UNAVAILABLE");
    await rejects(preview.media(agent, "deliverable:task-7", { path: "index.html" }), "ARTIFACT_MEDIA_UNAVAILABLE");
    await rejects(preview.media(agent, "deliverable:task-7"), "ARTIFACT_PATH_INVALID");
    for (const path of ["../cover.png", "/cover.png", ""]) await rejects(preview.media(agent, "deliverable:task-7", { path }), "ARTIFACT_PATH_INVALID");
    await rejects(catalog().service.media(agent, "deliverable:task-7", { path: "cover.png" }), "ARTIFACT_MEDIA_UNAVAILABLE");
    // A delivered file that is not text is named with a note; a missing or refused one keeps its meaning, and any other failure stays one.
    const song = await preview.read(agent, "deliverable:task-7", { path: "song.wav" });
    assert.deepEqual([song.path, song.content, song.mediaType], ["song.wav", undefined, undefined]);
    assert.match(song.note, /not text/u);
    await rejects(preview.read(agent, "deliverable:task-7", { path: "gone.md" }), "ARTIFACT_NOT_FOUND");
    await rejects(preview.read(agent, "deliverable:task-7", { path: "link.md" }), "ARTIFACT_PATH_INVALID");
    await assert.rejects(preview.read(agent, "deliverable:task-7", { path: "busy.md" }), (error) => error.code === "OUTPUT_FILE_CHANGED");
  });

  await assertContractCase("UI-173: the Agent's overview counts every type and names the newest that fit, at most six, within 1 KiB", () => {
    const many = [...Array.from({ length: 9 }, (_, index) => state(`d-${index}`, diagrams.requestFlow({ title: `${"Long diagram title ".repeat(4)}${index}` }), 1,
      `2026-09-30T10:0${index}:00.000Z`)), ...sources.diagrams];
    const overview = projectArtifactOverview(projectArtifactEntries({ ...sources, diagrams: many }));
    assert.deepEqual(overview.counts, { input: 3, design: 10, research: 1, asset: 0, deliverable: 1, evidence: 0 });
    assert.deepEqual(overview.newest.map(({ cite }) => cite), ["Artifacts/diagram:d-8", "Artifacts/diagram:d-7", "Artifacts/diagram:d-6", "Artifacts/diagram:d-5",
      "Artifacts/diagram:d-4", "Artifacts/diagram:d-3"]);
    assert.ok(overview.newest.every(({ title }) => title.length <= 48 && title.endsWith("…")), JSON.stringify(overview.newest));
    assert.ok(Buffer.byteLength(JSON.stringify(overview)) <= 1024, String(Buffer.byteLength(JSON.stringify(overview))));
    assert.equal(overview.guidance, PROJECT_ARTIFACT_GUIDANCE);
    // ADR-420: the line tells the Agent that a Task citing an Input receives it.
    assert.match(overview.guidance, /artifact_list[\s\S]*artifact_read[\s\S]*Artifacts\/<id>[\s\S]*A Task that cites an input \(Artifacts\/input:<id>\) receives that file/u);
    // Inputs cite their 64-digit attachment, and names may take several bytes a letter: the line names fewer and still fits; the counts cover them all.
    const long = Array.from({ length: 6 }, (_, index) => input(String(index + 1), `${"Überschrift-Entwurf ".repeat(3)}${index}.md`, "text/markdown", 10,
      `2026-09-30T11:0${index}:00.000Z`));
    const crowded = projectArtifactOverview(projectArtifactEntries({ ...sources, inputs: long }));
    assert.equal(crowded.counts.input, 6);
    assert.ok(crowded.newest.length >= 3 && crowded.newest.length < 6, String(crowded.newest.length));
    assert.deepEqual(crowded.newest.map(({ cite }) => cite), long.slice(-crowded.newest.length).reverse().map(({ attachmentId }) => `Artifacts/input:${attachmentId.slice(11)}`));
    assert.ok(Buffer.byteLength(JSON.stringify(crowded)) <= 1024, String(Buffer.byteLength(JSON.stringify(crowded))));
    // The Agent's context carries the line as it is, beside the diagrams, within the whole overview's budget; with no artifacts it says nothing.
    const team = { projectId: "project-1", manager: { id: "lead", name: "Lead", role: "Manager" }, consultants: [] };
    const base = { jira: { asOfPosition: "0", truncated: false, items: [] }, materialUpdates: [], outputFiles: [] };
    const context = managerContextOverview({ ...base, projectDiagrams: many, projectArtifacts: overview }, team);
    assert.deepEqual(context.artifacts, overview);
    assert.equal(context.diagrams.length, 8);
    assert.ok(Buffer.byteLength(JSON.stringify(context)) <= limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "agentOverviewKib"));
    assert.equal("artifacts" in managerContextOverview(base, team), false);
  });

  await assertContractCase("ADR-360/UI-173: a design is a Design artifact beside the diagrams, listed and read as its outline at any revision", async () => {
    const screens = new FakeProjectDesignFactory();
    const design = (name, document, version, savedAt, kind = "agent") => ({ aggregateId: `design:${name}`, tenantId: "tenant-1", projectId: "project-1", name, version,
      document: document === undefined ? undefined : parseProjectDesignDocument(document), savedAt, savedBy: { kind, id: kind === "agent" ? "agent:lead" : "human:owner" },
      createdAt: "2026-09-30T08:00:00.000Z" });
    const emberfall = design("emberfall", screens.gameScreens(), 3, "2026-09-30T09:40:00.000Z", "human");
    const gone = design("old-menu", undefined, 2, "2026-09-30T09:41:00.000Z");
    const withDesigns = { ...sources, designs: [emberfall, gone] };
    // A design takes its place by when it was saved, typed Design like a diagram; a removed design is not listed.
    const entries = projectArtifactEntries(withDesigns);
    assert.deepEqual(entries.filter(({ type }) => type === "design").map(({ id, version, savedBy }) => [id, version, savedBy]),
      [["design:emberfall", 3, "human"], ["diagram:ideas", 3, "agent"]]);
    assert.deepEqual(entries[0], { id: "design:emberfall", type: "design", title: "Emberfall screens", summary: "The title screen and the in-game HUD.",
      mediaType: "application/json", version: 3, savedBy: "human", savedAt: "2026-09-30T09:40:00.000Z", cite: "Artifacts/design:emberfall" });
    const reads = [];
    const service = new ProjectArtifactCatalog({
      sources: async () => withDesigns,
      readInput: async () => undefined,
      readReport: async () => "",
      readDiagram: async () => undefined,
      readDesign: async (_tenantId, _projectId, name, revision) => (reads.push(name), name !== "emberfall") ? undefined
        : revision === undefined ? emberfall : revision === 1 ? design("emberfall", screens.gameScreens({ title: "Emberfall sketch" }), 1, "2026-09-30T09:00:00.000Z") : undefined,
      readOutputFile: async () => { throw new Error("unexpected"); },
    });
    const listed = await service.list(agent, { type: "design" });
    assert.deepEqual(listed.artifacts.map(({ id }) => id), ["design:emberfall", "diagram:ideas"]);
    assert.equal(listed.counts.design, 2);
    assert.deepEqual((await service.list(agent, { text: "in-game hud" })).artifacts.map(({ id }) => id), ["design:emberfall"]);
    // artifact_read returns the outline design_read gives, at the latest revision or an earlier one kept with it.
    const latest = await service.read(agent, "design:emberfall");
    assert.deepEqual(latest.artifact, entries[0]);
    assert.match(latest.outline, /^Designs\/emberfall, revision 3: "Emberfall screens", saved by the human\. The title screen and the in-game HUD\.\nTokens: /u);
    assert.match(latest.outline, /Button play: "Play"/u);
    const first = await service.read(agent, "design:emberfall", { version: 1 });
    assert.deepEqual([first.artifact.version, first.artifact.title, first.outline.split("\n")[0]],
      [1, "Emberfall sketch", 'Designs/emberfall, revision 1: "Emberfall sketch", saved by the Agent. The title screen and the in-game HUD.']);
    await rejects(service.read(agent, "design:emberfall", { version: 2 }), "ARTIFACT_VERSION_UNAVAILABLE");
    await rejects(service.read(agent, "design:old-menu"), "ARTIFACT_NOT_FOUND");
    await rejects(service.read(agent, "design:emberfall", { path: "screens.json" }), "ARTIFACT_PATH_INVALID");
    // Only a design's own name reaches the design store.
    for (const id of ["design:Emberfall", "design:emberfall:hud", "design:ember_fall", "design:ember.fall", "Designs/emberfall"]) await rejects(service.read(agent, id), "ARTIFACT_ID_INVALID");
    assert.deepEqual(reads, ["emberfall", "emberfall", "emberfall", "old-menu"]);
    // The Agent's overview counts the design and names it among the newest.
    const overview = projectArtifactOverview(entries);
    assert.equal(overview.counts.design, 2);
    assert.equal(overview.newest[0].cite, "Artifacts/design:emberfall");
  });
}
