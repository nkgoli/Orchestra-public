import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import NativeToolPermissionPrompt from "../NativeToolPermissionPrompt.js";
import type { ProjectCockpitProjection, AgentActivityProjection, AgentActivityTask } from "@orchestra/schemas/wire";
import { AgentActivityRail } from "../AgentActivityRail.js";
import { ChatAgentWork } from "../ChatAgentWork.js";
import FactoryLiveAgents from "../FactoryLiveAgents.js";
import { ReportToolWaits, usePermissionActivity } from "../tool-permission-activity.js";
import { taskExecutionGroup } from "../task-execution.js";
import type { ConnectionBootstrap } from "../../shell/ports.js";

export async function verifyNativeToolPermissionContract(): Promise<void> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const step = document.createElement("div");
  document.body.append(step);
  const root = createRoot(step);
  const permissionId = "24dc9f97-0d42-4a6d-98fe-6df77dc3eb52";
  const secondId = "996ce6aa-59cc-4ca9-9097-a652e5c32292";
  const command = "Write-Output '<img src=x>'\n npm test";
  const owner = { agentId: "codex.sub-aaaaaaaaaaaa", workItemId: "task:a" };
  const prompt = { ...owner, tool: "Command", command, directory: "work", expiresAt: "2026-11-20T23:59:59.000Z" };
  const autoApproveAt = "2026-11-20T23:59:30.000Z";
  let autoApprovalEnabled = false;
  let secondPromptWaiting = false;
  const fetch = vi.fn((_url: URL, options?: RequestInit) => {
    if (options?.method === "POST") {
      if (_url.pathname.endsWith("/auto-approval/stop")) autoApprovalEnabled = false;
      if (options.body === JSON.stringify({ decision: "allowTurn" })) {
        autoApprovalEnabled = true;
        secondPromptWaiting = false;
      }
      return Promise.resolve(Response.json({ status: "recorded" }));
    }
    if (!secondPromptWaiting && !autoApprovalEnabled) return Promise.resolve(Response.json([{ ...prompt, permissionId }]));
    return Promise.resolve(Response.json({
      requests: secondPromptWaiting ? [{ ...prompt, permissionId: secondId, approveForTurn: true, autoApproveAt }] : [],
      autoApprovals: autoApprovalEnabled ? [{ ...owner, permissionId: secondId }] : [],
    }));
  });
  vi.stubGlobal("fetch", fetch);
  const bootstrap = { instanceId: "instance", serviceBaseUrl: "http://127.0.0.1:12345", sessionAuthorization: "local-session" } as ConnectionBootstrap;
  try {
    await act(async () => root.render(<NativeToolPermissionPrompt bootstrap={bootstrap} projectId="p"
      agents={[{ id: "codex", name: "Sleepy Pixel" }]} tasks={[{ id: "task:a", title: "Verify study guides" }]} />));
    expect(step.querySelector("pre")?.textContent).toBe(command);
    expect(step.querySelector("img")).toBeNull();
    expect(step.textContent).toContain("Sleepy Pixel");
    expect(step.textContent).toContain("Waiting Task · Verify study guides");
    expect(step.textContent).toContain("Independent Tasks can continue.");
    expect(step.textContent).not.toContain("Project approval is off");
    expect(step.textContent).toContain("Working folder work");
    await act(async () => root.render(<NativeToolPermissionPrompt bootstrap={bootstrap} projectId="p" agents={[]}
      focusRequest={{ projectId: "p", kind: "permission", id: secondId }} />));
    expect(step.textContent).toContain("no longer waiting");
    expect(step.querySelector("pre")).toBeNull();
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(0);
    await act(async () => root.render(<NativeToolPermissionPrompt bootstrap={bootstrap} projectId="p" agents={[{ id: "codex", name: "Sleepy Pixel" }]} />));
    const allow = Array.from(step.querySelectorAll("button")).find(button => button.textContent === "Allow once");
    expect(allow).toBeDefined();
    fetch.mockImplementationOnce(async () => Response.json({ status: "stale" }));
    await act(async () => allow?.click());
    expect(fetch.mock.calls.at(-1)?.[1]?.method).not.toBe("POST");
    expect(step.textContent).toContain("Your choice wasn’t applied");
    expect(step.querySelector("pre")?.textContent).toBe(command);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    const retry = Array.from(step.querySelectorAll("button")).find(button => button.textContent === "Allow once");
    expect(retry?.disabled).toBe(false);
    await act(async () => retry!.click());
    const last = fetch.mock.calls.at(-1);
    expect(last?.[0].pathname).toBe("/projects/p/tool-permissions/" + permissionId + "/decision");
    expect(last?.[1]?.headers).toMatchObject({ "Idempotency-Key": permissionId, "X-Orchestra-Session": "local-session" });
    expect(last?.[1]?.body).toBe(JSON.stringify({ decision: "allow" }));
    expect(step.querySelector("section")).toBeNull();
    expect(step.textContent).not.toContain("Approve for me");
    secondPromptWaiting = true;
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    const approve = Array.from(step.querySelectorAll("button")).find(button => button.textContent === "Allow this turn");
    expect(approve?.classList.contains("action-flyout__primary")).toBe(true);
    expect(step.textContent).not.toContain("Approve for this project");
    expect(step.querySelector("time")?.dateTime).toBe(autoApproveAt);
    expect(step.querySelector("time")?.textContent).toContain("Auto-approves at");
    expect(step.textContent).toContain("for the rest of this Task turn");
    await act(async () => approve?.click());
    const enable = fetch.mock.calls.find(([url, options]) => options?.method === "POST" && url.pathname.endsWith(secondId + "/decision"));
    expect(enable?.[1]?.body).toBe(JSON.stringify({ decision: "allowTurn" }));
    expect(step.textContent).toContain("Auto-approval on for Sleepy Pixel");
    const stop = Array.from(step.querySelectorAll("button")).find(button => button.textContent === "Stop auto-approval");
    expect(stop?.getAttribute("aria-label")).toContain("Stop auto-approval for Sleepy Pixel");
    await act(async () => stop?.click());
    expect(fetch.mock.calls.some(([url, options]) =>
      options?.method === "POST" && url.pathname.endsWith(secondId + "/auto-approval/stop"))).toBe(true);
    expect(step.querySelector("section")).toBeNull();

    // Older services have no grant field. A current service offers the persistent option only on eligible requests.
    let projectApproval = { enabled: false, version: 0 };
    let eligible = false;
    let waiting = true;
    const projection = () => Response.json({ requests: waiting ? [{ ...prompt, permissionId,
      ...(eligible ? { approveForTurn: true } : {}) }] : [], autoApprovals: [], projectApproval });
    fetch.mockClear();
    fetch.mockImplementation(async (_url, options) => {
      if (options?.method !== "POST") return projection();
      projectApproval = { enabled: !projectApproval.enabled, version: projectApproval.version + 1 };
      waiting = false;
      return Response.json(projectApproval);
    });
    const display = (key: string) => <NativeToolPermissionPrompt key={key} bootstrap={bootstrap} projectId="project-1"
      agents={[{ id: "codex", name: "Sleepy Pixel" }]} />;
    const button = (label: string) => Array.from(step.querySelectorAll("button")).find(item => item.textContent === label);
    await act(async () => root.render(display("project-1")));
    expect(button("Allow once")).toBeDefined();
    expect(step.textContent).toContain("Project approval is off.");
    expect(button("Approve for this project")).toBeUndefined();
    eligible = true;
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(button("Deny")).toBeDefined();
    expect(button("Allow this turn")).toBeDefined();
    expect(step.textContent).toContain("even after a restart");
    expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    // A poll may still have the old request and version when a project-wide approval takes effect.
    const stale = projection();
    let release!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => button("Approve for this project")!.click());
    await act(async () => release(stale));
    const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts()).toHaveLength(1);
    expect(posts()[0]![0].pathname).toBe("/projects/project-1/tool-permissions/project-approval");
    expect(posts()[0]![1]?.headers).toMatchObject({ "X-Orchestra-Session": "local-session", "Content-Type": "application/json" });
    expect(posts()[0]![1]?.body).toBe(JSON.stringify({ enabled: true, expectedVersion: 0 }));
    expect(button("Stop project approval")).toBeDefined();
    expect(button("Deny")).toBeUndefined();
    await act(async () => root.render(display("reopened")));
    expect(step.textContent).toContain("Task tool auto-approval is on for this project");
    expect(posts()).toHaveLength(1);
    await act(async () => button("Stop project approval")!.click());
    expect(posts()[1]![1]?.body).toBe(JSON.stringify({ enabled: false, expectedVersion: 1 }));
    expect(step.querySelector("section")).toBeNull();
    await verifyPermissionWaits(root, step, { ...bootstrap, sessionAuthorization: "s".repeat(48) });

    // A countdown ending is a display change only. The desktop never issues a decision.
    vi.useFakeTimers();
    const slot = document.createElement("div");
    step.after(slot);
    try {
      vi.setSystemTime(Date.parse(autoApproveAt) - 600_000);
      const clock = vi.fn(async () => Response.json({
        requests: [{ ...prompt, permissionId, approveForTurn: true, autoApproveAt }], autoApprovals: [],
        projectApproval: { enabled: false, version: 1 },
      }));
      vi.stubGlobal("fetch", clock);
      await act(async () => root.render(<NativeToolPermissionPrompt key="countdown" bootstrap={bootstrap} projectId="p"
        approvalSlot={slot} agents={[]} />));
      expect(step.textContent).toContain("Waiting Task · task:a");
      expect(step.querySelector('[role="timer"]')?.textContent).toContain("10:00 left");
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(step.querySelector('[role="timer"]')?.textContent).toContain("9:59 left");
      expect(clock).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.parse(autoApproveAt));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(step.querySelector('[role="timer"]')?.textContent).toContain("Checking status");
      clock.mockImplementation(async () => Response.json({
        requests: [{ ...prompt, permissionId }], autoApprovals: [], projectApproval: { enabled: true, version: 2 },
      }));
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(step.textContent).toContain("Project approval is on for eligible requests.");
      expect(step.querySelector("time")?.dateTime).toBe(prompt.expiresAt);
      expect(step.textContent).not.toContain("Auto-approves at");
      expect(clock.mock.calls.some((call: unknown[]) => (call[1] as RequestInit | undefined)?.method === "POST")).toBe(false);
    } finally {
      await act(async () => root.render(null));
      slot.remove();
      vi.useRealTimers();
    }
  } finally {
    await act(async () => root.unmount());
    step.remove();
    vi.unstubAllGlobals();
  }
}

