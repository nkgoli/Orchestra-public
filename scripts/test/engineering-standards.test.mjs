/** Regression coverage for diff-scoped engineering checks. Only synthetic files are staged. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkEngineering, introducedFindings } from "../check-engineering.mjs";

test("legacy debt stays local to the original symbols and real calls never leak their arguments", () => {
  const legacy = "export function old() { console.log('old'); }";
  const extra = "\nexport const next = () => console.error('private test data');";
  const issues = introducedFindings("handler.ts", legacy, "\n" + legacy + extra);
  assert.equal(issues.length, 2);
  assert.ok(issues.every(issue => issue.line === 3));
  assert.doesNotMatch(JSON.stringify(issues), /private test data/u);
  assert.deepEqual(introducedFindings("handler.ts", legacy, "\n" + legacy), []);
});

test("comments and strings stay inert, documentation removal and new exports count", () => {
  const code = "/** Render the diagnostic help panel. */\nimport React from 'react';\n" +
    "/** Display the literal command as an example. */\nexport const Help = () => <pre>console.log()</pre>;";
  assert.deepEqual(introducedFindings("Help.tsx", "", code), []);
  assert.equal(introducedFindings("Help.tsx", code, code.slice(code.indexOf("import"))).length, 1);
  assert.deepEqual(introducedFindings("one.js", "", "// Examples\nconst text = 'console.log()';"), []);
  assert.equal(introducedFindings("new.ts", "", "export function work() {}").length, 2);
});

test("a file overview can follow a shebang or license and needs actual explanatory text", () => {
  const issues = header => introducedFindings("start.js", "", header + "\nstart();");
  assert.deepEqual(issues("#!/usr/bin/env node\n/**\n * Start the worker.\n */"), []);
  assert.deepEqual(issues("// SPDX-License-Identifier: Apache-2.0\n// Prépare le service."), []);
  for (const header of ["/**/", "// ---", "// @ts-check", "/* SPDX-License-Identifier: Apache-2.0 */"]) {
    assert.equal(issues(header).length, 1);
  }
});

test("includes staged, unstaged and untracked production changes while skipping test fixtures", t => {
  const cwd = mkdtempSync(join(tmpdir(), "orchestra-engineering-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe" });
  const dir = join(cwd, "service", "src");
  mkdirSync(join(dir, "tests"), { recursive: true });
  git("init", "--quiet");
  const old = "export function old() {}\n";
  writeFileSync(join(dir, "old.ts"), old);
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  writeFileSync(join(dir, "staged.ts"), "const a = 1;");
  git("add", "--", "service/src/staged.ts");
  writeFileSync(join(dir, "old.ts"), old + "export function changed() {}\n");
  writeFileSync(join(dir, "new file.ts"), "const n = 2;");
  writeFileSync(join(dir, "tests", "skip.ts"), "console.warn(1);");
  assert.deepEqual(checkEngineering(cwd).map(item => item.path).sort(), [
    "service/src/new file.ts", "service/src/old.ts", "service/src/staged.ts",
  ]);
});
