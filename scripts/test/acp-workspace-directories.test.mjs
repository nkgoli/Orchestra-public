/** FR-RUNTIME-003/008, NFR-SEC-001: exact native directory grants, every session
 * lifecycle, and full-byte dependency overlay integrity with injected clients. */
import assert from "node:assert/strict";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { patchAcpxNativeSteering } from "../../service/scripts/patch-acpx-native-steering.mjs";
import { patchAcpxProviderConnection } from "../../service/scripts/patch-acpx-provider-connection.mjs";
import { patchAcpxWorkspaceDirectories, stageAcpxWorkspaceDirectoriesPatch } from "../../service/scripts/patch-acpx-workspace-directories.mjs";

/** The optional test-only source root lets isolated checkouts inspect already
 * installed pristine dependencies; the overlay still verifies their full hash. */
async function sources() {
  const root = process.env.ORCHESTRA_ACPX_TEST_SOURCE_ROOT
    ?? new URL("../../integrations/acp/managed-runtime/node_modules/acpx/", import.meta.url);
  const file = (relative) => typeof root === "string" ? join(root, relative) : new URL(relative, root);
  const { version } = JSON.parse(await readFile(file("package.json"), "utf8"));
  const raw = {
    runtimeSource: await readFile(file("dist/runtime.js"), "utf8"),
    clientSource: await readFile(file("dist/live-checkpoint-BSIrfgVo.js"), "utf8"),
  };
  const prepared = patchAcpxNativeSteering(raw, version);
  prepared.runtimeSource = patchAcpxProviderConnection(prepared.runtimeSource, version);
  return { version, prepared, patched: patchAcpxWorkspaceDirectories(prepared, version) };
}

