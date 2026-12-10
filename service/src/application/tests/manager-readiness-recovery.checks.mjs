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
      ["codex-cli"],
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
      ["codex-cli"],
    );
  });
}
