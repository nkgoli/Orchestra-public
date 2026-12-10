import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOrchestraMcpServer } from "../../integrations/acp/managed-runtime/public-commentary-server.mjs";
import { createGitInspector } from "../../integrations/acp/runtime-host/git-inspection.js";
import { createWorkspaceBoundary } from "../../integrations/acp/runtime-host/workspace-boundary.js";

test("FR-GIT-001: local release reads pass through the typed MCP tool and leave refs and index intact", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "orchestra-git-inspection-"));
  const root = path.join(fixture, "repo");
  const scratch = path.join(fixture, "scratch");
  const outside = path.join(fixture, "outside");
  await Promise.all([mkdir(root), mkdir(scratch), mkdir(outside)]);
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const bridgeKeys = {
    ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
    ORCHESTRA_AGENT_BRIDGE_TOKEN: "git-inspection-test",
    ORCHESTRA_AGENT_BRIDGE_ROLE: "consultant",
  };
  const saved = Object.fromEntries(Object.keys(bridgeKeys).map(key => [key, process.env[key]]));
  Object.assign(process.env, bridgeKeys);
  const gitInspector = createGitInspector({ cwd: root, checkWorkspace: createWorkspaceBoundary(root, [], [scratch], "readOnly") });
  const callId = crypto.randomUUID();
  const traces = [];
  const server = createOrchestraMcpServer({ gitInspector, callId, onTrace: note => traces.push(note) });
  const client = new Client({ name: "read-only-git", version: "1" });
  const [upstream, downstream] = InMemoryTransport.createLinkedPair();
  try {
    git(root, "init", "-b", "main");
    git(outside, "init", "-b", "private");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "core.autocrlf", "false");
    await writeFile(path.join(root, "source-overrides.json"), "base\n");
    git(root, "add", "source-overrides.json");
    git(root, "commit", "-m", "base");
    const base = git(root, "rev-parse", "HEAD");
    const release = path.join(scratch, "release");
    git(root, "worktree", "add", "-b", "release", release);
    await writeFile(path.join(release, "source-overrides.json"), "candidate\n");
    git(release, "add", "source-overrides.json");
    git(release, "commit", "-m", "candidate");
    const commit = git(release, "rev-parse", "HEAD");
    const blob = git(release, "rev-parse", "HEAD:source-overrides.json");
    const index = path.join(root, ".git", "worktrees", "release", "index");
    const before = await readFile(index);
    await server.connect(upstream);
    await client.connect(downstream);
    assert.equal((await client.listTools()).tools.find(tool => tool.name === "git_inspect")?.annotations?.readOnlyHint, true);
    const call = async (operation, args = {}, directory = release) => {
      const reply = await client.callTool({ name: "git_inspect", arguments: { operation, directory, ...args } });
      return { error: reply.isError === true, data: JSON.parse(reply.content[0].text) };
    };
    assert.deepEqual(await call("resolve"), { error: false, data: { commit } });
    assert.deepEqual((await call("changes", { base })).data, { base, commit, changes: [{ status: "M", path: "source-overrides.json" }] });
    assert.deepEqual((await call("blob", { path: "source-overrides.json" })).data, { commit, blob });
    assert.match((await call("diff", { base, path: "source-overrides.json" })).data.diff, /-base\n\+candidate/u);
    assert.deepEqual((await call("status")).data, { status: "" });
    // A normal status can invoke a configured clean filter while checking dirty files.
    git(root, "config", "filter.blocked.clean", "exit 99");
    git(root, "config", "filter.blocked.required", "true");
    await writeFile(path.join(release, ".gitattributes"), "source-overrides.json filter=blocked\n");
    await writeFile(path.join(release, "source-overrides.json"), "modified candidate\n");
    assert.match((await call("status")).data.status, / M source-overrides\.json/u);
    assert.deepEqual(await readFile(index), before);
    assert.equal(git(release, "rev-parse", "HEAD"), commit);
    assert.equal(git(root, "rev-parse", "main"), base);
    for (const [operation, args, directory, code] of [
      ["resolve", {}, outside, "GIT_INSPECTION_OUTSIDE_WORKSPACE"],
      ["resolve", { revision: "--help" }, release, "GIT_INSPECTION_INVALID_REVISION"],
      ["diff", { base, path: "../other" }, release, "GIT_INSPECTION_INVALID_PATH"],
    ]) assert.deepEqual(await call(operation, args, directory), { error: true, data: { code, callId } });
    const unbound = path.join(scratch, "unbound");
    await mkdir(unbound);
    await writeFile(path.join(unbound, ".git"), "gitdir: " + path.join(outside, ".git"));
    assert.deepEqual((await call("resolve", {}, unbound)).data, { code: "GIT_INSPECTION_OUTSIDE_WORKSPACE", callId });
    assert.equal((await client.callTool({ name: "git_inspect", arguments: { operation: "fetch" } })).isError, true);
    await writeFile(path.join(root, ".git", "objects", "info", "alternates"), path.join(outside, ".git", "objects") + "\n");
    assert.deepEqual((await call("resolve")).data, { code: "GIT_INSPECTION_ALTERNATE_OBJECT_STORE", callId });
    assert.deepEqual(traces.map(note => [note.callId, note.reasonCode]), [
      [callId, "GIT_INSPECTION_OUTSIDE_WORKSPACE"], [callId, "GIT_INSPECTION_OUTSIDE_WORKSPACE"],
      [callId, "GIT_INSPECTION_ALTERNATE_OBJECT_STORE"],
    ]);
    assert.doesNotMatch(JSON.stringify(traces), /source-overrides|scratch|outside/u);
  } finally {
    await client.close();
    await server.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(fixture, { recursive: true, force: true });
  }
});
