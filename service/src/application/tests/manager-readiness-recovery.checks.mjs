/** Manager runtime-readiness transition contracts over synthetic provider observations. */

import assert from "node:assert/strict";
import {
  ManagerRuntimeReadinessTransitions,
} from "../../../dist/application/manager-readiness-recovery.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify recovery triggers only on unavailable-to-available edges and does not poll or repeat an unchanged state. */
export async function verifyContract() {

  /** Build the minimal readiness observation for one hosted runtime state. */
  const observation = (runtimeKind, state) => ({
    runtimeKind,
    displayName:
      runtimeKind === "codex-cli" ? "Codex" : "Claude Code",
    state,
    reason: state === "available" ? "authenticated" : "loginRequired",
  });

  await assertContractCase("PM-124: readiness emits one recovery edge and never polls or repeats availability", () => {
    const transitions = new ManagerRuntimeReadinessTransitions([
      observation("codex-cli", "loginRequired"),
      observation("claude-code-cli", "available"),
    ]);

    assert.deepEqual(
      transitions.observe([
        observation("codex-cli", "available"),
        observation("claude-code-cli", "available"),
      ]),
      [{ runtimeKind: "codex-cli", executionBackendId: "acp-runtime" }],
    );
    assert.deepEqual(
      transitions.observe([
        observation("codex-cli", "available"),
        observation("claude-code-cli", "available"),
      ]),
      [],
    );
    assert.deepEqual(
      transitions.observe([
        observation("codex-cli", "loginRequired"),
        observation("claude-code-cli", "available"),
      ]),
      [],
    );
    assert.deepEqual(
      transitions.observe([
        observation("codex-cli", "available"),
        observation("claude-code-cli", "available"),
      ]),
      [{ runtimeKind: "codex-cli", executionBackendId: "acp-runtime" }],
    );
  });

  await assertContractCase("PM-124: connector sign-in only addresses its local Manager account", () => {
    const matches = ManagerRuntimeReadinessTransitions.matchesSignIn;
    const local = { runtimeKind: "codex-cli" };
    assert.ok(matches(local, "codex-cli"));
    assert.equal(matches({ ...local, executionBackendId: "remote:one" }, "codex-cli"), false);
    assert.equal(matches({ ...local, providerProfileId: "custom" }, "codex-cli"), false);
    const claude = { runtimeKind: "claude-code-cli", billing: { kind: "subscription" } };
    const api = { ...claude, billing: { kind: "anthropicApi" } };
    assert.equal(matches(claude, "codex-cli"), false);
    assert.ok(matches(claude, "claude-code-cli"));
    assert.equal(matches(claude, "claude-code-cli", "anthropicApi"), false);
    assert.equal(matches(api, "claude-code-cli"), false);
    assert.ok(matches(api, "claude-code-cli", "anthropicApi"));
    assert.equal(matches({ ...claude, billing: { kind: "bedrock" } }, "claude-code-cli"), false);
  });

  await assertContractCase("PM-124: an enrolled remote provider cannot wake the same provider on another machine", () => {
    const local = observation("codex-cli", "loginRequired");
    const localUp = { ...observation("codex-cli", "available"), executionBackendId: "acp-runtime" };
    const remote = { ...localUp, executionBackendId: "remote:one" };
    const other = { ...local, executionBackendId: "remote:two" };
    const transitions = new ManagerRuntimeReadinessTransitions([local, remote, other]);
    assert.deepEqual(transitions.observe([local, remote, other]), []);
    assert.deepEqual(transitions.observe([other, remote, local]), []);
    const here = transitions.observe([localUp, remote, other]);
    assert.equal(here.length, 1);
    const matches = ManagerRuntimeReadinessTransitions.matches;
    assert.ok(matches(here, local));
    assert.ok(matches(here, localUp));
    assert.equal(matches(here, remote), false);
    assert.equal(matches(here, { ...local, runtimeKind: "claude-code-cli" }), false);
    const there = transitions.observe([{ ...other, state: "available" }, localUp, remote]);
    assert.equal(there.length, 1);
    assert.ok(matches(there, other));
    assert.equal(matches(there, remote), false);
    assert.equal(matches(there, localUp), false);
  });
}
