/** Checks project diagrams (ADR-315): bounded validated flowcharts, mind maps, architecture and sequence diagrams, revisions, removal and replay. */

import assert from "node:assert/strict";
import {
  PROJECT_DIAGRAM_EVENT_SCHEMA,
  PROJECT_DIAGRAM_LIMITS,
  ProjectDiagramError,
  latestProjectDiagrams,
  parseProjectDiagramDocument,
  parseProjectDiagramName,
  projectDiagramAggregateId,
  projectDiagramPayload,
  projectDiagramShapes,
  removeProjectDiagram,
  replayProjectDiagram,
  saveProjectDiagram,
} from "../../../dist/domain/index.js";
import { FakeProjectDiagramFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const agent = { kind: "agent", id: "agent:lead" };
const human = { kind: "human", id: "human:owner" };

/** Asserts a typed diagram rejection. */
function rejects(action, code) {
  assert.throws(action, (error) => error instanceof ProjectDiagramError && error.code === code, code);
}

/** Verifies the diagram document and its transitions. */
export async function verifyContract() {
  const diagrams = new FakeProjectDiagramFactory();
  const coordinates = (name) => ({ aggregateId: projectDiagramAggregateId("project-1", name), tenantId: "tenant-1", projectId: "project-1", name });

  await assertContractCase("UI-172: a flowchart keeps its shapes, tones, labeled branches and loops, in canonical form", () => {
    const flow = parseProjectDiagramDocument(diagrams.bugReportFlow({
      nodes: [...diagrams.bugReportFlow().nodes.slice(0, -1), { id: "confirmed", label: "  Ticket ID shown  ", shape: "end", tone: "positive" }],
    }));
    assert.equal(flow.kind, "flowchart");
    assert.equal(flow.nodes.at(-1).label, "Ticket ID shown");
    // Defaults are omitted: a step with a neutral tone is just an id and a label.
    const step = parseProjectDiagramDocument({ kind: "flowchart", title: "One", nodes: [{ id: "a", label: "A", shape: "step", tone: "neutral" }], edges: [] });
    assert.deepEqual(step.nodes, [{ id: "a", label: "A" }]);
    // Loops back are allowed in a flowchart.
    assert.ok(flow.edges.some(({ from, to }) => from === "retry" && to === "attach"));
    assert.deepEqual(flow.edges.find(({ from, to }) => from === "valid" && to === "invalid"), { from: "valid", to: "invalid", label: "Fail" });
    // A node may point to code.
    const request = parseProjectDiagramDocument(diagrams.requestFlow());
    assert.deepEqual(request.nodes[1].ref, { path: "app/src/client/plan-review.ts", line: 40 });
    // Edges are optional.
    assert.deepEqual(parseProjectDiagramDocument({ kind: "flowchart", title: "Just one", nodes: [{ id: "a", label: "A" }] }).edges, []);
  });

  await assertContractCase("UI-172: a mind map is one tree under its topic, at most six levels deep, without shapes or edge labels", () => {
    const map = parseProjectDiagramDocument(diagrams.productIdeasMap());
    assert.equal(map.nodes[0].label, "Product ideas");
    const chain = (depth) => ({ kind: "mindmap", title: "Deep", nodes: Array.from({ length: depth + 1 }, (_, index) => ({ id: `n${index}`, label: `N${index}` })),
      edges: Array.from({ length: depth }, (_, index) => ({ from: `n${index}`, to: `n${index + 1}` })) });
    assert.equal(parseProjectDiagramDocument(chain(PROJECT_DIAGRAM_LIMITS.depth)).nodes.length, 7);
    rejects(() => parseProjectDiagramDocument(chain(PROJECT_DIAGRAM_LIMITS.depth + 1)), "DIAGRAM_MINDMAP_TOO_DEEP");
    const base = diagrams.productIdeasMap();
    // Two parents, a detached idea, an edge into the topic and a cycle are not one tree.
    rejects(() => parseProjectDiagramDocument({ ...base, edges: [...base.edges, { from: "data", to: "personal-1" }] }), "DIAGRAM_MINDMAP_NOT_A_TREE");
    rejects(() => parseProjectDiagramDocument({ ...base, nodes: [...base.nodes, { id: "lonely", label: "Lonely" }] }), "DIAGRAM_MINDMAP_NOT_A_TREE");
    rejects(() => parseProjectDiagramDocument({ ...base, edges: [...base.edges, { from: "data", to: "ideas" }] }), "DIAGRAM_MINDMAP_NOT_A_TREE");
    rejects(() => parseProjectDiagramDocument({ kind: "mindmap", title: "Loop", nodes: [{ id: "t", label: "T" }, { id: "a", label: "A" }, { id: "b", label: "B" }],
      edges: [{ from: "a", to: "b" }, { from: "b", to: "a" }] }), "DIAGRAM_MINDMAP_NOT_A_TREE");
    rejects(() => parseProjectDiagramDocument({ ...base, nodes: [{ ...base.nodes[0], shape: "start" }, ...base.nodes.slice(1)] }), "DIAGRAM_SHAPE_INVALID");
    rejects(() => parseProjectDiagramDocument({ ...base, edges: [{ ...base.edges[0], label: "Yes" }, ...base.edges.slice(1)] }), "DIAGRAM_EDGE_LABEL_INVALID");
    rejects(() => parseProjectDiagramDocument({ ...base, edges: [{ ...base.edges[0], style: "dashed" }, ...base.edges.slice(1)] }), "DIAGRAM_EDGE_STYLE_INVALID");
    rejects(() => parseProjectDiagramDocument({ ...base, edges: [{ ...base.edges[0], tone: "info" }, ...base.edges.slice(1)] }), "DIAGRAM_EDGE_TONE_INVALID");
    rejects(() => parseProjectDiagramDocument({ ...base, nodes: [base.nodes[0], { ...base.nodes[1], group: "Ideas" }, ...base.nodes.slice(2)] }), "DIAGRAM_GROUP_INVALID");
  });

  await assertContractCase("UI-172: an architecture's components take their shapes and at most six colored groups; its connectors may be labeled, dashed and toned", () => {
    const platform = parseProjectDiagramDocument(diagrams.platformArchitecture());
    assert.equal(platform.kind, "architecture");
    assert.deepEqual(platform.nodes.find(({ id }) => id === "postgres"), { id: "postgres", label: "PostgreSQL", shape: "database", group: "Data" });
    assert.deepEqual(platform.edges.find(({ from }) => from === "sync"), { from: "sync", to: "events", label: "publishes", style: "dashed" });
    assert.deepEqual(platform.edges.find(({ to }) => to === "llm"), { from: "ai", to: "llm", label: "prompts", tone: "info" });
    // Defaults are omitted: a service with a neutral tone, and a solid neutral connector.
    const plain = parseProjectDiagramDocument({ kind: "architecture", title: "Two", nodes: [{ id: "a", label: "A", shape: "service", tone: "neutral", group: " Core " },
      { id: "b", label: "B" }], edges: [{ from: "a", to: "b", style: "solid", tone: "neutral" }] });
    assert.deepEqual(plain.nodes, [{ id: "a", label: "A", group: "Core" }, { id: "b", label: "B" }]);
    assert.deepEqual(plain.edges, [{ from: "a", to: "b" }]);
    const base = diagrams.platformArchitecture();
    const seven = base.nodes.slice(0, 7).map((node, index) => ({ ...node, group: `Group ${index + 1}` }));
    const cases = [
      [{ ...base, nodes: [...base.nodes, { id: "start", label: "Start", shape: "start" }] }, "DIAGRAM_SHAPE_INVALID"],
      [{ ...base, nodes: seven, edges: [] }, "DIAGRAM_GROUP_LIMIT"],
      [{ ...base, nodes: [...base.nodes, { id: "long", label: "Long", group: "x".repeat(25) }] }, "DIAGRAM_GROUP_INVALID"],
      [{ ...base, edges: [...base.edges, { from: "core", to: "core" }] }, "DIAGRAM_EDGE_SELF"],
      [{ ...base, edges: [...base.edges, { from: "web", to: "cdn", label: "again" }] }, "DIAGRAM_EDGE_DUPLICATE"],
      [{ ...base, edges: [...base.edges, { from: "web", to: "gateway", label: "x".repeat(25) }] }, "DIAGRAM_EDGE_LABEL_INVALID"],
      [{ ...base, edges: [...base.edges, { from: "web", to: "gateway", style: "dotted" }] }, "DIAGRAM_EDGE_STYLE_INVALID"],
      [{ ...base, edges: [...base.edges, { from: "web", to: "gateway", tone: "green" }] }, "DIAGRAM_EDGE_TONE_INVALID"],
    ];
    for (const [document, code] of cases) rejects(() => parseProjectDiagramDocument(document), code);
    // Groups belong to architectures only.
    const flow = diagrams.bugReportFlow();
    rejects(() => parseProjectDiagramDocument({ ...flow, nodes: [{ ...flow.nodes[0], group: "Users" }, ...flow.nodes.slice(1)] }), "DIAGRAM_GROUP_INVALID");
    rejects(() => parseProjectDiagramDocument({ ...flow, nodes: [...flow.nodes, { id: "bus", label: "Bus", shape: "queue" }] }), "DIAGRAM_SHAPE_INVALID");
  });

  await assertContractCase("UI-172: each shape draws its own outline, so an architecture may branch at a decision and a flowchart may keep its data in a database", () => {
    // Diagram nodes retain the shape associated with their kind.
    const platform = diagrams.platformArchitecture();
    const branching = parseProjectDiagramDocument({ ...platform, nodes: [...platform.nodes, { id: "allowed", label: "Price allowed?", shape: "decision" }],
      edges: [...platform.edges, { from: "core", to: "allowed" }, { from: "allowed", to: "postgres", label: "Yes" }] });
    assert.deepEqual(branching.nodes.at(-1), { id: "allowed", label: "Price allowed?", shape: "decision" });
    const flow = diagrams.bugReportFlow();
    const stored = parseProjectDiagramDocument({ ...flow, nodes: [...flow.nodes, { id: "tickets", label: "Tickets", shape: "database" }] });
    assert.deepEqual(stored.nodes.at(-1), { id: "tickets", label: "Tickets", shape: "database" });
    // A sequence's participants are components; none of them decides.
    const payment = diagrams.paymentSequence();
    rejects(() => parseProjectDiagramDocument({ ...payment, nodes: [...payment.nodes, { id: "check", label: "Check", shape: "decision" }] }), "DIAGRAM_SHAPE_INVALID");
    // Each kind's shapes, its default first; a mind map's ideas have none.
    assert.deepEqual(projectDiagramShapes("flowchart"), ["step", "start", "end", "decision", "input", "database", "note"]);
    assert.deepEqual(projectDiagramShapes("architecture"), ["service", "client", "database", "queue", "external", "person", "decision", "note"]);
    assert.deepEqual(projectDiagramShapes("sequence"), ["service", "client", "database", "queue", "external", "person"]);
    assert.deepEqual(projectDiagramShapes("mindmap"), []);
  });

  await assertContractCase("UI-172: a sequence's participants stand side by side and its messages run in order, repeating and to themselves", () => {
    const payment = parseProjectDiagramDocument(diagrams.paymentSequence());
    assert.equal(payment.kind, "sequence");
    assert.deepEqual(payment.edges.map(({ from, to }) => `${from}>${to}`).slice(0, 3), ["shopper>cashier", "cashier>pos", "pos>cashier"]);
    assert.deepEqual(payment.edges[6], { from: "card-auth", to: "card-reader", label: "Approved", style: "dashed", tone: "positive" });
    // A participant may message itself, and the same two may talk again.
    assert.deepEqual(payment.edges[8], { from: "pos", to: "pos", label: "Prints the receipt" });
    const again = parseProjectDiagramDocument({ ...diagrams.paymentSequence(), edges: [...diagrams.paymentSequence().edges, { from: "shopper", to: "cashier", label: "Says thanks" }] });
    assert.equal(again.edges.filter(({ from, to }) => from === "shopper" && to === "cashier").length, 2);
    // A message has room for 48 characters.
    const long = "x".repeat(PROJECT_DIAGRAM_LIMITS.message);
    assert.equal(parseProjectDiagramDocument({ ...diagrams.paymentSequence(), edges: [{ from: "shopper", to: "cashier", label: long }] }).edges[0].label, long);
    const base = diagrams.paymentSequence();
    const cases = [
      [{ ...base, edges: [{ from: "shopper", to: "cashier", label: `${long}x` }] }, "DIAGRAM_EDGE_LABEL_INVALID"],
      [{ ...base, nodes: Array.from({ length: 13 }, (_, index) => ({ id: `p${index}`, label: `P${index}` })), edges: [] }, "DIAGRAM_PARTICIPANT_LIMIT"],
      [{ ...base, nodes: [...base.nodes, { id: "memo", label: "Memo", shape: "note" }] }, "DIAGRAM_SHAPE_INVALID"],
      [{ ...base, nodes: [...base.nodes, { id: "bank", label: "Bank", group: "Banks" }] }, "DIAGRAM_GROUP_INVALID"],
    ];
    for (const [document, code] of cases) rejects(() => parseProjectDiagramDocument(document), code);
  });

  await assertContractCase("UI-172/FR-TOOL-001: an invalid document is refused with a code that names the problem", () => {
    const flow = diagrams.bugReportFlow();
    const cases = [
      [{ ...flow, kind: "gantt" }, "DIAGRAM_KIND_INVALID"],
      [{ ...flow, title: "" }, "DIAGRAM_TITLE_INVALID"],
      [{ ...flow, title: "x".repeat(81) }, "DIAGRAM_TITLE_INVALID"],
      [{ ...flow, summary: "Two\nlines" }, "DIAGRAM_SUMMARY_INVALID"],
      [{ ...flow, nodes: [] }, "DIAGRAM_NODES_INVALID"],
      [{ ...flow, nodes: Array.from({ length: 81 }, (_, index) => ({ id: `n${index}`, label: "N" })), edges: [] }, "DIAGRAM_NODE_LIMIT"],
      [{ ...flow, nodes: [...flow.nodes, { id: "Bad Id", label: "B" }] }, "DIAGRAM_NODE_ID_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { ...flow.nodes[0] }] }, "DIAGRAM_NODE_DUPLICATE"],
      [{ ...flow, nodes: [...flow.nodes, { id: "long", label: "x".repeat(81) }] }, "DIAGRAM_LABEL_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { id: "hex", label: "Hex", shape: "hexagon" }] }, "DIAGRAM_SHAPE_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { id: "red", label: "Red", tone: "red" }] }, "DIAGRAM_TONE_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { id: "up", label: "Up", ref: { path: "../secrets.txt" } }] }, "DIAGRAM_REF_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { id: "abs", label: "Abs", ref: { path: "/etc/passwd" } }] }, "DIAGRAM_REF_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { id: "drive", label: "Drive", ref: { path: "C:\\app.ts" } }] }, "DIAGRAM_REF_INVALID"],
      [{ ...flow, nodes: [...flow.nodes, { id: "line", label: "Line", ref: { path: "src/a.ts", line: 0 } }] }, "DIAGRAM_REF_INVALID"],
      [{ ...flow, edges: "none" }, "DIAGRAM_EDGES_INVALID"],
      [{ ...flow, edges: Array.from({ length: 161 }, () => ({ from: "found", to: "open-form" })) }, "DIAGRAM_EDGE_LIMIT"],
      [{ ...flow, edges: [...flow.edges, { from: "found", to: "nowhere" }] }, "DIAGRAM_EDGE_NODE_UNKNOWN"],
      [{ ...flow, edges: [...flow.edges, { from: "found", to: "found" }] }, "DIAGRAM_EDGE_SELF"],
      [{ ...flow, edges: [...flow.edges, { from: "found", to: "open-form" }] }, "DIAGRAM_EDGE_DUPLICATE"],
      [{ ...flow, edges: [...flow.edges, { from: "found", to: "attach", label: "x".repeat(25) }] }, "DIAGRAM_EDGE_LABEL_INVALID"],
      [{ ...flow, layout: "left" }, "DIAGRAM_FIELD_UNKNOWN"],
      [{ ...flow, nodes: [...flow.nodes, { id: "x", label: "X", x: 10 }] }, "DIAGRAM_FIELD_UNKNOWN"],
      ["a diagram", "DIAGRAM_INVALID"],
    ];
    for (const [document, code] of cases) rejects(() => parseProjectDiagramDocument(document), code);
    assert.equal(parseProjectDiagramName("checkout-flow"), "checkout-flow");
    for (const name of ["", "Checkout", "-flow", "a".repeat(41), "a/b", 7]) rejects(() => parseProjectDiagramName(name), "DIAGRAM_NAME_INVALID");
  });

  await assertContractCase("UI-172: each save is a revision, a removal keeps the record, and drawing the name again starts anew", () => {
    const first = saveProjectDiagram(undefined, { ...coordinates("bug-report"), document: parseProjectDiagramDocument(diagrams.bugReportFlow()), actor: agent,
      at: "2026-09-29T10:00:00.000Z" });
    assert.deepEqual([first.action, first.previousVersion, first.state.version, first.state.createdAt, first.state.savedBy], ["saved", 0, 1,
      "2026-09-29T10:00:00.000Z", agent]);
    const second = saveProjectDiagram(first.state, { ...coordinates("bug-report"), document: parseProjectDiagramDocument(diagrams.bugReportFlow({ title: "Bug report, v2" })),
      actor: agent, at: "2026-09-29T10:05:00.000Z" });
    assert.deepEqual([second.state.version, second.state.createdAt, second.state.document.title], [2, "2026-09-29T10:00:00.000Z", "Bug report, v2"]);
    const removed = removeProjectDiagram(second.state, { actor: human, at: "2026-09-29T10:10:00.000Z" });
    assert.deepEqual([removed.action, removed.state.version, removed.state.document, removed.state.savedBy], ["removed", 3, undefined, human]);
    rejects(() => removeProjectDiagram(removed.state, { actor: human, at: "2026-09-29T10:11:00.000Z" }), "DIAGRAM_NOT_FOUND");
    rejects(() => removeProjectDiagram(undefined, { actor: human, at: "2026-09-29T10:11:00.000Z" }), "DIAGRAM_NOT_FOUND");
    const again = saveProjectDiagram(removed.state, { ...coordinates("bug-report"), document: parseProjectDiagramDocument(diagrams.requestFlow()), actor: agent,
      at: "2026-09-29T10:20:00.000Z" });
    assert.deepEqual([again.state.version, again.state.createdAt], [4, "2026-09-29T10:20:00.000Z"]);
    // Replay rebuilds from the events, refusing a gap or a foreign event.
    const event = (transition) => ({ schema: PROJECT_DIAGRAM_EVENT_SCHEMA, payload: projectDiagramPayload(transition) });
    assert.deepEqual(replayProjectDiagram([event(first), event(second)]), second.state);
    assert.deepEqual(replayProjectDiagram([event(again)]), again.state);
    assert.throws(() => replayProjectDiagram([event(first), event(removed)]), (error) => error.code === "DIAGRAM_EVENT_INVALID");
    assert.throws(() => replayProjectDiagram([{ schema: "orchestra.other.v1", payload: {} }]), (error) => error.code === "DIAGRAM_EVENT_INVALID");
    assert.throws(() => replayProjectDiagram([]), (error) => error.code === "DIAGRAM_NOT_FOUND");
  });

  await assertContractCase("UI-172: a project's current diagrams come from the newest event of each, newest first, without removed ones", () => {
    const committed = (transition, position) => ({ id: `event:${position}`, schema: PROJECT_DIAGRAM_EVENT_SCHEMA,
      aggregate: { type: "projectDiagram", id: transition.state.aggregateId, sequence: transition.state.version },
      projectFeed: { projectId: transition.state.projectId, position: String(position) }, payload: projectDiagramPayload(transition) });
    const save = (current, name, document, at, projectId = "project-1") => saveProjectDiagram(current, { ...coordinates(name), projectId,
      aggregateId: projectDiagramAggregateId(projectId, name), document: parseProjectDiagramDocument(document), actor: agent, at });
    const flow = save(undefined, "bug-report", diagrams.bugReportFlow(), "2026-09-29T10:00:00.000Z");
    const map = save(undefined, "ideas", diagrams.productIdeasMap(), "2026-09-29T10:01:00.000Z");
    const flow2 = save(flow.state, "bug-report", diagrams.bugReportFlow({ title: "Bug report, v2" }), "2026-09-29T10:02:00.000Z");
    const gone = save(undefined, "scratch", diagrams.requestFlow(), "2026-09-29T10:03:00.000Z");
    const removed = removeProjectDiagram(gone.state, { actor: human, at: "2026-09-29T10:04:00.000Z" });
    const foreign = save(undefined, "other", diagrams.requestFlow(), "2026-09-29T10:05:00.000Z", "project-2");
    const events = [flow, map, flow2, gone, removed, foreign].map((transition, index) => committed(transition, index + 1));
    assert.deepEqual(latestProjectDiagrams(events, "project-1").map(({ name, version }) => [name, version]), [["bug-report", 2], ["ideas", 1]]);
    assert.deepEqual(latestProjectDiagrams(events, "project-2").map(({ name }) => name), ["other"]);
  });
}
