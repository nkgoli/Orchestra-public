#!/usr/bin/env node
/**
 * ADR-387: regenerate app/src/ui/code-editor-base.css from the installed CodeMirror packages. CodeMirror writes its base
 * rules into <style> elements, which the WebView policy refuses (ADR-028), so the app ships them from that file. The
 * workspace tab pane scenario mounts the editor and compares its rules with the file; with UPDATE_CODE_EDITOR_STYLES=1
 * and Vitest's update flag it writes the file instead, as a file snapshot. Run this after upgrading any @codemirror package.
 */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(repositoryRoot, "app");
const vitest = join(repositoryRoot, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", "--update", "src/ui/tests/workspace-tab-pane.test.tsx"], {
  cwd: app,
  env: { ...process.env, UPDATE_CODE_EDITOR_STYLES: "1" },
  stdio: "inherit",
});
process.exitCode = result.status ?? 1;
