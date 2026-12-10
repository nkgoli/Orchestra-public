/** Checks the research card: service-authored status and controls, confirmed Stop, raised limits on Resume, and the journal read on request as plain text. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { ResearchRunCard } from "../ResearchRunCard.js";
import type { ResearchJournalEntryView, ResearchJournalPageView, ResearchRunCardView, ResearchRunControls } from "../../core/research-run.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

/** Mounts an isolated research card fixture. */
const mount = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the card and removes the fixture. */
const unmount = () => {
  act(() => root.unmount());
  container.remove();
};

/** A running Experiments run with a best result. */
function card(overrides: Partial<ResearchRunCardView> = {}): ResearchRunCardView {
  return {
    workItemId: "task:1", taskVersion: 3, sourceMessageId: "message:1", title: "Parser speed",
    objective: "Make the parser faster without breaking tests.", method: "experiments",
    owner: { id: "researcher.sub-1a2b", label: "Researcher #1a2b" }, status: "running",
    currentAction: "Result of #5: 46 MB/s — improved",
    latestFinding: { claim: "Streaming cuts allocations.", standing: "inference", sources: 0 },
    best: { metric: "throughput", direction: "higher", units: "MB/s", value: 46, baseline: 41, attempt: 5, revision: "b2c3d4e" },
    attempts: { used: 4, limit: 20 }, minutes: { used: 12, limit: 60 }, findings: 2,
    questions: { open: 1, supported: 0, contradicted: 0, unresolved: 0 }, steps: 8, runVersion: 8,
    controls: { pause: true, resume: false, finish: true, stop: true },
    ...overrides,
  };
}

const at = (minute: number) => `2026-10-05T09:${String(minute).padStart(2, "0")}:00.000Z`;
const entries: readonly ResearchJournalEntryView[] = [
  { step: 1, at: at(0), by: "system", kind: "control", action: "started" },
  { step: 2, at: at(1), by: "agent", kind: "brief", version: 1, question: "Can parsing reach 45 MB/s?", successCriteria: ["Beat the baseline by 10%"] },
  { step: 3, at: at(2), by: "agent", kind: "evaluator", series: 1, metric: "throughput", direction: "higher", units: "MB/s", command: "npm run bench",
    evaluatorVersion: "bench-1", attemptMinutes: 10, repeats: 3, tolerance: 0.5 },
  { step: 4, at: at(3), by: "agent", kind: "attempt", series: 1, role: "baseline", hypothesis: "Current parser" },
];
const later: readonly ResearchJournalEntryView[] = [
  { step: 5, at: at(4), by: "agent", kind: "result", attempt: 4, series: 1, role: "baseline", outcome: "valid", values: [40, 41, 42], value: 41,
    comparison: "baseline", elapsedMs: 60_000, artifacts: ["bench/baseline.json"] },
  { step: 6, at: at(5), by: "agent", kind: "finding", claim: "<b>Streaming</b> cuts allocations.", standing: "source", confidence: "medium",
    sources: [{ title: "Parser notes", ref: "https://example.org/notes", locator: "section 2", inspection: "read" }] },
];

/** A journal page as the service returns it. */
function page(pageEntries: readonly ResearchJournalEntryView[], extra: Partial<ResearchJournalPageView> = {}): ResearchJournalPageView {
  return {
    workItemId: "task:1", runVersion: 8, total: 8,
    brief: { version: 1, question: "Can parsing reach 45 MB/s?", successCriteria: ["Beat the baseline by 10%"] },
    evaluator: { series: 1, metric: "throughput", direction: "higher", units: "MB/s", evaluatorVersion: "bench-1", attemptMinutes: 10, repeats: 3, tolerance: 0.5 },
    questions: [{ id: "q-1", text: "Does streaming keep error positions?", status: "open" }],
    entries: pageEntries,
    ...extra,
  };
}

/** Controls whose calls the test records. */
function controls(journal: ResearchRunControls["journal"], control: ResearchRunControls["control"] = vi.fn(async (workItemId, action) =>
  ({ workItemId, action, runVersion: 9, status: action === "pause" ? "paused" as const : "running" as const, finishRequested: action === "finish" }))) {
  return { journal: vi.fn(journal), control: vi.fn(control) };
}

/** The visible button with this exact label. */
const button = (label: string) => [...container.querySelectorAll("button")].find(({ textContent }) => textContent === label);
const labels = () => [...container.querySelectorAll("button")].map(({ textContent }) => textContent);

