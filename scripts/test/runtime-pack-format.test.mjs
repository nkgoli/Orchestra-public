// Guards the runtime-pack index, digests and relative paths consumed by offline installation and repair.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { stageManagedRuntimeEntries, verifyStagedManagerCatalog } from "../../service/scripts/managed-runtime-entries.mjs";

import {
  bindRuntimePackUrls,
  buildRuntimePacks,
  excludedRuntimeDependency,
  runtimePackId,
  validateRuntimePackManifest,
} from "../../service/scripts/runtime-pack-format.mjs";

import { unchangedRuntimeManifest, runtimePreparationReceipt, runtimePreparationMatches } from "../../service/scripts/runtime-preparation-cache.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("runtime packs are deterministic, separate managed MCP, and release-addressed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-runtime-packs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, "runtime");
  // P10MANAGERMCPPACK-01 / FR-TOOL-001: source imports must work after the real staging relocation.
  const staged = join(root, "manager-payload");
  const managedSource = new URL("../../integrations/acp/managed-runtime/", import.meta.url);
  await mkdir(join(staged, "orchestra-runtime-host"), { recursive: true });
  await symlink(fileURLToPath(new URL("node_modules/", managedSource)), join(staged, "node_modules"), "junction");
  await cp(new URL("../../integrations/acp/runtime-host/runtime-limits.js", import.meta.url),
    join(staged, "orchestra-runtime-host", "runtime-limits.js"));
  await cp(new URL("../../integrations/acp/runtime-host/agent-session-tools.js", import.meta.url),
    join(staged, "orchestra-runtime-host", "agent-session-tools.js"));
  await stageManagedRuntimeEntries(fileURLToPath(managedSource), staged);
  verifyStagedManagerCatalog(staged);
  await rm(join(staged, "orchestra-runtime-host", "runtime-limits.js"));
  assert.throws(() => verifyStagedManagerCatalog(staged), /MCP_STAGED_MANAGER_CATALOG_INVALID/u,
    "a broken installed catalog must fail pack preparation before activation");
  const entries = [
    ["node_modules/@zed-industries/codex-acp/dist/index.js", Buffer.from("agent")],
    ["managed-mcp/launch-manifest.json", Buffer.from("managed")],
  ].map(([path, bytes]) => ({
    path,
    bytes,
    pack: runtimePackId(path),
    sizeBytes: bytes.length,
    sha256: sha256(bytes),
  }));
  for (const entry of entries) {
    const destination = join(runtime, ...entry.path.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, entry.bytes);
  }

  const first = join(root, "first");
  const second = join(root, "second");
  const manifestFiles = entries.map(({ bytes: _bytes, ...entry }) => entry);
  const firstPacks = await buildRuntimePacks(runtime, first, manifestFiles);
  const secondPacks = await buildRuntimePacks(runtime, second, manifestFiles);
  assert.deepEqual(firstPacks, secondPacks);
  assert.deepEqual(firstPacks.map(({ id }) => id), [
    "agent-core", "managed-mcp",
  ]);

  for (const pack of firstPacks) {
    const expected = Buffer.concat(entries
      .filter((entry) => entry.pack === pack.id)
      .map((entry) => entry.bytes));
    assert.deepEqual(gunzipSync(await readFile(join(first, pack.fileName))), expected);
  }

  const unsignedManifest = {
    schemaVersion: "orchestra.acp-runtime.v4",
    packs: firstPacks,
    files: manifestFiles,
  };
  validateRuntimePackManifest(unsignedManifest, false);
  const bound = bindRuntimePackUrls(
    unsignedManifest,
    "https://downloads.example.test/orchestra/0.0.1/windows-x64/",
  );
  validateRuntimePackManifest(bound);
  assert.equal(
    bound.packs[0].downloadUrl,
    "https://downloads.example.test/orchestra/0.0.1/windows-x64/agent-core.pack.gz",
  );
});

test("runtime pack coordinates reject mutable or authority-bearing URLs", () => {
  const manifest = {
    schemaVersion: "orchestra.acp-runtime.v4",
    packs: [
      { id: "agent-core", fileName: "agent-core.pack.gz", sizeBytes: 1, sha256: "0".repeat(64) },
    ],
    files: [
      { path: "agent", pack: "agent-core", sizeBytes: 1, sha256: "3".repeat(64) },
    ],
  };
  for (const baseUrl of [
    "http://downloads.example.test/release/",
    "https://user@downloads.example.test/release/",
    "https://downloads.example.test:8443/release/",
    "https://downloads.example.test/release/?channel=latest",
    "https://downloads.example.test/release",
  ]) {
    assert.throws(() => bindRuntimePackUrls(manifest, baseUrl));
  }
});

