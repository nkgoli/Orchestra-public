/** Checks bounded model observation, sign-in and platform-specific executable discovery with scripted agent fixtures. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverCodingAgentRuntimes,
  githubCopilotExecutableCandidates,
  parseCodexConfiguredModel,
} from "../../../../dist/infrastructure/runtime/index.js";
import {
  interpretCodexAccount,
  newestCodexInstallation,
  codexExecutableCandidates,
  claudeExecutableCandidates,
  probeCodexAuthentication,
  parseCodexInstallationInventory,
  refreshCodexInstallationEnvironment,
  parseMuseInstallationInventory,
  refreshMuseInstallationEnvironment,
  newestInstalledCodingAgent,
} from "../../../../dist/infrastructure/runtime/coding-agent-discovery.js";
import { admitCodingAgentRuntime } from "../../../../dist/infrastructure/runtime/coding-agent-runtime-registry.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/**
 * A stand-in for Codex's server: it answers `account/read` with `answer` only after `initialize` and `initialized`,
 * and only when asked not to refresh a token; `answer` undefined stays silent. `--version` prints a version.
 */
const codexServerSource = (answer, { initializeError = false } = {}) => `
if (process.argv.includes("--version")) { console.log("codex-cli 0.157.0"); process.exit(0); }
if (process.argv[2] !== "app-server") process.exit(9);
const seen = [];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  seen.push(message.method);
  if (message.method === "initialize") {
    send(${initializeError} ? { id: message.id, error: { code: -32600, message: "refused" } }
      : { id: message.id, result: { userAgent: "orchestra/0.157.0", codexHome: "/home", platformFamily: "unix", platformOs: "linux" } });
    send({ method: "account/updated", params: { authMode: null } });
  } else if (message.method === "account/read") {
    const ordered = seen.join(",") === "initialize,initialized,account/read" && message.params?.refreshToken === false;
    const answer = ${JSON.stringify(answer ?? null)};
    if (!ordered) send({ id: message.id, error: { code: -32600, message: "out of order" } });
    else if (answer !== null) send({ id: message.id, ...answer });
  }
});
`;

