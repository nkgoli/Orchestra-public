// Verifies the Agent's diagram tools (ADR-315): drawing each kind, reading, listing, replacing at the current revision, typed rejections and removal.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { v5 as uuid } from "uuid";
import { FakeEventStore, FakeProjectDiagramFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { ManagerHierarchyCommandJournalService, ManagerJiraCommandService, ProjectDiagramService, WorkItemService,
  EventStoreWorkItemRelationshipAuthorizer, citedDiagramNames, projectDiagramOutline, projectDiagramView,
  taskDiagramOutlines } from "../../../dist/application/index.js";
import { ManagerMcpService } from "../../../dist/application/manager-mcp-service.js";
import { ManagerMcpController } from "../../../dist/application/manager-mcp-controller.js";
import { DEFAULT_ADJUSTABLE_LIMITS, latestProjectDiagrams, limitAmount, parseProjectDiagramDocument } from "../../../dist/domain/index.js";
import { MANAGER_DIAGRAM_GUIDANCE, managerContextOverview } from "../../../dist/application/manager-context-view.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const workAuthority = { tenantId: "tenant-1", projectId: "project-1", workspaceId: "workspace-1", aclSnapshotId: "acl-1",
  retentionPolicyId: "retention-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation-1", classification: ["internal"],
  permissions: ["workItem:write", "workItem:assign", "workItem:projectLeadClose"] };
const authority = { tenantId: "tenant-1", projectId: "project-1", subjectId: "manager-context:1", actorId: "lead",
  attemptId: "attempt-1", correlationId: "correlation-1", classification: ["internal"], validate: async () => {} };
const turn = { sourceMessageId: "message-1", attemptId: "attempt-1", contextReceiptId: "receipt-1", contextReceiptHash: "a".repeat(64), inputAttachments: [] };

