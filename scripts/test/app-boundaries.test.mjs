// Guards the client, shell and native dependency boundaries that keep platform effects behind admitted ports.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("ADR-021/028 shell abstraction and release CSP boundary", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/check-app-boundaries.mjs"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
