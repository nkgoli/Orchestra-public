// Verifies explicit workspace navigation: right-panel views open beside the conversation, and a project's plan opens in Plan mode.
import { it, expect, vi } from "vitest";
import type { DeliveryPreviewClientPort, DeliveryPreviewProjection } from "../../core/delivery-preview.js";
import { DELIVERY_PREVIEW_TAB, WORK_HIERARCHY_TAB } from "../../core/workspace-tabs.js";
import { workspaceTabNavigation } from "../workspace-tab-navigation.js";
import { assertUICase } from "../../tests/scenario-case.js";

/** Navigation over recording ports; each call appends what it did, in order. */
function navigation(extra: Partial<Parameters<typeof workspaceTabNavigation>[0]> = {}) {
  const calls: string[] = [];
  const nav = workspaceTabNavigation({
    openTab: (tab) => calls.push(`open:${tab.id}`),
    openNewBrowser: () => calls.push("browser"),
    setCollapsed: (collapsed) => calls.push(`collapsed:${collapsed}`),
    showChat: () => calls.push("chat"),
    showWorkspace: () => calls.push("workspace"),
    launch: () => calls.push("launch"),
    plan: () => calls.push("plan"),
    map: () => calls.push("map"),
    start: (view, diagram) => calls.push(["start", view, diagram && `${diagram.kind}/${diagram.name}`].filter(Boolean).join(":")),
    ...extra,
  });
  return { calls, nav };
}

it("UI-133/159/171: workspace navigation opens views without dispatching work", async () => {
  await assertUICase("ADR-312: a right-panel view opens beside the conversation, leaving Code or Plan mode first", () => {
    const { calls, nav } = navigation();
    nav.openOutputFile("out/report.md");
    expect(calls).toEqual(["chat", "open:file:out/report.md", "collapsed:false"]);
    // A malformed coordinate changes nothing, not even the mode.
    const refused = navigation();
    refused.nav.openOutputFile("../outside.md");
    expect(refused.calls).toEqual([]);
  }, { before: [], after: [] });

  await assertUICase("ADR-312: Plan opens Plan mode whether or not a plan exists; Work opens in the right panel", () => {
    const planned = navigation();
    planned.nav.openPlan();
    expect(planned.calls).toEqual(["plan", "launch"]);
    // ADR-405: the Mind map step opens the same way, and a new project's starter opens it rather than toggling it.
    const mapped = navigation();
    mapped.nav.openMap();
    expect(mapped.calls).toEqual(["map", "launch"]);
    const started = navigation();
    started.nav.startPlan();
    expect(started.calls).toEqual(["start", "launch"]);
    // ADR-316 step 2: a diagram opened from the Code tab's Designs folder opens on its own kind's tab, with it chosen.
    const named = navigation();
    named.nav.startPlan("architecture", { kind: "architecture", name: "system" });
    expect(named.calls).toEqual(["start:architecture:architecture/system", "launch"]);
    const work = navigation();
    work.nav.openWork();
    expect(work.calls).toEqual(["chat", `open:${WORK_HIERARCHY_TAB.id}`, "collapsed:false", "launch"]);
  }, { before: [], after: [] });

  await assertUICase("UI-105/159: Preview opens beside the conversation and starts only an absent, stopped or failed session", async () => {
    const observed = (state: DeliveryPreviewProjection["state"]) => ({ projectId: "project-1", state, sessionGeneration: 1, files: [], logs: [] });
    const client = {
      observe: vi.fn(async () => observed("stopped")),
      start: vi.fn(async () => observed("starting")),
      restart: vi.fn(async () => observed("starting")),
      stop: vi.fn(async () => observed("stopped")),
    } satisfies DeliveryPreviewClientPort;
    const { calls, nav } = navigation({ preview: { client, projectId: "project-1" } });
    nav.openPreview();
    expect(calls).toEqual(["chat", `open:${DELIVERY_PREVIEW_TAB.id}`, "collapsed:false"]);
    await vi.waitFor(() => expect(client.start).toHaveBeenCalledWith("project-1"));
    client.observe.mockResolvedValueOnce(observed("ready"));
    navigation({ preview: { client, projectId: "project-1" } }).nav.openPreview();
    await vi.waitFor(() => expect(client.observe).toHaveBeenCalledTimes(2));
    expect(client.start).toHaveBeenCalledTimes(1);
  }, { before: [], after: [] });
});
