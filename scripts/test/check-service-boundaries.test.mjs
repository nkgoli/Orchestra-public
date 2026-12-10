// Exercises service-layer dependency rules with fixtures that isolate each permitted and forbidden import direction.
import assert from "node:assert/strict";
import test from "node:test";

import { findBoundaryViolations } from "../check-service-boundaries.mjs";

test("ADR-008 rejects framework and Node imports in the domain", () => {
  const findings = findBoundaryViolations(
    "service/src/domain/run.ts",
    'import Fastify from "fastify";\nimport { readFile } from "node:fs";',
  );

  assert.deepEqual(
    findings.map(({ rule }) => rule),
    ["external-import", "external-import"],
  );
});

test("ADR-008 rejects outward application dependencies", () => {
  const findings = findBoundaryViolations(
    "service/src/application/start-run.ts",
    'import { SqliteRunRepository } from "../infrastructure/sqlite-run.js";',
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "outward-import");
});

test("ADR-008 rejects cross-layer deep imports", () => {
  const findings = findBoundaryViolations(
    "service/src/transport/routes.ts",
    'import type { EventStorePort } from "../ports/event-store.js";',
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "deep-import");
});

test("ADR-008 rejects worker dependencies on infrastructure", () => {
  const findings = findBoundaryViolations(
    "service/src/workers/dispatch.ts",
    'import { SqliteOutbox } from "../infrastructure/sqlite-outbox.js";',
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "outward-import");
});

test("ADR-008 permits inward imports through public layer entries", () => {
  assert.deepEqual(findBoundaryViolations("service/src/ports/cockpit.ts",
    'import type { CockpitDetailView } from "@orchestra/schemas/wire/views";'), []);
  assert.equal(findBoundaryViolations("service/src/application/reader.ts",
    'import { parseCockpitProjection } from "@orchestra/schemas/wire";')[0].rule, "external-import");
  const source = [
    'import type { DomainEvent } from "../domain/index.js";',
    'import type { EventStorePort } from "../ports/index.js";',
  ].join("\n");

  assert.deepEqual(
    findBoundaryViolations("service/src/application/append-event.ts", source),
    [],
  );
});

test("ADR-008 permits framework imports only at an allowed edge", () => {
  const source = [
    'import Fastify from "fastify";',
    'import { timingSafeEqual } from "node:crypto";',
    'import type { ClockPort } from "../ports/index.js";',
  ].join("\n");

  assert.deepEqual(
    findBoundaryViolations("service/src/transport/server.ts", source),
    [],
  );
});

test("ADR-008 permits composition to wire every layer", () => {
  const source = [
    'import { createServer } from "../transport/index.js";',
    'import { SqliteEventStore } from "../infrastructure/index.js";',
    'import { dispatch } from "../workers/index.js";',
  ].join("\n");

  assert.deepEqual(
    findBoundaryViolations("service/src/composition/local-sidecar.ts", source),
    [],
  );
});

test("ADR-008 ignores import-like prose in comments and strings", () => {
  const source = [
    '// The adapter imports values from "node:fs" only at the edge.',
    '/* import Fastify from "fastify"; */',
    'const quoted = \'import data from "node:crypto"\';',
    'const templated = `export { data } from "node:path"`;',
    'export const value = "safe";',
  ].join("\n");

  assert.deepEqual(
    findBoundaryViolations("service/src/domain/commentary.ts", source),
    [],
  );
});

test("ADR-008 still inspects imports adjacent to import-like prose", () => {
  const source = [
    '// import allowed from "node:crypto"',
    'import { readFile } from "node:fs";',
    'const later = import("fastify");',
  ].join("\n");

  const findings = findBoundaryViolations(
    "service/src/domain/real-imports.ts",
    source,
  );

  assert.deepEqual(
    findings.map(({ rule, line }) => ({ rule, line })),
    [
      { rule: "external-import", line: 2 },
      { rule: "external-import", line: 3 },
    ],
  );
});

test("ADR-008 fails closed for service files outside declared layers", () => {
  const findings = findBoundaryViolations(
    "service/src/helpers.ts",
    "export const helper = true;",
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "unknown-layer");
});
