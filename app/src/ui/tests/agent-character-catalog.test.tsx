/** Checks supplied character identities, deterministic selection, and the accessible searchable character picker. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import {
  AGENT_CHARACTERS,
  agentCharacterFor,
  suggestedCharacter,
} from "../agent-character-catalog.js";
import { FactoryWorkspaceDialogs } from "../FactoryWorkspaceDialogs.js";
import { FactoryTeamSetup } from "../FactoryTeamSetup.js";
import { selectManager, simpleTeam } from "../../core/project-team.js";
import { parseWorkspaceTeam } from "@orchestra/schemas/wire/records";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Creates an isolated React root for the character-picker case. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
};

/** Unmounts the picker and removes the DOM fixture. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Uses the native value setter and a bubbling input event so React observes the simulated edit. */
function setInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("UI-157/NFR-MNT-001: agent-character-catalog scenario", async () => {
  {
    await assertUICase("provides all 42 unique supplied characters with exact sheet names", () => {
        const expectedNames = [
          "NoodleNinja", "PuddingPop", "BleepBop", "PickleScientist", "ShadowToast",
          "BeepBoopster", "GigglePixels", "HmmmGuy", "CocoaNomNom", "BoostedBanana",
          "SassySocks", "WobblyWizard", "LazyLizard", "ChillPill", "SirBorkington",
          "WaddleWink", "DealWithItTech", "DramaLlama", "MeowMix", "NapChamp",
          "Ctrl+Alt+Yolo", "Sir Barksalot", "Boba Bandit", "Tiny Arms Club", "Sleepy Pixel",
          "Ice King", "Plot Twist", "Floaty Potato", "Bubble Intelligence",
          "Pizza Astronaut", "Box Inspector", "Juice Hacker", "Cookie Analyst", "Almost Genius",
          "Whisker CEO", "Mischief Manager", "Good Boy Inc.", "404 Motivation", "Noodle Ninja",
          "Overcaffeinated", "Quack Professor", "Snack Thief",
        ];

        expect(new Set(AGENT_CHARACTERS.map(({ id }) => id)).size).toBe(42);
        expect(new Set(AGENT_CHARACTERS.map(({ name }) => name)).size).toBe(42);
        expect(new Set(AGENT_CHARACTERS.map(({ color }) => color)).size).toBe(42);
        expect(new Set(AGENT_CHARACTERS.map(({ imageUrl }) => imageUrl)).size).toBe(42);
        expect(AGENT_CHARACTERS.map(({ name }) => name)).toEqual(
          expect.arrayContaining(expectedNames),
        );
        expect(AGENT_CHARACTERS.every(({ imageUrl }) =>
          imageUrl.includes(".png") || imageUrl.startsWith("data:image/png"),
        )).toBe(true);
        expect(suggestedCharacter("manager", 7).name).toBe("Mischief Manager");
        expect(suggestedCharacter("consultant", 0).name).toBe("Noodle Ninja");
        expect(agentCharacterFor({ id: "agent-any", color: "#62CAD4" }).name).toBe("Box Inspector");
        expect(agentCharacterFor({ id: "stable-agent", color: "#123456" })).toEqual(
          agentCharacterFor({ id: "stable-agent", color: "#abcdef" }),
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders a keyboard-button character picker with names and playful traits", () => {
        const onEditorChange = vi.fn();

        act(() => {
          root.render(
            <FactoryWorkspaceDialogs
              editor={{
                mode: "addConsultant",
                name: "Mischief Manager",
                role: "Software Engineer",
                color: "#f49a91",
              }}
              projectEditor={undefined}
              connectingAgent={undefined}
              autonomousObservations={[]}
              connectionStatus=""
              onEditorChange={onEditorChange}
              onProjectEditorChange={() => undefined}
              onSaveEditor={() => undefined}
              onSaveProject={() => undefined}
              onCloseEditor={() => undefined}
              onCloseProject={() => undefined}
              onCloseConnection={() => undefined}
              onConnectManaged={() => undefined}
            />,
          );
        });

        const choices = container.querySelectorAll<HTMLButtonElement>(
          ".factory-character-picker > button",
        );
        expect(choices).toHaveLength(42);
        expect(container.textContent).toContain("Checks every corner");
        expect(container.textContent).toContain("Motivation not found");
        expect(container.querySelectorAll(".factory-agent-face img")).toHaveLength(42);
        const noodleNinja = [...choices].find((button) =>
          button.getAttribute("aria-label")?.startsWith("Choose Noodle Ninja,"),
        );
        expect(noodleNinja).toBeDefined();

        act(() => noodleNinja!.click());
        expect(onEditorChange).toHaveBeenCalledWith({
          mode: "addConsultant",
          name: "Noodle Ninja",
          role: "Software Engineer",
          color: "#f1b45f",
        });
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("filters the full library by supplied name, role, or personality", () => {

        act(() => {
          root.render(
            <FactoryWorkspaceDialogs
              editor={{
                mode: "addConsultant",
                name: "Mischief Manager",
                role: "Software Engineer",
                color: "#f49a91",
              }}
              projectEditor={undefined}
              connectingAgent={undefined}
              autonomousObservations={[]}
              connectionStatus=""
              onEditorChange={() => undefined}
              onProjectEditorChange={() => undefined}
              onSaveEditor={() => undefined}
              onSaveProject={() => undefined}
              onCloseEditor={() => undefined}
              onCloseProject={() => undefined}
              onCloseConnection={() => undefined}
              onConnectManaged={() => undefined}
            />,
          );
        });

        const search = container.querySelector<HTMLInputElement>(
          'input[aria-label="Search characters"]',
        )!;

        act(() => setInput(search, "llama"));
        const matches = container.querySelectorAll<HTMLButtonElement>(
          ".factory-character-picker > button",
        );
        expect(matches).toHaveLength(1);
        expect(matches[0]!.getAttribute("aria-label")).toContain("DramaLlama");
        expect(container.textContent).toContain("1 of 42");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-290: a profile offers instructions but no Explorer/Worker role", () => {
        const onEditorChange = vi.fn();
        const editor = { mode: "editConsultant" as const, agentId: "dev", name: "Dev", role: "Consultant", color: "#f49a91" };
        act(() => {
          root.render(
            <FactoryWorkspaceDialogs
              editor={{ ...editor, roleInstructions: "Cite paths." }}
              projectEditor={undefined}
              connectingAgent={undefined}
              autonomousObservations={[]}
              connectionStatus=""
              onEditorChange={onEditorChange}
              onProjectEditorChange={() => undefined}
              onSaveEditor={() => undefined}
              onSaveProject={() => undefined}
              onCloseEditor={() => undefined}
              onCloseProject={() => undefined}
              onCloseConnection={() => undefined}
              onConnectManaged={() => undefined}
            />,
          );
        });
        expect(container.querySelector("select[aria-label='Subagent role']")).toBeNull();
        expect(container.textContent).not.toContain("Delegate only");
        expect(container.textContent).not.toContain("Agent merges");
        expect(container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Profile instructions']")!.value).toBe("Cite paths.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-499: a subagent profile's Role is Any work, Designer or Code reviewer; the Agent's profile has none", () => {
        const onEditorChange = vi.fn();
        const editor = { mode: "editConsultant" as const, agentId: "dev", name: "Dev", role: "Consultant", color: "#f49a91" };
        const render = (shown: typeof editor & { readonly teamRole?: "designer" | "reviewer" }) => act(() => {
          root.render(
            <FactoryWorkspaceDialogs editor={shown} projectEditor={undefined} connectingAgent={undefined} autonomousObservations={[]}
              connectionStatus="" onEditorChange={onEditorChange} onProjectEditorChange={() => undefined} onSaveEditor={() => undefined}
              onSaveProject={() => undefined} onCloseEditor={() => undefined} onCloseProject={() => undefined}
              onCloseConnection={() => undefined} onConnectManaged={() => undefined} />,
          );
        });
        render({ ...editor, teamRole: "designer" });
        const select = container.querySelector<HTMLSelectElement>("select[aria-label='Role']")!;
        expect([...select.options].map(({ value, textContent }) => [value, textContent])).toEqual([["", "Any work"], ["designer", "Designer"],
          ["reviewer", "Code reviewer"]]);
        expect(select.value).toBe("designer");
        act(() => {
          select.value = "reviewer";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(onEditorChange).toHaveBeenLastCalledWith({ ...editor, teamRole: "reviewer" });
        act(() => {
          select.value = "";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(onEditorChange.mock.calls.at(-1)![0].teamRole).toBeUndefined();
        render({ ...editor, mode: "editManager" as never, role: "Manager" });
        expect(container.querySelector("select[aria-label='Role']")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-499: Team setup shows each profile's role beside its name, and a profile made the Agent leaves its role", () => {
        const lead = { id: "lead", name: "Lead", role: "Manager", color: "#f49a91" };
        const dev = { id: "dev", name: "Dev", role: "Consultant", color: "#7ea8ee", teamRole: "designer" as const };
        const qa = { id: "qa", name: "Quinn", role: "Consultant", color: "#7ea8ee", teamRole: "reviewer" as const };
        act(() => {
          root.render(
            <FactoryTeamSetup manager={lead} consultants={[dev, qa]} workspaceLaunched={false} teamStatus=""
              onAddManager={() => undefined} onAddConsultant={() => undefined} onConnect={() => undefined}
              onEditManager={() => undefined} onEditConsultant={() => undefined} onRemove={() => undefined}
              onMakeManager={() => undefined} onLaunch={() => undefined} />,
          );
        });
        expect([...container.querySelectorAll(".team-profile-row__team-role")].map(({ textContent }) => textContent)).toEqual(["Designer", "Code reviewer"]);
        expect(container.querySelector("article[aria-label='Subagent profile, Designer, Dev']")).not.toBeNull();
        const promoted = selectManager({ manager: lead, consultants: [dev, qa] }, "dev");
        expect(promoted.manager).toEqual({ id: "dev", name: "Dev", role: "Manager", color: "#7ea8ee" });
        expect(promoted.consultants.map(({ id, teamRole }) => [id, teamRole])).toEqual([["lead", undefined], ["qa", "reviewer"]]);
        expect(parseWorkspaceTeam({ manager: lead, consultants: [dev] }).consultants[0]?.teamRole).toBe("designer");
        expect(() => parseWorkspaceTeam({ manager: lead, consultants: [{ ...dev, teamRole: "manager" }] })).toThrow("PROJECT_REGISTRY_RESPONSE_INVALID");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-356: one way of working, so the Agents screen has no Conserve tokens setting and a save drops the retired settings", () => {
        const lead = { id: "lead", name: "Lead", role: "Manager", color: "#f49a91" };
        const dev = { id: "dev", name: "Dev", role: "Consultant", color: "#7ea8ee" };
        act(() => {
          root.render(
            <FactoryTeamSetup manager={lead} consultants={[dev]} workspaceLaunched={false} teamStatus=""
              onAddManager={() => undefined} onAddConsultant={() => undefined} onConnect={() => undefined}
              onEditManager={() => undefined} onEditConsultant={() => undefined} onRemove={() => undefined}
              onMakeManager={() => undefined} onLaunch={() => undefined} />,
          );
        });
        expect(container.querySelector(".factory-setup__mode")).toBeNull();
        expect(container.textContent).not.toContain("Conserve tokens");
        // Saved Conserve tokens, delegate-only, Agent-merge and profile-role settings are dropped on the next save.
        const saved = simpleTeam({ manager: { ...lead, conserveTokens: true, delegateOnly: true, agentMerges: true },
          consultants: [{ ...dev, subagentRole: "explorer" }] });
        expect(saved.manager).toEqual(lead);
        expect(saved.consultants).toEqual([dev]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
