/** Checks provider-account bindings survive same-runtime edits and are cleared when switching runtimes. */

import { it, expect } from "vitest";
import { configureAgentRuntime, type WorkspaceAgent } from "../FactoryWorkspaceShared.js";
import { assertUICase } from "../../tests/scenario-case.js";

const agent: WorkspaceAgent = {
  id: "agent:manager",
  name: "Manager",
  role: "Project Manager",
  color: "#123456",
  runtimeKind: "codex-cli",
  configuredModel: "gpt-5.6-terra",
  executionBackendId: "acp-runtime",
  providerProfileId: "provider-profile:work",
};

it("UI-157/NFR-MNT-001: factory-workspace-shared scenario", async () => {
  {
    await assertUICase("ADR-119: preserves an exact provider profile across same-runtime changes", () => {
        expect(configureAgentRuntime(
          agent,
          "codex-cli",
          { configuredModel: "gpt-5.6-sol" },
          "acp-runtime",
        ).providerProfileId).toBe("provider-profile:work");
      }, { before: [], after: [] });

    await assertUICase("ADR-119: changes a profile only from an explicit human selection", () => {
        expect(configureAgentRuntime(
          agent,
          "codex-cli",
          { providerProfileId: "provider-profile:personal" },
          "acp-runtime",
        ).providerProfileId).toBe("provider-profile:personal");
      }, { before: [], after: [] });

    await assertUICase("ADR-119: does not carry an account binding to another runtime", () => {
        expect(configureAgentRuntime(
          agent,
          "claude-code-cli",
          { configuredModel: "claude-sonnet-5" },
          "acp-runtime",
        ).providerProfileId).toBeUndefined();
      }, { before: [], after: [] });
  }
}, 120_000);