/** The Agent's tools over one event store; diagrams are listed from the project feed as the sidecar lists them from its snapshot. */
function fixture() {
  const events = new FakeEventStore();
  let sequence = 0;
  let tick = 0;
  const clock = { now: () => new Date(Date.parse("2026-09-29T12:00:00.000Z") + (tick++) * 1000).toISOString() };
  const eventIds = { nextId: () => `diagram-event-${++sequence}` };
  const workItems = new WorkItemService({ events, clock, eventIds, relationshipAuthorizer: new EventStoreWorkItemRelationshipAuthorizer(events) });
  const journal = new ManagerHierarchyCommandJournalService({ events, clock, eventIds, digest });
  const jira = new ManagerJiraCommandService({ workItems, hierarchyJournal: journal,
    executor: { assign: async () => { throw new Error("Tests record dispatch without launching a provider"); } }, now: clock.now, digest, uuid: value => uuid(value, uuid.URL) });
  const diagrams = new ProjectDiagramService({ events, clock, eventIds, digest,
    list: async (tenantId, projectId) => latestProjectDiagrams((await events.readProjectFeed({ tenantId, projectId, limit: 10_000 })).events, projectId) });
  const project = { id: "project-1", name: "Emberfall", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager" }, consultants: [] } };
  // The Agent's context carries the project's diagrams as the sidecar reads them from its snapshot.
  const context = async () => {
    const projectDiagrams = latestProjectDiagrams((await events.readProjectFeed({ tenantId: "tenant-1", projectId: "project-1", limit: 10_000 })).events, "project-1");
    return { jira: { asOfPosition: "0", truncated: false, items: [] }, materialUpdates: [], outputFiles: [], ...(projectDiagrams.length === 0 ? {} : { projectDiagrams }) };
  };
  const controller = new ManagerMcpController({ digest, project: async () => project, workItems, jira, diagrams, overviewContext: context, taskList: async () => (await context()).jira, delegationContext: context,
    authority: () => workAuthority, receipts: async () => [], activate: () => {}, prepareRetry: async () => {}, respond: async () => "reply",
    actions: async () => [] });
  const service = new ManagerMcpService({ journal, digest, execute: (...args) => controller.execute(...args) });
  let request = 0;
  /** One Agent tool call with a fresh request identity unless one is given. */
  const call = (command, args, requestId = `request-${++request}`) => service.command(authority, turn, command, { requestId, arguments: args });
  /** ADR-393: the same call from the Agent's human session, which reads diagrams while project coordination draws them. */
  const humanCall = (command, args, requestId = `request-${++request}`) => service.command({ ...authority, sessionKind: "human" }, turn, command,
    { requestId, arguments: args });
  return { events, diagrams, call, humanCall, context, project };
}

/** Run the diagram tool contracts. */
export async function verifyContract() {
  const fixtures = new FakeProjectDiagramFactory();

  await assertContractCase("A compact opening map saves the same editable graph and checks as an explicit mind map", async () => {
    const f = fixture();
    const diagram = { kind: "mindmap", title: "Library", summary: "Borrow locally",
      branches: [["Members", "Residents"], ["Loans", "Borrow", "Return"], ["Offline"]] };
    const args = { name: "ideas", expectedRevision: 0, diagram };
    const result = await f.call("diagram_write", args, "request-open");
    assert.equal(result.status, "recorded");
    assert.deepEqual(await f.call("diagram_write", args, "request-open"), result);
    const { diagram: saved } = await f.call("diagram_read", { name: "ideas" });
    assert.equal(saved.summary, diagram.summary);
    assert.equal(saved.branches, undefined);
    assert.deepEqual(saved.nodes.map(n => n.label), [diagram.title, ...diagram.branches.flat()]);
    assert.deepEqual(saved.edges.map(e => [e.from, e.to]), [
      ["topic", "n1"], ["n1", "n2"], ["topic", "n3"], ["n3", "n4"], ["n3", "n5"], ["topic", "n6"],
    ]);
    assert.ok(JSON.stringify(diagram).length < JSON.stringify({ ...diagram, branches: undefined,
      nodes: saved.nodes, edges: saved.edges }).length / 2);
    assert.equal((await f.call("diagram_write", { ...args, expectedRevision: 1 })).code, "DIAGRAM_INVALID");
    for (const [bad, code] of [[{ branches: [[]] }, "DIAGRAM_NODES_INVALID"], [{ branches: [[" "]] }, "DIAGRAM_LABEL_INVALID"],
      [{ kind: "flowchart" }, "DIAGRAM_INVALID"], [{ nodes: [] }, "DIAGRAM_INVALID"], [{ edges: [] }, "DIAGRAM_INVALID"],
      [{ branches: [Array(79).fill("Idea"), ["Extra"]] }, "DIAGRAM_NODE_LIMIT"]]) {
      assert.equal((await f.call("diagram_write", { ...args, name: "invalid", diagram: { ...diagram, ...bad } })).code, code);
    }
    assert.equal((await f.call("diagram_list", {})).diagrams.length, 1);
  });

  await assertContractCase("UI-172/FR-TOOL-001: the Agent draws a flowchart, reads it back and changes it at its current revision", async () => {
    const f = fixture();
    const empty = await f.call("diagram_list", {});
    assert.deepEqual(empty.diagrams, []);
    assert.match(empty.guidance, /diagram_write when a picture helps/u);
    const drawn = await f.call("diagram_write", { name: "bug-report", expectedRevision: 0, diagram: fixtures.bugReportFlow() });
    assert.equal(drawn.status, "recorded");
    assert.equal(drawn.cite, "Diagrams/bug-report");
    assert.deepEqual([drawn.diagram.name, drawn.diagram.kind, drawn.diagram.revision, drawn.diagram.savedBy], ["bug-report", "flowchart", 1, "agent"]);
    assert.match(drawn.attention, /Diagrams\/bug-report is in Plan mode, on the Flowchart tab/u);
    assert.match(drawn.attention, /expectedRevision 1/u);
    const read = await f.call("diagram_read", { name: "bug-report" });
    assert.equal(read.diagram.title, "Bug report flow");
    // It reads back with an outline in words, for building from it.
    assert.match(read.outline, /^Diagrams\/bug-report, revision 1: Flowchart "Bug report flow"\. Happy path/u);
    assert.ok(read.outline.split("\n").includes("- uploaded → review [Yes]"), read.outline);
    assert.deepEqual(read.diagram.nodes.find(({ id }) => id === "uploaded"), { id: "uploaded", label: "Attachment uploaded?", shape: "decision" });
    assert.equal(read.cite, "Diagrams/bug-report");
    // A change is made to what the Agent last read.
    const stale = await f.call("diagram_write", { name: "bug-report", expectedRevision: 0, diagram: fixtures.requestFlow() });
    assert.deepEqual([stale.status, stale.code, stale.statusCode], ["rejected", "DIAGRAM_REVISION_CONFLICT", 409]);
    const changed = await f.call("diagram_write", { name: "bug-report", expectedRevision: 1, diagram: fixtures.bugReportFlow({ title: "Bug report, v2" }) });
    assert.equal(changed.diagram.revision, 2);
    assert.equal((await f.call("diagram_read", { name: "bug-report", revision: 1 })).diagram.title, "Bug report flow");
    // ADR-405: a mind map points the human to the flow's Mind map step, not a Plan mode tab.
    const map = await f.call("diagram_write", { name: "ideas", expectedRevision: 0, diagram: fixtures.productIdeasMap() });
    assert.match(map.attention, /Diagrams\/ideas is in the Mind map step\./u);
    assert.doesNotMatch(map.attention, /Plan mode/u);
    assert.deepEqual((await f.call("diagram_list", {})).diagrams.map(({ name, revision }) => [name, revision]), [["ideas", 1], ["bug-report", 2]]);
    // So do an architecture and a sequence.
    const platform = await f.call("diagram_write", { name: "platform", expectedRevision: 0, diagram: fixtures.platformArchitecture() });
    assert.deepEqual([platform.diagram.kind, platform.attention.match(/on the (\w+) tab/u)?.[1]], ["architecture", "Architecture"]);
    const payment = await f.call("diagram_write", { name: "payment", expectedRevision: 0, diagram: fixtures.paymentSequence() });
    assert.deepEqual([payment.diagram.kind, payment.attention.match(/on the (\w+) tab/u)?.[1]], ["sequence", "Sequence"]);
    assert.deepEqual((await f.call("diagram_read", { name: "payment" })).diagram.edges.at(-2), { from: "pos", to: "pos", label: "Prints the receipt" });
  });

  await assertContractCase("UI-172/FR-TOOL-001/PM-125: agents read every kind as an outline in words, and the Agent's overview names the designs to build from", async () => {
    const f = fixture();
    // Before any drawing, the overview says nothing about diagrams.
    assert.equal((await f.call("get_project_context", {})).diagrams, undefined);
    for (const [name, diagram] of [["request-flow", fixtures.requestFlow()], ["ideas", fixtures.productIdeasMap()], ["platform", fixtures.platformArchitecture()],
      ["payment", fixtures.paymentSequence()]]) await f.call("diagram_write", { name, expectedRevision: 0, diagram });
    const outline = async (name) => (await f.call("diagram_read", { name })).outline.split("\n");
    const flow = await outline("request-flow");
    assert.deepEqual(flow.slice(0, 3), ['Diagrams/request-flow, revision 1: Flowchart "How a plan edit reaches the Agent".', "Steps:", "- click: You rename a phase (start)"]);
    for (const line of ["- client: The app posts the typed edit (code: app/src/client/plan-review.ts:40)", "- refused: Refused with a code (end, danger)", "Flow:", "- valid → posted [Yes]"]) {
      assert.ok(flow.includes(line), line);
    }
    const ideas = await outline("ideas");
    assert.deepEqual(ideas.slice(1, 3), ["Topic: Product ideas", "- Personal"]);
    for (const line of ["- Integrate", "  - Calendar sync", "    - Chat tools (info)"]) assert.ok(ideas.includes(line), line);
    const platform = await outline("platform");
    for (const line of ["Clients:", "- web: Web app (client)", "- core: Core API (service, code: service/src/transport/server.ts)", "Data:", "- postgres: PostgreSQL (database)",
      "Other components:", "- llm: LLM API (external)", "Connections:", "- sync → events [publishes] (does not wait)", "- ai → llm [prompts] (info)"]) {
      assert.ok(platform.includes(line), line);
    }
    assert.ok(platform.indexOf("Clients:") < platform.indexOf("Edge:") && platform.indexOf("Data:") < platform.indexOf("Other components:"));
    const payment = await outline("payment");
    assert.equal(payment[1], "Participants, left to right: shopper: Shopper (person); cashier: Cashier (person); pos: POS terminal (client); " +
      "card-reader: Card reader (client); card-auth: Card auth service (external)");
    assert.deepEqual(payment.slice(2, 4), ["Messages, in order:", "1. shopper → cashier: Hands over the groceries"]);
    for (const line of ["3. pos → cashier: Order total (reply)", "7. card-auth → card-reader: Approved (reply, positive)", "9. pos → pos: Prints the receipt"]) {
      assert.ok(payment.includes(line), line);
    }
    // The Agent's overview names each diagram, newest first, with how to build from them and file Tasks that cite them.
    const overview = await f.call("get_project_context", {});
    assert.deepEqual(overview.diagrams, [
      { cite: "Diagrams/payment", kind: "sequence", title: "Card payment at the till", revision: 1 },
      { cite: "Diagrams/platform", kind: "architecture", title: "Platform architecture", revision: 1 },
      { cite: "Diagrams/ideas", kind: "mindmap", title: "Product ideas", revision: 1 },
      { cite: "Diagrams/request-flow", kind: "flowchart", title: "How a plan edit reaches the Agent", revision: 1 }]);
    assert.equal(overview.omittedDiagrams, 0);
    assert.equal(overview.diagramGuidance, MANAGER_DIAGRAM_GUIDANCE);
    assert.match(MANAGER_DIAGRAM_GUIDANCE, /read it \(diagram_read returns an outline\) and build from it/u);
    assert.match(MANAGER_DIAGRAM_GUIDANCE, /In Tasks that use it, cite Diagrams\/<name> and the relevant nodes so the subagent reads it/u);
    // It names at most eight, counts the rest and stays within the overview's budget.
    for (let index = 0; index < 6; index += 1) await f.call("diagram_write", { name: `flow-${index}`, expectedRevision: 0, diagram: fixtures.requestFlow() });
    const crowded = managerContextOverview(await f.context(), { projectId: "project-1", manager: f.project.team.manager, consultants: [] });
    assert.deepEqual([crowded.diagrams.length, crowded.omittedDiagrams, crowded.diagrams[0].cite], [8, 2, "Diagrams/flow-5"]);
    assert.ok(new TextEncoder().encode(JSON.stringify(crowded)).length <= limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "agentOverviewKib"));
  });
  await assertContractCase("P10DUALAGENT-03/ADR-393: the human session reads diagrams as facts while project coordination draws them", async () => {
    const f = fixture();
    assert.deepEqual(await f.humanCall("diagram_list", {}), { diagrams: [],
      guidance: "No diagrams yet. Project coordination draws them; when the human asks for one, forward it with forward_to_project." });
    await f.call("diagram_write", { name: "bug-report", expectedRevision: 0, diagram: fixtures.bugReportFlow() });
    const listed = await f.humanCall("diagram_list", {});
    assert.deepEqual(listed.diagrams.map(({ name }) => name), ["bug-report"]);
    assert.equal(listed.guidance, "Read one with diagram_read(name) and cite it as Diagrams/<name>. Project coordination draws and changes them.");
    assert.match((await f.humanCall("diagram_read", { name: "bug-report" })).outline, /^Diagrams\/bug-report, revision 1: Flowchart/u);
    await assert.rejects(f.humanCall("diagram_write", { name: "bug-report", expectedRevision: 1, diagram: fixtures.bugReportFlow() }),
      { orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED", statusCode: 403 });
    // The human session's overview names the diagrams without the coordinator's instructions for building from them.
    const identity = { projectId: "project-1", manager: f.project.team.manager, consultants: [] };
    const humanView = managerContextOverview({ ...await f.context(), sessionKind: "human" }, identity);
    assert.deepEqual(humanView.diagrams.map(({ cite }) => cite), ["Diagrams/bug-report"]);
    assert.equal(humanView.diagramGuidance, undefined);
    assert.equal(managerContextOverview(await f.context(), identity).diagramGuidance, MANAGER_DIAGRAM_GUIDANCE);
  });

  await assertContractCase("P10CHECKS-01/ADR-344: the Agent's overview names the human's checks and whether a failure holds the merge", async () => {
    const f = await fixture();
    const identity = { projectId: "project-1", manager: f.project.team.manager, consultants: [] };
    assert.equal(managerContextOverview(await f.context(), identity).projectChecks, undefined, "no checks, no entry");
    const overview = managerContextOverview({ ...await f.context(), projectChecks: { names: ["Tests", "Lint"], holdMerge: true } }, identity);
    assert.deepEqual(overview.projectChecks, { names: ["Tests", "Lint"], holdMerge: true });
  });

  await assertContractCase("UI-172/PM-122: a Task carries the outlines of the diagrams it cites, at most four within their budget", () => {
    // Citations count in the order they first appear, once each, including a cited file; lookalikes do not.
    assert.deepEqual(citedDiagramNames(["Build the Personal branch of Diagrams/ideas, as in Diagrams/ideas.json.",
      "Match Diagrams/request-flow; not myDiagrams/x or Diagrams/Bad."]), ["ideas", "request-flow"]);
    assert.deepEqual(citedDiagramNames(["Diagrams/a Diagrams/b Diagrams/c Diagrams/d Diagrams/e"]), ["a", "b", "c", "d"]);
    assert.deepEqual(citedDiagramNames(["No diagram here."]), []);
    const view = (name, document) => projectDiagramView({ aggregateId: `project-diagram:project-1:${name}`, tenantId: "tenant-1", projectId: "project-1", name,
      version: 2, document: parseProjectDiagramDocument(document), savedAt: "2026-09-29T12:00:00.000Z", savedBy: { kind: "agent", id: "lead" },
      createdAt: "2026-09-29T11:00:00.000Z" });
    // One cited diagram travels whole.
    const ideas = view("ideas", fixtures.productIdeasMap());
    assert.deepEqual(taskDiagramOutlines([ideas]), [{ cite: "Diagrams/ideas", revision: 2, outline: projectDiagramOutline(ideas) }]);
    // Four large ones share the budget; each is cut at a line and says how much remains and where to read it.
    const large = Array.from({ length: 4 }, (_, index) => view(`large-${index}`, { kind: "flowchart", title: `Large ${index}`,
      nodes: Array.from({ length: 80 }, (_, node) => ({ id: `n${node}`, label: `Step ${node} ${"of the long checkout journey ".repeat(2).trim()}` })),
      edges: Array.from({ length: 79 }, (_, edge) => ({ from: `n${edge}`, to: `n${edge + 1}`, label: "then continues" })) }));
    const outlines = taskDiagramOutlines(large);
    const bytes = value => new TextEncoder().encode(value).length;
    assert.equal(outlines.length, 4);
    for (const [index, { cite, outline }] of outlines.entries()) {
      assert.equal(cite, `Diagrams/large-${index}`);
      assert.ok(bytes(outline) <= limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "taskDiagramKib") / 4, `${cite}: ${bytes(outline)}`);
      assert.match(outline.split("\n").at(-1), new RegExp(`^… \\d+ more lines: read Diagrams/large-${index} with diagram_read\\.$`, "u"));
      assert.ok(outline.startsWith(`Diagrams/large-${index}, revision 2: Flowchart "Large ${index}".\nSteps:\n- n0: Step 0`), outline.slice(0, 120));
    }
  });

  await assertContractCase("UI-172/FR-TOOL-001/NFR-REL-001: diagram tools return typed rejections, replay a retried write and remove at the current revision", async () => {
    const f = fixture();
    const map = fixtures.productIdeasMap();
    const notATree = await f.call("diagram_write", { name: "ideas", expectedRevision: 0, diagram: { ...map, edges: [...map.edges, { from: "data", to: "personal-1" }] } });
    assert.deepEqual([notATree.status, notATree.code, notATree.statusCode], ["rejected", "DIAGRAM_MINDMAP_NOT_A_TREE", 400]);
    // A refused connection comes with how to fix it, worded for the diagram's kind.
    assert.match(notATree.instruction, /every other node needs exactly one edge into it, \{"from": its parent's id, "to": its own id\}/u);
    const refusal = async (diagram) => {
      const { code, instruction } = await f.call("diagram_write", { name: "refused", expectedRevision: 0, diagram });
      return [code, instruction];
    };
    // Branches given without edges leave every node but the topic unattached.
    assert.equal((await refusal({ ...map, edges: [] }))[0], "DIAGRAM_MINDMAP_NOT_A_TREE");
    const [labelCode, labelHow] = await refusal({ ...map, edges: map.edges.map((edge, index) => index === 0 ? { ...edge, label: "has" } : edge) });
    assert.deepEqual([labelCode, labelHow], ["DIAGRAM_EDGE_LABEL_INVALID", "A mind map's edges carry only from and to: no label, style or tone."]);
    const flow = fixtures.bugReportFlow();
    assert.deepEqual(await refusal({ ...flow, edges: flow.edges.map((edge, index) => index === 0 ? { ...edge, label: "x".repeat(25) } : edge) }),
      ["DIAGRAM_EDGE_LABEL_INVALID", "An edge's label is 1 to 24 characters, such as Yes or No."]);
    const chain = Array.from({ length: 8 }, (_, index) => ({ id: `level-${index}`, label: `Level ${index}` }));
    const [deepCode, deepHow] = await refusal({ kind: "mindmap", title: "Too deep", nodes: chain,
      edges: chain.slice(1).map(({ id }, index) => ({ from: chain[index].id, to: id })) });
    assert.equal(deepCode, "DIAGRAM_MINDMAP_TOO_DEEP");
    assert.match(deepHow, /at most six levels below its topic/u);
    assert.deepEqual(await refusal({ ...map, nodes: map.nodes.map((node, index) => index === 1 ? { ...node, shape: "step" } : node) }),
      ["DIAGRAM_SHAPE_INVALID", "A mind map's nodes have no shape; leave it out and connect them with edges."]);
    // A shape its kind does not draw names the shapes it does, each its own outline.
    const payment = fixtures.paymentSequence();
    assert.deepEqual(await refusal({ ...payment, nodes: [...payment.nodes, { id: "check", label: "Check", shape: "decision" }] }), ["DIAGRAM_SHAPE_INVALID",
      "A sequence diagram's shapes are service (the default, so leave it out), client, database, queue, external, person. "
        + "Each draws its own outline, so pick the one that says what the node is."]);
    assert.match((await refusal({ ...flow, nodes: [...flow.nodes, { id: "bus", label: "Bus", shape: "queue" }] }))[1],
      /^A flowchart's shapes are step \(the default, so leave it out\), start, end, decision, input, database, note\. /u);
    const platform = fixtures.platformArchitecture();
    assert.match((await refusal({ ...platform, nodes: [...platform.nodes, { id: "go", label: "Go", shape: "start" }] }))[1],
      /^An architecture diagram's shapes are service \(the default, so leave it out\), client, database, queue, external, person, decision, note\. /u);
    const badName = await f.call("diagram_write", { name: "Ideas!", expectedRevision: 0, diagram: map });
    assert.deepEqual([badName.code, badName.statusCode, badName.instruction], ["DIAGRAM_NAME_INVALID", 400, undefined]);
    // A read reports its typed failure directly; only mutations are journaled as rejections.
    await assert.rejects(f.call("diagram_read", { name: "nothing" }), (error) => error.orchestraReasonCode === "DIAGRAM_NOT_FOUND" && error.statusCode === 404);
    assert.equal((await f.call("diagram_write", { name: "ideas", expectedRevision: -1, diagram: map })).code, "DIAGRAM_REVISION_INVALID");
    // The same request identity replays its committed result instead of drawing again.
    const first = await f.call("diagram_write", { name: "ideas", expectedRevision: 0, diagram: map }, "request-draw");
    const again = await f.call("diagram_write", { name: "ideas", expectedRevision: 0, diagram: map }, "request-draw");
    assert.deepEqual(again, first);
    assert.equal((await f.diagrams.read("tenant-1", "project-1", "ideas")).version, 1);
    const removed = await f.call("diagram_remove", { name: "ideas", expectedRevision: 1 });
    assert.deepEqual([removed.status, removed.removed, removed.revision], ["recorded", "Diagrams/ideas", 2]);
    assert.deepEqual((await f.call("diagram_list", {})).diagrams, []);
    assert.equal((await f.call("diagram_remove", { name: "ideas", expectedRevision: 2 })).code, "DIAGRAM_NOT_FOUND");
    // A removed name is drawn again from revision 0.
    assert.equal((await f.call("diagram_write", { name: "ideas", expectedRevision: 0, diagram: map })).diagram.revision, 3);
  });
}
