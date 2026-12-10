/** Checks bundled runtime preparation ownership and complete staging of managed entry modules. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { MANAGED_RUNTIME_ENTRY_FILES, managedRuntimeEntryPaths, stageManagedRuntimeEntries } from "../../../../scripts/managed-runtime-entries.mjs";
import { nativeRuntimeHookSources, stageNativeRuntimeHooks } from "../../../../scripts/stage-native-runtime-hooks.mjs";
import { createOpenCodeConfig } from "../../../../../integrations/acp/runtime-host/open-code-config.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies package wiring and sibling staging, preserving bytes except the maintained host import relocation. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-005/008: owned command supervision ships without the retired V1 shell interception", async (t) => {
    const repository = resolve(import.meta.dirname, "../../../../..");
    const target = await mkdtemp(join(tmpdir(), "orchestra-native-runtime-hook-"));
    t.after(() => rm(target, { recursive: true, force: true }));
    await stageNativeRuntimeHooks(repository, target);
    const host = join(target, "orchestra-runtime-host");
    await writeFile(join(host, "package.json"), '{"type":"module"}', "utf8");
    assert.equal(await readFile(join(host, "managed-command-process.mjs"), "utf8"),
      await readFile(nativeRuntimeHookSources(repository)[0], "utf8"));
    const probeSource = join(host, "prepare-muse-sandbox.mjs");
    assert.equal(await readFile(probeSource,"utf8"),await readFile(nativeRuntimeHookSources(repository)[2],"utf8"));
    const { prepareMuseSandbox } = await import(pathToFileURL(probeSource).href);
    const probeInput = { executable: process.execPath, environment: { ONLY: "admitted" }, cwd: target, timeoutMs: 1000 };
    const launches = [];
    const spawnProbe = response => (executable, args, options) => {
      launches.push({ executable,args,options });
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      let closed = false;
      const close = () => { if (!closed) { closed = true; queueMicrotask(() => child.emit("close",0)); } };
      child.kill = close; child.stdin.on("finish",close);
      child.stdin.once("data",data => {
        const request = JSON.parse(data.toString());
        assert.equal(request.method,"initialize");
        assert.deepEqual(request.params.capabilities.requestedCapabilities,["userShell"]);
        queueMicrotask(() => child.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,...response})+"\n"));
      });
      return child;
    };
    assert.equal(await prepareMuseSandbox(probeInput,{ platform:"win32",spawnProcess:spawnProbe({result:{sandboxAvailability:"available"}}) }),"available");
    assert.equal(await prepareMuseSandbox(probeInput,{ platform:"win32",spawnProcess:spawnProbe({result:{}}) }),"unknown");
    assert.equal(await prepareMuseSandbox(probeInput,{ platform:"win32",spawnProcess:spawnProbe({result:{sandboxAvailability:"unknown"}}) }),"unknown");
    for (const availability of ["unavailable", "disabled"]) {
      await assert.rejects(prepareMuseSandbox(probeInput,{platform:"win32",spawnProcess:spawnProbe({result:{sandboxAvailability:availability}})}),
        error => error.message === (availability === "disabled" ? "ACP_RUNTIME_MUSE_SANDBOX_DISABLED" : "ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE"));
    }
    await assert.rejects(prepareMuseSandbox(probeInput,{ platform:"win32",spawnProcess:spawnProbe({error:{message:"private native failure"}}) }),
      error => error.message === "ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED");
    assert.equal(await prepareMuseSandbox(probeInput,{platform:"linux",spawnProcess:()=>assert.fail("no Windows probe on another OS")}),"notApplicable");
    assert.deepEqual(launches[0].args,["serve","--trust-workspace"]);
    assert.deepEqual(launches[0].options.env,probeInput.environment);
    assert.equal(launches[0].options.windowsHide,true);
    assert.ok(launches.every(({args})=>!args.includes("--disable-sandbox")&&!args.includes("--yolo")));
    const entry = await readFile(join(host, "managed-command-process.js"), "utf8");
    assert.doesNotMatch(entry, /\.\.\//u);
    assert.equal(typeof (await import(pathToFileURL(join(host, "managed-command-process.js")).href)).startManagedCommand, "function");
    await assert.rejects(stat(join(host, "native-shell-completion.mjs")), { code: "ENOENT" });
    const config = createOpenCodeConfig({ provider: "ollama", model: "fixture", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: 32768 });
    assert.ok(config.plugins.some(path => path.endsWith("opencode-workspace-boundary/")));
    assert.equal(config.plugins.some(path => path.includes("opencode-shell-completion")), false);
    const preparation = await readFile(join(repository, "service/scripts/prepare-managed-acp-runtime.mjs"), "utf8");
    assert.match(preparation, /\.\.\.nativeRuntimeHookSources\(repositoryRoot\)/u);
    assert.match(preparation, /await stageNativeRuntimeHooks\(repositoryRoot, runtimeStage\)/u);
  });
  await assertContractCase("FR-RUNTIME-005/ADR-246: bundled MCP installation belongs to Orchestra", async () => {
    const repository = resolve(import.meta.dirname, "../../../../..");
    const scripts = JSON.parse(await readFile(join(repository, "service/package.json"), "utf8")).scripts;
    assert.equal(scripts["prepare:acp-runtime"], "node scripts/prepare-managed-acp-runtime.mjs");
    assert.equal(scripts["prepare:github-runtime"], undefined);
    const preparation = await readFile(join(repository, "service/scripts/prepare-managed-acp-runtime.mjs"), "utf8");
    assert.match(preparation, /prepare-desktop-runtime.mjs/);
    assert.doesNotMatch(preparation, /stageOptionalGitHubRuntime/);
    const dependencies = JSON.parse(await readFile(join(repository, "integrations/acp/managed-runtime/package.json"), "utf8")).dependencies;
    assert.equal(dependencies["@playwright/mcp"], "0.0.86");
  });
  await assertContractCase("PM-131: actual managed modules are digested and staged as separate sibling files", async (t) => {
    const source = resolve(import.meta.dirname, "../../../../../integrations/acp/managed-runtime");
    const target = await mkdtemp(join(tmpdir(), "orchestra-runtime-entries-"));
    t.after(() => rm(target, { recursive: true, force: true }));
    const paths = managedRuntimeEntryPaths(source);
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("technical-collaboration.mjs"));
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("project-deliberation.mjs"));
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("project-git-upstream.mjs"));
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("project-trace.mjs"));
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("current-task-context.mjs"));
    // ADR-315: the tool server imports the diagram reads, so they ship beside it.
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("project-diagrams.mjs"));
    // ADR-360: and the design reads.
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("project-designs.mjs"));
    // ADR-316: and the artifact reads.
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("project-artifacts.mjs"));
    // ADR-354: and the research journal step.
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("research-run.mjs"));
    // ADR-410: and the desktop turn tools.
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("desktop-control.mjs"));
    assert.ok(MANAGED_RUNTIME_ENTRY_FILES.includes("mcp-connections.mjs"), "retained sessions receive the live MCP bridge in the staged runtime");
    assert.equal(new Set(paths).size, MANAGED_RUNTIME_ENTRY_FILES.length);
    await stageManagedRuntimeEntries(source, target);
    for (const path of paths) {
      assert.equal(dirname(path), source);
      assert.equal((await stat(path)).isFile(), true);
      const original = await readFile(path, "utf8");
      const staged = await readFile(join(target, basename(path)), "utf8");
      assert.equal(staged.replace(/(from\s+["'])\.\/orchestra-runtime-host\//gu, "$1../runtime-host/"), original,
        "Staging changes only host import coordinates, preserving every other source byte");
      for (const dependency of original.matchAll(/from\s+["'](\.\/[^"']+\.mjs)["']/gu)) {
        assert.equal((await stat(resolve(target, dependency[1]))).isFile(), true,
          `Local import from ${basename(path)} must ship in the same pack`);
      }
    }
  });
}
