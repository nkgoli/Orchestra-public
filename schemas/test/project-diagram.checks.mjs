/** Checks that the project diagram schema and the production diagram parser and transitions agree (ADR-315). */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import Ajv from "ajv";
import { parseProjectDiagramView } from "@orchestra/schemas/wire/diagram";
import { hasProjectDiagramDocument, projectDiagramSummary, projectDiagramView } from "../../service/dist/application/project-diagram-view.js";
import {
  parseProjectDiagramDocument,
  projectDiagramAggregateId,
  projectDiagramPayload,
  removeProjectDiagram,
  saveProjectDiagram,
} from "../../service/dist/domain/project-diagram.js";
import { FakeProjectDiagramFactory } from "../../testkit/src/index.mjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates committed diagram payloads and submitted documents at both boundaries. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(new URL("../project-diagram/project-diagram.v1.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
  const validatePayload = ajv.compile(schema);
  const validateDocument = ajv.getSchema(`${schema.$id}#/$defs/Document`);
  const diagrams = new FakeProjectDiagramFactory();
  const coordinates = (name) => ({ aggregateId: projectDiagramAggregateId("project-1", name), tenantId: "tenant-1", projectId: "project-1", name });
  const agent = { kind: "agent", id: "agent:lead" };

  await assertContractCase("UI-172/NFR-COMP-001: every committed diagram payload matches the project-diagram v1 schema", () => {
    for (const [name, document] of [["bug-report", diagrams.bugReportFlow()], ["ideas", diagrams.productIdeasMap()], ["request", diagrams.requestFlow()],
      ["platform", diagrams.platformArchitecture()], ["payment", diagrams.paymentSequence()]]) {
      assert.equal(validateDocument(document), true, JSON.stringify(validateDocument.errors));
      const saved = saveProjectDiagram(undefined, { ...coordinates(name), document: parseProjectDiagramDocument(document), actor: agent, at: "2026-09-29T10:00:00.000Z" });
      assert.equal(validatePayload(projectDiagramPayload(saved)), true, JSON.stringify(validatePayload.errors));
      const removed = removeProjectDiagram(saved.state, { actor: { kind: "human", id: "human:owner" }, at: "2026-09-29T10:01:00.000Z" });
      assert.equal(validatePayload(projectDiagramPayload(removed)), true, JSON.stringify(validatePayload.errors));
    }
  });

  await assertContractCase("UI-172/NFR-COMP-001: the app's diagram view and the cockpit's diagram list match their wire contracts", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validateHierarchy = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkHierarchyProjection" });
    const saved = [["bug-report", diagrams.bugReportFlow()], ["ideas", diagrams.productIdeasMap()], ["platform", diagrams.platformArchitecture()],
      ["payment", diagrams.paymentSequence()]].map(([name, document], index) =>
      saveProjectDiagram(undefined, { ...coordinates(name), document: parseProjectDiagramDocument(document), actor: index === 0 ? agent : { kind: "human", id: "human:owner" },
        at: `2026-09-29T10:0${index}:00.000Z` }).state);
    for (const state of saved) {
      assert.equal(hasProjectDiagramDocument(state), true);
      const view = projectDiagramView(state);
      assert.deepEqual(parseProjectDiagramView(JSON.parse(JSON.stringify(view))), view);
    }
    assert.deepEqual(parseProjectDiagramView(projectDiagramView(saved[0])).nodes.find(({ id }) => id === "uploaded"), { id: "uploaded", label: "Attachment uploaded?", shape: "decision" });
    const hierarchy = { asOfPosition: "9", truncated: false, items: [], diagrams: saved.map(projectDiagramSummary) };
    assert.equal(validateHierarchy(hierarchy), true, JSON.stringify(validateHierarchy.errors));
    assert.deepEqual(hierarchy.diagrams.map(({ name, kind, revision, savedBy }) => [name, kind, revision, savedBy]),
      [["bug-report", "flowchart", 1, "agent"], ["ideas", "mindmap", 1, "human"], ["platform", "architecture", 1, "human"], ["payment", "sequence", 1, "human"]]);
    // An architecture's groups and a sequence's repeated, dashed and toned messages reach the app as written.
    assert.deepEqual(parseProjectDiagramView(projectDiagramView(saved[2])).nodes.find(({ id }) => id === "events"), { id: "events", label: "Event bus", shape: "queue", group: "Data" });
    assert.deepEqual(parseProjectDiagramView(projectDiagramView(saved[3])).edges.slice(6, 9), [
      { from: "card-auth", to: "card-reader", label: "Approved", style: "dashed", tone: "positive" },
      { from: "card-reader", to: "pos", label: "Payment approved" },
      { from: "pos", to: "pos", label: "Prints the receipt" },
    ]);
    // The human's read may name the diagram's saved revisions, newest first, to open an earlier one.
    const history = [{ revision: 2, title: "Bug report, v2", savedAt: "2026-09-29T10:05:00.000Z", savedBy: "agent" },
      { revision: 1, title: "Bug report flow", savedAt: "2026-09-29T10:00:00.000Z", savedBy: "human" }];
    assert.deepEqual(parseProjectDiagramView({ ...projectDiagramView(saved[0]), history }).history, history);
    for (const invalid of [[{ ...history[0], revision: 0 }], [{ ...history[0], savedBy: "system" }], [{ ...history[0], path: "Diagrams/x" }],
      [{ revision: 3, savedAt: history[0].savedAt, savedBy: "agent" }], Array.from({ length: 51 }, (_, index) => ({ ...history[1], revision: index + 1 }))]) {
      assert.throws(() => parseProjectDiagramView({ ...projectDiagramView(saved[0]), history: invalid }), /PROJECT_DIAGRAM_INVALID/u);
    }
    // The app admits only the closed view: an unknown field, kind or shape is refused before anything is drawn.
    const view = projectDiagramView(saved[0]);
    for (const invalid of [{ ...view, layout: "left" }, { ...view, kind: "gantt" }, { ...view, revision: 0 },
      { ...view, nodes: [...view.nodes, { id: "x", label: "X", shape: "hexagon" }] }, { ...view, savedBy: "system" },
      { ...view, edges: [{ from: "found", to: "open-form", style: "dotted" }] }, { ...view, edges: [{ from: "found", to: "open-form", label: "x".repeat(49) }] }]) {
      assert.throws(() => parseProjectDiagramView(invalid), /PROJECT_DIAGRAM_INVALID/u);
    }
    assert.equal(validateHierarchy({ ...hierarchy, diagrams: [{ ...hierarchy.diagrams[0], nodes: [] }] }), false);
  });

  await assertContractCase("UI-172/NFR-COMP-001: the schema is closed where the parser is", () => {
    const flow = diagrams.bugReportFlow();
    for (const document of [
      { ...flow, kind: "gantt" },
      { ...flow, layout: "left" },
      { ...flow, nodes: [...flow.nodes, { id: "x", label: "X", x: 10 }] },
      { ...flow, nodes: [...flow.nodes, { id: "Bad Id", label: "B" }] },
      { ...flow, nodes: [...flow.nodes, { id: "up", label: "Up", ref: { path: "/etc/passwd" } }] },
      { ...flow, title: "x".repeat(81) },
      { ...flow, nodes: [] },
    ]) {
      assert.equal(validateDocument(document), false);
      assert.throws(() => parseProjectDiagramDocument(document));
    }
  });
}
