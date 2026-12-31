/** Checks saved-output disclosure, explicit file/preview actions, and bounded service-projected file counts. */

import { verifyReviewArchive } from "./review-archive.cases.js";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import {
  DeliveredFilesCard,
  displayOutputPath,
} from "../DeliveredFilesCard.js";
import type { ProjectDeliverySummaryProjection } from "../../core/delivery-summary.js";
import type { WorkHierarchyItem, WorkHierarchySubmission } from "../../core/work-hierarchy.js";
import type { TaskUsageClientPort } from "../../core/task-usage-port.js";
import { RequestResults, TaskEvidence, type WorkResultContext } from "../WorkResult.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Mounts an isolated delivery card fixture. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the delivery card and removes the fixture. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Builds delivery metadata with the first three files collapsed and exact remaining-file counts. */
function delivery(files: readonly string[]): ProjectDeliverySummaryProjection {
  return {
    title: "Build the web app",
    summary: "Delivered a self-contained web app.",
    files,
    fileCount: files.length,
    filePreview: {
      collapsedFiles: files.slice(0, 3),
      moreFileCount: Math.max(0, files.length - 3),
      omittedFileCount: 0,
    },
  };
}

it("UI-157/NFR-MNT-001: delivered-files-card scenario", async () => {
  await verifyReviewArchive();
  await assertUICase("UI-159: changes keep attribution visible, disclose passing checks on request and reveal new failures", async () => {
    const { GitChangesCard } = await import("../GitChangesCard.js");
    const at = "2026-09-11T12:00:00.000Z";
    const change = { workItemId: "task:one", agentId: "owner", candidateId: "current", attemptId: "attempt1", commitSha: "a".repeat(40),
      status: "integrated" as const, branch: "branch", baseCommit: "b".repeat(40), sourceMessageId: "message",
      integrationRef: "refs/heads/main", sealedAt: at, statusRecordedAt: at };
    const review = vi.fn(), client = { readSummary: vi.fn(), readDiff: vi.fn(), readChecks: vi.fn() };
    const render = (status: "passed" | "failed", recordedAt: string) => act(async () => root.render(
      <GitChangesCard projectId="p" taskKey="LIB-1" taskTitle="Loan reminders" authorName="Maya" onReview={review} client={client}
        change={{ ...change, checks: { status, recordedAt, results: [{ name: "Tests", status }] } }} />));
    await render("passed", at);
    const metadata = container.querySelector<HTMLDetailsElement>(".git-changes-card__metadata")!;
    expect(metadata.open).toBe(false);
    const attribution = container.querySelector(".git-changes-card__attribution")!;
    expect(attribution.closest("details")).toBeNull();
    expect(attribution.textContent).toContain("Maya");
    expect(attribution.textContent).toContain("LIB-1 · Loan reminders");
    const toggle = container.querySelector<HTMLButtonElement>(".git-changes-card__check-toggle")!;
    const checks = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(checks.hidden).toBe(true);
    await act(async () => toggle.click());
    expect(checks.hidden).toBe(false);
    expect(client.readChecks).not.toHaveBeenCalled();
    await act(async () => toggle.click());
    await render("failed", "2026-09-11T13:00:00.000Z");
    expect(checks.hidden).toBe(false);
    expect(checks.textContent).toContain("failed");
    expect(client.readSummary).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>(".git-changes-card__review")!.click());
    expect(review).toHaveBeenCalledOnce();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("FR-GIT-001: Undo Task previews affected paths and other Tasks before confirmation", async () => {
    const { GitChangesCard } = await import("../GitChangesCard.js");
    const at = "2026-09-11T12:00:00.000Z";
    const change = { workItemId: "task:one", agentId: "owner", candidateId: "current", attemptId: "attempt1", commitSha: "a".repeat(40),
      status: "integrated" as const, branch: "branch", baseCommit: "b".repeat(40), sourceMessageId: "message",
      integrationRef: "refs/heads/main", sealedAt: at, statusRecordedAt: at };
    const preview = { workItemId: "task:one", previewKey: "b".repeat(64), targetCommit: "c".repeat(40),
      files: ["shared.ts"], fileCount: 1, tasks: [{ workItemId: "task:two", title: "Related work" }], taskCount: 1 };
    const undoTask = vi.fn().mockResolvedValue({ status: "undone", commitSha: "d".repeat(40) });
    const client = { readSummary: vi.fn(), readDiff: vi.fn(), undoTask, previewTaskUndo: vi.fn().mockResolvedValue(preview) };
    await act(async () => root.render(<GitChangesCard projectId="p" change={change} client={client} />));
    const press = async (label: string) => act(async () => {
      [...container.querySelectorAll("button")].find(button => button.textContent === label)!.click();
    });
    const actions = container.querySelector<HTMLDetailsElement>(".git-changes-card__metadata")!;
    const trigger = actions.querySelector("summary")!;
    expect(actions.open).toBe(false);
    await act(async () => trigger.click());
    expect(actions.open).toBe(true);
    expect(client.previewTaskUndo).not.toHaveBeenCalled();
    await press("Undo Task");
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(container.textContent).toContain("shared.ts");
    expect(container.textContent).toContain("Related work");
    await press("Cancel");
    expect(document.activeElement).toBe(trigger);
    expect(undoTask).not.toHaveBeenCalled();
    await press("Undo Task");
    await press("Undo Task");
    expect(undoTask).toHaveBeenCalledWith("p", "task:one", undefined, expect.any(String), preview.previewKey);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  {
    await assertUICase("shows a bounded relative file summary and expands on demand", () => {

        act(() =>
          root.render(
            <DeliveredFilesCard
              delivery={delivery([
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\index.html",
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\styles.css",
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\app.js",
                "C:\\Users\\person\\AppData\\Local\\Orchestra\\output\\README.md",
              ])}
              onOpenPreview={vi.fn()}
            />,
          ),
        );

        expect(container.textContent).toContain("4 files saved in Output");
        expect(container.textContent).toContain("index.html");
        expect(container.textContent).toContain("styles.css");
        expect(container.textContent).toContain("app.js");
        expect(container.textContent).not.toContain("README.md");
        expect(container.textContent).not.toContain("AppData");

        const more = [...container.querySelectorAll("button")].find(
          ({ textContent }) => textContent === "View 1 more file",
        );

        act(() => more?.click());

        expect(container.textContent).toContain("README.md");
        expect(container.textContent).toContain("Show fewer files");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps Preview an explicit human action without replaying the submission narrative", () => {
        const onOpenPreview = vi.fn();

        act(() =>
          root.render(
            <DeliveredFilesCard
              delivery={delivery(["C:\\project\\output\\index.html"])}
              onOpenPreview={onOpenPreview}
            />,
          ),
        );

        expect(container.querySelector("section")?.getAttribute("aria-label"))
          .toBe("Delivery summary for Build the web app");
        expect(container.textContent).not.toContain("Delivered a self-contained web app.");
        expect(container.textContent).toContain("1 file saved in Output");
        expect(container.textContent).not.toContain("Preview available");
        const open = container.querySelector<HTMLButtonElement>('button[aria-label="Open Preview"]');
        expect(open?.textContent).toBe("Preview");
        expect(onOpenPreview).not.toHaveBeenCalled();

        act(() => open?.click());
        expect(onOpenPreview).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159 collapses the list independently of Preview and never opens a file on disclosure", () => {
        const onOpenPreview = vi.fn();
        const onOpenFile = vi.fn();
        const files = ["output/one.html", "output/two.css", "output/three.js", "output/four.md"];

        act(() => root.render(<DeliveredFilesCard delivery={delivery(files)}
          onOpenPreview={onOpenPreview} onOpenFile={onOpenFile} />));
        const toggle = container.querySelector<HTMLButtonElement>(".delivered-files-card__toggle")!;
        expect(toggle.getAttribute("aria-label")).toBe("4 files saved in Output, collapse file preview");
        const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
        expect(list.hidden).toBe(false);

        act(() => toggle.click());
        expect(list.hidden).toBe(true);
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(container.querySelector('button[aria-label="Open Preview"]')?.closest("[hidden]")).toBeNull();

        act(() => toggle.click());

        act(() => container.querySelector<HTMLButtonElement>(".delivered-files-card__more")!.click());
        expect(onOpenPreview).not.toHaveBeenCalled();
        expect(onOpenFile).not.toHaveBeenCalled();
        const file = container.querySelector<HTMLButtonElement>('button[aria-label="Open four.md"]')!;

        act(() => file.click());
        expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("output/four.md");
        expect(onOpenPreview).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157 renders the service ordering and exposes omitted files without inventing diff totals", () => {
        const files = Array.from({ length: 128 }, (_, index) => `output/${index}.txt`);
        const value = { ...delivery(files), fileCount: 130,
          filePreview: { collapsedFiles: files.slice(0, 3), moreFileCount: 125, omittedFileCount: 2 } };

        act(() => root.render(<DeliveredFilesCard delivery={value} onOpenPreview={vi.fn()} />));
        expect(container.textContent).toContain("130 files saved in Output");
        expect(container.textContent).toContain("View 125 more files");
        expect(container.textContent).toContain("Additional files are not shown in this card.");

        expect([...container.querySelectorAll("code")].map((row) => row.textContent)).toEqual(["0.txt", "1.txt", "2.txt"]);

        act(() => container.querySelector<HTMLButtonElement>(".delivered-files-card__more")!.click());
        expect(container.querySelectorAll("code")).toHaveLength(128);
        expect(container.textContent).not.toMatch(/files changed|\+0|−0|Preview available/u);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-COMP-001 retains a bounded legacy-service list without deriving a numeric more-files label", () => {
        const { filePreview: _preview, ...legacy } = delivery(["z.md", "a.md", "b.md", "c.md"]);

        act(() => root.render(<DeliveredFilesCard delivery={legacy} onOpenPreview={vi.fn()} />));

        expect([...container.querySelectorAll("code")].map((row) => row.textContent)).toEqual(["z.md", "a.md", "b.md"]);
        expect(container.textContent).toContain("View more files");
        expect(container.textContent).not.toContain("View 1 more file");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123 keeps filenames inert and hides an empty list", () => {
        const onOpenPreview = vi.fn();

        act(() => root.render(<DeliveredFilesCard delivery={delivery(["<img src=x>.html"])}
          onOpenPreview={onOpenPreview} />));
        expect(container.querySelector("code")?.textContent).toBe("<img src=x>.html");
        expect(container.querySelectorAll("a, img")).toHaveLength(0);
        expect(onOpenPreview).not.toHaveBeenCalled();

        act(() => root.render(<DeliveredFilesCard delivery={delivery([])} onOpenPreview={onOpenPreview} />));
        expect(container.querySelector("section")).toBeNull();
        act(() => root.render(<DeliveredFilesCard delivery={{ ...delivery([]), filesUnavailable: true }} onOpenPreview={onOpenPreview} />));
        expect(container.textContent).toContain("Output submitted");
        expect(container.textContent).not.toContain("0 files saved in Output");
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Open Preview"]')!.click());
        expect(onOpenPreview).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-133: opening a request reads only its exact Task versions, links their files, and separates checks from release status", async () => {
      const commit = "e".repeat(40);
      const output = { workItemId: "task1", submissionId: "new", outputRevision: "a".repeat(64) };
      const at = "2026-11-10T12:03:00Z";
      const submission: WorkHierarchySubmission = {
        id: "new", summary: "Deployed according to the owner.", submittedAt: at, risks: [],
        artifactRefs: ["artifact:git-candidate:current", "report:design", "artifact:project-output-revision:" + output.outputRevision],
        evidenceRefs: ["evidence:stale"], checkRefs: [],
        workReport: { taskId: "task1", attemptId: "attempt1", source: "taskOwner", inputDigest: "in", workspaceDigest: "out",
          repositoryChanges: { mode: "commit", commitSha: commit },
          files: [{ path: "output/current.md", digest: "sha256:" + "1".repeat(64), referenceId: "file:one" }],
          checks: [{ name: "Smoke test", outcome: "passed", details: "Local run", files: [], referenceId: "own", required: true }] },
      };
      const task = { id: "task1", version: 3, title: "Fix layout", key: "TASK-1", assignedTo: { id: "owner" },
        executionContract: { helperProfileIds: ["helper"] }, latestResolution: null,
        evidence: [{ id: "evidence:stale", checkKey: "stale build", checkVersion: 1, outcome: "passed", quarantined: false }],
        checks: [{ key: "stale build", state: "PASSED", version: 2, evidenceIds: ["evidence:stale"], verifierKind: "human" }],
        submissions: [{ ...submission, id: "old", artifactRefs: ["artifact:git-candidate:older"] }, submission],
      } as unknown as WorkHierarchyItem;
      const change = { workItemId: task.id, agentId: "owner", candidateId: "current", attemptId: "attempt1", commitSha: commit,
        status: "integrated" as const, branch: "branch", baseCommit: "b".repeat(40), sourceMessageId: "message",
        integrationRef: "refs/heads/main", sealedAt: at, statusRecordedAt: at,
        checks: { status: "failed" as const, recordedAt: at, results: [{ name: "Recorded build", status: "failed" as const }] } };
      const loadTaskDetail = vi.fn(async () => ({ item: task }));
      const onOpenFile = vi.fn();
      const onReview = vi.fn();
      const onOpenArtifact = vi.fn();
      const onOpenWorkItem = vi.fn();
      const readChecks = vi.fn(async () => ({ candidateId: "current", status: "failed" as const,
        checks: [{ name: "Recorded build", status: "failed" as const, output: "Build log for this commit" }] }));
      const loadExecution = vi.fn().mockResolvedValueOnce({ projectId: "p", taskId: task.id, observedMs: 6000, partial: false,
        turns: { count: 1, modelMs: 2000, toolWaitMs: 3000, permissionWaitMs: 1000, quietMs: 0 },
        helpers: [{ profileId: "owner", mode: "implement", outcome: "succeeded", durationMs: 2000 }] })
        .mockResolvedValueOnce({ projectId: "p", taskId: task.id, observedMs: 6000, preparationMs: 1500,
          agentMs: 6400, overlapMs: 1900, partial: false, helpers: [],
          turns: { count: 2, modelMs: 500, toolWaitMs: 3000, permissionWaitMs: 1000, quietMs: 0,
            toolActivity: { profiledTurns: 1, trackedCalls: 5, toolOpenMs: 2000,
              foregroundMs: 250, backgroundMs: 1250, unresolvedMs: 500, parallelMs: 800,
              unfinished: 1, oldestOpenMs: 500, peakTools: 3, backgroundCalls: 2,
              groups: [
                { name: "orchestra", calls: 1, activeMs: 500, longestMs: 500, failed: 0, unfinished: 1, backgroundCalls: 1 },
                { name: "browser", calls: 3, activeMs: 2300, longestMs: 1150, failed: 1, unfinished: 0, backgroundCalls: 1 },
              ] } } })
        .mockResolvedValueOnce({ projectId: "p", taskId: task.id, helpers: [], partial: true });
      const results: WorkResultContext = {
        agents: [{ id: "owner", name: "Mia" }, { id: "helper", name: "Sam" }],
        projectId: "p", truncated: false, onOpenFile, onOpenArtifact, onReview,
        taskUsageClient: { loadTaskDetail, loadExecution } as unknown as TaskUsageClientPort,
        client: { readSummary: vi.fn(), readDiff: vi.fn(), undoTask: vi.fn(), readChecks },
        changes: [{ ...change, commitSha: "d".repeat(40), candidateId: "older" }, change],
        deliveries: [
          { ...delivery(["output/old.md"]), output: { ...output, submissionId: "old" } },
          { ...delivery(["output/wrong.md"]), output: { ...output, outputRevision: "f".repeat(64) } },
          { ...delivery(["output/current.md"]), output },
        ],
      };
      const summary = { ...task, detail: "summary" as const, submissions: [] };
      await act(async () => root.render(<RequestResults title="Refresh" items={[summary]} results={results} onOpenWorkItem={onOpenWorkItem} />));
      expect(loadTaskDetail).not.toHaveBeenCalled();
      await act(async () => { container.querySelector<HTMLButtonElement>(".request-results__toggle")!.click(); });
      expect(loadTaskDetail).toHaveBeenCalledTimes(1);
      // The Task detail starts a separate lazy import of the Git changes card.
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(container.textContent).toContain("Recorded build");
      const press = async (label: string) => {
        const button = [...container.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label);
        expect(button, label).toBeDefined();
        await act(async () => { button!.click(); });
      };
      expect(container.textContent).toContain("Mia");
      expect(container.textContent).toContain("Requested helpers · Sam");
      expect(loadExecution).not.toHaveBeenCalled();
      await press("Timing and helpers");
      expect(loadExecution).toHaveBeenCalledExactlyOnceWith("p", "task1", expect.any(AbortSignal));
      const breakdown = () => container.querySelector(".task-execution")!.textContent;
      expect(breakdown()).toContain("6 s measured");
      expect(breakdown()).toContain("Mia · Implementation");
      expect(breakdown()).not.toContain("Sam");
      expect(breakdown()).toContain("Waiting for permission1 s");
      expect(breakdown()).toContain("Workspace preparationUnmeasured");
      expect(breakdown()).toContain("Tools open3 s");
      expect(breakdown()).toContain("The wait for tools is unknown");
      expect(breakdown()).not.toContain("Estimated foreground wait");
      expect(breakdown()).not.toContain("Cumulative agent time");
      expect(breakdown()).toContain("Check pending approvals");
      const refreshTiming = async () => {
        await act(async () => { container.querySelector<HTMLButtonElement>(".task-execution__body button")!.click(); });
      };
      await refreshTiming();
      expect(breakdown()).toContain("Cumulative agent time6.4 s");
      expect(breakdown()).toContain("Agent overlap1.9 s");
      expect(breakdown()).toContain("Elapsed agent time4.5 s");
      expect(breakdown()).toContain("Detailed timing covers 1 of 2 owner turns · 2 s");
      expect(breakdown()).toContain("Estimated foreground wait250 ms");
      expect(breakdown()).toContain("Background only1.25 s");
      expect(breakdown()).toContain("Unresolved500 ms");
      expect(breakdown()).toContain("800 ms with multiple tools open · up to 3 at once");
      expect(breakdown()).toContain("No finish recorded for 1 call");
      expect(breakdown()).toContain("Check pending approvals");
      expect(breakdown()).not.toContain("timed out");
      expect(container.querySelectorAll(".tool-timing__bar i")).toHaveLength(3);
      const groups = container.querySelectorAll(".tool-timing li");
      expect(groups[0]?.textContent).toContain("Browser · 3 calls");
      expect(groups[0]?.textContent).toContain("2.3 s total");
      expect(groups[0]?.textContent).toContain("Longest 1.15 s · 1 background · 1 failed");
      expect(groups[1]?.textContent).toContain("1 background · 1 without a recorded finish");
      expect(breakdown()).toContain("4 of 5 calls");
      await refreshTiming();
      expect(breakdown()).toContain("No timing recorded");
      expect(breakdown()).not.toContain("0 ms");
      await press("Hide timing and helpers");
      expect(container.textContent).toContain("Checks reported by the owner");
      expect(container.textContent).toContain("Earlier checks are outdated");
      expect(container.textContent).not.toContain("stale build");
      expect(container.textContent).toContain("Merged into main");
      expect(container.textContent).toContain("Push · unconfirmed");
      expect(container.textContent).toContain("Deployment · unconfirmed");
      expect(container.textContent).not.toContain("Undo Task");
      expect(container.textContent).not.toContain("old.md");
      expect(container.textContent).not.toContain("wrong.md");
      expect(container.textContent).not.toContain("dddddddd");
      await press("report:design");
      expect(onOpenArtifact).toHaveBeenCalledWith({ id: "report:design" });
      await press("Open current.md");
      expect(onOpenFile).toHaveBeenCalledWith("output/current.md", undefined, output);
      await press("output/current.md");
      expect(onOpenFile).toHaveBeenCalledTimes(2);
      expect(onOpenFile).toHaveBeenLastCalledWith("output/current.md", undefined, output);
      await press("Show check output");
      expect(readChecks).toHaveBeenCalledWith("p", "current", expect.any(AbortSignal));
      expect(container.textContent).toContain("Build log for this commit");
      await press("Review changes");
      expect(onReview).toHaveBeenCalledWith(change);
      await press("Fix layout");
      expect(onOpenWorkItem).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }));
      const changed = { ...results, changes: [{ ...change, attemptId: "other" }], deliveries: results.deliveries.slice(0, 2) };
      await act(async () => root.render(<RequestResults title="Refresh" items={[summary]} results={changed} />));
      expect(container.textContent).toContain("Local merge unconfirmed");
      expect(container.textContent).toContain("Orchestra has no separate check record for this submission.");
      expect(container.textContent).not.toContain("Merged into main");
      expect(container.querySelector(".delivered-files-card")).toBeNull();
      expect(container.querySelector(".git-changes-card")).toBeNull();
      // The inbox has no manifest for this older Task. Its exact full revision still admits owner-cited files.
      await press("output/current.md");
      expect(onOpenFile).toHaveBeenLastCalledWith("current.md", undefined, output);
      expect(container.textContent).not.toContain("Files for this submission are unavailable");
      await act(async () => root.render(<RequestResults title="Refresh" items={[{ ...summary, version: 4 }]} results={results} />));
      expect(container.textContent).toContain("Couldn’t load this result");
      expect(container.textContent).not.toContain("Recorded build");

      // Restore after detail remounts without taking focus back on ordinary updates.
      const pane = { ...changed, returnFiles: new Map(), deliveries: [] } satisfies WorkResultContext;
      const visit = async (context: WorkResultContext) => {
        await act(async () => root.render(null));
        await act(async () => root.render(<div role="tabpanel"><TaskEvidence task={task} results={context} /></div>));
      };
      await visit(pane);
      await press("output/current.md");
      await visit(pane);
      expect(document.activeElement?.textContent).toBe("output/current.md");
      expect(document.activeElement?.closest("details")?.open).toBe(true);
      const disclosure = document.activeElement!.closest("details")!;
      disclosure.open = false;
      disclosure.querySelector("summary")!.focus();
      await act(async () => root.render(<div role="tabpanel"><TaskEvidence task={task} results={{ ...pane }} /></div>));
      expect(disclosure.open).toBe(false);
      expect(document.activeElement).toBe(disclosure.querySelector("summary"));
      await visit(pane);
      expect(document.activeElement?.textContent).toBe("output/current.md");
      expect(document.activeElement?.closest("details")?.open).toBe(true);
      const manyFiles = { ...pane, deliveries: [{ ...delivery(["one.md", "two.md", "three.md", "current.md"]), output }] };
      await visit(manyFiles);
      await act(async () => container.querySelector<HTMLButtonElement>(".delivered-files-card__more")!.click());
      await press("Open current.md");
      await visit(manyFiles);
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Open current.md");
      await visit(manyFiles);
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Open current.md");
      await press("Open current.md");
      pane.returnFiles.get(task.id).submissionId = "other";
      await visit(manyFiles);
      expect(container.querySelector('[aria-label="Open current.md"]')).toBeNull();
      const prefix = "artifact:project-output-revision:";
      const attempt = async (refs: string[], path: string, taskId = task.id) => {
        const workReport = { ...submission.workReport!, taskId, files: [{ ...submission.workReport!.files[0]!, path }] };
        const submitted = { ...task, submissions: [{ ...submission, workReport, artifactRefs: refs }] };
        await act(async () => root.render(<TaskEvidence task={submitted} results={{ ...changed, deliveries: [] }} />));
        expect([...container.querySelectorAll("button")].some(b => b.textContent === path)).toBe(false);
      };
      await attempt([prefix + output.outputRevision.slice(0, 32)], "output/current.md");
      await attempt([prefix + output.outputRevision, prefix + "b".repeat(64)], "output/current.md");
      await attempt([prefix + output.outputRevision], "output/current.md", "different-task");
      await attempt([prefix + output.outputRevision], "output/../current.md");
      await attempt([prefix + output.outputRevision], "other/current.md");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("derives a compact display label without changing the canonical path", () => {
        expect(displayOutputPath("output/docs/résumé.md")).toBe("docs/résumé.md");
        expect(displayOutputPath("C:\\project\\output\\nested\\index.html")).toBe(
          "nested/index.html",
        );
        expect(displayOutputPath("C:\\project\\generated\\nested\\index.html")).toBe(
          "generated/nested/index.html",
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
