import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import NativeToolPermissionPrompt from "../NativeToolPermissionPrompt.js";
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
    expect(step.textContent).toContain("Verify study guides");
    expect(step.textContent).toContain("Working folder work");
    await act(async () => root.render(<NativeToolPermissionPrompt bootstrap={bootstrap} projectId="p" agents={[]}
      focusRequest={{ projectId: "p", kind: "permission", id: secondId }} />));
    expect(step.textContent).toContain("no longer waiting");
    expect(step.querySelector("pre")).toBeNull();
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(0);
    await act(async () => root.render(<NativeToolPermissionPrompt bootstrap={bootstrap} projectId="p" agents={[{ id: "codex", name: "Sleepy Pixel" }]} />));
    const allow = Array.from(step.querySelectorAll("button")).find(button => button.textContent === "Allow once");
    expect(allow).toBeDefined();
    await act(async () => allow?.click());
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
  } finally {
    await act(async () => root.unmount());
    step.remove();
    vi.unstubAllGlobals();
  }
}
