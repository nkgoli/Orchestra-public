// Guards repository and managed-storage path admission against traversal, aliasing and cross-project access.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, symlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceBoundary } from "../../integrations/acp/runtime-host/workspace-boundary.js";
import plugin, { createMcpCatalogReady, readMcpToolCounts } from "../../integrations/acp/runtime-host/opencode-workspace-boundary.js";
import { runtimeLimits } from "../../integrations/acp/runtime-host/runtime-limits.js";

test("FR-RUNTIME-004: tools keep the selected repository, rejecting sibling checkouts and link escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-workspace-boundary-"));
  try {
    const selected = join(root, "orchestra2"), other = join(root, "Orchestra"), task = join(root, "task");
    await Promise.all([selected, other, task].map(p => mkdir(p)));
    const check = createWorkspaceBoundary(task, [selected]);
    await check("bash", { cwd: selected, command: "git status --short" });
    await check("write", { filePath: join(selected, "new", "file.txt") });
    await check("bash", { command: `git -C "${selected}" status` });
    await check("bash", { command: "npm test" });
    for (const args of [{ cwd: other }, { workdir: other }, { command: `git -C "${other}" switch feature/work` },
      { command: `Set-Location -LiteralPath '${other}'; git status` }, { command: 'cd $env:USERPROFILE' },
      { command: `git --work-tree="${other}" status` }]) {
      await assert.rejects(check("bash", args), /WORKSPACE_OUTSIDE_SCOPE/);
    }
    for (const filePath of [join(other, "file.txt"), join(selected, "..", "Orchestra", "file.txt")]) {
      await assert.rejects(check("edit", { filePath }), /WORKSPACE_OUTSIDE_SCOPE/);
    }
    await assert.rejects(check("apply_patch", { patchText: `*** Begin Patch\n*** Add File: ${other}/a.txt\n+x\n*** End Patch` }), /WORKSPACE_OUTSIDE_SCOPE/);
    await symlink(other, join(task, "escape"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(check("write", { filePath: join(task, "escape", "new.txt") }), /WORKSPACE_OUTSIDE_SCOPE/);
    const review = createWorkspaceBoundary(task, [], [other]);
    await review("read", { filePath: join(task, "escape", "report.md") });
    await assert.rejects(review("write", { filePath: join(task, "escape", "report.md") }), /WORKSPACE_OUTSIDE_SCOPE/);
    await assert.rejects(review("bash", { workdir: other, command: "git status" }), /WORKSPACE_OUTSIDE_SCOPE/);
    // No requirement that an unrelated MCP argument named path is a filesystem root.
    await check("orchestra_memory_write", { path: "a memory key" });
    const previousAccess = process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS;
    process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS = "readWrite";
    try {
      const hooks = new Map(), transforms = [];
      assert.equal(plugin.id, "orchestra.workspace-boundary");
      await plugin.setup({ location: { directory: task },
        tool: { async transform() {}, async hook(name, callback) { hooks.set(`tool:${name}`, callback); } },
        shell: { async hook(name, callback) { hooks.set(`shell:${name}`, callback); } },
        mcp: { async transform(callback) { transforms.push(callback); } },
        session: { async hook(name, callback) { hooks.set(`session:${name}`, callback); } },
      });
      assert.equal(typeof hooks.get("session:prompt"), "function");
      await assert.rejects(hooks.get("tool:execute.before")({ tool: "bash", input: { cwd: other } }), /WORKSPACE_OUTSIDE_SCOPE/);
      await assert.rejects(hooks.get("tool:execute.before")({ tool: "shell", input: { workdir: other } }), /WORKSPACE_OUTSIDE_SCOPE/);
      await assert.rejects(hooks.get("shell:create.before")({ cwd: other, command: "git status" }), /WORKSPACE_OUTSIDE_SCOPE/);
      await hooks.get("tool:execute.before")({ tool: "read", input: { filePath: join(task, "report.md") } });
      await hooks.get("shell:create.before")({ cwd: task, command: "git status" });
      const omittedTimeout = { command: "git status" }, explicitTimeout = { command: "git status", timeout: 700_000 };
      await hooks.get("tool:execute.before")({ tool: "shell", input: omittedTimeout });
      await hooks.get("tool:execute.before")({ tool: "shell", input: explicitTimeout });
      assert.equal(omittedTimeout.timeout, runtimeLimits().shellCommandMs);
      assert.equal(explicitTimeout.timeout, 700_000, "the hook preserves explicit long-running command allowances");
      const servers = new Map([["existing", { type: "remote", codemode: true, url: "http://127.0.0.1:1/mcp" }]]);
      const editor = { list: () => [...servers], update: (name, change) => change(servers.get(name)) };
      transforms[0](editor);
      assert.equal(servers.get("existing").codemode, false);
      servers.set("later-acp-catalog", { type: "remote", url: "http://127.0.0.1:2/mcp" });
      transforms[0](editor);
      assert.equal(servers.get("later-acp-catalog").codemode, false, "ACP-added servers retain direct MCP tool availability");
      assert.equal(servers.get("existing").url, "http://127.0.0.1:1/mcp", "a transform never changes the admitted server address");
      let registryReads = 0, warnings = 0;
      const ready = createMcpCatalogReady({
        mcp: { async list() { return { data: [
          { name: "owned-server", status: { status: "connected" } },
          { name: "degraded", status: { status: "failed" } },
        ] }; } },
        tool: { async list() {
          registryReads++;
          return registryReads < 3 ? [{ id: "read" }] : [
            { id: "owned-server_first", options: { namespace: "owned-server" } },
            { id: "owned-server_second", options: { namespace: "owned-server" } },
          ];
        } },
      }, { "owned-server": 2, degraded: 1, empty: 0 }, { timeoutMs: 1_000, warn() { warnings++; } });
      const initial = ready();
      assert.equal(ready(), initial, "concurrent prompts share one initial discovery fence");
      await initial;
      assert.equal(registryReads, 3, "connected alone never admits a builtin-only catalog or an incomplete positive inventory");
      await ready();
      assert.equal(registryReads, 3, "later prompts do not repeat settled discovery");
      assert.equal(warnings, 0, "a failed server is advisory and never delays useful tools");
      await createMcpCatalogReady({}, { empty: 0 }, { warn() { warnings++; } })();
      assert.equal(warnings, 0, "zero-tool inventory requires no native state calls");
      const stalled = createMcpCatalogReady({ mcp: { list: () => new Promise(() => {}) }, tool: { list: async () => [] } },
        { owned: 1 }, { timeoutMs: 5, warn() { warnings++; } });
      await stalled();
      await stalled();
      assert.equal(warnings, 1, "a stalled public state read has one bounded advisory outcome, never a refused prompt");
      await createMcpCatalogReady({ mcp: { async list() { throw new Error("fixture unavailable"); } }, tool: { list: async () => [] } },
        { owned: 1 }, { timeoutMs: 1_000, warn() { warnings++; } })();
      assert.equal(warnings, 2, "discovery failure does not become a runtime failure");
      const lifetime = new AbortController();
      const cancelled = createMcpCatalogReady({ mcp: { list: () => new Promise(() => {}) }, tool: { list: async () => [] } },
        { owned: 1 }, { signal: lifetime.signal, timeoutMs: 1_000, warn() { warnings++; } });
      const waiting = cancelled();
      lifetime.abort();
      await waiting;
      assert.equal(warnings, 2, "plugin cleanup releases pending discovery immediately without a warning");
      const countsFile = join(root, "native-tool-counts.json");
      await writeFile(countsFile, JSON.stringify({ pending: true, counts: {} }));
      assert.deepEqual(await readMcpToolCounts(countsFile), { pending: true, counts: {} });
      let discoveryReads = 0, catalogReads = 0;
      await createMcpCatalogReady({
        mcp: { async list() { return { data: [{ name: "owned.server", status: { status: "connected" } }] }; } },
        tool: { async list() { catalogReads++; return [{ id: "owned_server_first", options: { namespace: "owned_server" } }]; } },
      }, async () => {
        const record = await readMcpToolCounts(countsFile);
        discoveryReads++;
        if (discoveryReads === 1) await writeFile(countsFile, JSON.stringify({ pending: false, counts: { "owned.server": 1 } }));
        return record;
      }, { timeoutMs: 1_000, warn() { warnings++; } })();
      assert.equal(discoveryReads, 2, "the prompt follows the host's asynchronous discovery publication");
      assert.equal(catalogReads, 1, "native catalog admission starts only after discovery settles");
      assert.equal(warnings, 2);
      for (const contents of ["{", JSON.stringify({ pending: false, counts: { owned: -1 } }), " ".repeat(64 * 1024 + 1)]) {
        await writeFile(countsFile, contents);
        await assert.rejects(readMcpToolCounts(countsFile));
      }
      process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS = "readOnly";
      const readonlyHooks = new Map();
      await plugin.setup({ location: { directory: task },
        tool: { async transform() {}, async hook(name, callback) { readonlyHooks.set(`tool:${name}`, callback); } },
        shell: { async hook(name, callback) { readonlyHooks.set(`shell:${name}`, callback); } },
        mcp: { async transform() {} },
        session: { async hook(name, callback) { readonlyHooks.set(`session:${name}`, callback); } },
      });
      await assert.rejects(readonlyHooks.get("tool:execute.before")({ tool: "bash", input: { command: "git status" } }), /WORKSPACE_READ_ONLY/);
      await assert.rejects(readonlyHooks.get("tool:execute.before")({ tool: "shell", input: { command: "git status" } }), /WORKSPACE_READ_ONLY/);
      await assert.rejects(readonlyHooks.get("shell:create.before")({ cwd: task, command: "git status" }), /WORKSPACE_READ_ONLY/);
    } finally {
      if (previousAccess === undefined) delete process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS;
      else process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS = previousAccess;
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
