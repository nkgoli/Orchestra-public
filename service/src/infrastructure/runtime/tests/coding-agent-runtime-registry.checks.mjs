/** Checks runtime admission preserves exact runtime identity and authentication refusal reasons. */

import assert from "node:assert/strict";
import {
  admitCodingAgentRuntime,
  admitCodingAgentRuntimes,
  eligibleRuntimes,
} from "../../../../dist/infrastructure/runtime/coding-agent-runtime-registry.js";
import { interpretCodingAgentAuthentication } from "../../../../dist/infrastructure/runtime/coding-agent-discovery.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercises supported runtime profiles, unavailable authentication, and the native status-command exit contract. */
export async function verifyContract() {

  /** Builds a deterministic executable observation with the requested authentication state and matching reason. */
  const observed = (
    runtimeKind,
    authenticationState = "authenticated",
  ) => ({
    runtimeKind,
    program: `C:/fake/${runtimeKind}.exe`,
    version: "1.2.3",
    configurationDigest: `sha256:${"0".repeat(64)}`,
    authenticationState,
    authenticationReason:
      authenticationState === "authenticated"
        ? "authenticated"
        : authenticationState === "loginRequired"
          ? "loginRequired"
          : "statusUnreadable",
  });

  await assertContractCase("presence without native authentication is refused", () => {
    for (const runtimeKind of [
      "codex-cli",
      "claude-code-cli",
      "github-copilot-cli",
      "muse-code-cli",
    ]) {
      const admission = admitCodingAgentRuntime(
        observed(runtimeKind, "loginRequired"),
      );
      assert.equal(admission.admitted, false);
      assert.equal(admission.refusal.reason, "loginRequired");
    }
  });

  await assertContractCase("an unreadable authentication response fails closed", () => {
    const admission = admitCodingAgentRuntime(
      observed("claude-code-cli", "unavailable"),
    );
    assert.equal(admission.admitted, false);
    assert.equal(
      admission.refusal.reason,
      "authenticationStatusUnavailable",
    );
  });

  await assertContractCase("installed hosted agents use the same admission rule", () => {
    for (const runtimeKind of [
      "codex-cli",
      "claude-code-cli",
      "github-copilot-cli",
      "muse-code-cli",
    ]) {
      const admission = admitCodingAgentRuntime(observed(runtimeKind));
      assert.equal(admission.admitted, true);
      assert.equal(admission.profile.runtimeKind, runtimeKind);
      assert.equal(admission.target.runtimeKind, runtimeKind);
    }
  });

  await assertContractCase("each built-in runtime keeps its own exact target identity", () => {
    const admissions = admitCodingAgentRuntimes([
      observed("codex-cli"),
      observed("claude-code-cli"),
      observed("github-copilot-cli"),
      observed("muse-code-cli"),
    ]);
    assert.equal(admissions.length, 4);
    assert.notEqual(admissions[0].targetKey, admissions[1].targetKey);
    assert.notEqual(admissions[1].targetKey, admissions[2].targetKey);
  });

  await assertContractCase("eligibleRuntimes preserves refusal reasons", () => {
    const { eligible, refused } = eligibleRuntimes(
      admitCodingAgentRuntimes([
        observed("codex-cli"),
        observed("claude-code-cli", "loginRequired"),
      ]),
    );
    assert.equal(eligible.length, 1);
    assert.equal(eligible[0].runtimeKind, "codex-cli");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].runtimeKind, "claude-code-cli");
    assert.equal(refused[0].refusal.reason, "loginRequired");
  });

  // ADR-417: Codex's sign-in comes from its own server (coding-agent-discovery.checks.mjs).
  await assertContractCase("Claude Code's sign-in uses the documented status-command exit contract", () => {
    for (const runtimeKind of ["claude-code-cli"]) {
      assert.deepEqual(
        interpretCodingAgentAuthentication({
          runtimeKind,
          statusExitCode: 0,
        }),
        {
          authenticationState: "authenticated",
          authenticationReason: "authenticated",
        },
      );
      assert.deepEqual(
        interpretCodingAgentAuthentication({
          runtimeKind,
          statusExitCode: 1,
        }),
        {
          authenticationState: "loginRequired",
          authenticationReason: "loginRequired",
        },
      );
      for (const statusExitCode of [null, 2, 255]) {
        assert.deepEqual(
          interpretCodingAgentAuthentication({
            runtimeKind,
            statusExitCode,
          }),
          {
            authenticationState: "unavailable",
            authenticationReason: "statusUnreadable",
          },
        );
      }
    }
  });
}
