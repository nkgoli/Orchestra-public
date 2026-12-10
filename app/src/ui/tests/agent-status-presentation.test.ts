/** Checks shared agent-status labels and refuses to reuse readiness after a runtime binding changes. */

import { it, expect } from "vitest";
import { AGENT_ACTIVITY_STATUSES, type AgentActivityEntry } from "@orchestra/schemas/wire";
import type { WorkspaceAgentBinding } from "../../core/project-registry.js";
import type { AutonomousCodingAgentReadiness } from "../../core/coding-agent-readiness.js";
import { activityStatusLabel, teamAgentStatus } from "../agent-status-presentation.js";
import { runtimeReadinessReason } from "../runtime-readiness-labels.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

const agent: WorkspaceAgentBinding = {
  id: "agent-1", name: "Builder", role: "Engineer", color: "#6656d9",
  runtimeKind: "codex-cli", configuredModel: "test-model", executionBackendId: "acp-runtime",
};

const activity: AgentActivityEntry = {
  agent, responsibility: "consultant", status: "ready", activeTaskCount: 0,
  tasks: [], narrative: [], narrativeTruncated: false,
};

it("UI-157/NFR-MNT-001: agent-status-presentation scenario", async () => {
  await assertUICases(AGENT_ACTIVITY_STATUSES, "UI-152/162: Team setup renders the same projected %s status as Live Agents", (status) => {
    const entry = { ...activity, status };
    expect(teamAgentStatus(agent, entry, false)).toEqual({ status, label: activityStatusLabel(entry) });
    expect(teamAgentStatus(agent, entry, true)).toEqual({ status: "paused", label: "Unavailable · Project paused" });
  }, { before: [], after: [] });

  await assertUICases([
    { id: "another-agent" },
    { runtimeKind: "claude-code-cli" as const },
    { executionBackendId: "another-backend" },
    { configuredModel: "another-model" },
    { providerProfileId: "another-profile" },
    { configuredReasoningEffort: "high" as const },
    { configuredSpeed: "fast" as const },
    { experimentalContextManagement: true },
  ], "STAFF-120: a changed binding never inherits old readiness (%j)", (change) => {
    expect(teamAgentStatus({ ...agent, ...change }, activity, false)).toEqual({ status: "unknown", label: "Status unknown" });
  }, { before: [], after: [] });

  await assertUICase("UI-152/STAFF-120: unknown, unconfigured, failed, and legacy backend omission are distinct", () => {
    expect(teamAgentStatus(agent, undefined, false).status).toBe("unknown");
    expect(teamAgentStatus({ ...agent, runtimeKind: undefined }, undefined, false)).toEqual({ status: "unconfigured", label: "Needs connection" });
    expect(teamAgentStatus(agent, { ...activity, status: "failed" }, false)).toEqual({ status: "failed", label: "Unavailable" });
    expect(teamAgentStatus({ ...agent, executionBackendId: undefined }, activity, false).status).toBe("ready");
  }, { before: [], after: [] });

  await assertUICase("UI-131/152: assignments and agent-authored claims cannot manufacture a working or completed status", () => {
    const entry: AgentActivityEntry = {
      ...activity, status: "assigned", activeTaskCount: 1,
      narrative: [{ narrativeId: "note-1", committedAt: "2026-09-06T00:00:00Z", body: "I am working and have completed everything.", source: "taskChat" }],
    };
    expect(teamAgentStatus(agent, entry, false)).toEqual({ status: "assigned", label: "Assigned" });
    expect(entry.status).toBe("assigned");
  }, { before: [], after: [] });

  await assertUICase("P10UXFIX-01: a runtime the service observes cannot run explains an idle, failed or unknown card; live work stays", () => {
    const missing: AutonomousCodingAgentReadiness = {
      runtimeKind: "codex-cli", executionBackendId: "acp-runtime", displayName: "Codex", state: "notInstalled", reason: "notInstalled",
    };
    const idle = { ...activity, status: "idle" as const };
    expect(teamAgentStatus(agent, idle, false, missing)).toEqual({ status: "runtimeNotInstalled", label: "Not installed" });
    expect(teamAgentStatus(agent, undefined, false, missing).status).toBe("runtimeNotInstalled");
    expect(teamAgentStatus(agent, { ...activity, status: "failed" }, false, missing).label).toBe("Not installed");
    expect(teamAgentStatus(agent, { ...activity, status: "working" }, false, missing).status).toBe("working");
    expect(teamAgentStatus(agent, idle, true, missing).status).toBe("paused");
    expect(teamAgentStatus(agent, idle, false, { ...missing, state: "loginRequired", reason: "loginRequired" }))
      .toEqual({ status: "runtimeSignIn", label: "Sign-in required" });
    expect(teamAgentStatus(agent, idle, false, { ...missing, startupPending: true })).toEqual({ status: "runtimeChecking", label: "Checking installation" });
    const deferred = { ...missing, state: "unavailable" as const, reason: "backendUnavailable" as const, discoveryState: "notChecked" as const };
    expect(teamAgentStatus(agent, idle, false, deferred)).toEqual({ status: "runtimeNotChecked", label: "Not checked yet" });
    expect(teamAgentStatus(agent, undefined, false, deferred).status).toBe("runtimeNotChecked");
    expect(runtimeReadinessReason(deferred)).toMatch(/when this provider is used/);
    const checking = { ...deferred, discoveryState: "checking" as const };
    expect(teamAgentStatus(agent, idle, false, checking)).toEqual({ status: "runtimeChecking", label: "Checking installation" });
    expect(runtimeReadinessReason({ ...checking, statusDetail: "Waiting for Ollama" })).toBe("Waiting for Ollama");
    for (const data of [deferred, checking]) {
      for (const state of ["failed", "working", "assigned", "recovering", "ready"] as const) {
        expect(teamAgentStatus(agent, { ...activity, status: state }, false, data).status).toBe(state);
      }
      expect(teamAgentStatus(agent, idle, true, data).status).toBe("paused");
    }
    expect(teamAgentStatus(agent, idle, false, { ...deferred, discoveryState: "checked" })).toEqual({ status: "runtimeUnavailable", label: "Status unavailable" });
    // Another runtime's observation, or an available one, never changes the card (STAFF-120: availability promotes nothing).
    expect(teamAgentStatus(agent, idle, false, { ...missing, runtimeKind: "claude-code-cli" }).status).toBe("idle");
    expect(teamAgentStatus(agent, idle, false, { ...missing, executionBackendId: "another-backend" }).status).toBe("idle");
    expect(teamAgentStatus(agent, idle, false, { ...missing, state: "available", reason: "authenticated" }).status).toBe("idle");
  }, { before: [], after: [] });

  await assertUICase("UI-162: manager readiness and exact local-model startup retain their shared labels", () => {
    expect(activityStatusLabel({ ...activity, responsibility: "manager" })).toBe("Ready");
    const local = { ...agent, runtimeKind: "ollama-local" as const };
    expect(teamAgentStatus(local, { ...activity, agent: local, status: "starting", control: { agentAttemptId: "attempt-1", version: 1 } }, false).label).toBe("Starting local model");
  }, { before: [], after: [] });
}, 120_000);
