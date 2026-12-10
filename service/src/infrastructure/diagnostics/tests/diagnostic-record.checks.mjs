/** Diagnostic record validation and export screening against synthetic unsafe inputs. */

import assert from "node:assert/strict";
import {
  DIAGNOSTIC_SCHEMA_VERSION,
  buildDiagnosticRecord,
  exportSafeRecord,
} from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Build synthetic rejection inputs at runtime so the repository itself contains
// no credential-shaped literal. The bytes passed to the security boundary stay identical.
const syntheticGitHubToken = ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_");
const syntheticAccessKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

/** Verify the closed schema, bounded coordinates, path classification and export refusals. */
export async function verifyContract() {
  const base = {
    severity: "error",
    code: "SIDECAR_START_FAILED",
    component: "sidecar",
    observedAt: "2026-07-29T12:00:00.000Z",
    diagnosticId: "diagnostic-1",
  };

  /** Apply case overrides to a valid record before exercising the validation boundary. */
  const build = (overrides = {}) => buildDiagnosticRecord({ ...base, ...overrides });

  await assertContractCase("a minimal valid record is stamped with the v1 schema version", () => {
    const result = build();
    assert.equal(result.ok, true);
    assert.equal(result.record.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION);
    assert.equal(result.record.code, "SIDECAR_START_FAILED");
  });

  await assertContractCase("trace identity is carried, not minted", () => {
    // Preserve the event envelope identity so diagnostics join the same journey.
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const result = build({
      traceId,
      spanId: "span-1",
      parentSpanId: "span-0",
      linkedSpanIds: ["span-a", "span-b"],
      causationId: "event-77",
    });
    assert.equal(result.ok, true);
    assert.equal(result.record.traceId, traceId);
    assert.equal(result.record.parentSpanId, "span-0");
    assert.deepEqual(result.record.linkedSpanIds, ["span-a", "span-b"]);
  });

  await assertContractCase("an unknown field is refused rather than dropped", () => {
    // Unknown fields must produce a caller-visible refusal.
    const result = build({ message: "the user's prompt" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknownField");
    assert.equal(result.field, "message");
  });

  await assertContractCase("every known credential shape is refused", () => {
    const secrets = [
      "sk-abcdefghijklmnopqrstuvwx",
      "sk-ant-abcdefghijklmnopqrstuvwx",
      syntheticGitHubToken,
      syntheticAccessKey,
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
      "xoxb-1234567890-abcdefghij",
    ];
    for (const secret of secrets) {
      const result = build({ operationId: secret });
      assert.equal(result.ok, false, `${secret} must be refused`);
      assert.equal(result.reason, "credentialShape");
    }
  });

  await assertContractCase("a refusal never echoes the offending value", () => {
    // Refusal receipts must not leak the rejected input through error reporting.
    const result = build({ operationId: syntheticGitHubToken });
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes("ghp_"), false);
    assert.equal(result.field, "operationId");
  });

  await assertContractCase("a recognisable absolute path collapses to its class, not its contents", () => {
    const cases = [
      ["C:\\Users\\sampleuser\\AppData\\Local\\Orchestra\\logs", "path:localAppData"],
      ["C:\\Users\\sampleuser\\AppData\\Roaming\\npm", "path:roamingAppData"],
      ["C:\\Program Files\\Orchestra", "path:programFiles"],
      ["C:\\Users\\sampleuser\\Documents", "path:userProfile"],
      ["\\\\server\\share\\thing", "path:unc"],
      ["/home/sampleuser/orchestra", "path:posixHome"],
      ["/usr/local/bin/codex", "path:posixSystem"],
      ["/tmp/scratch", "path:temp"],
    ];
    for (const [path, expected] of cases) {
      const result = build({ operationId: path });
      assert.equal(result.ok, true, `${path} should classify`);
      assert.equal(result.record.operationId, expected);
      // The user name must not survive classification.
      assert.equal(result.record.operationId.includes("sampleuser"), false);
    }
  });

  await assertContractCase("an unclassifiable absolute path is refused, not mapped to a catch-all", () => {
    const result = build({ operationId: "D:\\secret-project\\plans" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unclassifiablePath");
  });

  await assertContractCase("prohibited values are omitted, never hashed into a stable oracle", () => {
    // ADR-069 §6. A digest is reproducible, so anyone holding a candidate list can confirm
    // membership. Assert no 32+ hex run appears anywhere in the refusal.
    const result = build({ operationId: "sk-abcdefghijklmnopqrstuvwx" });
    assert.equal(result.ok, false);
    assert.equal(/[0-9a-f]{32,}/u.test(JSON.stringify(result)), false);
  });

  await assertContractCase("identifier, enum, and number boundaries fail closed", () => {
    assert.equal(build({ diagnosticId: "has spaces" }).reason, "invalidIdentifier");
    assert.equal(build({ code: "lowercase" }).reason, "invalidCode");
    assert.equal(build({ severity: "critical" }).reason, "invalidSeverity");
    assert.equal(build({ subsystem: "invented" }).reason, "invalidEnum");
    assert.equal(build({ outcome: "mostly" }).reason, "invalidEnum");
    assert.equal(build({ statusCode: 99 }).reason, "invalidNumber");
    assert.equal(build({ durationMs: Number.POSITIVE_INFINITY }).reason, "invalidNumber");
    assert.equal(build({ durationMs: -1 }).reason, "invalidNumber");
    assert.equal(build({ observedAt: "not-a-time" }).reason, "invalidInstant");
    assert.equal(build({ component: "renderer" }).reason, "invalidComponent");
  });

  await assertContractCase("causality links and counters are bounded", () => {
    const links = Array.from({ length: 9 }, (_, index) => `span-${index}`);
    assert.equal(build({ linkedSpanIds: links }).reason, "tooManyLinks");

    const counters = Object.fromEntries(
      Array.from({ length: 13 }, (_, index) => [`counter${index}`, index]),
    );
    assert.equal(build({ counters }).reason, "tooManyCounters");
    assert.equal(build({ counters: { bad_name: 1 } }).reason, "invalidIdentifier");
    assert.equal(build({ counters: { good: Number.NaN } }).reason, "invalidNumber");
  });

  await assertContractCase("HTTP records take a route template, never a URL", () => {
    assert.equal(build({ routeId: "/client/cockpit", method: "GET" }).ok, true);
    assert.equal(
      build({ routeId: "https://example.test/client?token=abc" }).reason,
      "invalidIdentifier",
    );
    assert.equal(build({ method: "TRACE" }).reason, "invalidEnum");
  });

  await assertContractCase("structural problems are reported before content suspicion", () => {
    // An oversized malformed value should read as the structural problem it is, so the call
    // site gets an actionable reason instead of a misleading credential warning.
    const result = build({ operationId: "x".repeat(200) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalidIdentifier");
  });

  await assertContractCase("opaque domain coordinates are accepted so a record can be navigated back", () => {
    const result = build({
      projectId: "welcome",
      workItemId: "work-1",
      attemptId: "attempt-1",
      runtimeSessionId: "session-1",
      runtimeTurnId: "turn-1",
      assignmentGeneration: "3",
    });
    assert.equal(result.ok, true);
    assert.equal(result.record.workItemId, "work-1");
    assert.equal(result.record.runtimeTurnId, "turn-1");
  });

  await assertContractCase("export revalidates the closed field set and nested counters", () => {
    const valid = build().record;
    assert.deepEqual(exportSafeRecord(valid), { safe: true });
    assert.deepEqual(exportSafeRecord({ ...valid, message: "old product content" }), {
      safe: false,
      reason: "unknownField",
      field: "message",
    });
    const tampered = { ...valid, counters: { good: 1, secret: "sk-abcdefghijklmnopqrstuvwx" } };
    assert.equal(exportSafeRecord(tampered).safe, false);
  });

  await assertContractCase("export admits only the bounded legacy desktop vocabulary", () => {
    const legacy = {
      timestampMs: Date.parse("2026-07-29T12:00:00.000Z"),
      component: "desktop",
      severity: "error",
      code: "APP_SERVICE_START_FAILED",
      diagnosticId: "diagnostic-legacy",
      processId: 42,
    };
    assert.deepEqual(exportSafeRecord(legacy), { safe: true });
    assert.equal(exportSafeRecord({ ...legacy, environment: "production" }).safe, false);
  });
}
