/** FR-REMOTE-010/UI-174: exercised by the existing live-cockpit scenario, without a new scenario registration. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { RemoteChatAgentProgress, RemoteChatProjection, RemoteChatRequest } from "@orchestra/schemas/wire/remote-chat";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";
import { RemoteChatClient } from "../client.js";
import { RemoteChatApp } from "../RemoteChatApp.js";
import { RemoteDecisions } from "../RemoteDecisions.js";
import { RemoteAgentProgress } from "../RemoteAgentProgress.js";
import { consumePairingFragment, pairingTokenFromInput } from "../pairing.js";
import styles from "../remote-chat.css?raw";
import { verifyChatImageTransport } from "../../client/tests/chat-images.cases.js";

const sessionToken = `session_${"s".repeat(40)}`;
const pairingToken = `pairing_${"p".repeat(40)}`;
const expiresAt = Date.now() + 60 * 60 * 1000;
const target = { sessionId: "session-one", computerId: "computer-one", installationId: "installation-one", projectId: "project-one", expiresAt };
const snapshot = (): RemoteChatProjection => ({ loadedProjectId: target.projectId, projectName: "Phone project", projectRevision: 2, active: true,
  scope: { organization: "Owner", environment: "Development", projectId: target.projectId, projectName: "Phone project", dataClassification: "internal", authorizationGeneration: "auth-one" },
  selectedChannelId: "main-chat", selectedChannelVersion: 4, committed: [{ kind: "message", eventId: "event-one", channelId: "main-chat",
    committedAt: "2026-10-03T18:00:00Z", reconcilesProvisionalIds: [], messageId: "message-one", author: { kind: "human", displayName: "You" }, body: "A real request" }],
  provisional: [], managerCommunication: { state: "ready", observedAt: "2026-10-03T18:00:00Z" },
  mainAgent: { id: "main-agent", name: "Agent", status: "ready" }, agentQuestions: [],
});

function gateway(options: { online?: boolean; command?: (request: RemoteChatRequest) => Response; projection?: RemoteChatProjection } = {}) {
  const calls: { path: string; init?: RequestInit; request?: RemoteChatRequest }[] = [];
  let sequence = 0;
  const client = new RemoteChatClient(async (input, init) => {
    const path = String(input);
    const request = path.endsWith("/requests") ? JSON.parse(String(init?.body)) as RemoteChatRequest : undefined;
    calls.push({ path, init, request });
    if (path.endsWith("/sessions")) return Response.json(init?.method === "DELETE" ? { revoked: true } : { ...target, sessionToken });
    if (path.endsWith("/connection")) return Response.json({ computerId: target.computerId, installationId: target.installationId,
      projectId: target.projectId, expiresAt, online: options.online !== false });
    if (request?.operation === "snapshot") return Response.json({ requestId: request.requestId, status: 200, body: { version: 1, projection: options.projection ?? snapshot() } });
    if (request === undefined) throw new Error("Unexpected gateway request");
    if (options.command) return options.command(request);
    return Response.json({ requestId: request.requestId, status: 200, body: { accepted: true, channelVersion: 5 } });
  }, () => `request-${++sequence}`);
  return { client, calls };
}

/** One inherited scenario checks transport safety and the phone's real command/presentation behavior. */
export async function verifyRemoteChatContract(): Promise<void> {
  await verifyChatImageTransport();
  await assertUICase("FR-REMOTE-010: browser uses same-origin bound fetch, scoped memory authorization and no persistent storage", async () => {
    localStorage.clear(); sessionStorage.clear();
    const fetch = stubBrowserFetch((path, init) => path.endsWith("/sessions") ? Response.json({ ...target, sessionToken })
      : path.endsWith("/connection") ? Response.json({ computerId: target.computerId, installationId: target.installationId, projectId: target.projectId, expiresAt, online: true })
      : Response.json({ requestId: (JSON.parse(String(init?.body)) as RemoteChatRequest).requestId, status: 200, body: { version: 1, projection: snapshot() } }));
    const client = new RemoteChatClient();
    await client.pair(pairingToken); await client.connection(); await client.snapshot();
    expect(fetch.urls).toEqual(["/remote-chat/v1/sessions", "/remote-chat/v1/connection", "/remote-chat/v1/requests"]);
    expect(fetch.inits[1]).toMatchObject({ mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store", headers: { Authorization: `Bearer ${sessionToken}` } });
    expect(client.target).not.toHaveProperty("sessionToken");
    expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
  }, { before: [], after: [() => vi.unstubAllGlobals(), () => localStorage.clear(), () => sessionStorage.clear()] });

  await assertUICase("FR-REMOTE-010: offline refuses without a queue and lost or invalid receipts never replay", async () => {
    const offline = gateway({ online: false }); await offline.client.pair(pairingToken); await offline.client.connection();
    await expect(offline.client.command("send", { content: "No queue", expectedVersion: 4 })).rejects.toThrow("COMPUTER_OFFLINE");
    expect(offline.calls.filter(({ request }) => request?.operation === "send")).toHaveLength(0);
    for (const command of [() => { throw new TypeError("Network gone"); }, (request: RemoteChatRequest) => Response.json({ requestId: request.requestId, status: 200, body: { accepted: true } }),
      () => Response.json({ requestId: "another-session-receipt", status: 200, body: { accepted: true, messageId: "forged" } })]) {
      const context = gateway({ command }); await context.client.pair(pairingToken); await context.client.connection();
      await expect(context.client.command("send", { content: "Do once", expectedVersion: 4 })).rejects.toMatchObject({ uncertain: true });
      expect(context.calls.filter(({ request }) => request?.operation === "send")).toHaveLength(1);
      const sent = context.calls.find(({ request }) => request?.operation === "send")!.request!;
      expect(sent.payload).toMatchObject({ content: "Do once", expectedVersion: 4, idempotencyKey: expect.any(String) });
      expect(sent.payload).not.toHaveProperty("projectId");
    }
  }, { before: [], after: [] });

  await assertUICase("FR-REMOTE-010: cross-project snapshot and expired session cannot authorize a command", async () => {
    const context = gateway({ projection: { ...snapshot(), loadedProjectId: "other-project",
      scope: { ...snapshot().scope, projectId: "other-project" } } });
    await context.client.pair(pairingToken); await context.client.connection();
    await expect(context.client.snapshot()).rejects.toThrow("SESSION_SCOPE_MISMATCH");
    await expect(context.client.command("send", { content: "wrong target", expectedVersion: 4 })).rejects.toThrow("COMPUTER_OFFLINE");
    const expired = new RemoteChatClient(async () => Response.json({ ...target, sessionToken }), undefined, () => expiresAt + 1);
    await expect(expired.pair(pairingToken)).rejects.toThrow("SESSION_EXPIRED"); expect(expired.target).toBeUndefined();
  }, { before: [], after: [] });

  await assertUICase("UI-174: pairing fragment is erased before use and pasted links cannot select another gateway", () => {
    const replaceState = vi.fn();
    expect(consumePairingFragment({ hash: `#pairingToken=${pairingToken}`, pathname: "/chat.html", search: "" }, { replaceState })).toBe(pairingToken);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/chat.html");
    expect(pairingTokenFromInput(`https://gateway.example/chat.html#pairingToken=${pairingToken}`, "https://gateway.example")).toBe(pairingToken);
    expect(() => pairingTokenFromInput(`https://another.example/#pairingToken=${pairingToken}`, "https://gateway.example")).toThrow();
    consumePairingFragment({ hash: "#unrecognized-private-content", pathname: "/chat.html", search: "" }, { replaceState });
    expect(replaceState).toHaveBeenCalledTimes(2);
  }, { before: [], after: [] });

  await assertUICase("FR-REMOTE-010: gateway AUTHENTICATION_REQUIRED becomes revoked access and prevents mutation", async () => {
    const calls: string[] = [];
    const client = new RemoteChatClient(async (input) => { calls.push(String(input));
      return String(input).endsWith("/sessions") ? Response.json({ ...target, sessionToken })
        : Response.json({ code: "AUTHENTICATION_REQUIRED", status: 401, retryable: false }, { status: 401 }); });
    await client.pair(pairingToken);
    await expect(client.connection()).rejects.toMatchObject({ code: "SESSION_UNAUTHORIZED" });
    await expect(client.command("send", { content: "blocked", expectedVersion: 4 })).rejects.toThrow("COMPUTER_OFFLINE");
    expect(calls).toEqual(["/remote-chat/v1/sessions", "/remote-chat/v1/connection"]);
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
    try {
      await act(async () => root.render(<RemoteChatApp client={client} initialPairingToken={pairingToken} />));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(container.textContent).toContain("Access revoked");
      expect(container.textContent).toContain("Create a new pairing link");
    } finally { await act(async () => root.unmount()); container.remove(); }
  }, { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-174: existing question and phase decision carry displayed versions and identifiers without optimistic completion", async () => {
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container); const run = vi.fn(async () => true);
    const projection = { ...snapshot(), agentQuestions: [{ questionId: "question-one", messageId: "question-message", question: "Ready to continue?", choices: ["Yes"], askedAt: "2026-10-03T18:00:00Z" }] };
    try {
      await act(async () => root.render(<RemoteDecisions projection={projection} disabled={false} run={run} />));
      await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Skip")!.click());
      expect(run).toHaveBeenCalledWith("question", { questionId: "question-one", answer: { kind: "skip" } });
      expect(container.textContent).toContain("Ready to continue?");
      const review = { stageId: "stage-one", approvalId: "approval-one", summary: "Review this phase.", submittedAt: "2026-10-03T18:00:00Z", artifacts: [], criteria: [] };
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review } }} disabled={false} run={run} />));
      await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Approve phase")!.click());
      expect(run).toHaveBeenLastCalledWith("decision", { kind: "stage", expectedVersion: 9, stageId: "stage-one", approvalId: "approval-one", decision: "approve" });
      expect(container.textContent).toContain("Review this phase.");
      expect(container.textContent).not.toContain("Tested in the browser");
      // ADR-350: the phase's browser checks appear as the subagents' own words; screenshots stay on the computer.
      const browserChecks = [
        { workItemId: "task-one", task: "Build the start screen", name: "Start a run", outcome: "passed" as const, details: "It loaded.",
          screenshots: [{ sha256: "a".repeat(64), name: "start.png" }] },
        { workItemId: "task-one", task: "Build the start screen", name: "Pause menu", outcome: "notRun" as const, details: "No time left.", screenshots: [] },
        // ADR-360 step 5: a check names the design screen it compared with, or the design as a whole; the computer draws them side by side.
        { workItemId: "task-two", task: "Build the title screen", name: "Title screen of Designs/emberfall", outcome: "passed" as const, details: "Clicked Play.",
          screenshots: [], design: { name: "emberfall", title: "Emberfall screens", revision: 2, screen: { id: "title", title: "Title screen" } } },
        { workItemId: "task-two", task: "Build the title screen", name: "Looks right", outcome: "failed" as const, details: "Follows Designs/emberfall.",
          screenshots: [], design: { name: "emberfall", title: "Emberfall screens", revision: 2 } },
      ];
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review: { ...review, browserChecks } } }}
        disabled={false} run={run} />));
      expect(container.textContent).toContain("Tested in the browser, as the subagents report:");
      expect(Array.from(container.querySelectorAll("li")).map((item) => item.textContent)).toEqual([
        "Passed: Start a run (Build the start screen)", "Not run: Pause menu (Build the start screen)",
        "Passed: Title screen of Designs/emberfall (Build the title screen), compared with Title screen in Emberfall screens, revision 2",
        "Failed: Looks right (Build the title screen), compared with Emberfall screens, revision 2"]);
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).not.toContain("Designed");
      // ADR-360 step 4: the designs the phase built from, in words; Design mode on the computer draws them.
      const designs = [
        { name: "emberfall", title: "Emberfall screens", revision: 2, screens: [{ id: "title", title: "Title screen" }, { id: "hud", title: "In-game HUD" }],
          latestRevision: 3 },
        { name: "old-menu", title: "Old menu", revision: 1, screens: [{ id: "menu", title: "Menu" }], removed: true as const },
        { name: "sign-in", title: "Sign in", revision: 4, screens: [{ id: "sign-in", title: "Sign in" }] },
      ] as const;
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review: { ...review, designs: [...designs] } } }}
        disabled={false} run={run} />));
      expect(container.textContent).toContain("Designed, as the phase cites it:");
      expect(Array.from(container.querySelectorAll("li")).map((item) => item.textContent)).toEqual([
        "Emberfall screens, revision 2: Title screen, In-game HUD. Revision 3 was saved since.", "Old menu, revision 1: Menu. It was removed since.",
        "Sign in, revision 4: Sign in."]);
      // ADR-352: what the phase spent and the forecast for the next, in words, above the decision.
      const spend = {
        phase: { requestCount: 4, totalTokens: 4_200, costUsd: "0.420000", costProvenance: "providerReported" as const, taskCount: 3 },
        next: { stageId: "polish", plannedTasks: 4, status: "forecast" as const, confidence: "medium" as const, tokens: { expected: 5_280, low: 4_800, high: 5_600 },
          costUsd: { expected: "0.528000", low: "0.480000", high: "0.560000" }, perTask: { tokens: 1_320, costUsd: "0.132000" },
          costProvenance: "providerReported" as const, basis: { stageIds: ["levels"], plannedTasks: 5, totalTokens: 6_600, costUsd: "0.660000" } },
      };
      const spendLines = () => Array.from(container.querySelectorAll(".remote-chat__spend")).map((line) => line.textContent);
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review: { ...review, spend } } }}
        disabled={false} run={run} />));
      expect(spendLines()).toEqual(["This phase spent $0.42.", "Forecast for the next phase: about $0.53 ($0.48–$0.56) for 4 planned tasks, medium confidence."]);
      const { costUsd: _reported, ...unpriced } = spend.next;
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review: { ...review, spend: {
        phase: { ...spend.phase, costUsd: null, costProvenance: "unknown" as const }, next: { ...unpriced, perTask: { tokens: 1_320 } } } } } }}
        disabled={false} run={run} />));
      expect(spendLines()).toEqual(["This phase spent 4.2K tokens; its cost was not reported.",
        "Forecast for the next phase: about 5.28K tokens (4.8K–5.6K) for 4 planned tasks, medium confidence."]);
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review: { ...review, spend: {
        phase: spend.phase, next: { stageId: "polish", plannedTasks: 0, status: "noPlannedTasks" as const } } } } }} disabled={false} run={run} />));
      expect(spendLines()).toEqual(["This phase spent $0.42.", "No forecast for the next phase: it has no planned tasks yet."]);
      // ADR-359: two phases waiting for review each get a card, decided on its own.
      const second = { ...review, stageId: "stage-two", approvalId: "approval-two", summary: "Review the other phase." };
      // A routine One shot review is processed on the computer. Only the other review needs an answer.
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review, reviews: [review, second] },
        humanWaitDefaults: [{ kind: "review", id: review.approvalId, decidesAt: review.submittedAt, immediate: true }] }} disabled={false} run={run} />));
      expect(container.querySelector("#remote-pending-response")).toBeNull();
      expect(container.textContent).not.toContain(review.summary);
      expect(container.textContent).toContain(second.summary);
      await act(async () => root.render(<RemoteDecisions projection={{ ...snapshot(), planDecisionContext: { version: 9, review, reviews: [review, second] } }}
        disabled={false} run={run} />));
      const pending = container.querySelector<HTMLSelectElement>("#remote-pending-response")!;
      expect(Array.from(pending.options).map((option) => option.textContent)).toEqual(["Phase review · Review this phase.", "Phase review · Review the other phase."]);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(pending, "stage:approval-two");
        pending.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>(".remote-chat__decisions > div:not([hidden]) button"))
        .find((button) => button.textContent === "Approve phase")!.click());
      expect(run).toHaveBeenLastCalledWith("decision", { kind: "stage", expectedVersion: 9, stageId: "stage-two", approvalId: "approval-two", decision: "approve" });
    } finally { await act(async () => root.unmount()); container.remove(); }
  }, { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-174: questions come first and typed or choice answers retain drafts through polling, navigation and refusal", async () => {
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container); const run = vi.fn(async () => false);
    const review = { stageId: "stage-one", approvalId: "approval-one", summary: "Review this phase.", submittedAt: "2026-10-03T18:00:00Z", artifacts: [], criteria: [] };
    const projection: RemoteChatProjection = { ...snapshot(), planDecisionContext: { version: 9, review }, agentQuestions: [
      { questionId: "question-one", messageId: "question-message-one", question: "Which direction?", choices: ["A", "B"], askedAt: "2026-10-03T18:00:00Z" },
      { questionId: "question-two", messageId: "question-message-two", question: "What should we keep?", askedAt: "2026-10-03T18:01:00Z" },
    ] };
    const visibleCard = () => container.querySelector(".remote-chat__decisions > div:not([hidden])")!;
    const changeText = async (value: string) => act(async () => {
      const field = visibleCard().querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const selectResponse = async (value: string) => act(async () => {
      const field = container.querySelector("#remote-pending-response") as HTMLSelectElement;
      field.value = value; field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const answer = () => Array.from(visibleCard().querySelectorAll("button")).find((button) => button.textContent === "Answer")!;
    try {
      await act(async () => root.render(<RemoteDecisions projection={projection} disabled={false} run={run} />));
      expect((container.querySelector("#remote-pending-response") as HTMLSelectElement).value).toBe("question:question-one");
      expect(visibleCard().textContent).toContain("Which direction?");
      expect(answer().disabled).toBe(true);
      await changeText("Keep the draft for A");
      await act(async () => {
        const field = visibleCard().querySelector("select")!;
        field.value = "A"; field.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await selectResponse("question:question-two"); await changeText("Keep existing files");
      await act(async () => answer().click());
      expect(run).toHaveBeenLastCalledWith("question", { questionId: "question-two", answer: { kind: "text", text: "Keep existing files" } });
      await selectResponse("question:question-one");
      await act(async () => root.render(<RemoteDecisions projection={{ ...projection, selectedChannelVersion: 5 }} disabled={false} run={run} />));
      expect(visibleCard().querySelector("textarea")!.value).toBe("Keep the draft for A");
      expect(visibleCard().querySelector("select")!.value).toBe("A");
      await act(async () => answer().click());
      expect(run).toHaveBeenLastCalledWith("question", { questionId: "question-one", answer: { kind: "choice", choice: "A", note: "Keep the draft for A" } });
      expect(visibleCard().querySelector("textarea")!.value).toBe("Keep the draft for A");
      await act(async () => root.render(<RemoteDecisions projection={projection} disabled={true} run={run} />));
      expect(answer().disabled).toBe(true); expect(visibleCard().querySelector("textarea")!.disabled).toBe(true);
      await act(async () => answer().click()); expect(run).toHaveBeenCalledTimes(2);
      await selectResponse("question:question-two");
      expect(visibleCard().querySelector("textarea")!.value).toBe("Keep existing files");
      await act(async () => root.render(<RemoteDecisions projection={{ ...projection, agentQuestions: [] }} disabled={false} run={run} />));
      expect(container.querySelector("#remote-pending-response")).toBeNull();
      expect(visibleCard().textContent).toContain("Review this phase.");
    } finally { await act(async () => root.unmount()); container.remove(); }
  }, { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-165/174: agent progress preserves service counts, profile and Task order, observed statuses and public activity", async () => {
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
    const projection: RemoteChatAgentProgress = { asOfPosition: "12", rosterCount: 2, activeAgentCount: 1, agents: [
      { id: "worker-z", name: "Zeta", color: "#8957e5", role: "Developer", responsibility: "consultant", status: "working", activeTaskCount: 2,
        tasks: [
          { id: "task-two", key: "T-2", title: "Write the requested change", state: "IN_PROGRESS", attention: "NORMAL", execution: "running" },
          { id: "task-one", key: "T-1", title: "Check existing files", state: "IN_PROGRESS", attention: "NEEDS_INPUT", execution: "queued" },
        ], narrative: [{ narrativeId: "note-one", committedAt: "2026-10-03T18:00:00Z", source: "taskChat", body: "All complete, according to my note." }],
        narrativeTruncated: true,
        liveStream: [{ streamId: "tool-one", committedAt: "2026-10-03T18:01:00Z", kind: "toolActivity", body: "Inspecting the module", status: "working",
          workItemId: "task-two", agentId: "worker-z.sub-123", truncated: true }],
      },
      { id: "manager-a", name: "Alpha", role: "Lead", responsibility: "manager", status: "responding", activeTaskCount: 0,
        tasks: [], narrative: [], narrativeTruncated: false },
    ] };
    try {
      await act(async () => root.render(<RemoteAgentProgress projection={projection} stale={false} />));
      expect(container.textContent).toContain("1 active agent profiles · 2 agent profiles");
      expect(Array.from(container.querySelectorAll(".remote-chat__agent-identity strong"), (node) => node.textContent)).toEqual(["Zeta", "Alpha"]);
      const agents = Array.from(container.querySelectorAll<HTMLDetailsElement>(".remote-chat__agent"));
      expect(agents.every((agent) => !agent.open)).toBe(true);
      expect(agents[0]!.querySelector("summary")!.textContent).toBe("ZetaWorking");
      expect((agents[0]!.querySelector(".remote-chat__agent-dot") as HTMLElement).style.getPropertyValue("--agent-color")).toBe("#8957e5");
      expect((agents[1]!.querySelector(".remote-chat__agent-dot") as HTMLElement).style.getPropertyValue("--agent-color")).toBe("");
      expect(container.textContent).toContain("Subagent profile · Developer");
      expect(container.textContent).toContain("2 active Tasks");
      expect(Array.from(container.querySelectorAll(".remote-chat__agent-tasks strong"), (node) => node.textContent)).toEqual(["Write the requested change", "Check existing files"]);
      expect(container.textContent).toContain("T-2 · In progress · Running");
      expect(container.textContent).toContain("T-1 · In progress · Queued · Needs input");
      expect(container.querySelector("[data-status='working']")!.textContent).toBe("Working");
      expect(container.textContent).not.toContain("All complete, according to my note.");
      expect(container.textContent).toContain("Inspecting the module");
      expect(container.textContent).toContain("Task T-2 · worker-z.sub-123");
      expect(container.textContent).toContain("Update truncated · view it on your computer.");
      expect(container.textContent).toContain("Activity shortened · view full activity on your computer.");
      expect(container.querySelector("progress, iframe, img")).toBeNull();
      expect(new Set(Array.from(container.querySelectorAll("button"), (button) => button.getAttribute("aria-label")))).toEqual(new Set(["Copy full text"]));
      await act(async () => root.render(<RemoteAgentProgress projection={{ ...projection, agents: [{ ...projection.agents[0]!, liveStream: [] }, projection.agents[1]!] }} stale={true} />));
      expect(container.textContent).toContain("Last received progress · waiting for your computer.");
      expect(container.textContent).toContain("All complete, according to my note.");
      expect(container.querySelector("[data-status='working']")!.textContent).toBe("Working");
      await act(async () => root.render(<RemoteAgentProgress projection={{ ...projection, rosterCount: 0, activeAgentCount: 0, agents: [] }} stale={false} />));
      expect(container.textContent).toContain("No agent activity is available yet.");
      expect(container.textContent).toContain("0 active agent profiles · 0 agent profiles");
    } finally { await act(async () => root.unmount()); container.remove(); }
  }, { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-174: a Manager-owned Task control leaves phone chat available without steering or stopping the Task", async () => {
    for (const control of [
      { agentId: "main-agent.sub-467c4ccb86bc", agentAttemptId: "local-task-attempt", workItemId: "task:owned-work", version: 1 as const },
      { agentId: "main-agent", agentAttemptId: "direct-task-attempt", workItemId: "task:direct-work", version: 1 as const },
      { agentId: "another-agent", agentAttemptId: "foreign-turn", version: 1 as const },
    ]) {
      const projection: RemoteChatProjection = { ...snapshot(), mainAgent: { id: "main-agent", name: "Agent", status: "working", control } };
      const context = gateway({ projection });
      const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
      try {
        await act(async () => { root.render(<RemoteChatApp client={context.client} initialPairingToken={pairingToken} />); });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        const textarea = container.querySelector<HTMLTextAreaElement>("#remote-message")!;
        expect(textarea.disabled).toBe(false);
        expect(container.querySelector(".remote-chat__stop")).toBeNull();
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "A new message for the Agent");
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const send = container.querySelector<HTMLButtonElement>(".remote-chat__send")!;
        expect(send.disabled).toBe(false);
        await act(async () => send.click());
        const sent = context.calls.filter(({ request }) => request?.operation === "send");
        expect(sent).toHaveLength(1);
        expect(sent[0]!.request!.payload).toEqual({ content: "A new message for the Agent", expectedVersion: 4, idempotencyKey: expect.any(String) });
        expect(textarea.value).toBe("");
        expect(context.calls.some(({ request }) => request?.operation === "stop")).toBe(false);
        expect(projection.mainAgent!.control).toBe(control);
      } finally { await act(async () => root.unmount()); container.remove(); }
    }
  }, { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)], after: [() => vi.unstubAllGlobals()] });

  await assertUICase("UI-174: fixed phone target, accessible controls, offline Stop refusal and no terminal/workspace surfaces", async () => {
    const questionId = `question:${"a".repeat(32)}`;
    const projection: RemoteChatProjection = { ...snapshot(), mainAgent: { id: "main-agent", name: "Agent", status: "responding" as const,
      control: { agentAttemptId: "attempt-one", version: 1 as const } },
      committed: [...snapshot().committed, { kind: "message", eventId: "event-two", channelId: "main-chat", committedAt: "2026-10-03T18:01:00Z",
        reconcilesProvisionalIds: [], messageId: "message-two", body: "Working on it.", author: { kind: "agent", displayName: "Agent",
          attribution: { logicalAgentId: "main-agent", logicalRole: "Agent", attemptNumber: 1, executor: "Codex", executionLocation: "local" } } }],
      agentQuestions: [{ questionId, messageId: "question-message", question: "May I continue?", choices: ["Continue", "Wait"], askedAt: "2026-10-03T18:00:00Z" }],
      agentProgress: { asOfPosition: "12", rosterCount: 2, activeAgentCount: 2, agents: [{ id: "worker-one", name: "Worker", role: "Developer", responsibility: "consultant" as const,
        status: "working" as const, activeTaskCount: 1, tasks: [{ id: "task-one", key: "T-1", title: "Requested work", state: "IN_PROGRESS" as const,
          attention: "NORMAL" as const, execution: "running" as const }], narrative: [], narrativeTruncated: false },
        { id: "main-agent", name: "Agent", color: "#8957e5", role: "Lead", responsibility: "manager" as const, status: "responding" as const,
          activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false }] },
    };
    const context = gateway({ projection, command: (request) => Response.json({ requestId: request.requestId, status: 200,
      body: request.operation === "stop" ? { accepted: true, control: { agentId: "main-agent", agentAttemptId: "attempt-one", version: 1, state: "interruptRequested" } }
        : request.operation === "question" ? { accepted: true, messageId: "answer-message" } : { accepted: true, channelVersion: 5 } }) });
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
    try {
      await act(async () => { root.render(<RemoteChatApp client={context.client} initialPairingToken={pairingToken} />); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(container.textContent).toContain("Phone project"); expect(container.textContent).toContain("computer-one");
      expect(container.querySelector("[aria-label='Agent progress']")!.textContent).toContain("Worker");
      // The paired page reads like Project Chat.
      const pairedHeader = container.querySelector("header[aria-label='Paired target']")!;
      expect(pairedHeader.querySelector("h1")!.textContent).toBe("Phone project");
      expect(pairedHeader.querySelector(".remote-chat__computer")!.textContent).toBe("computer-one");
      expect(pairedHeader.querySelector("[role='status']")!.textContent).toBe("Connected");
      const mine = container.querySelector(".remote-chat__message[data-human='true']")!;
      expect(mine.querySelector("header")!.className).toBe("sr-only");
      expect(mine.querySelector(".remote-chat__avatar")).toBeNull();
      const reply = container.querySelector(".remote-chat__message[data-human='false']")!;
      const avatar = reply.querySelector<HTMLElement>(".remote-chat__avatar")!;
      expect(avatar.textContent).toBe("A");
      expect(avatar.getAttribute("aria-hidden")).toBe("true");
      expect(avatar.style.getPropertyValue("--agent-color")).toBe("#8957e5");
      expect(reply.querySelector("time")!.getAttribute("dateTime")).toBe("2026-10-03T18:01:00Z");
      expect(reply.querySelector("time")!.textContent).not.toContain("UTC");
      // ADR-348: the same quiet progress line as Project Chat, above the message box, not a card in the conversation.
      const line = container.querySelector(".remote-chat__composer > .chat-progress")!;
      expect(line.querySelector("[role='status']")!.textContent).toBe("Agent is working");
      expect(line.querySelector(".chat-progress__step")!.textContent).toBe("Working on your request");
      expect(container.querySelector(".remote-chat__conversation .chat-progress, .factory-chat__manager-execution")).toBeNull();
      // Following the newest message scrolls past the pinned message box.
      expect(container.querySelector(".remote-chat__composer")!.nextElementSibling?.tagName).toBe("DIV");
      expect(container.textContent).toContain("May I continue?");
      await act(async () => {
        const choice = container.querySelector(`[id='remote-decision-question-${questionId}-choice']`) as HTMLSelectElement;
        choice.value = "Continue"; choice.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Answer")!.click());
      expect(context.calls.find(({ request }) => request?.operation === "question")?.request?.payload).toMatchObject({ questionId,
        answer: { kind: "choice", choice: "Continue" }, idempotencyKey: expect.any(String) });
      expect(container.querySelector("label[for='remote-message']")).not.toBeNull();
      const send = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Send request")!;
      expect(send.disabled).toBe(true);
      const textarea = container.querySelector("#remote-message") as HTMLTextAreaElement;
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Please work on this"); textarea.dispatchEvent(new Event("input", { bubbles: true })); });
      expect(send.disabled).toBe(false);
      await act(async () => send.click());
      expect(context.calls.find(({ request }) => request?.operation === "send")?.request?.payload).toMatchObject({ content: "Please work on this", expectedVersion: 4,
        agentInput: { mode: "steer", agentId: "main-agent", agentAttemptId: "attempt-one", expectedVersion: 1 } });
      expect(textarea.value).toBe(""); expect(container.textContent).not.toContain("Please work on this");
      const stopBefore = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Stop")!;
      await act(async () => stopBefore.click());
      expect(context.calls.find(({ request }) => request?.operation === "stop")?.request?.payload).toMatchObject({ agentId: "main-agent", agentAttemptId: "attempt-one", expectedVersion: 1 });
      await act(async () => window.dispatchEvent(new Event("offline")));
      const stop = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Stop")!;
      expect(stop.disabled).toBe(true); expect((container.querySelector("#remote-message") as HTMLTextAreaElement).disabled).toBe(true);
      expect(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Answer")!.disabled).toBe(true);
      expect(container.querySelector("[aria-label='Agent progress']")!.textContent).toContain("Last received progress");
      expect(container.textContent).toContain("Requests cannot be sent while disconnected");
      expect(context.calls.filter(({ request }) => request?.operation === "stop")).toHaveLength(1);
      expect(container.querySelector("[aria-label='Code'], [aria-label='Settings'], iframe, img")).toBeNull();
      expect(styles).toContain("@media (max-width: 540px)"); expect(styles).toContain("min-height: 44px");
      expect(styles).toContain("font-size: 16px"); expect(styles).toContain("prefers-reduced-motion");
    } finally { await act(async () => root.unmount()); container.remove(); }
  }, { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)], after: [() => vi.unstubAllGlobals()] });
}
