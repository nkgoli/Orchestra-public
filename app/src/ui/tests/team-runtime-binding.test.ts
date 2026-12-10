/** Checks model connection changes preserve Manager/Consultant membership and apply only an acknowledged team update. */

import { it, expect, vi } from "vitest";
import { createDefaultTeam } from "../../core/project-team.js";
import { connectManaged } from "../create-agent-runtime-connectors.js";
import { ServiceRequestError } from "../../client/service-request-error.js";
import { assertUICase } from "../../tests/scenario-case.js";

it("UI-157/NFR-MNT-001: team-runtime-binding scenario", async () => {
  {
    await assertUICase("preserves Manager and Consultant membership and every other member's settings", async () => {
        let sequence = 0;
        const base = createDefaultTeam(() => `agent-${++sequence}`);
        const team = { ...base, consultants: [{ id: `agent-${++sequence}`, name: "Peer", role: "Consultant", color: "#7ea8ee" }] };
        const members = [team.manager!, ...team.consultants];
        for (const member of members) {
          const commitTeam = vi.fn(async (next) => next);
          const applyCommittedTeam = vi.fn();
          await connectManaged({ ...team, manager: team.manager, commitTeam, applyCommittedTeam,
            setConnectingAgentId: vi.fn(), setConnectionStatus: vi.fn() }, member, {
            runtimeKind: "codex-cli", executionBackendId: "acp-runtime", connectionMode: "managedRuntime",
            displayName: "Codex", state: "available", reason: "authenticated",
          }, { configuredModel: "test-model", providerProfileId: "profile:one" });
          expect(commitTeam).toHaveBeenCalledTimes(1);
          const committed = commitTeam.mock.calls[0]![0];
          const committedMembers = [committed.manager!, ...committed.consultants];
          expect(committedMembers.filter(({ id }) => id !== member.id)).toEqual(members.filter(({ id }) => id !== member.id));
          expect(committedMembers.find(({ id }) => id === member.id)).toMatchObject({
            runtimeKind: "codex-cli", configuredModel: "test-model", providerProfileId: "profile:one",
          });
          expect(applyCommittedTeam).toHaveBeenCalledWith(committed);
        }
      }, { before: [], after: [] });
  }
  for (const runtimeKind of ["openrouter-api", "ollama-local"] as const) {
    const agent = { id: "agent-one", name: "Test agent", role: "Project Manager", color: "#7ea8ee" };
    const preferences = { configuredModel: runtimeKind === "openrouter-api" ? "deepseek/deepseek-v4.1-flash" : "deepseek-v4.1-flash:cloud" };
    const observation = { runtimeKind, executionBackendId: "acp-runtime", connectionMode: "managedRuntime" as const,
      displayName: runtimeKind, state: "available" as const, reason: "authenticated" as const };
    for (const failure of [undefined, new ServiceRequestError("PROJECT_REGISTRY_REQUEST_FAILED", { status: 400, headers: new Headers() })]) {
      const commitTeam = vi.fn(async () => { if (failure) throw failure; return undefined; });
      const options = { manager: agent, consultants: [], commitTeam, applyCommittedTeam: vi.fn(),
        setConnectingAgentId: vi.fn(), setConnectionStatus: vi.fn() };
      await connectManaged(options, agent, observation, preferences);
      expect(options.setConnectionStatus.mock.lastCall![0]).toContain("Connection failed");
      if (failure) expect(options.setConnectionStatus.mock.lastCall![0]).toContain("HTTP 400");
      expect(options.setConnectingAgentId).not.toHaveBeenCalled();
      expect(options.applyCommittedTeam).not.toHaveBeenCalled();
      const successful = vi.fn(async (next) => next);
      await connectManaged({ ...options, commitTeam: successful }, agent, observation, preferences);
      expect(options.setConnectionStatus).toHaveBeenLastCalledWith("");
      expect(options.applyCommittedTeam).toHaveBeenCalledWith(expect.objectContaining({ manager: { ...agent, ...preferences, runtimeKind, executionBackendId: "acp-runtime" } }));
    }
  }
}, 120_000);