/** Exercise the research card inside the existing factory-workspace-chat scenario (UI-168/PM-133). */
export async function verifyResearchRunCardContract(): Promise<void> {
  await assertUICase("ADR-354: a running run shows its standing and only the controls the service allows", async () => {
    const steer = controls(async () => page(entries));
    act(() => root.render(<ResearchRunCard run={card()} controls={steer} />));
    expect(container.textContent).toContain("Research · Experiments");
    expect(container.textContent).toContain("Running");
    expect(container.textContent).toContain("Researcher #1a2b · Result of #5: 46 MB/s — improved");
    expect(container.textContent).toContain("Best throughput: 46 MB/s (baseline 41) · attempt #5 · b2c3d4e");
    expect(container.textContent).toContain("Attempts 4/20");
    expect(container.textContent).toContain("Minutes 12/60");
    expect(container.textContent).toContain("1 open question");
    expect(labels()).toEqual(["Pause", "Finish", "Stop", "Journal · 8 steps"]);
    await act(async () => button("Pause")!.click());
    expect(steer.control).toHaveBeenCalledExactlyOnceWith("task:1", "pause", undefined);
    expect(container.textContent).toContain("Pausing…");
    expect(button("Finish")!.disabled).toBe(true);
    // A new projection replaces the local answer.
    act(() => root.render(<ResearchRunCard run={card({ status: "paused", pauseReason: "human", runVersion: 9,
      controls: { pause: false, resume: true, finish: true, stop: true } })} controls={steer} />));
    expect(container.textContent).toContain("Paused by you");
    expect(labels()).toEqual(["Resume", "Finish", "Stop", "Journal · 8 steps"]);
    expect(container.querySelector("input")).toBeNull();
    await act(async () => button("Resume")!.click());
    expect(steer.control).toHaveBeenLastCalledWith("task:1", "resume", {});
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-354: Stop asks first; a sources run shows no attempts and a settled run no controls", async () => {
    const steer = controls(async () => page(entries));
    act(() => root.render(<ResearchRunCard run={card({ method: "sources", best: undefined })} controls={steer} />));
    expect(container.textContent).not.toContain("Attempts");
    act(() => button("Stop")!.click());
    expect(container.textContent).toContain("Stop the run and cancel its Task? Its journal and commits stay.");
    act(() => button("Keep running")!.click());
    expect(steer.control).not.toHaveBeenCalled();
    act(() => button("Stop")!.click());
    await act(async () => button("Stop run")!.click());
    expect(steer.control).toHaveBeenCalledExactlyOnceWith("task:1", "stop", undefined);
    act(() => root.render(<ResearchRunCard run={card({ status: "done", controls: { pause: false, resume: false, finish: false, stop: false } })}
      controls={steer} />));
    expect(container.textContent).toContain("Done");
    expect(labels()).toEqual(["Journal · 8 steps"]);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-354: a run paused at a limit resumes with the raised limit, and a refusal says what to do", async () => {
    const control = vi.fn<ResearchRunControls["control"]>(async () => { throw new Error("RESEARCH_LIMIT_STILL_REACHED"); });
    const steer = controls(async () => page(entries), control);
    act(() => root.render(<ResearchRunCard run={card({ status: "paused", pauseReason: "timeLimit", minutes: { used: 60, limit: 60 },
      controls: { pause: false, resume: true, finish: true, stop: true } })} controls={steer} />));
    expect(container.textContent).toContain("Paused at the time limit");
    const minutes = container.querySelector<HTMLInputElement>("input")!;
    expect(container.textContent).toContain("New time limit (minutes)");
    expect(minutes.value).toBe("120");
    await act(async () => button("Resume")!.click());
    expect(steer.control).toHaveBeenCalledExactlyOnceWith("task:1", "resume", { maxMinutes: 120 });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Raise the limit the run reached, then resume.");
    // After that refusal both limits can be raised.
    expect(container.textContent).toContain("New attempt limit");
    expect(button("Resume")!.disabled).toBe(false);
    // Paused at the raised limit later, the card suggests more again.
    act(() => root.render(<ResearchRunCard run={card({ status: "paused", pauseReason: "timeLimit", minutes: { used: 120, limit: 120 }, runVersion: 12,
      controls: { pause: false, resume: true, finish: true, stop: true } })} controls={steer} />));
    expect(container.querySelector<HTMLInputElement>("input")!.value).toBe("240");
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-354/UI-123: the journal loads on request, pages oldest first, retries a failed read, follows the run and never links sources", async () => {
    let fail = false;
    const steer = controls(async (_workItemId, after) => {
      if (fail) throw new Error("RESEARCH_RUN_REFUSED");
      return after === undefined ? page(entries, { nextAfter: 4 }) : after === 4 ? page(later) : page([
        { step: 7, at: at(6), by: "agent", kind: "note", noteKind: "decision", text: "Keep streaming." }], { runVersion: 9, total: 9 });
    });
    act(() => root.render(<ResearchRunCard run={card()} controls={steer} />));
    expect(steer.journal).not.toHaveBeenCalled();
    await act(async () => button("Journal · 8 steps")!.click());
    expect(steer.journal).toHaveBeenCalledWith("task:1", undefined, expect.any(AbortSignal));
    const journal = container.querySelector('[aria-label="Research journal"]')!;
    expect(journal.textContent).toContain("Can parsing reach 45 MB/s?");
    expect(journal.textContent).toContain("Does streaming keep error positions?");
    expect(journal.textContent).toContain("npm run bench");
    expect(journal.textContent).toContain("Attempt (baseline): Current parser");
    expect(button("Load more (4 more steps)")).toBeDefined();
    fail = true;
    await act(async () => button("Load more (4 more steps)")!.click());
    expect(journal.textContent).toContain("The journal could not be loaded.");
    fail = false;
    await act(async () => button("Try again")!.click());
    expect(steer.journal).toHaveBeenLastCalledWith("task:1", 4, expect.any(AbortSignal));
    expect(journal.textContent).toContain("Result of #4: valid · 41 · baseline");
    expect(journal.textContent).toContain("Runs: 40, 41, 42");
    expect(journal.textContent).toContain("<b>Streaming</b> cuts allocations.");
    expect(journal.textContent).toContain("Parser notes — https://example.org/notes, section 2 (read)");
    expect(journal.querySelector("a, b")).toBeNull();
    expect(button("Load more (4 more steps)")).toBeUndefined();
    // At the end of the journal, a moved run reads only what it added.
    await act(async () => root.render(<ResearchRunCard run={card({ runVersion: 9, steps: 9 })} controls={steer} />));
    expect(steer.journal).toHaveBeenLastCalledWith("task:1", 6, expect.any(AbortSignal));
    expect(journal.textContent).toContain("Decision: Keep streaming.");
    expect([...journal.querySelectorAll("ol > li")].map((item) => item.querySelector("small")?.textContent?.split(" · ")[0]))
      .toEqual(["#1", "#2", "#3", "#4", "#5", "#6", "#7"]);
  }, { before: [mount], after: [unmount] });
}
