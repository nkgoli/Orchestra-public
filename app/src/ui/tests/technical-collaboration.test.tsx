/** Checks passive peer-exchange presentation keeps markup inert and provides no agent-control buttons. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { TechnicalCollaborationView } from "../TechnicalCollaborationView.js";
import type { TechnicalCollaborationView as Projection } from "../../core/technical-collaboration.js";
import { assertUICase } from "../../tests/scenario-case.js";

it("UI-157/NFR-MNT-001: technical-collaboration scenario", async () => {
  await assertUICase("PM-131: renders empty, waiting, answered and escalated states without executing peer markup", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {

      act(() => root.render(<TechnicalCollaborationView />));
      expect(host.textContent).toContain("No questions between subagents yet");
      expect(host.querySelector("#technical-collaboration-title")?.textContent).toBe("Questions about shared details");
      const projection: Projection = { total: 4, pending: 1, answered: 2, acknowledged: 1, escalated: 1,
        medianReplyMs: 125, medianReplyLabel: "125 ms", exchangeCountLabel: "4 exchanges", windowNotice: "All exchanges shown.", measurementNotice: "Delivery is not answer quality.",
        items: ["pending", "answered", "acknowledged", "escalated"].map((status) => ({
          id: status, sessionId: "contract", status: status as Projection["items"][number]["status"], statusLabel: status,
          fromLabel: "Frontend Engineer", toLabel: "API Engineer", taskPairLabel: "TASK-1 → TASK-2",
          from: { agentId: "Frontend", workItemId: "task:1" }, to: { agentId: "API", workItemId: "task:2" },
          question: "<script>throw Error('injection')</script> What is the cursor?", answer: "nextCursor",
        })),
      };

      act(() => root.render(<TechnicalCollaborationView projection={projection} />));
      expect(host.querySelectorAll("details")).toHaveLength(4);
      expect(host.querySelectorAll("summary")).toHaveLength(4);
      expect(host.querySelector("script")).toBeNull();
      expect(host.textContent).toContain("Delivery is not answer quality");
      expect(host.textContent).toContain("125");
      expect(host.textContent).toContain("Frontend Engineer");
      expect(host.textContent).toContain("TASK-1 → TASK-2");
      expect(host.querySelectorAll("button")).toHaveLength(0); // Observer, not an agent-control surface.
    } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  }, { before: [], after: [] });
}, 120_000);
