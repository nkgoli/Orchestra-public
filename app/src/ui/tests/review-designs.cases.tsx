/**
 * Checks ADR-360 step 4 on a phase review: the design screens a phase built from, read at the revision the review names and drawn
 * as Design mode draws them; a newer or removed design says so; a screen opens in Design mode; and the chat reads designs through
 * the design route. Step 5: a browser check names the design screen it compared with, and its larger view draws that screen beside
 * the screenshot. Run by the work hierarchy scenario with the review flyout's other cases; the scenario's canvas stand-in says
 * which screen, look and mode it was given (P10TEST-01).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { WorkPlanBrowserCheck, WorkPlanReviewDesign } from "@orchestra/schemas/wire";
import type { WorkPlanProjection } from "../../core/project-plan.js";
import { ReviewBrowserChecks } from "../ReviewBrowserChecks.js";
import { ReviewDesigns } from "../ReviewDesigns.js";
import type { LoadDesign } from "../use-design-loader.js";
import { FactoryWorkspaceChat } from "../FactoryWorkspaceChat.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { FakeProjectDesigns, emberfallView, signInView } from "../../../../testkit/ui/fake-project-designs.js";

let container: HTMLDivElement;
let root: Root;

const fixtures = {
  before: [() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); }],
};

/** Lets the reads and the lazily loaded canvas settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) await act(async () => { await Promise.resolve(); });
}

/** Runs the phase review's design cases in order; the scenario that calls it mocks the canvas with DesignCanvasStandIn. */
export async function verifyReviewDesignsContract(): Promise<void> {
  await assertUICase("ADR-360 step 4/UI-175/UI-157: a review draws the screens its phase built from, at the revision it names, and opens one in Design mode", async () => {
    const designs = new FakeProjectDesigns(new Map([
      ["emberfall@2", emberfallView({ revision: 2 })],
      ["sign-in@1", signInView()],
      ["settings@4", emberfallView({ name: "settings", revision: 4, title: "Settings screens" })],
    ]));
    designs.failing.add("settings");
    const open = vi.fn();
    const shown: WorkPlanReviewDesign[] = [
      { name: "emberfall", title: "Emberfall screens", revision: 2, screens: [{ id: "hud", title: "In-game HUD" }, { id: "title", title: "Title screen" }],
        latestRevision: 3 },
      { name: "sign-in", title: "Sign in", revision: 1, screens: [{ id: "sign-in", title: "Sign in" }] },
      { name: "old-menu", title: "Old menu", revision: 2, screens: [{ id: "menu", title: "Menu" }], removed: true },
      { name: "settings", title: "Settings screens", revision: 4, screens: [{ id: "title", title: "Title screen" }] },
    ];
    // The reads wait until the test lets them through, so the review first says it is reading.
    let release!: () => void;
    const reads = new Promise<void>((resolve) => { release = resolve; });
    const load = async (name: string, revision: number, signal: AbortSignal) => { await reads; return designs.read("project-1", name, signal, revision); };
    await act(async () => { root.render(<ReviewDesigns designs={shown} onLoadDesign={load} onOpenDesign={open} />); });
    const section = container.querySelector<HTMLElement>('[aria-label="Designed"]')!;
    expect(section.querySelector("h4")?.textContent).toBe("Designed");
    expect(section.querySelectorAll('[role="status"]').length).toBe(3);
    expect(section.textContent).toContain("Reading the design…");
    release();
    await settle();
    expect(section.querySelector('[role="status"]')).toBeNull();

    // Each design is read once, at the revision the review names; a removed one is not read at all.
    expect(designs.reads).toEqual([{ projectId: "project-1", name: "emberfall", revision: 2 }, { projectId: "project-1", name: "sign-in", revision: 1 },
      { projectId: "project-1", name: "settings", revision: 4 }]);
    const [emberfall, signIn, removed, failed] = [...section.querySelectorAll<HTMLElement>(".review-designs__design")];
    expect(emberfall!.querySelector(".review-designs__title")?.textContent).toBe("Emberfall screens · revision 2");
    expect(emberfall!.textContent).toContain("Revision 3 was saved after the phase was submitted.");
    // The named screens draw in the review's order, read only, on the design's look.
    const drawn = (item: HTMLElement) => [...item.querySelectorAll<HTMLElement>("[data-screen]")].map(({ dataset }) => [dataset.screen, dataset.readOnly, dataset.font]);
    expect(drawn(emberfall!)).toEqual([["hud", "true", "rounded"], ["title", "true", "rounded"]]);
    expect(drawn(signIn!)).toEqual([["sign-in", "true", signInView().tokens.font]]);
    expect(removed!.textContent).toBe("Old menu · revision 2This design was removed after the phase was submitted.");
    expect(failed!.textContent).toContain("This design could not be read.");
    expect(failed!.querySelector("[data-screen]")).toBeNull();

    // A screen opens in Design mode, on that design and screen.
    const openLink = [...emberfall!.querySelectorAll("button")].find(({ textContent }) => textContent === "Open in Design mode")!;
    act(() => openLink.click());
    expect(open).toHaveBeenCalledWith("emberfall", "hud");
    expect(section.textContent).not.toContain("more screen");
  }, fixtures);

  await assertUICase("ADR-360 step 4: a design with many named screens draws two at first and the rest when asked", async () => {
    const screens = Array.from({ length: 5 }, (_, index) => ({ id: `screen-${index + 1}`, title: `Screen ${index + 1}`, content: [] }));
    const designs = new FakeProjectDesigns(new Map([["levels@1", emberfallView({ name: "levels", revision: 1, title: "Levels", screens })]]));
    const shown: WorkPlanReviewDesign[] = [{ name: "levels", title: "Levels", revision: 1, screens: screens.map(({ id, title }) => ({ id, title })) }];
    await act(async () => {
      root.render(<ReviewDesigns designs={shown} onLoadDesign={(name, revision, signal) => designs.read("project-1", name, signal, revision)} />);
    });
    await settle();
    const ids = () => [...container.querySelectorAll<HTMLElement>("[data-screen]")].map(({ dataset }) => dataset.screen);
    expect(ids()).toEqual(["screen-1", "screen-2"]);
    // Without a way to open Design mode, the screens show without the link.
    const links = () => [...container.querySelectorAll<HTMLButtonElement>("button.action-flyout__link")];
    expect(links().map(({ textContent }) => textContent)).toEqual(["Show 3 more screens"]);
    act(() => links()[0]!.click());
    expect(ids()).toEqual(["screen-1", "screen-2", "screen-3", "screen-4", "screen-5"]);
    expect(links()).toEqual([]);
  }, fixtures);

  await assertUICase("ADR-360 step 4: the chat's phase review reads each design through the design route at its revision, and opens it in Design mode", async () => {
    // The flyout and the design client load lazily; loading them first lets the reads settle within the test's turns.
    await import("../ChatActionFlyout.js");
    await import("../NativeToolPermissionPrompt.js");
    await import("../../client/project-designs.js");
    const view = emberfallView({ revision: 2 });
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL, init?: RequestInit) => {
      // The chat polls permissions independently of the phase review.
      if ((init?.method ?? "GET") === "GET" && url.href === "http://127.0.0.1:4317/projects/project-1/tool-permissions?includeAutoApprovals=1") {
        return Response.json({ requests: [], autoApprovals: [] });
      }
      requests.push(`${init?.method} ${url.pathname}${url.search} ${new Headers(init?.headers).get("X-Orchestra-Session")}`);
      if (url.pathname.endsWith("/execution-control")) return Response.json({ agentId: "lead", version: 0, paused: false, state: "running" });
      return new Response(JSON.stringify({ design: view }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const manager = { id: "lead", name: "Maya", role: "Project Manager", color: "#8f82ff" };
    const phase = { id: "title", number: 1, title: "Title screen", goal: "", doneWhen: [], gate: "human" as const, roundLimit: 3,
      status: "inReview" as const, rounds: 1, progress: { done: 1, total: 1 }, nodes: [] };
    const plan: WorkPlanProjection = { version: 4, goal: "A cozy dungeon crawler", guardrails: [], accepted: true, activeStageId: "title", waitingOnYou: [],
      progress: { done: 1, total: 1 }, phases: [phase], decisions: [],
      review: { stageId: "title", approvalId: "approval:plan:4", summary: "The title screen is built.", submittedAt: "2026-10-06T12:00:00.000Z",
        artifacts: [], criteria: [], designs: [{ name: "emberfall", title: "Emberfall screens", revision: 2, screens: [{ id: "title", title: "Title screen" }] }] } };
    const onOpenDesign = vi.fn();
    await act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend projectId="project-1"
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false} projectPlan={plan}
        commands={{ promote: vi.fn(), decideProjectPlan: vi.fn(),
          b: { serviceBaseUrl: "http://127.0.0.1:4317/", sessionAuthorization: "session-authorization-value", contractVersion: "1.0.0", serviceVersion: "dev", instanceId: "instance-1" } }}
        onOpenDesign={onOpenDesign} onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await settle();
    const flyout = container.querySelector<HTMLElement>(".action-flyout")!;
    const section = flyout.querySelector<HTMLElement>('[aria-label="Designed"]')!;
    expect(requests).toEqual(["GET /projects/project-1/agents/lead/execution-control session-authorization-value",
      "GET /projects/project-1/designs/emberfall?revision=2 session-authorization-value"]);
    expect([...section.querySelectorAll<HTMLElement>("[data-screen]")].map(({ dataset }) => dataset.screen)).toEqual(["title"]);
    // The designs come before what the phase's Tasks tried in the browser, and a screen opens Design mode there.
    act(() => [...section.querySelectorAll("button")].find(({ textContent }) => textContent === "Open in Design mode")!.click());
    expect(onOpenDesign).toHaveBeenCalledWith("emberfall", "title");
  }, fixtures);

  await assertUICase("ADR-360 step 5/UI-175/UI-123: a browser check names the design screen it compared with, and its larger view draws it beside the screenshot", async () => {
    const designs = new FakeProjectDesigns(new Map([["emberfall@2", emberfallView({ revision: 2 })]]));
    const kept = "a".repeat(64);
    const loadShot = async (sha256: string) => sha256 === kept ? new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }) : undefined;
    vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:title-screen"; static revokeObjectURL = vi.fn(); });
    const open = vi.fn();
    const design = { name: "emberfall", title: "Emberfall screens", revision: 2 };
    const checks: WorkPlanBrowserCheck[] = [
      { workItemId: "task-1", task: "Build the title screen", name: "Title screen of Designs/emberfall", outcome: "passed", details: "Clicked Play.",
        screenshots: [{ sha256: kept, name: "title.png" }], design: { ...design, screen: { id: "title", title: "Title screen" } } },
      { workItemId: "task-1", task: "Build the title screen", name: "Looks right", outcome: "passed", details: "Follows Designs/emberfall.", screenshots: [], design },
      { workItemId: "task-2", task: "Build the HUD", name: "Hearts", outcome: "failed", details: "No hearts.", screenshots: [],
        design: { ...design, screen: { id: "hearts", title: "Hearts" } } },
      { workItemId: "task-2", task: "Build the HUD", name: "Pause", outcome: "passed", details: "Escape pauses.", screenshots: [] },
    ];
    const render = (loadDesign?: LoadDesign) => act(async () => {
      root.render(<ReviewBrowserChecks checks={checks} onLoadScreenshot={loadShot} onLoadDesign={loadDesign} onOpenDesign={open} />);
    });
    await render((name, revision, signal) => designs.read("project-1", name, signal, revision));
    await settle();
    const rows = [...container.querySelectorAll<HTMLElement>(".browser-checks li")];
    // Each check says what it compared with, the screen or the design as a whole, at the review's revision; one citing none says nothing.
    expect(rows.map((row) => row.querySelector(".browser-checks__design")?.textContent ?? null)).toEqual([
      "Compared with Title screen in Emberfall screens · revision 2Open in Design mode", "Compared with Emberfall screens · revision 2Open in Design mode",
      "Compared with Hearts in Emberfall screens · revision 2Open in Design mode", null]);
    // A named screen gets a tile beside the screenshots; nothing is read until a larger view opens.
    expect(rows.map((row) => row.querySelector(".browser-checks__designed-tile")?.textContent ?? null)).toEqual([
      "As designedTitle screen", null, "As designedHearts", null]);
    expect(designs.reads).toEqual([]);
    act(() => rows[1]!.querySelector<HTMLButtonElement>(".browser-checks__design button")!.click());
    expect(open).toHaveBeenLastCalledWith("emberfall", undefined);

    // A screenshot opens beside the screen it was compared with, read at the review's revision and drawn read only.
    await act(async () => rows[0]!.querySelector<HTMLButtonElement>('button[aria-label="Open screenshot title.png"]')!.click());
    await settle();
    const viewer = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Screenshot of Title screen of Designs/emberfall"]')!;
    expect(viewer.querySelector("img")?.getAttribute("src")).toBe("blob:title-screen");
    expect([...viewer.querySelectorAll("figcaption")].map(({ textContent }) => textContent)).toEqual([
      "Title screen of Designs/emberfall · Passed · Build the title screen", "As designed: Title screen · Emberfall screens, revision 2 · Open in Design mode"]);
    expect([...viewer.querySelectorAll<HTMLElement>("[data-screen]")].map(({ dataset }) => [dataset.screen, dataset.readOnly])).toEqual([["title", "true"]]);
    expect(designs.reads).toEqual([{ projectId: "project-1", name: "emberfall", revision: 2 }]);
    // Opening Design mode from the larger view closes it first.
    act(() => viewer.querySelector<HTMLButtonElement>(".browser-checks__open-design")!.click());
    expect(open).toHaveBeenLastCalledWith("emberfall", "title");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // The tile opens the screen alone; a screen the revision lacks says so.
    await act(async () => rows[2]!.querySelector<HTMLButtonElement>(".browser-checks__designed-tile")!.click());
    await settle();
    const alone = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="As designed: Hearts"]')!;
    expect(alone.querySelector("img")).toBeNull();
    expect(alone.querySelector("[data-screen]")).toBeNull();
    expect(alone.textContent).toContain("This screen is not in that revision.");
    act(() => alone.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Without a design reader, the larger view says the design could not be read.
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>(".browser-checks__designed-tile")!.click());
    await settle();
    expect(document.body.querySelector('[role="dialog"][aria-label="As designed: Title screen"]')?.textContent).toContain("This design could not be read.");
  }, fixtures);
}