/** The same active request labels the exact Task in Chat, Work and agent activity. */
async function verifyPermissionWaits(root: ReturnType<typeof createRoot>, step: HTMLElement, bootstrap: ConnectionBootstrap) {
  const owner = "codex.sub-aaaaaaaaaaaa";
  const sibling = "codex.sub-bbbbbbbbbbbb";
  const makeTask = (id: string, agentId: string): AgentActivityTask => ({
    id, key: id, title: "Produce " + id, state: "IN_PROGRESS", attention: "NORMAL", execution: "running",
    executionAgentId: agentId, control: { agentId, agentAttemptId: id + "-attempt", version: 1 },
    currentActivity: { label: "Running commands", occurredAt: "2026-11-20T23:59:58.000Z" },
  });
  const task = makeTask("task:a", owner);
  const activity: AgentActivityProjection = {
    asOfPosition: "1", rosterCount: 1, activeAgentCount: 1,
    agents: [{ agent: { id: "codex", name: "Sleepy Pixel", role: "Developer", color: "#123456" },
      status: "working", responsibility: "consultant", activeTaskCount: 2,
      control: { ...task.control!, workItemId: task.id },
      tasks: [makeTask("task:b", sibling), task], narrative: [], narrativeTruncated: false }],
  };
  const source = { loadedProjectId: "p", scope: { authorizationGeneration: "1" }, agentActivity: activity } as ProjectCockpitProjection;
  function Workspace({ chat = false }: { chat?: boolean }) {
    const { projection, report } = usePermissionActivity(source, bootstrap.instanceId, true);
    const current = projection.agentActivity!;
    const active = current.agents[0]!.tasks[1]!;
    return <ReportToolWaits.Provider value={report}>
      <FactoryLiveAgents agents={current.agents} onSelectAgent={() => {}} />
      <ChatAgentWork projection={current} />
      <span data-work>{taskExecutionGroup(active)}</span>
      {chat ? <NativeToolPermissionPrompt projectId="p" bootstrap={bootstrap} agents={[current.agents[0]!.agent]} />
        : <AgentActivityRail projection={current} selectedAgentId="codex" projectId="p" bootstrap={bootstrap} />}
    </ReportToolWaits.Provider>;
  }
  const prompt = { tool: "Command", agentId: owner, workItemId: task.id,
    expiresAt: new Date(Date.now() + 600_000).toISOString() };
  const first = { ...prompt, permissionId: "24dc9f97-0d42-4a6d-98fe-6df77dc3eb52", command: "Verify export" };
  const second = { ...prompt, permissionId: "996ce6aa-59cc-4ca9-9097-a652e5c32292", command: "Copy movie" };
  const old = { ...prompt, permissionId: "e638bc88-11dd-46b6-8281-f9dbc74a95f1", command: "Other owner", agentId: sibling };
  let requests = [old, first, second];
  const read = vi.fn(async (url: URL, init?: RequestInit) => {
    if (!url.pathname.includes("/tool-permissions")) return new Response(null, { status: 404 });
    if (init?.method === "POST") return Response.json({ status: "stale" });
    return Response.json(requests);
  });
  vi.stubGlobal("fetch", read);
  const button = (label: string) => [...step.querySelectorAll("button")].find(item => item.textContent === label);
  const refresh = async () => { await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); };
  const strip = () => step.querySelector(".chat-agent-work__strip")!;
  await act(async () => root.render(<Workspace />));
  expect(step.querySelector(".agent-activity-rail__status")?.textContent).toContain("Waiting for approval");
  expect(step.querySelector(".agent-activity-rail__turn-control")?.textContent).toContain("is waiting for approval");
  expect(step.querySelector(".agent-activity-rail__status.is-running")).toBeNull();
  expect(step.querySelector('[aria-label="Sleepy Pixel, Waiting for approval"]')).not.toBeNull();
  expect(step.querySelector("pre")?.textContent).toBe(first.command);
  expect(read.mock.calls.filter(([url]) => url.pathname.endsWith("/tool-permissions"))).toHaveLength(1);
  expect(step.textContent).toContain("1 of 2");
  expect(strip().textContent).toContain("Waiting for approval");
  expect(strip().textContent).not.toContain("Running commands");
  expect(strip().querySelector(".chat-progress__spinner")).toBeNull();
  expect(step.querySelector("[data-work]")?.textContent).toBe("waitingOnYou");
  expect(step.querySelector('[aria-label="Agent work"]')?.textContent).toContain("Produce task:b — Working");
  await act(async () => button("Allow once")!.click());
  expect(step.querySelector("pre")?.textContent).toBe(first.command);
  expect(step.textContent).toContain("Your choice wasn’t applied");
  expect(step.textContent).toContain("1 of 2");
  requests = [old, second];
  await refresh();
  expect(step.textContent).not.toContain("Your choice wasn’t applied");
  expect(step.querySelector("pre")?.textContent).toBe(second.command);
  expect(strip().textContent).toContain("Waiting for approval");
  requests = [old];
  await refresh();
  expect(step.querySelector("pre")).toBeNull();
  expect(strip().textContent).toContain("Running commands");
  expect(step.querySelector(".agent-activity-rail__status.is-running")).not.toBeNull();
  expect(step.querySelector("[data-work]")?.textContent).toBe("running");
  requests = [first];
  await act(async () => root.render(<Workspace chat />));
  expect(strip().textContent).toContain("Waiting for approval");
  requests = [];
  await refresh();
  expect(strip().textContent).toContain("Working");
  expect(read.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
}
