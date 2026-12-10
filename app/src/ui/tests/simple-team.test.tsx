/** The setup screen exposes only Manager and Consultant membership actions. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FactoryTeamSetup } from "../FactoryTeamSetup.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { parseWorkspaceTeam } from "@orchestra/schemas/wire/records";
import { agentRoleLabel, copyTeam, createDefaultTeam, newProjectName, removeTeamMember, replaceTeamMember, selectManager, simpleTeam } from "../../core/project-team.js";
import type { ProjectWorkspaceTeam } from "../../core/project-registry.js";
import type { AutonomousCodingAgentReadiness } from "../../core/coding-agent-readiness.js";

it("shows the default Agent and lets a subagent profile become the Agent", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const manager = { id: "lead", name: "Alex", role: "Manager", color: "#7ea8ee" };
  const consultant = { id: "peer", name: "Sam", role: "Consultant", color: "#7ea8ee" };
  const makeManager = vi.fn();
  const remove = vi.fn();
  const buttonNamed = (name: string, scope: ParentNode = container) =>
    [...scope.querySelectorAll("button")].find((button) => button.textContent === name || button.getAttribute("aria-label") === name)!;
  try {
    await act(async () => root.render(<FactoryTeamSetup manager={manager} consultants={[consultant]}
      workspaceLaunched={false} teamStatus="" onAddManager={vi.fn()} onAddConsultant={vi.fn()}
      onConnect={vi.fn()} onEditManager={vi.fn()} onEditConsultant={vi.fn()}
      onRemove={remove} onMakeManager={makeManager} onLaunch={vi.fn()} />));
    expect(container.textContent).toContain("Agent");
    expect(container.textContent).toContain("Subagent profiles");
    expect(container.textContent).not.toMatch(/Manager|Consultant|Team preset|Product Manager|Integrator/);
    expect(container.querySelector('[aria-label="Remove Alex"]')).toBeNull();
    // Only this profile can be promoted, and its secondary actions stay tucked away until requested.
    const openActions = () => act(() => buttonNamed("Actions for Sam").click());
    expect(buttonNamed("Make Agent")).toBeUndefined();
    openActions();
    const makeAgent = buttonNamed("Make Agent");
    expect(makeAgent.closest(".team-profile-row")?.querySelector("strong")?.textContent).toBe("Sam");
    await act(async () => makeAgent.click());
    expect(makeManager).toHaveBeenCalledExactlyOnceWith(consultant);
    // Removing a profile asks first; Cancel keeps it.
    openActions();
    act(() => buttonNamed("Remove Sam").click());
    expect(remove).not.toHaveBeenCalled();
    const confirm = () => container.querySelector<HTMLDialogElement>("dialog[open]");
    expect(confirm()?.querySelector("h2")?.textContent).toBe("Remove Sam?");
    expect(document.activeElement).toBe(buttonNamed("Cancel", confirm()!));
    expect(confirm()?.textContent).toContain("Its runtime, model and instructions are removed from this project.");
    act(() => buttonNamed("Cancel", confirm()!).click());
    expect(confirm()).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttonNamed("Actions for Sam"));
    openActions();
    act(() => buttonNamed("Remove Sam").click());
    act(() => buttonNamed("Remove", confirm()!).click());
    expect(remove).toHaveBeenCalledExactlyOnceWith(consultant);
    expect(confirm()).toBeNull();

    // P10UXFIX-01: a card names a runtime the service observes cannot run, in Settings → Agents' words, and the notice lists
    // each such runtime with the agents that use it; an available runtime leaves its card as the activity says.
    const openSettings = vi.fn();
    const claude = { ...manager, runtimeKind: "claude-code-cli" as const, executionBackendId: "acp-runtime" };
    const codex = { ...consultant, runtimeKind: "codex-cli" as const };
    const copilot = { id: "pilot", name: "Kim", role: "Consultant", color: "#7ea8ee", runtimeKind: "github-copilot-cli" as const };
    const readiness: readonly AutonomousCodingAgentReadiness[] = [
      { runtimeKind: "claude-code-cli", executionBackendId: "acp-runtime", displayName: "ACP · Claude Code", state: "notInstalled", reason: "notInstalled" },
      { runtimeKind: "codex-cli", executionBackendId: "acp-runtime", displayName: "Codex", state: "available", reason: "authenticated" },
      { runtimeKind: "github-copilot-cli", displayName: "GitHub Copilot", state: "loginRequired", reason: "loginRequired" },
    ];
    await act(async () => root.render(<FactoryTeamSetup manager={claude} consultants={[codex, copilot]} readiness={readiness}
      onOpenAgentSettings={openSettings} workspaceLaunched={false} teamStatus="" onAddManager={vi.fn()} onAddConsultant={vi.fn()}
      onConnect={vi.fn()} onEditManager={vi.fn()} onEditConsultant={vi.fn()}
      onRemove={remove} onMakeManager={makeManager} onLaunch={vi.fn()} />));
    const status = (name: string) => [...container.querySelectorAll(".team-profile-row")]
      .find((card) => card.querySelector("strong")?.textContent === name)!.querySelector(".team-profile-row__status")!;
    expect(status("Alex").textContent).toBe("Not installed");
    expect(status("Alex").getAttribute("data-status")).toBe("runtimeNotInstalled");
    expect(status("Alex").getAttribute("title")).toBe("The ACP agent is unavailable; install its provider, then restart Orchestra.");
    expect(status("Sam").textContent).toBe("Status unknown");
    expect(status("Sam").hasAttribute("title")).toBe(false);
    expect(status("Kim").textContent).toBe("Sign-in required");
    const notice = container.querySelector<HTMLDetailsElement>(".team-setup__notice")!;
    expect(notice.open).toBe(false);
    expect(notice.querySelector("summary")?.textContent).toContain("GitHub Copilot · Sign-in required");
    act(() => notice.querySelector("summary")!.click());
    expect(notice.open).toBe(true);
    const affected = [...notice.querySelectorAll("li")];
    expect(affected.map((entry) => entry.querySelector("strong")?.textContent)).toEqual(["Claude Code · Alex", "GitHub Copilot · Kim"]);
    expect(affected[1]?.textContent).toContain("Sign in to GitHub Copilot with copilot login");
    act(() => buttonNamed("Provider settings").click());
    expect(openSettings).toHaveBeenCalledOnce();
    const lazy = [{ ...readiness[0]!, state: "unavailable" as const, reason: "backendUnavailable" as const,
      discoveryState: "notChecked" as const }];
    await act(async () => root.render(<FactoryTeamSetup manager={claude} consultants={[]} readiness={lazy} workspaceLaunched teamStatus=""
      onOpenAgentSettings={openSettings} onAddManager={vi.fn()} onAddConsultant={vi.fn()} onConnect={vi.fn()}
      onEditManager={vi.fn()} onEditConsultant={vi.fn()} onRemove={remove} onMakeManager={makeManager} onLaunch={vi.fn()} />));
    expect(container.querySelector(".team-setup__notice")).toBeNull();
    expect(status("Alex").textContent).toBe("Not checked yet");
    expect(buttonNamed("Provider settings")).toBeDefined();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
  await verifyProjectTeamRoster();
});

/** Cases merged from project-team.test.ts to keep the scenario budget: A project starts with one Manager; consultant authority follows membership alone. */
async function verifyProjectTeamRoster() {
  const NO_FIXTURES = { before: [], after: [] };
  await assertUICase("creates one unconfigured Manager without a team preset or model", () => {
    const team = createDefaultTeam(() => "agent-1");
    expect(team).toEqual({ manager: { id: "agent-1", name: "Agent", role: "Manager", color: "#7ea8ee" }, consultants: [] });
    expect(parseWorkspaceTeam(team)).toEqual(team);
    expect(() => removeTeamMember(team, "agent-1")).toThrow("Choose another Agent");
  }, NO_FIXTURES);
  await assertUICase("promotes a consultant while retaining both agents and their runtime choices", () => {
    const team = {
      manager: { id: "lead", name: "Alex", role: "Manager", color: "#7ea8ee", runtimeKind: "codex-cli" as const },
      consultants: [{ id: "peer", name: "Sam", role: "Consultant", color: "#7ea8ee", runtimeKind: "ollama-local" as const }],
    };
    const promoted = selectManager(team, "peer");
    expect(promoted.manager).toEqual({ ...team.consultants[0], role: "Manager" });
    expect(promoted.consultants).toEqual([{ ...team.manager, role: "Consultant" }]);
    expect(removeTeamMember(promoted, "lead").consultants).toEqual([]);
    expect(() => selectManager(promoted, "missing")).toThrow("Choose an agent");
  }, NO_FIXTURES);
  await assertUICase("ADR-273: labels show the Agent and subagent profiles while stored roles stay unchanged", () => {
    expect(agentRoleLabel("Manager")).toBe("Agent");
    expect(agentRoleLabel("Consultant")).toBe("Subagent profile");
    expect(agentRoleLabel("Reviewer")).toBe("Reviewer");
  }, NO_FIXTURES);
  await assertUICase("keeps role labels fixed when an agent's editable fields change", () => {
    const team = createDefaultTeam(() => "lead");
    const edited = replaceTeamMember(team, { ...team.manager!, name: "Avery", role: "Integrator" });
    expect(edited.manager?.role).toBe("Manager");
    expect(simpleTeam({ ...edited, consultants: [{ id: "peer", name: "Pat", role: "Engineer", color: "#7ea8ee" }] }).consultants[0]?.role).toBe("Consultant");
  }, NO_FIXTURES);
  await assertUICase("ADR-356: one way of working, so saved Conserve tokens and delegate-only settings still read but are dropped on the next save", () => {
    const team = {
      manager: { id: "lead", name: "Alex", role: "Manager", color: "#7ea8ee", delegateOnly: true, conserveTokens: true },
      consultants: [{ id: "peer", name: "Sam", role: "Consultant", color: "#7ea8ee" }],
    };
    expect(simpleTeam(team).manager).toEqual({ id: "lead", name: "Alex", role: "Manager", color: "#7ea8ee" });
    expect(parseWorkspaceTeam(team).manager?.delegateOnly).toBe(true);
    expect(parseWorkspaceTeam(team).manager?.conserveTokens).toBe(true);
    expect(removeTeamMember(team, "peer").manager).not.toHaveProperty("conserveTokens");
    const promoted = selectManager(team, "peer");
    expect(promoted.manager).not.toHaveProperty("conserveTokens");
    expect(promoted.consultants[0]).not.toHaveProperty("conserveTokens");
    expect(promoted.consultants[0]).not.toHaveProperty("delegateOnly");
  }, NO_FIXTURES);
  await assertUICase("ADR-328: a new project copies the team with new identities and takes the first free New project name", () => {
    let next = 0;
    const team: ProjectWorkspaceTeam = {
      manager: { id: "lead", name: "Alex", role: "Manager", color: "#7ea8ee", runtimeKind: "codex-cli", configuredModel: "test-model", delegateOnly: true },
      consultants: [{ id: "peer", name: "Sam", role: "Engineer", color: "#f1b45f", roleInstructions: "Review every change." }],
    };
    expect(copyTeam(team, () => `copy-${++next}`)).toEqual({
      manager: { id: "copy-1", name: "Alex", role: "Manager", color: "#7ea8ee", runtimeKind: "codex-cli", configuredModel: "test-model" },
      consultants: [{ id: "copy-2", name: "Sam", role: "Consultant", color: "#f1b45f", roleInstructions: "Review every change." }],
    });
    expect(team.manager?.id).toBe("lead");
    expect(team.consultants[0]?.id).toBe("peer");
    // A team without an Agent gets the single unconnected Agent a first project starts with (STAFF-130).
    expect(copyTeam({ consultants: [] }, () => "fresh")).toEqual(createDefaultTeam(() => "fresh"));
    expect(newProjectName([])).toBe("New project");
    expect(newProjectName(["Project Alpha", "New project draft"])).toBe("New project");
    expect(newProjectName([" new PROJECT ", "New project 2", "New project 4"])).toBe("New project 3");
  }, NO_FIXTURES);
}
