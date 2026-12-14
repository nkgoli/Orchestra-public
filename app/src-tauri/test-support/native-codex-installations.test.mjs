/** ADR-459/FR-RUNTIME-002/006: fresh inventory uses the maintained native helper, without a GUI or provider call. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { prepareNativeCommandTestSupervisor } from "./native-command-fixture.mjs";

test("P10CODEXLIVE-01/FR-RUNTIME-002: headless inventory refreshes replacements and refuses extra authority", { timeout: 150_000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows native installation inventory"); return; }
  const executable = prepareNativeCommandTestSupervisor();
  const root = await mkdtemp(join(tmpdir(), "orchestra-native-codex-"));
  t.after(async () => {
    const actual = await realpath(root);
    const suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-native-codex-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const bin = join(root, "OpenAI", "Codex", "bin");
  const run = (extra = [], localAppData = root) => spawnSync(executable, ["--supervise-acp-runtime", "--codex-installations", ...extra], {
    env: { ...process.env, LOCALAPPDATA: localAppData }, input: "", encoding: "utf8", timeout: 5_000,
    windowsHide: true, shell: false, maxBuffer: 16 * 1024,
  });
  const observe = () => {
    const result = run();
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.ok(Buffer.byteLength(result.stdout, "utf8") <= 16 * 1024);
    assert.ok(result.stdout.endsWith("\n"));
    const response = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(response).sort(), ["candidates", "schemaVersion"]);
    assert.equal(response.schemaVersion, 1);
    assert.ok(response.candidates.every(isAbsolute));
    // LOCALAPPDATA isolates the desktop fixture, but does not change the user's
    // package registrations. Only the Store's exact CLI layout is independent.
    const storeCli = /[\\/]OpenAI\.Codex_[\d.]+_[a-z0-9]+__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/iu;
    const registered = response.candidates.filter(path => storeCli.test(path));
    assert.equal(new Set(registered).size, registered.length);
    return response.candidates.filter(path => !storeCli.test(path));
  };
  assert.deepEqual(observe(), [], "A valid local data directory without a desktop install permits other Codex installations");
  await mkdir(bin, { recursive: true });
  assert.deepEqual(observe(), []);
  const install = async name => {
    const directory = join(bin, name);
    await mkdir(directory);
    const path = join(directory, "codex.exe");
    await writeFile(path, "synthetic bytes must never execute");
    return path;
  };
  const old = await install("old-install");
  const first = observe();
  assert.equal(first.length, 1);
  assert.equal(await realpath(first[0]), await realpath(old));
  await rm(old);
  await rmdir(join(bin, "old-install"));
  const replacement = await install("replacement-install");
  const second = observe();
  assert.equal(second.length, 1);
  assert.equal(await realpath(second[0]), await realpath(replacement));
  assert.notDeepEqual(first, second, "The helper reads current installations on every invocation");
  assert.equal(await readFile(replacement, "utf8"), "synthetic bytes must never execute");
  for (const [extra, localAppData, reason] of [
    [["unexpected"], root, "ACP_PROCESS_COMMAND_INVALID"],
    [["unexpected-entry", "unexpected-receipt", "1"], root, "ACP_PROCESS_COMMAND_INVALID"],
    [[], join(root, "missing-local-data"), "CODEX_INSTALLATION_INVENTORY_UNAVAILABLE"],
    [[], "relative-private-canary", "CODEX_INSTALLATION_INVENTORY_UNAVAILABLE"],
  ]) {
    const result = run(extra, localAppData);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 70);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), reason);
  }
  const configHome = join(root, "account-config");
  await mkdir(configHome);
  const runMuse = (extra = [], localAppData = root) => spawnSync(executable, ["--supervise-acp-runtime", "--muse-installation", ...extra], {
    env: { ...process.env, LOCALAPPDATA: localAppData, XDG_CONFIG_HOME: configHome }, input: "", encoding: "utf8", timeout: 5_000,
    windowsHide: true, shell: false, maxBuffer: 16 * 1024,
  });
  const observeMuse = () => {
    const result = runMuse();
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, ""); assert.ok(result.stdout.endsWith("\n"));
    assert.ok(Buffer.byteLength(result.stdout, "utf8") <= 16 * 1024);
    const response = JSON.parse(result.stdout);
    assert.equal(response.schemaVersion, 1);
    return response.installation;
  };
  assert.equal(observeMuse(), null);
  const museRoot = join(root, "Programs", "muse");
  await mkdir(museRoot, { recursive: true });
  await writeFile(join(museRoot, "muse.cmd"), "updater must never execute");
  const installMuse = async (version, bytes) => {
    await writeFile(join(museRoot, ".muse-version"), version);
    const path = join(museRoot, `muse-bin-${version}.exe`);
    await writeFile(path, bytes);
    return path;
  };
  const oldMuse = await installMuse("1.4.6-R6000.1", "old synthetic executable");
  const firstMuse = observeMuse();
  assert.equal(await realpath(firstMuse.executable), await realpath(oldMuse));
  assert.equal(firstMuse.configHome, configHome);
  const newMuse = await installMuse("1.5.0-R6100", "new synthetic executable");
  const updatedMuse = observeMuse();
  assert.equal(await realpath(updatedMuse.executable), await realpath(newMuse));
  assert.equal(updatedMuse.sha256, `sha256:${createHash("sha256").update("new synthetic executable").digest("hex")}`);
  assert.notEqual(firstMuse.sha256, updatedMuse.sha256);
  assert.equal(await readFile(oldMuse, "utf8"), "old synthetic executable", "existing versions remain available to active work");
  for (const extra of [["unexpected"], ["entry", "receipt", "1"]]) {
    const result = runMuse(extra);
    assert.equal(result.status, 70); assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "ACP_PROCESS_COMMAND_INVALID");
  }
  await writeFile(join(museRoot, ".muse-version"), "../muse.cmd");
  const malformedMuse = runMuse();
  assert.equal(malformedMuse.status, 70); assert.equal(malformedMuse.stdout, "");
  assert.equal(malformedMuse.stderr.trim(), "MUSE_INSTALLATION_INVENTORY_UNAVAILABLE");
});
