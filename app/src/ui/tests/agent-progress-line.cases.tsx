// Verifies the Agent's one-line progress above the message box and its steps on request (ADR-348). Run by the
// factory-workspace-chat scenario, so the default suite stays within its scenario budget (P10TEST-01).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { AgentLiveStreamEntry } from "../../core/agent-activity.js";
import { AgentHoldLine, AgentProgressLine, agentProgressStep, plainStep } from "../AgentProgressLine.js";
import { assertUICase } from "../../tests/scenario-case.js";
import orchestraStyles from "../orchestra.css?inline";

let container: HTMLDivElement;
let root: Root;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
};

/** A public runtime entry of the current turn. */
function entry(streamId: string, kind: AgentLiveStreamEntry["kind"], body: string,
  extra: Partial<AgentLiveStreamEntry> = {}): AgentLiveStreamEntry {
  return { streamId, kind, body, source: "runtime", committedAt: `2026-10-04T09:00:${String(streamId.length).padStart(2, "0")}.000Z`, ...extra };
}

/** UI-120/121/162, NFR-UX-001: the agent progress line cases. */
export async function verifyAgentProgressLineContract(): Promise<void> {
  await assertUICase("ADR-348: the line names the running step, else the newest public step, in plain text", () => {
    const read = entry("read", "toolActivity", "Read theme.ts", { status: "succeeded" });
    const test = entry("test", "toolActivity", "Running npm test", { status: "working" });
    const note = entry("note", "publicCommentary", "While the tests run, I'll **check** the `theme` store.");
    expect(agentProgressStep([read, test, note], "Working on your request")).toBe("Running npm test");
    expect(agentProgressStep([read, note], "Working on your request"))
      .toBe("While the tests run, I'll check the theme store.");
    expect(agentProgressStep([], "Working on Check the project")).toBe("Working on Check the project");
    expect(agentProgressStep([entry("blank", "runtimeStatus", "  \n ")], "Preparing")).toBe("Preparing");
    expect(plainStep("\n### Plan\nsecond line")).toBe("Plan");
    expect(plainStep("- See [the guide](https://example.test) and __this__")).toBe("See the guide and this");
    expect(plainStep("2. Ship it")).toBe("Ship it");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-348: steps open on request with each outcome, once per tool group, and the full activity one click away", () => {
    const onOpenActivity = vi.fn();
    const entries = [
      entry("note", "publicCommentary", "Looking at how the settings page loads its theme."),
      entry("group", "toolActivity", "Read files", { status: "succeeded", toolGroupId: "group",
        toolGroup: { summary: "Read 2 files", toolCount: 2, failedCount: 0, runningCount: 0 } }),
      entry("member", "toolActivity", "Read theme.ts", { status: "succeeded", toolGroupId: "group" }),
      entry("lint", "toolActivity", "Ran the linter", { status: "failed", durationMs: 2_500 }),
      entry("build", "toolActivity", "Built the app", { status: "succeeded", durationMs: 65_000 }),
      entry("visible", "assistantVisible", "Tests: 12 passed", { truncated: true }),
      entry("test", "toolActivity", "Running npm test -- settings", { status: "working", durationMs: 400 }),
    ];
    act(() => root.render(<AgentProgressLine agentName="Maya" entries={entries}
      waitingForApproval fallback="Working on your request" />));
    expect(container.querySelector(".chat-progress__spinner")).toBeNull();
    expect(container.querySelector(".chat-progress__step")?.textContent).toBe("Waiting for approval");
    act(() => root.render(<AgentProgressLine agentName="Maya" entries={entries} fallback="Working on your request"
      since="2026-10-04T09:00:00.000Z" onOpenActivity={onOpenActivity} />));
    const line = container.querySelector<HTMLElement>(".chat-progress")!;
    expect(line.getAttribute("aria-label")).toBe("Maya progress");
    expect(line.querySelector("[role='status']")?.textContent).toBe("Maya is working");
    expect(line.querySelector(".chat-progress__step")?.textContent).toBe("Running npm test -- settings");
    expect(line.querySelector(".chat-progress__step")?.getAttribute("title")).toBe("Running npm test -- settings");
    expect(line.querySelector(".chat-progress__steps")).toBeNull();

    const toggle = line.querySelector<HTMLButtonElement>(".chat-progress__toggle")!;
    act(() => toggle.click());
    const steps = line.querySelector<HTMLElement>(".chat-progress__steps")!;
    expect(toggle.getAttribute("aria-controls")).toBe(steps.id);
    // The steps open above the line, nearest the conversation.
    expect(line.firstElementChild).toBe(steps);
    const rows = [...steps.querySelectorAll<HTMLElement>("li")];
    expect(rows.map((row) => row.className.replace("chat-progress__row chat-progress__row--", ""))).toEqual([
      "note", "succeeded", "failed", "succeeded", "output", "working",
    ]);
    expect(steps.textContent).toContain("Read 2 files");
    expect(steps.textContent).not.toContain("Read theme.ts");
    expect(rows[2]?.textContent).toBe("Failed: Ran the linter2.5s");
    expect(rows[3]?.querySelector(".chat-progress__duration")?.textContent).toBe("1m 5s");
    expect(rows[4]?.querySelector("pre")?.textContent).toBe("Tests: 12 passed");
    expect(rows[4]?.textContent).toContain("Earlier output was omitted");
    expect(rows[5]?.textContent).toBe("Running: Running npm test -- settings<1s");
    expect(steps.querySelector("header")?.textContent).toContain("since");
    act(() => steps.querySelector<HTMLButtonElement>("header button")!.click());
    expect(onOpenActivity).toHaveBeenCalledTimes(1);

    act(() => toggle.click());
    expect(line.querySelector(".chat-progress__steps")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.hasAttribute("aria-controls")).toBe(false);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-348: before a step is reported, the line says what the Agent is doing and links its activity", () => {
    const onOpenActivity = vi.fn();
    act(() => root.render(<AgentProgressLine agentName="Maya" entries={[]} fallback="Recovering Check the project"
      recovering onOpenActivity={onOpenActivity} />));
    expect(container.querySelector("[role='status']")?.textContent).toBe("Maya is recovering");
    expect(container.querySelector(".chat-progress__step")?.textContent).toBe("Recovering Check the project");
    expect(container.querySelector(".chat-progress__toggle")).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>(".chat-progress__link")!.click());
    expect(onOpenActivity).toHaveBeenCalledTimes(1);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-408: Pause ends the Agent's line; while it takes effect the line says Pausing and offers Retry pause", () => {
    const onChange = vi.fn();
    const render = (hold: Parameters<typeof AgentProgressLine>[0]["hold"]) => act(() => root.render(<AgentProgressLine agentName="Maya"
      entries={[entry("tool", "toolActivity", "Handing out Tasks", { status: "working" })]} fallback="Working on your request" hold={hold} />));
    render({ state: "running", busy: false, failure: false, onChange });
    const line = container.querySelector(".chat-progress__line")!;
    const pause = line.querySelector<HTMLButtonElement>(".chat-progress__hold")!;
    // Pause is the line's last control, after Show steps, and says what it stops.
    expect([...line.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Show steps", "Pause"]);
    expect([pause.getAttribute("aria-label"), pause.title]).toEqual(["Pause Maya", "Stop Maya's current step and hold its work until you resume"]);
    act(() => pause.click());
    expect(onChange).toHaveBeenCalledTimes(1);
    render({ state: "running", busy: true, failure: true, onChange });
    expect([container.querySelector<HTMLButtonElement>(".chat-progress__hold")!.disabled, container.querySelector(".chat-progress__hold")!.textContent])
      .toEqual([true, "Pausing…"]);
    expect(container.querySelector("[role='alert']")?.textContent).toBe("The pause could not be sent. Try again.");
    render({ state: "pausing", busy: false, failure: false, onChange });
    expect(container.querySelector(".chat-progress__pausing")?.textContent).toBe("Pausing");
    act(() => container.querySelector<HTMLButtonElement>(".chat-progress__hold")!.click());
    expect([container.querySelector(".chat-progress__hold")!.textContent, onChange.mock.calls.length]).toEqual(["Retry pause", 2]);
    // Without a hold, as while the service's control is unread, the line has no Pause.
    render(undefined);
    expect(container.querySelector(".chat-progress__hold")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-408: a paused Agent says so where its line was, with Resume; pausing with no step says so too", () => {
    const onChange = vi.fn();
    act(() => root.render(<AgentHoldLine agentName="Maya" state="paused" busy={false} failure={false} onChange={onChange} />));
    const held = container.querySelector("section.chat-progress.chat-progress--held")!;
    expect(held.getAttribute("aria-label")).toBe("Maya is paused");
    expect(held.querySelector("#manager-communication-status[role='status']")?.textContent).toBe("Maya is paused");
    expect(held.querySelector(".chat-progress__paused-mark")).not.toBeNull();
    expect(held.querySelector(".chat-progress__line")?.textContent).toContain("Mayais paused. Your messages wait until you resume.Resume");
    act(() => held.querySelector<HTMLButtonElement>("button[aria-label='Resume Maya']")!.click());
    expect(onChange).toHaveBeenCalledTimes(1);
    act(() => root.render(<AgentHoldLine agentName="Maya" state="paused" busy failure onChange={onChange} />));
    expect(container.querySelector<HTMLButtonElement>(".chat-progress__resume")!.textContent).toBe("Resuming…");
    expect(container.querySelector("[role='alert']")?.textContent).toBe("Resume could not be sent. Try again.");
    act(() => root.render(<AgentHoldLine agentName="Maya" state="pausing" busy={false} failure={false} onChange={onChange} />));
    expect(container.querySelector(".chat-progress__spinner")).not.toBeNull();
    expect(container.querySelector(".chat-progress__step")?.textContent).toBe("is pausing. Its current step is stopping.");
    expect(container.querySelector(".chat-progress__hold")?.textContent).toBe("Retry pause");
    // The controls take the progress line's quiet style, and Resume the accent.
    expect(orchestraStyles).toMatch(/\.chat-progress__toggle,\s*\.chat-progress__link,\s*\.chat-progress__hold,\s*\.chat-progress__resume,/u);
    expect(orchestraStyles).toMatch(/\.chat-progress__resume\s*\{\s*color:\s*var\(--o-accent\);\s*\}/u);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-348: the spinner uses the accent token and every progress motion stops for reduced motion", () => {
    expect(orchestraStyles).toMatch(/\.chat-progress__spinner\s*\{[^}]*border-top-color:\s*var\(--o-accent\);[^}]*animation:\s*chat-progress-spin 900ms linear infinite;/u);
    expect(orchestraStyles).toMatch(/@keyframes chat-progress-spin\s*\{\s*to\s*\{\s*transform:\s*rotate\(360deg\);/u);
    expect(orchestraStyles).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.chat-progress__spinner,\s*\.chat-progress__step,\s*\.chat-progress__steps,\s*\.chat-progress__row--working \.chat-progress__mark::before\s*\{\s*animation:\s*none;/u);
    expect(orchestraStyles).toMatch(/\.chat-progress__step\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/u);
    expect(orchestraStyles).not.toMatch(/\.factory-chat__communication-dots/u);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}
