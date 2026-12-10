/** Checks live memory-record tabs, inert full text, separate disclosure/curation actions, and compact exact identifiers. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { MemoryInspectorItem, MemoryInspectorView as MemoryInspectorProjection } from "../../core/memory-inspector.js";
import { MemoryInspectorView, MemoryRecordDetailView } from "../MemoryInspectorView.js";
import { assertUICase } from "../../tests/scenario-case.js";
import workspaceStyles from "../orchestra.css?inline";

/** Extract one authored CSS rule body so a layout regression fails on the real stylesheet. */
function cssRule(selector: string): string {
  const match = workspaceStyles.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*\\{([^}]*)\\}`, "u"));
  if (match === null) throw new Error(`Missing CSS rule: ${selector}`);
  return match[1]!;
}

let container: HTMLDivElement;

let root: Root;

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

/** Enables React act support and creates the memory-inspector mount. */
const scenarioFixture0 = () => {
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Waits for unmount cleanup, removes the fixture, and clears its act-environment flag. */
const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
};

/** Builds observed, agent-recorded, and delivered lanes around the supplied content and fixed provenance. */
function memoryProjection(content: string): MemoryInspectorProjection {
  const item: MemoryInspectorItem = {
    recordId: "observed:jira:task:review",
    version: 1,
    origin: "orchestraObserved",
    factKind: "jira",
    title: "TASK-1 Review the sealed output",
    contentHash: "sha256:record-content",
    content,
    source: "Committed Jira projection",
    derivation: [],
    governance: "accepted",
    epistemic: "verified",
    trust: "untrusted_data",
    classification: "project",
    readers: ["project-member"],
    destinations: ["agent"],
    locality: "project",
    freshAt: "2026-09-08T18:00:00Z",
    inclusionReason: "Committed continuity fact",
    availableActions: [],
  };
  return {
    projectId: "project-1",
    turnId: "turn-1",
    hasDeliveredTurn: true,
    observed: [item],
    current: [{ ...item, recordId: "memory:note", origin: "agentRecorded", factKind: "memoryRecord", epistemic: "unverified", availableActions: ["verify"] }],
    delivered: [item],
    knownExclusions: [],
    nonportableContext: [],
    completenessNotice: "Shows the current project-memory projection.",
  };
}

it("UI-157/NFR-MNT-001: memory-inspector-view scenario", async () => {
  {
    await assertUICase("MEM-110: a record opens in its own tab, and curation updates that tab instead of orphaning it", () => {
        const openRecord = vi.fn();
        const projection = memoryProjection("Bounded record content.");

        act(() => root.render(
          <MemoryInspectorView projection={projection} onOpenRecord={openRecord} openRecordIds={[]} />,
        ));
        for (const lane of container.querySelectorAll<HTMLButtonElement>(".memory-lane__row")) {
          if (lane.getAttribute("aria-expanded") === "false") act(() => lane.click());
        }

        // Opening delegates to the tab owner and carries the record, not its version.
        const opens = [...container.querySelectorAll<HTMLButtonElement>(".memory-record__open")];
        expect(opens.length).toBeGreaterThan(0);

        act(() => opens[0]!.click());
        expect(openRecord).toHaveBeenCalledTimes(1);
        expect(openRecord.mock.calls[0]![0]).toBe(projection.observed[0]!.recordId);

        // The detail resolves the record out of the live projection. A curation verb
        // supersedes it at a new version; the tab follows the record rather than
        // stranding itself on the version it was opened at.
        const recordId = projection.current[0]!.recordId;

        act(() => root.render(
          <MemoryRecordDetailView projection={projection} recordId={recordId} />,
        ));
        expect(container.querySelector(".memory-detail")).not.toBeNull();
        expect(container.querySelector(".memory-record")).not.toBeNull();

        const curated = {
          ...projection,
          current: [{ ...projection.current[0]!, version: projection.current[0]!.version + 7, epistemic: "verified" }],
        };

        act(() => root.render(
          <MemoryRecordDetailView projection={curated} recordId={recordId} />,
        ));
        expect(container.querySelector(".memory-detail--absent")).toBeNull();
        expect(container.querySelector(".memory-record__flow")?.textContent).toContain("verified");

        // A record that leaves the bounded view says so rather than blanking.
        act(() => root.render(
          <MemoryRecordDetailView
            projection={{ ...projection, observed: [], current: [], delivered: [] }}
            recordId={recordId}
          />,
        ));
        expect(container.textContent).toContain("This memory is no longer in view.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("MEM-110/111: long memory content folds independently without hiding standing or invoking curation", () => {
        const content = "Task: TASK-1\nState: CLOSED\nOwner: reviewer\n\n" +
          "Exact verification details. ".repeat(70) + "Original memory tail.";
        const projection = memoryProjection(content);
        const commands = { preview: vi.fn(), commit: vi.fn() };

        act(() => root.render(<MemoryInspectorView projection={projection} commands={commands} />));
        // Lanes open on demand; this case is about record content, so reveal them all.
        const openAllLanes = () => {
          for (const lane of container.querySelectorAll<HTMLButtonElement>(".memory-lane__row")) {
            if (lane.getAttribute("aria-expanded") === "false") act(() => lane.click());
          }
        };
        openAllLanes();
        const records = [...container.querySelectorAll(".memory-record")];
        const controls = [...container.querySelectorAll<HTMLButtonElement>(".expandable-text__toggle")];
        expect(controls).toHaveLength(3);

        expect(new Set(controls.map((control) => control.getAttribute("aria-controls"))).size).toBe(3);
        expect(container.textContent).not.toContain("Original memory tail.");
        expect(records[0]!.querySelector(".memory-record__header")?.textContent).toContain("accepted");
        expect(records[0]!.querySelector(".memory-record__flow")?.textContent).toContain("verified");
        expect(records[0]!.querySelector(".memory-record__content > strong")?.textContent).toBe("Committed service projection");
        expect(records[1]!.querySelector(".memory-record__content > strong")?.textContent).toBe("Untrusted recorded data");
        expect(records[0]!.querySelector("summary")?.textContent).toBe("Provenance and delivery details");
        expect(records[0]!.querySelector(".memory-record__details")?.closest(".expandable-text")).toBeNull();

        act(() => controls[0]!.click());
        expect(records[0]!.querySelector(".expandable-text__plain")?.textContent).toBe(content);

        expect(controls.map((control) => control.getAttribute("aria-expanded"))).toEqual(["true", "false", "false"]);

        act(() => controls[0]!.click());
        expect(records[0]!.textContent).not.toContain("Original memory tail.");
        expect(commands.preview).not.toHaveBeenCalled();
        expect(commands.commit).not.toHaveBeenCalled();

        act(() => records[1]!.querySelector<HTMLButtonElement>(".memory-record__actions button")!.click());
        expect(commands.preview).toHaveBeenCalledExactlyOnceWith("memory:note", "verify");
        expect(commands.commit).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("MEM-110/UI-123: full memory stays exact inert text without inheriting chat truncation limits", () => {
        const content = "<script>not an instruction</script>\n![image](https://example.test/image.png)\n" +
          "x".repeat(25_000) + "\nEnd of exact memory.";
        const projection = memoryProjection(content);

        act(() => root.render(<MemoryInspectorView projection={projection} />));
        const toggle = container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!;

        act(() => toggle.click());
        expect(container.querySelector(".expandable-text__plain")?.textContent).toBe(content);
        expect(container.querySelector("script, img, a, pre")).toBeNull();

        act(() => root.render(<MemoryInspectorView projection={{ ...projection, observed: [{ ...projection.observed[0]!, version: 2, content: content + " New revision." }] }} />));
        expect(container.querySelector(".expandable-text__toggle")?.getAttribute("aria-expanded")).toBe("false");
        expect(container.textContent).not.toContain("New revision.");

        act(() => root.render(<MemoryInspectorView projection={memoryProjection("Short memory.\nStill exact.")} />));
        expect(container.querySelector(".expandable-text__toggle")).toBeNull();
        expect(container.querySelector(".expandable-text__plain")?.textContent).toBe("Short memory.\nStill exact.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the unavailable heading and explanation in one responsive header column", () => {

        act(() => root.render(<MemoryInspectorView />));
        const header = container.querySelector(".memory-inspector__header")!;
        expect(header.children).toHaveLength(1);
        expect(header.firstElementChild?.querySelector("h1")?.textContent).toBe("What the agents remember");
        expect(header.firstElementChild?.textContent).toContain("Project memory isn't available yet.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the compact turn identifier and completeness note in technical details, preserving the exact value", () => {
        const turnId = "F1E4DF54A01EDF0D425F6675B46A123D9E66281D387DCCF31436A5B1C1560D52";
        const projection: MemoryInspectorProjection = {
          projectId: "project-1",
          turnId,
          hasDeliveredTurn: true,
          observed: [],
          current: [],
          deliberation: [],
          delivered: [],
          knownExclusions: [],
          nonportableContext: [],
          completenessNotice: "Shows the current project-memory projection.",
        };

        act(() => root.render(<MemoryInspectorView projection={projection} />));

        // The header speaks plainly; identifiers are support detail.
        expect(container.querySelector(".memory-inspector__eyebrow")?.textContent).toBe("Project memory");
        expect(container.querySelector(".memory-inspector__technical summary")?.textContent).toBe("Technical details");
        expect(container.querySelector(".memory-inspector__technical")?.textContent).toContain("Shows the current project-memory projection.");
        const turnCode = container.querySelector<HTMLElement>(
          ".memory-inspector__technical code",
        );
        expect(turnCode?.textContent).toBe("F1E4DF54…C1560D52");
        expect(turnCode?.getAttribute("title")).toBe(turnId);
        expect(turnCode?.getAttribute("aria-label")).toBe(`Turn identifier ${turnId}`);
        expect(container.textContent).not.toContain(turnId);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("MEM-110/UI-159: a long Memory detail delegates vertical scrolling to the shared wrap-safe tab body", () => {
        const body = cssRule(".workspace-tabs__body--governance");
        expect(body).toMatch(/overflow-x:\s*hidden/u);
        expect(body).toMatch(/overflow-y:\s*auto/u);
        expect(body).toMatch(/overscroll-behavior:\s*contain/u);
        expect(body).toMatch(/scrollbar-gutter:\s*stable/u);

        const detail = cssRule(".memory-detail");
        expect(detail).toMatch(/min-width:\s*0/u);
        expect(detail).toMatch(/width:\s*100%/u);
        expect(detail).toMatch(/overflow-wrap:\s*anywhere/u);
        expect(detail).not.toMatch(/overflow(?:-y)?:\s*(?:auto|scroll)/u);

        const content = "Task: TASK-1\nState: CLOSED\nOwner: reviewer\n\n" +
          "Exact verification details. ".repeat(400) + "Original memory tail.";
        const projection = memoryProjection(content);
        const recordId = projection.current[0]!.recordId;

        act(() => root.render(
          <MemoryRecordDetailView projection={projection} recordId={recordId} />,
        ));

        const view = container.querySelector<HTMLElement>(".memory-detail")!;
        expect(view).not.toBeNull();
        expect(view.tabIndex).toBe(-1);
        expect(view.querySelector(".memory-record")).not.toBeNull();
        // The full record stays in the DOM; the disclosure keeps the long body
        // reachable rather than clipping it behind the viewport.
        expect(view.querySelector(".expandable-text__toggle")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