/** Verifies Muse and native Copilot candidates, Codex sign-in from its own server, and that retired CLIs are no longer discovered. */
export async function verifyContract() {
  await assertContractCase("ADR-459/FR-RUNTIME-002/005: fresh Muse discovery carries current native fingerprint without mutating startup state", async () => {
    const oldPath = join(tmpdir(), "muse-old.exe"), newPath = join(tmpdir(), "muse-new.exe"), home = join(tmpdir(), "account-config");
    const supervisor = join(tmpdir(), "orchestra-native.exe"), sha256 = `sha256:${"a".repeat(64)}`;
    let installation = { executable: oldPath, sha256, configHome: home }, reads = 0;
    const environment = { platform: "win32", arch: "x64", env: {
      ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR: supervisor, ORCHESTRA_MUSE_CODE_BIN: oldPath,
      ORCHESTRA_MUSE_CODE_SHA256: sha256, ORCHESTRA_MUSE_CONFIG_HOME: home,
    }, readMuseInstallation: async program => {
      assert.equal(program, supervisor); reads++;
      return JSON.stringify({ schemaVersion: 1, installation });
    } };
    const first = await refreshMuseInstallationEnvironment(environment);
    assert.equal(first.env.ORCHESTRA_MUSE_CODE_BIN, oldPath);
    installation = { executable: newPath, sha256: `sha256:${"b".repeat(64)}` };
    const next = await refreshMuseInstallationEnvironment(environment);
    assert.equal(next.env.ORCHESTRA_MUSE_CODE_BIN, newPath);
    assert.equal(next.env.ORCHESTRA_MUSE_CODE_SHA256, installation.sha256);
    assert.equal(next.env.ORCHESTRA_MUSE_CONFIG_HOME, undefined, "an absent fresh home never reuses ambient account coordinates");
    assert.equal(environment.env.ORCHESTRA_MUSE_CODE_BIN, oldPath);
    assert.equal(reads, 2);
    installation = null;
    const absent = await refreshMuseInstallationEnvironment(environment);
    for (const key of ["ORCHESTRA_MUSE_CODE_BIN", "ORCHESTRA_MUSE_CODE_SHA256", "ORCHESTRA_MUSE_CONFIG_HOME"])
      assert.equal(absent.env[key], undefined);
    for (const invalid of ["{}", "null", "bad-json", JSON.stringify({ schemaVersion: 2, installation: null }),
      JSON.stringify({ schemaVersion: 1, installation: { executable: "relative", sha256 } }),
      JSON.stringify({ schemaVersion: 1, installation: { executable: newPath, sha256: "bad" } }),
      JSON.stringify({ schemaVersion: 1, installation: { executable: newPath, sha256, configHome: "relative" } }),
      " ".repeat(16_385)]) assert.throws(() => parseMuseInstallationInventory(invalid), /MUSE_INSTALLATION_INVENTORY_INVALID/);
    await assert.rejects(refreshMuseInstallationEnvironment({ ...environment,
      readMuseInstallation: async () => { throw new Error("fixture native failure"); } }), /MUSE_INSTALLATION_INVENTORY_UNAVAILABLE/);
  });

  await assertContractCase("P10CODEXLIVE-01/FR-RUNTIME-002/005: Codex refresh reads a fresh bounded native inventory and preserves exact overrides", async () => {
    const oldPath = join(tmpdir(), "desktop-old", "codex.exe"), newPath = join(tmpdir(), "desktop-new", "codex.exe");
    const supervisor = join(tmpdir(), "orchestra-native.exe");
    let installed = [oldPath], reads = 0;
    const environment = { platform: "win32", arch: "x64", env: {
      ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR: supervisor,
      ORCHESTRA_CODEX_INSTALLED_CANDIDATES: JSON.stringify([oldPath]),
    }, readCodexInstallations: async executable => {
      assert.equal(executable, supervisor); reads += 1;
      return JSON.stringify({ schemaVersion: 1, candidates: installed });
    } };
    assert.deepEqual(codexExecutableCandidates(await refreshCodexInstallationEnvironment(environment)), [{ program: oldPath }]);
    installed = [newPath];
    assert.deepEqual(codexExecutableCandidates(await refreshCodexInstallationEnvironment(environment)), [{ program: newPath }],
      "an installation replaced after service startup must replace the launch-time inventory");
    assert.equal(reads, 2);
    assert.equal(environment.env.ORCHESTRA_CODEX_INSTALLED_CANDIDATES, JSON.stringify([oldPath]), "the caller's launch environment stays immutable");
    const override = { ...environment, env: { ...environment.env, ORCHESTRA_CODEX_BIN: oldPath } };
    assert.equal(await refreshCodexInstallationEnvironment(override), override);
    assert.equal(reads, 2, "an exact override never reads alternative installations");
    await assert.rejects(refreshCodexInstallationEnvironment({ ...environment,
      readCodexInstallations: async () => { throw new Error("fixture-native-read-failure"); } }), /CODEX_INSTALLATION_INVENTORY_UNAVAILABLE/);
    for (const invalid of ["{}", "null", "not-json", JSON.stringify({ schemaVersion: 2, candidates: [newPath] }),
      JSON.stringify({ schemaVersion: 1, candidates: ["relative"] }),
      JSON.stringify({ schemaVersion: 1, candidates: Array(33).fill(newPath) }),
      JSON.stringify({ schemaVersion: 1, candidates: [join(tmpdir(), "é".repeat(9_000))] })]) {
      assert.throws(() => parseCodexInstallationInventory(invalid), /CODEX_INSTALLATION_INVENTORY_INVALID/);
    }
    assert.deepEqual(parseCodexInstallationInventory(JSON.stringify({ schemaVersion: 1, candidates: [] })), []);
  });
  await assertContractCase("ADR-417/FR-RUNTIME-005: Codex's sign-in is read as codex-acp reads it", () => {
    const signedIn = { authenticationState: "authenticated", authenticationReason: "authenticated" };
    const signedOut = { authenticationState: "loginRequired", authenticationReason: "loginRequired" };
    const unreadable = { authenticationState: "unavailable", authenticationReason: "statusUnreadable" };
    for (const [answer, expected] of [
      [{ result: { account: { type: "chatgpt", email: "a@example.com", planType: "plus" }, requiresOpenaiAuth: true } }, signedIn],
      [{ result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } }, signedIn],
      [{ result: { account: null, requiresOpenaiAuth: false } }, signedIn],
      [{ result: { account: null, requiresOpenaiAuth: true, workspaceRouting: null } }, signedOut],
      [{ result: { account: null } }, unreadable],
      [{ result: { requiresOpenaiAuth: true } }, unreadable],
      [{ result: { account: "a@example.com", requiresOpenaiAuth: true } }, unreadable],
      [{ error: { code: -32603, message: "auth unavailable" } }, unreadable],
      [{ result: null }, unreadable],
      [undefined, unreadable],
    ]) assert.deepEqual(interpretCodexAccount(answer), expected, JSON.stringify(answer));
  });

  await assertContractCase("ADR-417/FR-RUNTIME-005: readiness asks Codex's own server, so another model provider is admitted", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-codex-account-"));
    try {
      const probe = async (name, answer, options) => {
        const entry = join(root, `${name}.cjs`);
        await writeFile(entry, codexServerSource(answer, options));
        return await probeCodexAuthentication({ program: process.execPath, programArguments: [entry] }, 2_000);
      };
      assert.equal((await probe("subscription", { result: { account: { type: "chatgpt", email: "a@example.com", planType: "plus" },
        requiresOpenaiAuth: true } })).authenticationState, "authenticated");
      assert.equal((await probe("ollama", { result: { account: null, requiresOpenaiAuth: false } })).authenticationState, "authenticated",
        "a Codex run by another model provider needs no OpenAI sign-in");
      assert.equal((await probe("signed-out", { result: { account: null, requiresOpenaiAuth: true } })).authenticationReason, "loginRequired");
      assert.equal((await probe("error", { error: { code: -32603, message: "failed" } })).authenticationReason, "statusUnreadable");
      assert.equal((await probe("refused", { result: { account: null, requiresOpenaiAuth: false } }, { initializeError: true }))
        .authenticationReason, "statusUnreadable", "a server that refuses to start is not read");
      const started = Date.now();
      const silent = await probe("silent", undefined);
      assert.equal(silent.authenticationReason, "statusUnreadable", "no answer within the wait is unreadable");
      assert.ok(Date.now() - started < 10_000, "the wait is bounded");
      const exited = join(root, "exited.cjs");
      await writeFile(exited, "process.exit(1);");
      assert.equal((await probeCodexAuthentication({ program: process.execPath, programArguments: [exited] }, 2_000))
        .authenticationReason, "statusUnreadable");
      assert.equal((await probeCodexAuthentication({ program: join(root, "missing-codex") }, 2_000)).authenticationReason,
        "statusUnreadable", "a program that cannot start is not read");
      if (process.platform !== "win32") {
        // Discovery itself runs the installed Codex's server for the sign-in, after its version.
        const codex = join(root, "codex");
        await writeFile(codex, `#!${process.execPath}\n${codexServerSource({ result: { account: null, requiresOpenaiAuth: false } })}`);
        await chmod(codex, 0o755);
        const [observed] = await discoverCodingAgentRuntimes({ platform: "linux", arch: "x64", nodeExecutable: process.execPath,
          env: { ORCHESTRA_CODEX_BIN: codex, CODEX_HOME: root } }, ["codex-cli"]);
        assert.equal(observed.runtimeKind, "codex-cli");
        assert.equal(observed.version, "codex-cli 0.157.0");
        assert.equal(observed.authenticationState, "authenticated");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("FR-RUNTIME-002/006: Store and local Codex compete on reported CLI version, never package name or search order", async () => {
    const store = join(tmpdir(), "WindowsApps", "OpenAI.Codex_26.1209.0.0_x64__2p2nqsd0c76g0", "app", "resources", "codex.exe");
    const local = join(tmpdir(), "OpenAI", "Codex", "bin", "fixture", "codex.exe");
    const candidates = codexExecutableCandidates(await refreshCodexInstallationEnvironment({
      platform: "win32", arch: "x64", env: { ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR: join(tmpdir(), "supervisor.exe"), APPDATA: tmpdir() },
      readCodexInstallations: async () => JSON.stringify({ schemaVersion: 1, candidates: [local, store] }),
    }));
    const versions = new Map([[store, "codex-cli 0.177.4"], [local, "codex-cli 0.167.0"]]);
    const select = () => newestCodexInstallation(candidates, async ({ program }) => versions.get(program) ?? "codex-cli 0.157.0");
    assert.equal((await select()).candidate.program, store);
    versions.set(local, "codex-cli 0.180.0");
    assert.equal((await select()).candidate.program, local);
  });

  await assertContractCase("P10CODEXMODEL-02/FR-RUNTIME-002/006: Codex uses the newest observed installed native version", async () => {
    const candidate = (program) => ({ program });
    const desktopPath = join(tmpdir(), "native-desktop", "codex.exe");
    const desktopCandidates = (inventory) => codexExecutableCandidates({ platform: "win32", arch: "x64",
      env: { ORCHESTRA_CODEX_INSTALLED_CANDIDATES: inventory } });
    assert.deepEqual(desktopCandidates(JSON.stringify([desktopPath])), [{ program: desktopPath }],
      "the shell's desktop inventory works without a terminal-injected PATH");
    for (const invalid of ["not-json", JSON.stringify(["relative/codex.exe"]), "null",
      JSON.stringify(Array.from({ length: 33 }, () => desktopPath)), " ".repeat(16_385)])
      assert.deepEqual(desktopCandidates(invalid), [], "invalid native metadata never manufactures a candidate");
    assert.deepEqual(desktopCandidates(JSON.stringify([join(tmpdir(), "é".repeat(9_000), "codex.exe")])), [],
      "the private inventory is bounded by UTF-8 bytes, not JavaScript character count");
    const versions = new Map([
      ["npm-old", "codex-cli 0.157.0"], ["desktop", "codex-cli 0.163.0-alpha.10.2"],
      ["npm-new", "codex-cli 0.163.0"], ["earlier-alpha", "codex-cli 0.163.0-alpha.2"],
      ["future-alpha", "codex-cli 0.164.0-alpha.3"], ["unknown", "development build"],
      ["numeric-older", "codex-cli 0.99.0"], ["numeric-newer", "codex-cli 0.100.0"],
    ]);
    const reads = [];
    const probe = async ({ program }) => { reads.push(program); return versions.get(program); };
    for (const [names, expected] of [
      [["npm-old", "desktop"], "desktop"], [["desktop", "npm-old"], "desktop"],
      [["desktop", "npm-new"], "npm-new"], [["earlier-alpha", "desktop"], "desktop"],
      [["npm-new", "future-alpha"], "future-alpha"], [["numeric-older", "numeric-newer"], "numeric-newer"],
      [["unknown", "npm-old"], "npm-old"], [["broken", "npm-old"], "npm-old"],
    ]) assert.equal((await newestCodexInstallation(names.map(candidate), probe))?.candidate.program, expected);
    reads.length = 0;
    assert.equal((await newestCodexInstallation([candidate("desktop"), candidate("desktop")], probe))?.version,
      "codex-cli 0.163.0-alpha.10.2");
    assert.deepEqual(reads, ["desktop"], "one native installation is probed only once");
    assert.equal(await newestCodexInstallation([candidate("broken")], probe), undefined,
      "a failed executable never becomes an observed runtime");
    assert.deepEqual(await discoverCodingAgentRuntimes({ platform: "win32", arch: "x64", env: {
      ORCHESTRA_CODEX_BIN: join(tmpdir(), "orchestra-nonexistent-explicit-codex.exe"),
    } }, ["codex-cli"]), [], "an explicit unavailable override never substitutes another installation");
    for (const [kind, values] of [
      ["claude-code-cli", ["2.1.220 (Claude Code)", "2.1.292 (Claude Code)"]],
      ["github-copilot-cli", ["GitHub Copilot CLI 0.0.99", "GitHub Copilot CLI 0.0.100"]],
    ]) {
      const versionsByPath = new Map([["old", values[0]], ["new", values[1]]]);
      assert.equal((await newestInstalledCodingAgent(kind, [candidate("old"), candidate("new")], async ({ program }) => versionsByPath.get(program))).candidate.program, "new");
      assert.equal((await newestInstalledCodingAgent(kind, [candidate("new"), candidate("old")], async ({ program }) => versionsByPath.get(program))).candidate.program, "new");
    }
    for (const [runtimeKind, key] of [["claude-code-cli", "ORCHESTRA_CLAUDE_CODE_BIN"], ["github-copilot-cli", "ORCHESTRA_GITHUB_COPILOT_BIN"]])
      assert.deepEqual(await discoverCodingAgentRuntimes({ platform: "win32", arch: "x64", env: {
        [key]: join(tmpdir(), "orchestra-nonexistent-exact-override.exe"),
      } }, [runtimeKind]), [], "explicit unavailable overrides never select another installation");
  });

  await assertContractCase("FR-RUNTIME-002: Claude Code is found where its installer, WinGet and npm put it", async () => {
    const env = { USERPROFILE: "home", LOCALAPPDATA: "local", APPDATA: "roaming" };
    const programs = (values, platform = "win32") => claudeExecutableCandidates({ platform, arch: "x64", env: values }).map(({ program }) => program);
    assert.deepEqual(programs(env), [
      join("home", ".local", "bin", "claude.exe"),
      join("local", "Programs", "claude", "claude.exe"),
      join("local", "Microsoft", "WinGet", "Links", "claude.exe"),
      join("roaming", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    ]);
    assert.equal(programs({ ...env, ORCHESTRA_CLAUDE_CODE_BIN: "exact.exe" })[0], "exact.exe");
    assert.deepEqual(programs(env, "linux"), []);
  });

  await assertContractCase("P10MUSE-01/FR-RUNTIME-002: Muse consumes the native prefixed fingerprint and never falls back to its updater", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-muse-discovery-"));
    const entry = join(root, "muse-fixture.js");
    try {
      const source = "if(process.argv.includes('--version')) console.log('1.4.6-R6000.1'); else if(process.argv.includes('serve')) console.log('Muse MSP server');";
      await writeFile(entry,source);
      const environment = { platform: "win32", arch: "x64", nodeExecutable: process.execPath,
        env: { ORCHESTRA_MUSE_CODE_BIN: entry, ORCHESTRA_MUSE_CODE_SHA256: `sha256:${createHash("sha256").update(source).digest("hex")}` } };
      const [observed] = await discoverCodingAgentRuntimes(environment, ["muse-code-cli"]);
      assert.equal(observed.authenticationState, "authenticated");
      assert.equal(observed.program, process.execPath);
      assert.deepEqual(observed.programArguments, [entry]);
      assert.deepEqual(observed.installedMuse, { sha256: environment.env.ORCHESTRA_MUSE_CODE_SHA256 });
      const admitted = admitCodingAgentRuntime(observed);
      assert.equal(admitted.admitted, true);
      assert.deepEqual(admitted.profile.withConfiguredModel("muse-wonder-1.0").installedMuse, observed.installedMuse,
        "native installation metadata survives model binding without changing accounts");
      for (const fingerprint of [undefined, "bad", "a".repeat(64)]) {
        const missing = await discoverCodingAgentRuntimes({ ...environment,
          env: { ...environment.env, ORCHESTRA_MUSE_CODE_SHA256: fingerprint } }, ["muse-code-cli"]);
        assert.deepEqual(missing,[]);
      }
      await writeFile(entry,`${source}\nthrow new Error('must not be executed');`);
      assert.deepEqual(await discoverCodingAgentRuntimes(environment,["muse-code-cli"]),[]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("FR-EXT-004: Codex model observation accepts only a bounded top-level model", () => {
    assert.equal(
      parseCodexConfiguredModel('model = "gpt-5.6-sol"\nmodel_reasoning_effort = "high"\n'),
      "gpt-5.6-sol",
    );
    assert.equal(
      parseCodexConfiguredModel('[profiles.fast]\nmodel = "gpt-5.6-terra"\n'),
      undefined,
    );
    assert.equal(
      parseCodexConfiguredModel('model = "gpt-5.6-sol\\\" --dangerously-ignore"\n'),
      undefined,
    );
    assert.equal(
      parseCodexConfiguredModel(`model = "${"x".repeat(129)}"\n`),
      undefined,
    );
  });

  await assertContractCase("P8-121/FR-RUNTIME-002: Copilot discovery selects the native Windows binary", () => {
    const candidates = githubCopilotExecutableCandidates({
      platform: "win32",
      arch: "x64",
      env: {
        APPDATA: "C:\\Users\\developer\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\developer\\AppData\\Local",
        USERPROFILE: "C:\\Users\\developer",
      },
    });
    assert.ok(candidates.some((candidate) => candidate.program.endsWith(
      "@github\\copilot-win32-x64\\copilot.exe",
    )));
    assert.ok(candidates.some(({ program }) => program ===
      "C:\\Users\\developer\\AppData\\Local\\Microsoft\\WinGet\\Links\\copilot.exe"
    ));
    assert.ok(candidates.every(({ program }) => !program.endsWith("copilot.cmd")));
  });

  await assertContractCase("ADR-399/FR-RUNTIME-001/002: installed Gemini CLI, Qwen Code and Grok Build are no longer discovered", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-retired-discovery-"));
    const acpHelp = [
      "if (process.argv.includes('--version')) console.log('0.40.0');",
      "else if (process.argv.includes('--help')) console.log('--acp');",
    ].join("\n");
    const qwenEntry = join(root, "npm", "node_modules", "@qwen-code", "qwen-code", "cli-entry.js");
    const geminiEntry = join(root, "npm", "node_modules", "@google", "gemini-cli", "dist", "index.js");
    const grokEntry = join(root, "grok.js");
    const museEntry = join(root, "muse-fixture.js");
    const museSource = "if(process.argv.includes('--version')) console.log('1.4.6-R6000.1'); else if(process.argv.includes('serve')) console.log('Muse MSP server');";
    try {
      for (const entry of [qwenEntry, geminiEntry]) {
        await mkdir(join(entry, ".."), { recursive: true });
        await writeFile(entry, acpHelp, "utf8");
      }
      await writeFile(grokEntry, [
        "if (process.argv.includes('version')) console.log('1.2.3');",
        "else if (process.argv.includes('agent') && process.argv.includes('--help')) console.log('stdio');",
      ].join("\n"), "utf8");
      await writeFile(museEntry, museSource);
      // Probe only this fixture's runtimes, independent of other installed providers.
      const observations = await discoverCodingAgentRuntimes({
        platform: "win32",
        arch: "x64",
        nodeExecutable: process.execPath,
        env: {
          APPDATA: root,
          ORCHESTRA_GROK_BUILD_BIN: grokEntry,
          ORCHESTRA_MUSE_CODE_BIN: museEntry,
          ORCHESTRA_MUSE_CODE_SHA256: `sha256:${createHash("sha256").update(museSource).digest("hex")}`,
        },
      }, ["muse-code-cli", "gemini-cli", "qwen-code-cli", "grok-build-cli"]);
      // Their installed CLIs still answer the old ACP probes; discovery no longer runs them.
      assert.deepEqual(observations.map(({ runtimeKind }) => runtimeKind), ["muse-code-cli"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
