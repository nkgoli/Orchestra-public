/** Checks cached CLI readiness and replacement of stale authentication observations. */

import assert from "node:assert/strict";
import { CodingAgentRuntimeCatalog } from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies only observed authenticated runtimes expose profiles and public snapshots omit executable and credential details. */
export async function verifyContract() {

  /** Builds a deterministic executable observation with the requested authentication state and matching reason. */
  const observed = (runtimeKind, authenticationState = "authenticated") => ({
    runtimeKind,
    program: `C:/fake/${runtimeKind}.exe`,
    version: "1.2.3",
    configurationDigest: `sha256:${"0".repeat(64)}`,
    configuredModel: runtimeKind === "codex-cli" ? "gpt-5.6-sol" : undefined,
    authenticationState,
    authenticationReason:
      authenticationState === "authenticated"
        ? "authenticated"
        : authenticationState === "loginRequired"
          ? "loginRequired"
          : "statusUnreadable",
  });

  await assertContractCase("catalog starts unavailable and refresh admits only observed authenticated CLIs", async () => {
    const catalog = new CodingAgentRuntimeCatalog(async () => [
      observed("codex-cli"),
      observed("claude-code-cli", "loginRequired"),
    ]);
    assert.deepEqual(
      catalog.snapshot().map(({ state }) => state),
      [
        "notInstalled",
        "notInstalled",
        "notInstalled",
        "notInstalled",
      ],
    );
    const refreshed = await catalog.refresh();
    assert.deepEqual(
      refreshed.map(({ state }) => state),
      [
        "available",
        "loginRequired",
        "notInstalled",
        "notInstalled",
      ],
    );
    assert.equal(catalog.profile("codex-cli")?.runtimeKind, "codex-cli");
    assert.equal(refreshed[0].configuredModel, "gpt-5.6-sol");
    assert.equal(
      catalog.profile("codex-cli")?.target.configuredModel,
      "gpt-5.6-sol",
    );
    assert.equal(catalog.profile("claude-code-cli"), undefined);
    assert.doesNotMatch(JSON.stringify(refreshed), /program|path|credential|token/iu);
  });

  await assertContractCase("ADR-301/FR-RUNTIME-008: exact CLI probes merge independently and share concurrent requests", async () => {
    let releaseClaude; const calls = [];
    const catalog = new CodingAgentRuntimeCatalog(async kinds => {
      calls.push(kinds);
      if (kinds.length === 1 && kinds[0] === "claude-code-cli") await new Promise(resolve => { releaseClaude = resolve; });
      return kinds.map(kind => observed(kind));
    });
    const slow = catalog.refreshKind("claude-code-cli");
    assert.equal(slow, catalog.refreshKind("claude-code-cli"));
    await catalog.refreshKind("codex-cli");
    assert.ok(catalog.profile("codex-cli")); assert.equal(catalog.profile("claude-code-cli"), undefined);
    releaseClaude(); await slow;
    assert.ok(catalog.profile("codex-cli")); assert.ok(catalog.profile("claude-code-cli"));
    assert.deepEqual(calls, [["claude-code-cli"], ["codex-cli"]]);
    await catalog.refresh(); assert.deepEqual(calls.at(-1), ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli"]);
  });

  await assertContractCase("FR-RUNTIME-008: an expired discovery cannot replace the catalog or clear its retry", async () => {
    const kind = "codex-cli";
    const late = Promise.withResolvers(), fresh = Promise.withResolvers();
    let current = true, calls = 0;
    const catalog = new CodingAgentRuntimeCatalog(() => (++calls === 1 ? late : fresh).promise);
    const first = catalog.refreshKind(kind, () => current);
    current = false;
    const second = catalog.refreshKind(kind);
    assert.equal(calls, 2);
    late.resolve([observed(kind, "loginRequired")]);
    await first;
    assert.equal(catalog.snapshot()[0].state, "notInstalled");
    assert.equal(catalog.installedProgram(kind), undefined);
    assert.equal(catalog.refreshKind(kind), second);
    fresh.resolve([observed(kind)]);
    await second;
    assert.equal(catalog.snapshot()[0].state, "available");
    assert.ok(catalog.profile(kind));
  });

  await assertContractCase("refresh replaces stale admission rather than retaining it", async () => {
    let authenticated = true;
    const catalog = new CodingAgentRuntimeCatalog(async () => [
      observed(
        "codex-cli",
        authenticated ? "authenticated" : "loginRequired",
      ),
    ]);
    await catalog.refresh();
    assert.ok(catalog.profile("codex-cli"));
    authenticated = false;
    await catalog.refresh();
    assert.equal(catalog.profile("codex-cli"), undefined);
    assert.equal(catalog.snapshot()[0].state, "loginRequired");
  });

  for (const kind of ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli"]) await assertContractCase(`P10CODEXLIVE-01/FR-RUNTIME-008: ${kind} transient observations preserve the usable route and same-path updates carry their native version`, async () => {
    let result = { ...observed(kind), version: "codex-cli 0.163.0" }, failed = false;
    const calls = [];
    const catalog = new CodingAgentRuntimeCatalog(async kinds => { calls.push(kinds); if (failed) throw new Error("CODEX_INSTALLATION_INVENTORY_UNAVAILABLE"); return [result]; });
    await catalog.refreshKind(kind);
    const prior = catalog.profile(kind);
    failed = true; await catalog.refreshKind(kind);
    assert.equal(catalog.profile(kind), prior);
    assert.equal(catalog.snapshot().find(value => value.runtimeKind === kind).state, "available");
    failed = false; result = { ...observed(kind, "unavailable"), program: "C:/fake/new-install.exe" };
    await catalog.refreshKind(kind);
    assert.equal(catalog.profile(kind), prior, "a temporary account/read failure does not withdraw a previously usable route");
    assert.equal(catalog.installedProgram(kind), prior.program);
    result = { ...observed(kind), version: "codex-cli 0.167.0" };
    await catalog.refreshKind(kind);
    assert.equal(catalog.profile(kind).program, prior.program);
    assert.equal(catalog.profile(kind).target.packageOrBinaryVersion, "codex-cli 0.167.0");
    assert.deepEqual(calls, Array(4).fill([kind]), "targeted observation never probes unrelated providers");
  });
}
