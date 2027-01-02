/** Checks live-agent status presentation and output-file access retain the exact owner and Attempt while a project is running or paused. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { AgentActivityEntry } from "../../core/agent-activity.js";
import FactoryLiveAgents from "../FactoryLiveAgents.js";
import workspaceStyles from "../orchestra.css?inline";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Creates the live-agent sidebar mount. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the sidebar and removes the container. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Finds an exact accessible button label and reports a missing control immediately. */
function button(label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.getAttribute("aria-label") === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

/** Builds an idle consultant projection with case-specific status, control, or output overrides. */
function agent(overrides: Partial<AgentActivityEntry>): AgentActivityEntry {
  return {
    agent: {
      id: "agent-gemma",
      name: "Gemma",
      role: "Software Engineer",
      color: "#f1b45f",
      runtimeKind: "ollama-local",
    },
    responsibility: "consultant",
    status: "idle",
    activeTaskCount: 0,
    tasks: [],
    narrative: [],
    narrativeTruncated: false,
    ...overrides,
  };
}

it("UI-157/NFR-MNT-001: factory-live-agents scenario", async () => {
  await assertUICase("UI-157: streaming agent replies use the chat type scale", () => {
    expect(workspaceStyles).toMatch(
      /\.agent-activity-rail--primary \.agent-work-narrative__visible-output pre \{[^}]*font-family: var\(--o-font-text\);[^}]*font-size: var\(--o-type-chat\);[^}]*line-height: var\(--o-leading-chat\);/u,
    );
  }, { before: [], after: [] });
  {
    await assertUICase("UI-105/UI-151/UI-152: presents every agent as paused while retaining recorded output", () => {
        const manager = agent({
          agent: {
            id: "agent-maya",
            name: "Maya",
            role: "Project Manager",
            color: "#f49a91",
            runtimeKind: "codex-cli",
          },
          responsibility: "manager",
          status: "responding",
        });
        const consultant = agent({ status: "working", control: { agentAttemptId: "attempt-gemma", version: 1 },
          workingOutput: { agentAttemptId: "attempt-gemma", files: ["index.html"], fileCount: 1 } });
        const onSelectAgent = vi.fn();
        const onOpenFile = vi.fn();

        act(() => root.render(
          <FactoryLiveAgents
            agents={[manager, consultant]}
            projectSuspended
            onSelectAgent={onSelectAgent}
            onOpenFile={onOpenFile}
          />,
        ));

        expect(button("Maya, Paused")).not.toBeNull();
        expect(button("Gemma, Paused")).not.toBeNull();
        for (const name of ["Maya", "Gemma"]) {
          const select = button(`${name}, Paused`);
          expect(select.title).toBe("Paused");
          expect(select.querySelector(".factory-rail__agent-copy small")?.textContent).toBe("Paused");
          expect(select.querySelector("strong")?.textContent).toBe(name);
          expect(select.disabled).toBe(false);
          expect(select.tabIndex).toBe(0);

          act(() => {
            select.focus();
            select.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          });
          expect(document.activeElement).toBe(select);
          expect(select.getAttribute("aria-label")).toBe(`${name}, Paused`);
        }
        expect(onSelectAgent).not.toHaveBeenCalled();
        expect(
          container.querySelectorAll('[data-agent-status="unavailable"]'),
        ).toHaveLength(2);
        expect(container.querySelector(".agent-status-avatar--working")).toBeNull();
        expect(container.textContent).not.toContain("Runtime available");
        expect(container.textContent).not.toContain("Ready");

        act(() => button("Maya, Paused").click());
        expect(onSelectAgent).toHaveBeenCalledExactlyOnceWith("agent-maya");

        act(() => button("Show output files for Gemma").click());
        expect(container.textContent).toContain("index.html");
        expect(container.textContent).not.toContain("In development");
        expect(container.textContent).not.toContain("Submitted output");
        expect(container.querySelector(".factory-rail__agent-files-spinner")).toBeNull();

        act(() => button("Open index.html").click());
        expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("index.html", "attempt-gemma");
        expect(consultant.status).toBe("working");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UITOOLTIP-01/UI-105/157: working and attention labels stay visible, with the full status available on focus and hover", () => {
        for (const [status, label] of [
          ["idle", "Idle"], ["starting", "Starting"], ["ready", "Runtime available"],
          ["responding", "Responding"], ["assigned", "Assigned"], ["working", "Working"],
          ["checking", "Checking"], ["awaitingReview", "Awaiting review"],
          ["attention", "Needs attention"], ["failed", "Unavailable"],
        ] as const) {
          const entry = agent({ status });
          const onSelectAgent = vi.fn();

          act(() => root.render(<FactoryLiveAgents agents={[entry]} activeAgentId={entry.agent.id}
            onSelectAgent={onSelectAgent} />));
          const select = button(`Gemma, ${label}`);
          const visibleStatus = select.querySelector(".factory-rail__agent-copy small");
          if (status === "ready" || status === "idle") expect(visibleStatus).toBeNull();
          else {
            expect(visibleStatus?.textContent).toBe(label);
            expect(visibleStatus?.getAttribute("data-state")).toBe(status);
          }
          expect(select.querySelector(".factory-rail__agent-copy strong")?.textContent).toBe("Gemma");
          expect(select.title).toBe(label);
          expect(select.getAttribute("aria-label")).toBe(`Gemma, ${label}`);
          expect(select.getAttribute("aria-current")).toBe("page");
          expect(select.querySelector("[data-agent-status]")?.getAttribute("data-agent-status")).toBe(status);
          expect(select.disabled).toBe(false);

          act(() => {
            select.focus();
            select.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          });
          expect(document.activeElement).toBe(select);
          expect(onSelectAgent).not.toHaveBeenCalled();

          act(() => select.click());
          expect(onSelectAgent).toHaveBeenCalledExactlyOnceWith("agent-gemma");
          expect(entry.status).toBe(status);
        }
        expect(container.querySelector(".agent-status-avatar--failed")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows active attempt files with development state and opens the exact attempt", () => {
        const onOpenFile = vi.fn();
        const entry = agent({
          status: "working",
          control: { agentAttemptId: "attempt-gemma", version: 1 },
          workingOutput: {
            agentAttemptId: "attempt-gemma",
            files: ["index.html", "assets/app.js"],
            fileCount: 2,
          },
        });

        act(() => root.render(
          <FactoryLiveAgents
            agents={[entry]}
            onSelectAgent={vi.fn()}
            onOpenFile={onOpenFile}
          />,
        ));

        const toggle = button("Show output files for Gemma");
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(container.querySelector(".agent-status-avatar--working img")).not.toBeNull();

        act(() => toggle.click());
        expect(container.textContent).toContain("In development");
        expect(container.querySelector(".factory-rail__agent-files-spinner")).not.toBeNull();
        expect(container.textContent).toContain("assets/app.js");

        act(() => button("Open assets/app.js").click());
        expect(onOpenFile).toHaveBeenCalledWith("assets/app.js", "attempt-gemma");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps submitted output beneath its exact owner after development finishes", () => {
        const onOpenFile = vi.fn();

        act(() => root.render(
          <FactoryLiveAgents
            agents={[agent({ status: "idle" })]}
            deliverySummary={{
              agentId: "agent-gemma",
              title: "Build the app",
              summary: "Delivered.",
              files: ["C:\\managed\\output\\index.html"],
              fileCount: 1,
            }}
            onSelectAgent={vi.fn()}
            onOpenFile={onOpenFile}
          />,
        ));

        act(() => button("Show output files for Gemma").click());
        expect(container.querySelector(".agent-status-avatar--ready img")).not.toBeNull();
        expect(container.textContent).toContain("Submitted output");
        expect(container.textContent).not.toContain("In development");

        act(() => button("Open index.html").click());
        expect(onOpenFile).toHaveBeenCalledWith(
          "C:\\managed\\output\\index.html",
          undefined,
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows the development spinner before the active attempt creates its first file", () => {

        act(() => root.render(
          <FactoryLiveAgents
            agents={[agent({
              status: "working",
              control: { agentAttemptId: "attempt-starting", version: 1 },
            })]}
            onSelectAgent={vi.fn()}
          />,
        ));

        act(() => button("Show output files for Gemma").click());
        expect(container.textContent).toContain("In development");
        expect(container.textContent).toContain(
          "Watching the managed output folder for the first file.",
        );
        expect(container.querySelector(".factory-rail__agent-files-spinner")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
