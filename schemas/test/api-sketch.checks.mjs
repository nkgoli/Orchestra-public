/** Checks the OpenAPI contract for concurrency headers, asynchronous control, replayable feeds, and resolvable references. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";
import Ajv2020 from "ajv/dist/2020.js";

/** Inspects declared HTTP/SSE boundaries and bounded creation progress without starting a service. */
export async function verifyContract() {
  // P0-14 — REST + SSE API sketch tests (baseline 14.2-14.7, NFR-COMP-001).

  const here = dirname(fileURLToPath(import.meta.url));
  const apiPath = join(here, "..", "api", "openapi.v1.json");
  const api = JSON.parse(readFileSync(apiPath, "utf8"));
  const methods = new Set(["get", "post", "put", "patch", "delete"]);

  await assertContractCase("UI-106/120/NFR-COMP-001: additive creation progress stays bounded and content-free", () => {
    const schema = JSON.parse(readFileSync(join(here, "..", "project-registry", "project-creation-progress.v1.schema.json"), "utf8"));
    const validate = new Ajv2020({ strict: true }).compile(schema);
    for (const progress of [null, { stage: "inspecting" }, { stage: "future-stage" }, { stage: "complete" },
      { stage: "checking", completedFiles: 0, totalFiles: 10000 }, { stage: "materializing", completedFiles: 5, totalFiles: 5 }]) {
      assert.equal(validate({ progress }), true, JSON.stringify(validate.errors));
    }
    for (const progress of [{ stage: "checking" }, { stage: "checking", completedFiles: -1, totalFiles: 1 },
      { stage: "checking", completedFiles: 0, totalFiles: 10001 }, { stage: "inspecting", path: "private" },
      { stage: "materializing", completedFiles: 0, totalFiles: 1, details: "private" }]) {
      assert.equal(validate({ progress }), false);
    }
    assert.equal(api.paths["/projects/{projectId}/creation-progress/{idempotencyKey}"].get.operationId, "readProjectCreationProgress");
  });

  /** Resolves a document-root JSON Pointer, including escaped property names. */
  const resolvePointer = (document, fragment) => {
    if (!fragment || fragment === "#") return document;
    assert.ok(fragment.startsWith("#/"), `unsupported JSON Pointer: ${fragment}`);
    return fragment
      .slice(2)
      .split("/")
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .reduce((value, part) => value?.[part], document);
  };

  /** Visits every nested JSON reference in the supplied document. */
  const walkRefs = (value, visit) => {
    if (Array.isArray(value)) {
      for (const item of value) walkRefs(item, visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.$ref === "string") visit(value.$ref);
    for (const child of Object.values(value)) walkRefs(child, visit);
  };

  const operations = [];
  for (const [path, pathItem] of Object.entries(api.paths)) {
    for (const [method, operation] of Object.entries(pathItem)) {
      if (methods.has(method)) operations.push({ path, method, operation });
    }
  }

  /** Resolves a locally referenced OpenAPI parameter before checking its declaration. */
  const dereferenceParameter = (parameter) => {
    if (!parameter.$ref) return parameter;
    return resolvePointer(api, `#/${parameter.$ref.split("#/")[1]}`);
  };

  /** Checks whether an operation declares the named required parameter at the requested location. */
  const hasParameter = (operation, name, location) =>
    (operation.parameters ?? [])
      .map(dereferenceParameter)
      .some((parameter) => parameter.name === name && parameter.in === location && parameter.required);

  await assertContractCase("P0-14 is an OpenAPI 3.1 document rooted at /api/v1", () => {
    assert.match(api.openapi, /^3\.1\./);
    assert.equal(api.servers[0].url, "/api/v1");
    assert.ok(api.security.some((entry) => "localSession" in entry));
    assert.ok(api.security.some((entry) => "bearerAuth" in entry));
  });

  await assertContractCase("baseline 14.1: every mutating endpoint requires Idempotency-Key", () => {
    for (const { path, method, operation } of operations.filter((item) =>
      ["post", "put", "patch", "delete"].includes(item.method))) {
      assert.equal(
        hasParameter(operation, "Idempotency-Key", "header"),
        true,
        `${method.toUpperCase()} ${path} must require Idempotency-Key`,
      );
    }
  });

  await assertContractCase("baseline 14.1: aggregate mutations require If-Match or declare the exact exception", () => {
    for (const { path, method, operation } of operations.filter((item) =>
      ["post", "put", "patch", "delete"].includes(item.method))) {
      const hasIfMatch = hasParameter(operation, "If-Match", "header");
      const exempt = operation["x-creates-resource"] === true || operation["x-commutative"] === true;
      assert.equal(
        hasIfMatch || exempt,
        true,
        `${method.toUpperCase()} ${path} needs If-Match or a declared exception`,
      );
      assert.notEqual(hasIfMatch && exempt, true, `${method.toUpperCase()} ${path} has an ambiguous exception`);
    }
  });

  await assertContractCase("baseline 14.3: control returns 202 operation convergence, not completion", () => {
    const pause = api.paths["/runs/{runId}/commands:pause"].post;
    assert.ok(pause.responses["202"].$ref.endsWith("/OperationAccepted"));
    const accepted = api.components.schemas.AsyncOperationAccepted;
    const required = accepted.allOf[1].required;
    for (const field of ["operationId", "commandId", "requestedState", "observedPhase", "acceptedAt"]) {
      assert.ok(required.includes(field), `missing async field ${field}`);
    }
  });

  await assertContractCase("baseline 14.4: public run payload uses headers/path without duplicating command metadata", () => {
    const payload = api.components.schemas.RunCreatePayload;
    assert.equal(payload.additionalProperties, false);
    assert.ok(payload.required.includes("workflowVersionId"));
    assert.ok(payload.required.includes("budget"));
    assert.equal("idempotencyKey" in payload.properties, false);
    assert.equal("expectedVersion" in payload.properties, false);
    assert.equal("projectId" in payload.properties, false);
  });

  await assertContractCase("baseline 14.5/14.6: API reuses the error and committed-event envelopes", () => {
    assert.equal(
      api.components.schemas.ApiProblem.allOf[0].$ref,
      "../error-envelope/error-envelope.v1.schema.json",
    );
    assert.ok(api.components.schemas.ApiProblem.allOf[1].required.includes("requestId"));
    assert.equal(
      api.components.responses.EventStream["x-sse-events"].committed.data.$ref,
      "../event-envelope/event-envelope.v1.schema.json",
    );
  });

  await assertContractCase("baseline 14.7: project and run feeds expose replay, ack, snapshot, and 410 resync", () => {
    for (const scope of ["projects/{projectId}", "runs/{runId}"]) {
      const feed = api.paths[`/${scope}/events`].get;
      assert.equal(hasParameter(feed, "after", "query"), false, "after is intentionally optional");
      assert.ok((feed.parameters ?? []).map(dereferenceParameter).some((p) => p.name === "after"));
      assert.ok(feed.responses["200"].$ref.endsWith("/EventStream"));
      assert.ok(feed.responses["410"].$ref.endsWith("/CursorExpired"));
      assert.ok(api.paths[`/${scope}/events:ack`].post);
      assert.ok(api.paths[`/${scope}/snapshot`].get);
    }
  });

  await assertContractCase("baseline 14.7: cursors are opaque and SSE control frames reveal no sensitive data", () => {
    const cursor = api.components.schemas.FeedCursor;
    assert.equal(cursor.type, "string");
    assert.match(cursor.description, /must not parse/i);

    const events = api.components.responses.EventStream["x-sse-events"];
    assert.equal(events.heartbeat.data, null);
    assert.equal(events.heartbeat.sensitiveDataAllowed, false);
    assert.ok(events.resync_required.data.$ref.endsWith("/ResyncRequired"));
    assert.deepEqual(api.components.schemas.StreamClosed.properties.reason.enum, [
      "authorization_revoked",
      "server_shutdown",
      "resync_required",
    ]);
  });

  await assertContractCase("P0-14: every internal and relative external JSON reference resolves", () => {

    walkRefs(api, (reference) => {
      if (reference.startsWith("#")) {
        assert.notEqual(resolvePointer(api, reference), undefined, `unresolved ${reference}`);
        return;
      }

      const [relativePath, fragment = ""] = reference.split("#");
      const targetPath = normalize(join(dirname(apiPath), relativePath));
      const target = JSON.parse(readFileSync(targetPath, "utf8"));
      assert.notEqual(resolvePointer(target, fragment ? `#${fragment}` : ""), undefined, `unresolved ${reference}`);
    });
  });
}
