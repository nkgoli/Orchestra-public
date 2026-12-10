/** Checks avatar tone and motion follow observed agent lifecycle state and stop when the agent becomes unavailable. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect } from "vitest";
import type { AgentActivityStatus } from "../../core/agent-activity.js";
import {
  AgentStatusAvatar,
  agentStatusTone,
} from "../AgentStatusAvatar.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Creates a mounted React root for one avatar case. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the avatar and removes its container before the next case. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Rerenders the same agent with a chosen projected status and availability flag. */
function renderStatus(status: AgentActivityStatus, unavailable = false) {

  act(() => root.render(
    <AgentStatusAvatar
      agent={{ id: "builder-1", name: "Builder 1", role: "Software Engineer", color: "#7ea8ee" }}
      status={status}
      unavailable={unavailable}
    />,
  ));
}

it("UI-157/NFR-MNT-001: agent-status-avatar scenario", async () => {
  {
    await assertUICases<[AgentActivityStatus, string]>([
        ["idle", "ready"],
        ["ready", "ready"],
        ["starting", "ready"],
        ["recovering", "ready"],
        ["assigned", "ready"],
        ["awaitingReview", "ready"],
        ["attention", "warning"],
        ["failed", "failed"],
        ["responding", "working"],
        ["working", "working"],
        ["checking", "working"],
      ], "maps %s to the %s lifecycle tone", (status, tone) => {
        expect(agentStatusTone(status)).toBe(tone);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the full character image inside the status halo", () => {

        act(() => root.render(
          <AgentStatusAvatar
            status="working"
            agent={{
              id: "agent-pudding-pop",
              name: "PuddingPop",
              role: "Software Engineer",
              color: "#eaa85d",
              runtimeKind: "ollama-local",
            }}
          />,
        ));

        const avatar = container.querySelector<HTMLElement>(
          ".agent-status-avatar--working",
        );
        expect(avatar?.dataset.agentStatus).toBe("working");
        expect(avatar?.querySelector("img")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases<AgentActivityStatus>(["responding", "working", "checking"], "P10UX-29/UI-152: enables the working-motion style for observed %s only", (status) => {
          renderStatus(status);
          expect(container.querySelectorAll(".agent-status-avatar--working")).toHaveLength(1);
        }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases<AgentActivityStatus>([
        "idle", "ready", "starting", "assigned", "awaitingReview", "attention", "failed",
      ], "P10UX-29/UI-152: %s does not imply the agent is working", (status) => {
        renderStatus(status);
        expect(container.querySelector(".agent-status-avatar--working")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-29/UI-152: removes motion as soon as work ends or becomes unavailable", () => {
        renderStatus("working");
        const avatar = container.querySelector(".agent-status-avatar");
        renderStatus("ready");
        expect(container.querySelector(".agent-status-avatar")).toBe(avatar);
        expect(avatar?.classList.contains("agent-status-avatar--working")).toBe(false);

        renderStatus("responding", true);
        expect(avatar?.classList.contains("agent-status-avatar--unavailable")).toBe(true);
        expect(avatar?.classList.contains("agent-status-avatar--working")).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