test("FR-RUNTIME-003/005: workspace overlay verifies full pinned bytes, staging and repeat preparation", async () => {
  const { prepared, patched } = await sources();
  assert.deepEqual(patchAcpxWorkspaceDirectories(patched, "0.13.1"), patched);
  assert.throws(() => patchAcpxWorkspaceDirectories(prepared, "0.13.2"), /VERSION_UNSUPPORTED/u);
  for (const source of [prepared, patched]) for (const key of ["runtimeSource", "clientSource"]) {
    assert.throws(() => patchAcpxWorkspaceDirectories({ ...source, [key]: source[key] + "\n" }, "0.13.1"), /SOURCE_MISMATCH/u);
  }
  assert.throws(() => patchAcpxWorkspaceDirectories({ ...prepared, runtimeSource: patched.runtimeSource }, "0.13.1"), /SOURCE_MISMATCH/u);
  assert.throws(() => patchAcpxWorkspaceDirectories({ ...patched, clientSource: patched.clientSource.replace(
    "\t\t\t\t...(this.options.additionalDirectories === undefined ? {} : { additionalDirectories: [...this.options.additionalDirectories] }),\n", "") }, "0.13.1"), /SOURCE_MISMATCH/u);
  const root = await mkdtemp(join(tmpdir(), "orchestra-acpx-workspace-patch-"));
  try {
    const packageRoot = join(root, "node_modules", "acpx"), runtimePath = join(packageRoot, "dist", "runtime.js"),
      clientPath = join(packageRoot, "dist", "live-checkpoint-BSIrfgVo.js");
    await mkdir(join(packageRoot, "dist"), { recursive: true });
    await Promise.all([writeFile(join(packageRoot, "package.json"), '{"version":"0.13.1"}'),
      writeFile(runtimePath, prepared.runtimeSource), writeFile(clientPath, prepared.clientSource)]);
    for (const _ of [1, 2]) {
      await stageAcpxWorkspaceDirectoriesPatch(root);
      assert.equal(await readFile(runtimePath, "utf8"), patched.runtimeSource);
      assert.equal(await readFile(clientPath, "utf8"), patched.clientSource);
    }
    await writeFile(clientPath, patched.clientSource + "\n");
    await assert.rejects(stageAcpxWorkspaceDirectoriesPatch(root), /SOURCE_MISMATCH/u);
    assert.equal(await readFile(runtimePath, "utf8"), patched.runtimeSource, "a refused overlay writes neither input file");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("NFR-SEC-001/FR-RUNTIME-003: native roots preserve read/write access without promoting readable-only grants", async () => {
  const { patched } = await sources();
  const method = patched.runtimeSource.slice(patched.runtimeSource.indexOf("\tcreateClient(options) {"),
    patched.runtimeSource.indexOf("\tcreateSessionOwner(input) {"));
  const Manager = new Function("AcpClient", `return class { ${method} };`)(class { constructor(options) { this.options = options; } });
  const manager = new Manager();
  manager.deps = { clientFactory: (options) => options };
  const original = { cwd: "/task", permissionMode: "approve-all", mcpServers: [{ name: "orchestra" }] };
  const writable = ["/task-output", "/git-common"], readable = ["/published-report"];
  for (const [workspaceAccess, expected] of [["readWrite", writable], ["readOnly", readable], ["unknown", []]]) {
    manager.options = { orchestraWorkspaceDirectories: { workspaceAccess, writable, readable } };
    const forwarded = manager.createClient(original);
    assert.deepEqual(forwarded, { ...original, additionalDirectories: expected });
    assert.notEqual(forwarded.additionalDirectories, expected, "each new or recovered client receives a copied root set");
    assert.equal(Object.hasOwn(original, "additionalDirectories"), false, "caller options are never mutated");
  }
  manager.options = {};
  assert.equal(manager.createClient(original), original, "other adapters retain their exact original options");
  manager.options = { orchestraWorkspaceDirectories: { workspaceAccess: "readWrite", writable: ["/ok", 7], readable } };
  assert.throws(() => manager.createClient(original), /GRANT_INVALID/u);
  manager.options = { orchestraWorkspaceDirectories: { workspaceAccess: "readOnly", writable, readable: undefined } };
  assert.throws(() => manager.createClient(original), /GRANT_INVALID/u);
  manager.deps = {};
  manager.options = { orchestraWorkspaceDirectories: { workspaceAccess: "readOnly", writable, readable } };
  assert.deepEqual(manager.createClient(original).options.additionalDirectories, readable, "the real client constructor receives the same scope");
});

test("FR-RUNTIME-008: creation, load and resume send the same immutable additional directory grant", async () => {
  const { patched } = await sources();
  const methods = patched.clientSource.slice(patched.clientSource.indexOf("\tasync createSession(cwd = this.options.cwd) {"),
    patched.clientSource.indexOf("\tapplySessionUpdateSuppression(enabled) {"));
  const Client = new Function("resolveAgentCommandParts", "isClaudeAcpCommand", "resolveAgentSessionCwd", "buildClaudeCodeOptionsMeta",
    "normalizeResponseConfigOptions", "modelStateFromSessionResponse", "extractRuntimeSessionId", "hasResponseField",
    "toReconnectedSessionResult", `return class { ${methods} };`)(
    () => ({ command: "muse-acp", args: [] }), () => false, async (cwd) => cwd, () => undefined,
    () => [], () => undefined, () => undefined, () => false, (result) => result);
  const client = new Client(), requests = [], directories = ["/output", "/git-common"];
  client.options = { cwd: "/task", agentCommand: "muse-acp", mcpServers: [], additionalDirectories: directories };
  client.getConnection = () => Object.fromEntries(["newSession", "loadSession", "resumeSession"].map((method) => [method,
    async (params) => { requests.push({ method, params }); return { sessionId: "retained" }; }]));
  client.runConnectionRequest = async (send) => await send();
  client.rememberSessionModels = client.updateRememberedSessionModels = () => {};
  client.waitForSessionUpdateDrain = async () => {};
  client.applySessionUpdateSuppression = () => ({}); client.restoreSessionUpdateSuppression = () => {};
  // These defaults are referenced only on load, and remain the upstream defaults.
  const loadMethod = methods.slice(methods.indexOf("\tasync loadSessionWithOptions("), methods.indexOf("\tasync resumeSession("));
  client.loadSessionWithOptions = new Function("REPLAY_IDLE_MS", "REPLAY_DRAIN_TIMEOUT_MS", "resolveAgentSessionCwd",
    "toReconnectedSessionResult", `return ({${loadMethod}}).loadSessionWithOptions;`)(0, 0, async cwd => cwd, result => result);
  for (const withRoots of [true, false]) {
    if (!withRoots) delete client.options.additionalDirectories;
    const first = requests.length;
    await client.createSession(); await client.loadSession("retained"); await client.resumeSession("retained");
    for (const { params } of requests.slice(first)) {
      assert.equal(params.cwd, "/task"); assert.deepEqual(params.mcpServers, []);
      if (withRoots) {
        assert.deepEqual(params.additionalDirectories, directories);
        assert.notEqual(params.additionalDirectories, directories);
      } else assert.equal(Object.hasOwn(params, "additionalDirectories"), false, "unset roots are omitted rather than inferred");
    }
  }
});