test("ADR-416: the staged runtime leaves out the bundled Codex and the Claude SDK's native copies", () => {
  for (const excluded of [
    "node_modules/@openai/codex",
    "node_modules/@openai/codex/bin/codex.js",
    "node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe",
    "node_modules\\@openai\\codex-win32-arm64\\package.json",
    "node_modules/@openai/codex-linux-x64",
    "node_modules/@agentclientprotocol/codex-acp/node_modules/@openai/codex/bin/codex.js",
    "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe",
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl",
  ]) assert.equal(excludedRuntimeDependency(excluded), true, excluded);
  for (const kept of [
    "node_modules",
    "node_modules/@openai",
    "node_modules/@openai/codex-sdk/index.js",
    "node_modules/@anthropic-ai/claude-agent-sdk",
    "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
    "node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    "node_modules/@opencode/cli-windows-x64-baseline/bin/opencode.exe",
    "orchestra-runtime-host/codex-app-server-usage.js",
  ]) assert.equal(excludedRuntimeDependency(kept), false, kept);
});

// P10TOOLSETUP-01: a build-only input edit must not replace the person's exact active tool generation.
test("identical tool payload retains manifest identity while preparation tracks new inputs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-tool-reuse-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, "runtime");
  const files = [
    ["agent.txt", "agent"], ["managed-mcp/tool.txt", "tool"],
  ].map(([path, content]) => ({ path, pack: runtimePackId(path),
    sizeBytes: Buffer.byteLength(content), sha256: sha256(content) }));
  for (const file of files) {
    await mkdir(dirname(join(runtime, file.path)), { recursive: true });
    await writeFile(join(runtime, file.path), file.pack === "agent-core" ? "agent" : "tool");
  }
  const packs = await buildRuntimePacks(runtime, join(root, "first"), files);
  const prior = { schemaVersion: "orchestra.acp-runtime.v4", sourceDigest: "old-inputs", packs, files };
  const previousBytes = `${JSON.stringify(prior)}\n`;
  const next = { ...prior, sourceDigest: "new-inputs",
    packs: await buildRuntimePacks(runtime, join(root, "second"), files) };
  const reused = unchangedRuntimeManifest(previousBytes, next);
  assert.equal(reused, previousBytes);
  const receipt = runtimePreparationReceipt("new-inputs", reused);
  const receiptPath = join(root, "runtime-preparation.json");
  await writeFile(receiptPath, JSON.stringify(receipt));
  assert.equal(runtimePreparationMatches("new-inputs", reused, JSON.parse(await readFile(receiptPath))), true);
  assert.equal(runtimePreparationMatches("old-inputs", reused, receipt), false);
  assert.equal(runtimePreparationMatches("new-inputs", `${reused} `, receipt), false);
  assert.equal(runtimePreparationMatches("new-inputs", reused, { ...receipt, manifestSha256: "0".repeat(64) }), false);
  assert.equal(runtimePreparationMatches("new-inputs", reused, undefined), false);
  assert.equal(runtimePreparationMatches("old-inputs", reused, undefined), true);

  await writeFile(join(runtime, "agent.txt"), "changed");
  const changedFiles = files.map(file => file.path === "agent.txt"
    ? { ...file, sizeBytes: 7, sha256: sha256("changed") } : file);
  const changed = { ...next, files: changedFiles,
    packs: await buildRuntimePacks(runtime, join(root, "third"), changedFiles) };
  assert.notEqual(sha256(unchangedRuntimeManifest(reused, changed)), sha256(reused));
});

test("manifest reuse keeps changed release coordinates, inventories and package metadata exact", () => {
  const prior = { schemaVersion: "orchestra.acp-runtime.v4", sourceDigest: "old",
    packages: { adapter: "1" },
    packs: [
      { id: "agent-core", fileName: "agent-core.pack.gz", sizeBytes: 1, sha256: "0".repeat(64) },
      { id: "managed-mcp", fileName: "managed-mcp.pack.gz", sizeBytes: 1, sha256: "1".repeat(64) },
    ],
    files: [
      { path: "agent", pack: "agent-core", sizeBytes: 1, sha256: "2".repeat(64) },
      { path: "managed", pack: "managed-mcp", sizeBytes: 1, sha256: "3".repeat(64) },
    ] };
  const previousBytes = JSON.stringify(prior);
  for (const next of [
    { ...prior, packages: { adapter: "2" } },
    bindRuntimePackUrls(prior, "https://downloads.example.test/new-version/"),
    { ...prior, files: prior.files.map(file => ({ ...file, path: `${file.path}-new` })) },
  ]) {
    assert.notEqual(unchangedRuntimeManifest(previousBytes, next), previousBytes);
  }
  assert.deepEqual(JSON.parse(unchangedRuntimeManifest("broken", prior)), prior);
  assert.throws(() => unchangedRuntimeManifest(previousBytes, { ...prior, packs: [] }), /MANIFEST_INVALID/u);
});

// ADR-475: the bundled Chrome DevTools server travels with Playwright in the managed-mcp pack; its launcher's SDK is the runtime host's.
test("the Chrome DevTools server ships in the managed-mcp pack beside Playwright", () => {
  for (const path of ["node_modules/chrome-devtools-mcp/package.json", "node_modules/chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js",
    "node_modules/@playwright/mcp/cli.js", "browser-runtime/launchers/chrome-devtools.mjs"]) assert.equal(runtimePackId(path), "managed-mcp", path);
  for (const path of ["node_modules/chrome-devtools-mcp-other/index.js", "node_modules/@modelcontextprotocol/sdk/package.json"]) {
    assert.equal(runtimePackId(path), "agent-core", path);
  }
});
