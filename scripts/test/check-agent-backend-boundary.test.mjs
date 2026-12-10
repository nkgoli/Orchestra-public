// Exercises the backend boundary checker against allowed adapters and deliberately forbidden cross-layer imports.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findAgentBackendBoundaryViolations, scanAgentBackendBoundary } from "../check-agent-backend-boundary.mjs";

test("FR-RUNTIME-009/NFR-MNT-001: nested untracked checkouts do not break or broaden the boundary scan", () => {
  const root = mkdtempSync(join(tmpdir(), "orchestra-boundary-scan-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    const nested = join(root, ".worktrees", "other-agent");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "--quiet", nested]);
    writeFileSync(join(nested, "private.txt"), "Not source for this checkout.");
    mkdirSync(join(root, "service", "src", "application"), { recursive: true });
    writeFileSync(join(root, "service", "src", "application", "bad.ts"), 'import { Agent } from "@openclaw/runtime";');
    writeFileSync(join(root, "asset.bin"), Buffer.from([0, 255, 128]));
    const findings = scanAgentBackendBoundary(root);
    assert.deepEqual(findings.map(({ path, rule }) => ({ path, rule })),
      [{ path: "service/src/application/bad.ts", rule: "provider-wire-import" }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("P8-24/FR-RUNTIME-001/009: domain cannot import an OpenClaw wire type", () => {
  const findings = findAgentBackendBoundaryViolations(
    "service/src/domain/remote-agent.ts",
    'import type { EventFrame } from "@openclaw/gateway-protocol";',
  );

  assert.deepEqual(findings.map(({ rule }) => rule), ["provider-wire-import"]);
});

test("P8-24/FR-RUNTIME-001/009: application code cannot deep-import an ACP adapter", () => {
  const findings = findAgentBackendBoundaryViolations(
    "service/src/application/remote-attempt.ts",
    'import { AcpAgentBackend } from "../infrastructure/runtime/acp-agent-backend.js";',
  );

  assert.deepEqual(findings.map(({ rule }) => rule), ["provider-wire-import"]);
});

test("P8-24/FR-RUNTIME-001/009: provider-neutral AgentBackend imports remain valid", () => {
  const findings = findAgentBackendBoundaryViolations(
    "service/src/application/remote-attempt.ts",
    'import type { AgentBackend } from "../ports/index.js";',
  );

  assert.deepEqual(findings, []);
});

test("P8-24/FR-RUNTIME-001: infrastructure retains provider-adapter ownership", () => {
  const findings = findAgentBackendBoundaryViolations(
    "service/src/infrastructure/runtime/openclaw-agent-backend.ts",
    'import { GatewayClient } from "@openclaw/gateway-client";',
  );

  assert.deepEqual(findings, []);
});

test("P8-24: comments and string content do not create false provider imports", () => {
  const source = [
    '// OpenClaw and Codex remain behind AgentBackend.',
    'const provider = "openclaw";',
    'export const handoff = provider;',
  ].join("\n");

  assert.deepEqual(
    findAgentBackendBoundaryViolations(
      "service/src/application/remote-attempt.ts",
      source,
    ),
    [],
  );
});
