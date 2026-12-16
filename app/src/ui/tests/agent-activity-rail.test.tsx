// Verifies agent activity rail status, recovery, controls, and live updates.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type {
  AgentActivityEntry,
  AgentActivityProjection,
  AgentActivityTask,
} from "../../core/agent-activity.js";
import { AgentExecutionControls } from "../AgentExecutionControls.js";
import { FakeAgentExecutionControl } from "../../../../testkit/ui/fake-agent-execution-control.js";
import { AgentActivityRail } from "../AgentActivityRail.js";
import { OpenProviderSettings } from "../ProviderSignIn.js";
import { AgentLiveOutput } from "../AgentLiveOutput.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { ProjectRegistryClient } from "../../client/project-registry.js";
import { HumanProjectCommandsClient } from "../../client/human-project-commands.js";
import type { HumanProjectCommandResult } from "../../core/human-project-commands.js";
import { AgentExecutionControlClient } from "../../client/agent-execution-control.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { verifyAgentStatusAvatarContract } from "./agent-status-avatar.cases.js";
import { verifyAgentStatusPresentationContract } from "./agent-status-presentation.cases.js";
import orchestraStyles from "../orchestra.css?inline";

/** One authored rule body, and the media query it sits in, so header layout regressions fail on the shared stylesheet. */
function cssRule(selector: string): { readonly body: string; readonly media: string | undefined } {
  // Comments are blanked so the braces counted below are the stylesheet's own.
  const styles = orchestraStyles.replace(/\/\*[\s\S]*?\*\//gu, (comment) => " ".repeat(comment.length));
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`(?:^|[\\s}])${escaped}\\s*\\{([^}]*)\\}`, "u").exec(styles);
  if (match === null) throw new Error(`Missing CSS rule: ${selector}`);
  const open: string[] = [];
  let start = 0;
  for (let index = 0; index < match.index; index += 1) {
    const character = styles[index];
    if (character === "{") { open.push(styles.slice(start, index).trim()); start = index + 1; }
    else if (character === "}") { open.pop(); start = index + 1; }
    else if (character === ";") start = index + 1;
  }
  return { body: match[1]!.replace(/\s+/gu, " ").trim(), media: [...open].reverse().find((header) => header.startsWith("@media")) };
}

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

/** Builds the changing activity projection used by rail updates. */ function rollingProjection(messages: readonly string[]): AgentActivityProjection {
  return {
    asOfPosition: `runtime:${messages.length}`,
    rosterCount: 1,
    activeAgentCount: 1,
    agents: [
      {
        agent: {
          id: "agent-m1",
          name: "M1",
          role: "Project Manager",
          color: "#f49a91",
        },
        responsibility: "manager",
        status: "responding",
        activeTaskCount: 0,
        tasks: [],
        narrative: [],
        narrativeTruncated: false,
        liveStream: messages.map((body, index) => ({
          streamId: `agent-runtime:commentary:${index}`,
          committedAt: `2026-08-22T16:0${index}:00.000Z`,
          kind: "publicCommentary" as const,
          body,
          source: "runtime" as const,
          provisional: true,
          status: "working" as const,
        })),
        liveStreamTruncated: false,
      },
    ],
  };
}

it("UI-157/NFR-MNT-001: agent-activity-rail scenario", async () => {
  await verifyAgentStatusPresentationContract();
  await verifyAgentStatusAvatarContract();
  await assertUICase("P10FAILEDRETRY-01/UI-159: failed Task retry preserves exact custody and uncertain command identity", async () => {
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:43123", sessionAuthorization: "test-task-retry-session",
      contractVersion: "1", serviceVersion: "test", instanceId: "retry-instance" };
    const capability = { workItemId: "task-failed", expectedVersion: 3, agentId: "profile-a.sub-000000000001", agentAttemptId: "attempt-failed" };
    const base = rollingProjection([]);
    const projection = (retry: AgentActivityTask["retry"] = capability, profileId = "profile-a"): AgentActivityProjection => ({ ...base,
      agents: [{ ...base.agents[0]!, agent: { ...base.agents[0]!.agent, id: profileId }, responsibility: "consultant", status: "ready",
        tasks: [{ id: "task-failed", key: "TASK-1", title: "Preserved work", state: "IN_PROGRESS", attention: "NORMAL",
          ...(retry === undefined ? {} : { retry }) },
        { id: "task-other", key: "TASK-2", title: "Other work", state: "IN_PROGRESS", attention: "NORMAL" }],
        liveStream: [{ streamId: "old-failed-output", committedAt: "2026-10-15T00:00:00.000Z", kind: "assistantVisible",
          source: "runtime", body: "Older failed output", status: "failed" }] }] });
    type RailProps = Parameters<typeof AgentActivityRail>[0];
    let props: RailProps = { projection: projection(), bootstrap, projectId: "project-1", projectRevision: 7 };
    const openSettings = vi.fn();
    const render = async (changes: Partial<RailProps> = {}) => {
      props = { ...props, ...changes };
      await act(async () => root.render(<OpenProviderSettings.Provider value={openSettings}>
        <AgentActivityRail {...props} />
      </OpenProviderSettings.Provider>));
    };
    const retryButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Retry TASK-1"]');
    let resolve!: (result: HumanProjectCommandResult) => void;
    let reject!: (error: Error) => void;
    const submit = vi.spyOn(HumanProjectCommandsClient.prototype, "submit").mockImplementation(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
    // Unrelated execution-hold reads remain deterministic; this case exercises only the human command submission.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fixture-control-unavailable")));
    const receipt = (status: "committed" | "rejected" = "committed", reasonCode = "private-server-prose-must-not-render"): HumanProjectCommandResult => {
      const decision = submit.mock.calls.at(-1)![2];
      return { commandId: "command-retry", receipts: [{ clientRef: String(decision.clientRef), action: "taskRetry",
        workItemId: String(decision.workItemId), status, ...(status === "rejected" ? { reasonCode } : {}) }] };
    };
    try {
      await render();
      expect(retryButton()?.textContent).toBe("Retry");
      expect(container.querySelectorAll('button[aria-label^="Retry TASK-"]')).toHaveLength(1);
      // The service capability is authoritative even when profile status and older stream entries differ.
      expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Runtime available");
      act(() => { retryButton()!.click(); retryButton()!.click(); });
      expect(submit).toHaveBeenCalledTimes(1);
      const first = submit.mock.calls[0]!;
      expect(first).toEqual(["project-1", 7, { kind: "taskRetry", intent: "Retry the failed execution with its saved work.",
        workItemId: "task-failed", expectedVersion: 3, expectedAgentId: capability.agentId,
        expectedAttemptId: capability.agentAttemptId, clientRef: expect.any(String) }, expect.any(String)]);
      expect(retryButton()?.disabled).toBe(true);
      await act(async () => reject(new Error("transport-uncertain-private-detail")));
      expect(retryButton()?.disabled).toBe(false);
      expect(container.textContent).toContain("retry result could not be confirmed");
      expect(container.textContent).not.toContain("transport-uncertain-private-detail");
      await render({ projectRevision: 8 });
      act(() => retryButton()!.click());
      expect(submit.mock.calls[1]).toEqual(first);
      await act(async () => resolve(receipt()));
      expect(retryButton()?.disabled).toBe(true);
      expect(retryButton()?.textContent).toBe("Retry requested");
      expect(container.textContent).toContain("Waiting for activity to update");
      expect(container.textContent).not.toContain("Retry is running");
      act(() => retryButton()!.click());
      expect(submit).toHaveBeenCalledTimes(2);
      await render({ projection: projection({ ...capability, expectedVersion: 4, agentAttemptId: "attempt-next" }) });
      expect(retryButton()?.disabled).toBe(false);
      expect(container.textContent).not.toContain("Retry requested");
      act(() => retryButton()!.click());
      expect(submit.mock.calls[2]![2]).toEqual(expect.objectContaining({ expectedVersion: 4, expectedAttemptId: "attempt-next" }));
      await act(async () => resolve(receipt("rejected")));
      expect(container.textContent).toContain("Retry was refused");
      expect(container.textContent).not.toContain("private-server-prose");
      expect(retryButton()?.disabled).toBe(false);
      act(() => retryButton()!.click());
      await act(async () => resolve(receipt("rejected", "TASK_TOKEN_BUDGET_REACHED")));
      expect(container.textContent).toContain("Adjust Settings → Limits, then select Retry");
      expect(retryButton()?.disabled).toBe(false);

      // A refused start does not claim that assigned work is queued or turn one Task's failure into profile failure.
      await render({ projection: { ...props.projection, agents: props.projection.agents.map(entry => ({ ...entry, status: "assigned" })) } });
      expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Assigned, not running");
      expect(container.textContent).not.toContain("Assigned, awaiting start");
      for (const [reason, explanation] of [
        ["PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE", "Orchestra could not use the selected provider profile. Open Settings → Agents → Refresh. Sign in only if asked, then select Retry."],
        ["PROJECT_RUNTIME_AGENT_UNAVAILABLE", "The selected subagent profile is unavailable in this project. Check the project's team, then select Retry from the latest activity."],
        ["PROJECT_EXECUTION_BACKEND_UNAVAILABLE", "The selected execution backend is unavailable. Reconnect that backend, then select Retry."],
        ["TASK_RETRY_RUNTIME_UNAVAILABLE", "The retry runtime is unavailable. Reconnect Orchestra's app and service, then try Retry again."],
        ["TASK_RETRY_NOT_CURRENT", "The Task or its attempt changed. Refresh activity before retrying."],
        ["<private-provider-detail>credential-secret</private-provider-detail>", "Retry was refused. Refresh the Task's activity and try again."],
      ]) {
        const previousRequest = submit.mock.calls.at(-1)!;
        act(() => retryButton()!.click());
        expect(submit.mock.calls.at(-1)![3]).not.toBe(previousRequest[3]);
        await act(async () => resolve(receipt("rejected", reason)));
        expect(container.querySelector('.agent-activity-rail__recovery [role="alert"]')?.textContent).toBe(explanation);
        expect(container.textContent).not.toContain(reason);
        expect(container.textContent).not.toContain("credential-secret");
        expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Assigned, not running");
        expect(container.textContent).not.toContain("Runtime unavailable");
        expect(retryButton()?.disabled).toBe(false);
      }

      // A rejected handover is followed by a generic decision receipt. Only the exact Task receipt explains the refusal.
      act(() => retryButton()!.click());
      const denied = receipt("rejected", "PROJECT_RUNTIME_NOT_AUTHENTICATED");
      const rejected = submit.mock.calls.at(-1)!;
      const count = submit.mock.calls.length;
      await act(async () => resolve({ ...denied, receipts: [{ ...denied.receipts[0]!, action: "handover" },
        { clientRef: "decision", workItemId: denied.commandId, action: "humanDecision", status: "rejected",
          reasonCode: "HUMAN_PROJECT_COMMAND_ACTION_REJECTED" }] }));
      expect(retryButton()).toBeNull();
      expect(container.textContent).toContain("Sign in under Settings → Agents");
      expect(container.textContent).not.toMatch(/Retry was refused|Refresh the Task|PROJECT_RUNTIME_NOT_AUTHENTICATED/);
      const recoveryAction = (text: string) => [...container.querySelectorAll<HTMLButtonElement>(".agent-activity-rail__recovery button")]
        .find(button => button.textContent === text)!;
      act(() => recoveryAction("Open sign-in settings").click());
      expect(openSettings).toHaveBeenCalledWith("profile-a");
      await render({ projectRevision: 9 });
      expect(submit).toHaveBeenCalledTimes(count);
      expect(retryButton()).toBeNull();
      act(() => recoveryAction("Resume after sign-in").click());
      expect(submit).toHaveBeenCalledTimes(count + 1);
      expect(submit.mock.calls.at(-1)![3]).not.toBe(rejected[3]);
      expect(submit.mock.calls.at(-1)![2]).toMatchObject({ expectedAgentId: capability.agentId, expectedAttemptId: "attempt-next" });
      await act(async () => resolve(receipt("rejected", "AUTHENTICATION_REQUIRED")));
      expect(retryButton()).toBeNull();
      await render({ projection: projection({ ...capability, agentAttemptId: "resumed-attempt" }) });
      expect(retryButton()?.disabled).toBe(false);
      expect(container.textContent).not.toContain("Resume after sign-in");

      // Removing a capability hides its action and retires a late acknowledgement.
      act(() => retryButton()!.click());
      const removedResponse = receipt();
      await render({ projection: { ...props.projection, agents: props.projection.agents.map(entry => ({ ...entry, status: "failed",
        tasks: entry.tasks.map(({ retry: _retry, ...task }) => task) })) } });
      await act(async () => resolve(removedResponse));
      expect(retryButton()).toBeNull();
      expect(container.textContent).not.toContain("Retry requested");

      // Every custody boundary retires pending feedback while leaving the newly projected capability usable.
      const changes: Partial<RailProps>[] = [
        { projectId: "project-2" },
        { bootstrap: { ...bootstrap, instanceId: "other-instance" } },
        { bootstrap: { ...bootstrap, sessionAuthorization: "other-authenticated-session" } },
        { bootstrap: { ...bootstrap, serviceBaseUrl: "http://127.0.0.1:43124" } },
        { projection: projection(capability, "profile-b"), selectedAgentId: "profile-b" },
        { projection: projection({ ...capability, agentAttemptId: "replacement-attempt" }) },
      ];
      for (const change of changes) {
        await render({ projection: projection(), bootstrap, projectId: "project-1", projectRevision: 7, selectedAgentId: "profile-a" });
        act(() => retryButton()!.click());
        const previous = receipt();
        await render(change);
        await act(async () => resolve(previous));
        expect(container.textContent).not.toContain("Retry requested");
        expect(retryButton()?.disabled).toBe(false);
      }
      for (const change of [{ projectSuspended: true }, { projectControlsUnavailable: true }, { bootstrap: undefined },
        { projectId: undefined }, { projectRevision: undefined }] as Partial<RailProps>[]) {
        await render({ projection: projection(), bootstrap, projectId: "project-1", projectRevision: 7,
          projectSuspended: false, projectControlsUnavailable: false, ...change });
        expect(retryButton()).toBeNull();
      }
      await render({ projection: projection(), bootstrap, projectRevision: 7, projectSuspended: false, projectControlsUnavailable: false });
      act(() => retryButton()!.click());
      const unmountedResponse = receipt();
      act(() => root.unmount());
      root = createRoot(container);
      await act(async () => resolve(unmountedResponse));
      await render();
      expect(container.textContent).not.toContain("Retry requested");
    } finally { submit.mockRestore(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("FR-RUNTIME-008/UI-157: an oversized model call keeps Task custody and never becomes a profile outage", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fixture-control-unavailable")));
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:43123", sessionAuthorization: "test-size-scenario-session",
      contractVersion: "1", serviceVersion: "test", instanceId: "size-instance" };
    const failure = 'Runtime error: Internal error: Provider request failed with HTTP 413: {"error":{"code":"ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE","retryable":false,"attempts":0,"limitBytes":16777216}}';
    const base = rollingProjection([failure, failure, failure.replace("ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE", "OTHER_FAILURE")]);
    const entry = base.agents[0]!;
    const liveStream = entry.liveStream!.map((row, i) => ({ ...row, status: "failed" as const,
      kind: i === 1 ? "assistantVisible" as const : "publicCommentary" as const }));
    const task: AgentActivityTask = { id: "task-large", key: "TASK-2", title: "Check the scene", state: "IN_PROGRESS",
      attention: "NORMAL", requestTooLarge: true,
      retry: { workItemId: "task-large", expectedVersion: 3, agentId: "agent-m1.sub-000000000001", agentAttemptId: "attempt" } };
    const render = async (status: AgentActivityEntry["status"], tasks: readonly AgentActivityTask[]) =>
      act(async () => root.render(<AgentActivityRail projection={{ ...base, agents: [{ ...entry, responsibility: "consultant",
        status, tasks, liveStream, reasonCode: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE" }] }}
        bootstrap={bootstrap} projectId="project" projectRevision={1} onChangeAgent={vi.fn()} />));
    await render("failed", [task]);
    expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Model request too large");
    expect(container.querySelectorAll(".agent-activity-rail__recovery")).toHaveLength(1);
    expect(container.querySelector(".agent-activity-rail__recovery")?.textContent).toContain("fresh conversation with the same subagent");
    expect(container.querySelector('button[aria-label="Retry TASK-2"]')).not.toBeNull();
    const rows = [...container.querySelectorAll(".agent-work-narrative__stream-entry")].map(row => row.textContent);
    expect(rows[0]).toContain("too large to send");
    expect(rows[1]).toContain("too large to send");
    expect(rows[2]).toContain("OTHER_FAILURE");
    expect(container.textContent).not.toMatch(/PROVIDER_REQUEST_TOO_LARGE|Change subagent profile|Runtime unavailable|Sign-in required/);
    // The old transcript stays visible when the service takes over recovery, without reviving a retry button.
    await render("recovering", [{ id: task.id, key: task.key, state: task.state, title: task.title, attention: "NORMAL", executionPhase: "recovering" }]);
    expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Recovering automatically");
    expect(container.querySelector(".agent-activity-rail__recovery")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-383/UI-120: explicit pause/resume retains service truth, handles lost acknowledgement and profile holds", async () => {
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:43123", sessionAuthorization: "test-human-execution-session", contractVersion: "1", serviceVersion: "test", instanceId: "test" };
    const client = new FakeAgentExecutionControl({ agentId: "worker", version: 0, paused: false, state: "running" });
    const render = () => root.render(<AgentExecutionControls bootstrap={bootstrap} projectId="project-1" agentId="worker" name="Noodle" client={client} />);
    await act(async () => render());
    expect(container.querySelector('button[aria-label="Pause Noodle"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    expect(client.commands[0]?.action).toBe('pause'); expect(client.commands[0]?.expectedVersion).toBe(0);
    expect(container.textContent).toContain('Paused'); expect(container.querySelector('button')?.textContent).toBe('Resume');
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    expect(client.commands[1]?.action).toBe('resume'); expect(client.commands[1]?.expectedVersion).toBe(1);
    expect(container.querySelector('button')?.textContent).toBe('Pause');
    client.loseAcknowledgement = true;
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    expect(container.textContent).toContain('Paused'); expect(container.querySelector('button')?.textContent).toBe('Resume');
    expect(client.loads.length).toBeGreaterThan(1);
    act(() => root.unmount()); root = createRoot(container);
    client.view = { ...client.view, heldByProfile: true };
    await act(async () => render());
    expect(container.querySelector<HTMLButtonElement>('button')?.disabled).toBe(true); expect(container.textContent).toContain('Profile paused');
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10AGENTHEADER-01/UI-157: the header keeps its status, Pause and signal on one row", async () => {
    // Once Pause joined the header, its three fixed columns put the signal on a row of its own, a lone
    // activity icon under the agent's name.
    const load = vi.spyOn(AgentExecutionControlClient.prototype, "load")
      .mockResolvedValue({ agentId: "agent-m1", version: 0, paused: false, state: "running" });
    try {
      await act(async () => root.render(<AgentActivityRail projection={rollingProjection(["Reading the screens."])} projectId="project-1"
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:43123", sessionAuthorization: "test-header-session", contractVersion: "1",
          serviceVersion: "test", instanceId: "test" }} />));
      const header = container.querySelector(".agent-activity-rail__header-inner")!;
      expect([...header.children].map((child) => child.classList[0])).toEqual([
        "agent-activity-rail__identity", "agent-activity-card__status", "agent-execution-controls", "agent-activity-rail__signal"]);
      expect(header.querySelector('button[aria-label="Pause M1"]')).not.toBeNull();
    } finally {
      load.mockRestore();
    }
    // The identity takes the room and every following child gets a column on the same row, however many show.
    const row = cssRule(".agent-activity-rail__header-inner");
    expect(row.media).toBeUndefined();
    expect(row.body).toContain("grid-template-columns: minmax(0, 1fr);");
    expect(row.body).toContain("grid-auto-flow: column");
    expect(row.body).toContain("grid-auto-columns: auto");
    // In a narrow window the status takes the second row and the rest stay on the first.
    const narrow = cssRule(".agent-activity-rail__header-inner > :not(.agent-activity-rail__status)");
    expect(narrow.media).toBe("@media (max-width: 720px)");
    expect(narrow.body).toBe("grid-row: 1;");
    expect(orchestraStyles).toMatch(/@media \(max-width: 720px\) \{[^@]*\.agent-activity-rail__status\.agent-activity-card__status \{\s*grid-column: 1 \/ -1;\s*grid-row: 2;/u);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("REQ-1/UI-165: Task activity and refetch preserve profile scrollback; explicit project/profile navigation starts a separate stream", () => {
    const base = rollingProjection([]);
    const earlier = { streamId: "task-a-visible", committedAt: "2026-09-25T12:00:00.000Z", kind: "assistantVisible" as const,
      body: "Earlier Task visible output", source: "runtime" as const, workItemId: "task-a", provisional: true, status: "succeeded" as const };
    const tool = { ...earlier, kind: "toolActivity" as const, streamId: "task-a-tool", body: "Read project files",
      toolGroupId: "task-a-tool", toolGroup: { summary: "2 tool calls", toolCount: 2, runningCount: 0, failedCount: 0 } };
    const previous = [earlier, tool, { ...tool, streamId: "task-a-tool-2", toolGroup: undefined }];
    const later = { ...earlier, streamId: "task-b-visible", committedAt: "2026-09-25T12:01:00.000Z", workItemId: "task-b",
      body: "New Task visible output", status: "working" as const };
    const render = (entries: NonNullable<AgentActivityEntry["liveStream"]>, status: AgentActivityEntry["status"] = "working", projectId = "project-1", agentId = "agent-m1") => {
      act(() => root.render(<AgentActivityRail projectId={projectId} selectedAgentId={agentId} projection={{ ...base,
        agents: [{ ...base.agents[0]!, agent: { ...base.agents[0]!.agent, id: agentId }, status, liveStream: entries,
          ...(status === "working" ? { control: { agentAttemptId: "attempt-b", version: 1 as const, workItemId: "task-b" } } : {}) }] }} />));
    };
    render(previous);
    const stream = container.querySelector<HTMLOListElement>(".agent-work-narrative__stream")!;
    const earlierNode = stream.querySelector("li")!;
    const details = stream.querySelector<HTMLDetailsElement>("details")!;
    act(() => details.querySelector("summary")!.click());
    let top = 40;
    const scrollTo = vi.fn();
    Object.defineProperties(stream, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 900 },
      scrollTop: { configurable: true, get: () => top, set: value => { top = value; } },
      scrollTo: { configurable: true, value: scrollTo },
    });
    act(() => stream.dispatchEvent(new Event("scroll", { bubbles: true })));
    for (const status of ["starting", "working", "ready"] as const) {
      const output = status === "ready" ? { ...later, status: "succeeded" as const } : later;
      render(structuredClone([...previous, output]), status);
      expect(container.querySelector(".agent-work-narrative__stream")).toBe(stream);
      expect(stream.querySelector("li")).toBe(earlierNode);
      expect(stream.textContent).toContain(earlier.body);
      expect(stream.textContent).toContain(later.body);
      expect(stream.querySelectorAll(".agent-work-narrative__visible-output")).toHaveLength(2);
      expect(details.open).toBe(true);
      expect(top).toBe(40);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(container.querySelector(".agent-work-narrative__jump-latest")).not.toBeNull();
    }
    act(() => container.querySelector<HTMLButtonElement>(".agent-work-narrative__jump-latest")!.click());
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 900, behavior: "smooth" });
    render([later], "working", "other-project");
    const otherProjectStream = container.querySelector(".agent-work-narrative__stream");
    expect(otherProjectStream).not.toBe(stream);
    expect(container.textContent).not.toContain(earlier.body);
    expect(container.querySelector(".agent-work-narrative__jump-latest")).toBeNull();
    render([], "ready", "other-project", "other-profile");
    expect(container.querySelector(".agent-work-narrative__stream")).not.toBe(otherProjectStream);
    expect(container.textContent).not.toContain(later.body);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-297/UI-165: a profile stream names the subagent behind each output instead of kind and live labels", () => {
    const base = rollingProjection([]);
    const at = (minute: number) => `2026-09-25T22:${String(minute).padStart(2, "0")}:00.000Z`;
    const first = "noodle.sub-1cb793bd3d47", second = "noodle.sub-3b9154460559";
    const visible = (streamId: string, agentId: string, minute: number, body: string, status: "working" | "succeeded" | "failed" = "succeeded") =>
      ({ streamId, committedAt: at(minute), kind: "assistantVisible" as const, body, source: "runtime" as const, provisional: true, status, agentId, workItemId: "task-x" });
    const tool = (streamId: string, agentId: string, minute: number) =>
      ({ streamId, committedAt: at(minute), kind: "toolActivity" as const, body: "Read project files", source: "runtime" as const, provisional: true,
        status: "succeeded" as const, toolCategory: "read" as const, agentId, workItemId: "task-x" });
    const liveStream = [
      visible("titlebar-visible", first, 11, "Tracing the shared WindowChrome styling."),
      { ...tool("titlebar-tool-1", first, 12), toolGroupId: "titlebar-tool-1", toolGroup: { summary: "2 tool calls", toolCount: 2, runningCount: 0, failedCount: 0 } },
      { ...tool("titlebar-tool-2", first, 12), toolGroupId: "titlebar-tool-1" },
      tool("copy-tool", second, 13),
      visible("copy-visible", second, 14, "The copy control test could not run.", "failed"),
      visible("profile-visible", "noodle", 15, "Profile-level note."),
    ];
    act(() => root.render(<AgentActivityRail projectId="project-1" selectedAgentId="noodle" projection={{ ...base, agents: [{ ...base.agents[0]!,
      agent: { id: "noodle", name: "Noodle Ninja", role: "Software Engineer", color: "#f1b45f" }, responsibility: "consultant", status: "working", liveStream }] }} />));
    const rows = [...container.querySelectorAll<HTMLElement>(".agent-work-narrative__stream > li")];
    expect(rows.map((row) => row.querySelector(".agent-work-narrative__entry-author")?.textContent)).toEqual([
      "Noodle Ninja · sub-1cb7", undefined, "Noodle Ninja · sub-3b91", "Noodle Ninja · sub-3b91", "Noodle Ninja"]);
    // A tool group from the same author as the output above it needs no second label.
    expect(rows[1]!.querySelector("header")!.classList.contains("sr-only")).toBe(true);
    expect(rows[2]!.querySelector("header")!.classList.contains("sr-only")).toBe(false);
    // Kind and ordinary live or finished state are for screen readers; a failed turn stays visible.
    expect(container.querySelector(".agent-work-narrative__entry-kind")).toBeNull();
    expect([...container.querySelectorAll(".agent-work-narrative__entry-source")].map((node) => node.textContent)).toEqual(["Failed turn"]);
    expect(container.querySelectorAll('[data-turn-status="failed"]')).toHaveLength(1);
    expect(container.querySelector('[data-turn-status="failed"]')?.textContent).toBe("Failed turn");
    expect(rows[0]!.querySelector("header .sr-only")?.textContent).toBe("Visible output");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-151/152: the selected-agent transcript leaves Task lists to Work", () => {
    const base = rollingProjection([]);
    const tasks = [
      { id: "task-running", key: "TASK-RUNNING", title: "Running work", state: "IN_PROGRESS" as const, attention: "NORMAL" as const, execution: "running" as const,
        control: { agentId: "agent-dev.sub-00000000000a", agentAttemptId: "attempt-running", version: 1 as const } },
      { id: "task-queued", key: "TASK-QUEUED", title: "Queued work", state: "IN_PROGRESS" as const, attention: "NORMAL" as const, execution: "queued" as const },
      // Another subagent from the same profile runs in parallel; the row's single control does not make it queued.
      { id: "task-parallel", key: "TASK-PARALLEL", title: "Parallel work", state: "IN_PROGRESS" as const, attention: "NORMAL" as const, execution: "running" as const,
        control: { agentId: "agent-dev.sub-00000000000b", agentAttemptId: "attempt-parallel", version: 1 as const } },
    ];
    const entry = { ...base.agents[0]!, responsibility: "consultant" as const, status: "working" as const, activeTaskCount: 3, tasks,
      control: { agentId: "agent-dev.sub-00000000000a", agentAttemptId: "attempt-running", workItemId: "task-running", version: 1 as const } };
    const onInterrupt = vi.fn().mockResolvedValue(true);
    act(() => root.render(<AgentActivityRail projection={{ ...base, agents: [entry] }} onInterrupt={onInterrupt} />));
    expect(container.querySelector(".agent-activity-card__tasks")).toBeNull();
    expect(container.textContent).not.toContain("Running work");
    expect(container.textContent).not.toContain("Queued work");
    expect(container.textContent).not.toContain("Parallel work");
    // The current turn remains interruptible without adding a second Task list.
    act(() => container.querySelector<HTMLButtonElement>(".agent-activity-rail__turn-control .agent-activity-rail__stop")!.click());
    expect(onInterrupt).toHaveBeenLastCalledWith("agent-dev.sub-00000000000a", "attempt-running", 1);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10PAUSEFIX-01/UI-151/152/157: paused output retains history without active controls or animations", () => {
    const base = rollingProjection(["Recorded commentary"]);
    const tool = { streamId: "paused-tool", committedAt: "2026-09-11T17:00:00.000Z", kind: "toolActivity" as const,
      source: "runtime" as const, provisional: true, status: "working" as const, body: "Running commands",
      toolGroupId: "paused-tool", toolGroup: { summary: "1 tool call · 1 running", toolCount: 1, runningCount: 1, failedCount: 0 } };
    const projection = { ...base, agents: [{ ...base.agents[0]!, control: { agentAttemptId: "attempt-paused", version: 1 as const },
      liveStream: [...base.agents[0]!.liveStream!, tool, { ...tool, streamId: "visible", toolGroup: undefined,
        toolGroupId: undefined, kind: "assistantVisible" as const, body: "Recorded visible output" }] }] };
    const before = JSON.stringify(projection);
    const onInterrupt = vi.fn();

    act(() => root.render(<AgentActivityRail projection={projection} projectSuspended onInterrupt={onInterrupt} />));
    expect(container.querySelector(".agent-activity-rail__status")?.textContent).toBe("Paused");
    expect(container.textContent).toContain("Recorded commentary");
    expect(container.textContent).toContain("Recorded visible output");
    expect(container.querySelector(".is-running, .is-active, .is-live, .agent-work-narrative__cursor, .agent-work-narrative__waiting, .agent-work-narrative__tool--working")).toBeNull();
    expect(container.querySelector(".agent-activity-rail__stop")).toBeNull();
    expect(container.textContent).not.toContain("M1 is working");
    const toolDetails = container.querySelector<HTMLDetailsElement>(".agent-work-narrative__tool-group")!;

    act(() => toolDetails.querySelector("summary")!.click());
    expect(toolDetails.open).toBe(true);
    expect(toolDetails.querySelector(".agent-work-narrative__tool-details")?.textContent).toContain("Paused");
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(JSON.stringify(projection)).toBe(before);

    act(() => root.render(<AgentActivityRail projection={projection} onInterrupt={onInterrupt} />));
    expect(container.querySelector(".is-running")).not.toBeNull();
    expect(container.querySelector(".agent-activity-rail__stop")).not.toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10UIMARKUP-05/UI-121/123: exact MCP operations stay visible and generic history explains its unavailable identity", () => {
    const base = rollingProjection([]);
    const operations = [
      "Orchestra · Search project corpus", "Orchestra · Save working-set checkpoint",
      "Orchestra · Submit Task completion", "Playwright · Navigate browser",
      "Serena · Find code symbol", "Semgrep · Scan code",
    ];
    const entries: NonNullable<AgentActivityEntry["liveStream"]> = operations.map((toolDisplayName, index) => ({
      streamId: `named-mcp-${index}`, committedAt: "2026-09-09T17:00:00.000Z",
      kind: "toolActivity", source: "runtime", provisional: true, toolCategory: "execute",
      toolDisplayName, body: `Used ${toolDisplayName}`, status: "succeeded", durationMs: 1_500,
    }));

    const render = (liveStream: typeof entries) => act(() => root.render(<AgentActivityRail
      projection={{ ...base, agents: [{ ...base.agents[0]!, liveStream }] }} selectedAgentId="agent-m1" />));
    render(entries);
    const details = Array.from(container.querySelectorAll<HTMLDetailsElement>(".agent-work-narrative__tool"));

    expect(details.every((detail) => !detail.open)).toBe(true);

    expect(details.map((detail) => detail.querySelector("summary")?.textContent)).toEqual(operations.map((name) => `Used ${name}`));
    for (const [index, detail] of details.entries()) {

      act(() => detail.querySelector("summary")!.click());
      expect(detail.open).toBe(true);
      expect(detail.querySelector("dd")?.textContent).toBe(operations[index]);
      expect(detail.textContent).toContain("Succeeded");
      expect(detail.textContent).toContain("1.5 s");
      expect(detail.textContent).not.toContain("operation name is unavailable");
    }

    render(["MCP tool", "Browser", "Memory MCP", "Code Inspection", "Code Analysis"].map((toolDisplayName, index) => ({
      ...entries[index]!, toolDisplayName, body: index === 0 ? "Used an MCP tool" : `Used ${toolDisplayName}`,
    })));
    for (const detail of container.querySelectorAll(".agent-work-narrative__tool")) {
      expect(detail.textContent).toContain("The exact operation name is unavailable for this activity. Arguments and raw tool output remain private.");
    }
    expect(container.textContent).not.toContain("Search project corpus");
    expect(container.querySelectorAll("a")).toHaveLength(0);
    render([{ ...entries[0]!, toolDisplayName: "Agent tool", toolName: "project_context", mcpServerName: "orchestra" }]);
    const exact = container.querySelector(".agent-work-narrative__tool")!;
    expect(exact.querySelector("dd")?.textContent).toBe("project_context");
    expect(exact.textContent).toContain("MCP serverorchestra");
    expect(exact.textContent).not.toContain("operation name is unavailable");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10UX-45/UI-121: compact MCP status lines retain native disclosure, order and live outcome updates", () => {
    const base = rollingProjection([]);
    const agent = base.agents[0]!;
    const entries: NonNullable<AgentActivityEntry["liveStream"]> = [
      ["Browser", "Used the browser", "succeeded"],
      ["Memory MCP", "Used Memory MCP", "succeeded"],
      ["Code Inspection", "Using Code Inspection", "working"],
      ["Code Analysis", "Code Analysis tool failed", "failed"],
    ].map(([toolDisplayName, body, status], index) => ({
      streamId: `mcp-${index}`, committedAt: "2026-09-08T17:00:00.000Z",
      kind: "toolActivity", source: "runtime", provisional: true,
      toolCategory: "execute", toolDisplayName, body: body!,
      status: status as "succeeded" | "working" | "failed",
      ...(status === "working" ? {} : { durationMs: 1_500 }),
    }));

    const render = (liveStream: typeof entries) => act(() => root.render(<AgentActivityRail
      projection={{ ...base, agents: [{ ...agent, liveStream }] }} selectedAgentId="agent-m1" />));
    render(entries);
    const details = Array.from(container.querySelectorAll<HTMLDetailsElement>(".agent-work-narrative__tool"));
    expect(details).toHaveLength(4);

    expect(details.every((detail) => !detail.open)).toBe(true);

    expect(details.map((detail) => detail.querySelector("summary")?.textContent)).toEqual([
      "Used the browser", "Used Memory MCP", "Using Code Inspection", "Code Analysis tool failed",
    ]);
    expect(container.querySelectorAll(".agent-work-narrative__tool-icon[aria-hidden=true] svg")).toHaveLength(4);
    expect(container.querySelectorAll(".agent-work-narrative__note--toolActivity > header.sr-only")).toHaveLength(4);
    const activeSummary = details[2]!.querySelector("summary")!;

    act(() => { activeSummary.focus(); activeSummary.click(); });
    expect(details[2]!.open).toBe(true);
    expect(details[2]!.textContent).toContain("Running");
    expect(details[2]!.textContent).not.toContain("Elapsed");
    expect(details[3]!.textContent).toContain("The tool failed. Raw command output remains private.");

    render(entries.map((entry, index) => index === 2 ? {
      ...entry, body: "Used Code Inspection", status: "succeeded", durationMs: 2_000,
    } : entry));
    expect(document.activeElement).toBe(activeSummary);
    expect(details[2]!.open).toBe(true);
    expect(details[2]!.textContent).toContain("Used Code Inspection");
    expect(details[2]!.textContent).toContain("Succeeded");
    expect(details[2]!.textContent).toContain("2 s");
    expect(container.querySelectorAll(".agent-work-narrative__tool")).toHaveLength(4);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("DIAGNOSTICS.md/UI-121: a failed call says why when its runtime could tell, naming the argument its tool refused, never its value", () => {
    const base = rollingProjection([]);
    const agent = { ...base.agents[0]!, status: "ready" as const };
    type Stream = NonNullable<AgentActivityEntry["liveStream"]>;
    const call = (index: number, toolFailure?: Stream[number]["toolFailure"]): Stream[number] => ({
      streamId: `failed-call-${index}`, committedAt: "2026-09-29T10:14:00.000Z", kind: "toolActivity", source: "runtime", provisional: true,
      toolCategory: "other", toolDisplayName: "orchestra.diagram_write", toolName: "diagram_write", mcpServerName: "orchestra",
      body: "orchestra.diagram_write failed", status: "failed", durationMs: 40, ...(toolFailure === undefined ? {} : { toolFailure }),
    });
    act(() => root.render(<AgentActivityRail projection={{ ...base, agents: [{ ...agent, liveStream: [
      call(0, { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 }),
      call(1, { reasonCode: "TOOL_ARGUMENT_MISSING", field: "diagram.edges", issues: 1 }),
      call(2, { reasonCode: "MANAGER_TOOL_COMMAND_FAILED" }),
      call(3, { reasonCode: "TOOL_NOT_FOUND" }),
      call(4),
    ] }] }} selectedAgentId="agent-m1" />));
    expect([...container.querySelectorAll(".agent-work-narrative__tool-failure-note")].map((note) => note.textContent)).toEqual([
      "The tool refused its arguments: diagram.nodes is too long or has too many items, and 1 more problem. Raw command output remains private.",
      "The tool refused its arguments: diagram.edges is missing. Raw command output remains private.",
      "The tool failed (MANAGER_TOOL_COMMAND_FAILED). Raw command output remains private.",
      "The tool is not available to this agent. Raw command output remains private.",
      "The tool failed. Raw command output remains private.",
    ]);
    // The reason code, to find its record in the sidecar log.
    const reasons = [...container.querySelectorAll(".agent-work-narrative__tool-details")].map((details) =>
      [...details.querySelectorAll("div")].find((row) => row.querySelector("dt")?.textContent === "Reason")?.querySelector("dd")?.textContent);
    expect(reasons).toEqual(["TOOL_ARGUMENT_TOO_BIG", "TOOL_ARGUMENT_MISSING", "MANAGER_TOOL_COMMAND_FAILED", "TOOL_NOT_FOUND", undefined]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10UX-45/UI-121: grouped calls default closed and preserve native focus and expansion as they grow", () => {
    const base = rollingProjection([]);
    const agent = { ...base.agents[0]!, status: "ready" as const };
    type Stream = NonNullable<AgentActivityEntry["liveStream"]>;
    const calls: Stream = ["succeeded", "failed", "working"].map((status, index) => ({
      streamId: `group-call-${index}`, committedAt: "2026-09-08T17:00:00.000Z",
      kind: "toolActivity", source: "runtime", provisional: true, workItemId: "task-1",
      toolCategory: "execute", toolDisplayName: "Command execution",
      body: status === "failed" ? "Command failed" : status === "working" ? "Running commands" : "Ran commands",
      status: status as "succeeded" | "working" | "failed",
    }));
    // Explicit service fixture: the component does not infer membership or counts.
    const grouped = (count: number): Stream => calls.slice(0, count).map((call, index) => ({
      ...call, toolGroupId: calls[0]!.streamId,
      ...(index === 0 ? { toolGroup: { summary: count === 2 ? "2 tool calls · 1 failed" : "3 tool calls · 1 running · 1 failed",
        toolCount: count, failedCount: 1, runningCount: count === 3 ? 1 : 0 } } : {}),
    }));

    const render = (liveStream: Stream) => act(() => root.render(<AgentActivityRail
      projection={{ ...base, agents: [{ ...agent, liveStream }] }} />));
    render(grouped(2));
    const details = container.querySelector<HTMLDetailsElement>(".agent-work-narrative__tool-group")!;
    const summary = details.querySelector("summary")!;
    expect(details.open).toBe(false);
    expect(summary.textContent).toBe("2 tool calls · 1 failed");
    expect(details.classList).toContain("agent-work-narrative__tool--failed");
    expect(container.querySelectorAll(".agent-work-narrative__stream > .agent-work-narrative__stream-entry")).toHaveLength(1);

    act(() => { summary.focus(); summary.click(); });
    expect(details.open).toBe(true);
    expect(details.querySelectorAll(".agent-work-narrative__tool-group-calls > li")).toHaveLength(2);
    const failed = details.querySelector<HTMLDetailsElement>(".agent-work-narrative__tool-group-calls .agent-work-narrative__tool--failed")!;

    act(() => failed.querySelector("summary")!.click());
    expect(failed.open).toBe(true);
    expect(failed.textContent).toContain("The tool failed. Raw command output remains private.");
    render(grouped(3));
    expect(container.querySelector(".agent-work-narrative__tool-group")).toBe(details);
    expect(document.activeElement).toBe(summary);
    expect(details.open).toBe(true);
    expect(failed.open).toBe(true);
    expect(summary.textContent).toBe("3 tool calls · 1 running · 1 failed");
    expect(container.querySelectorAll(".agent-work-narrative__stream-entry.is-live")).toHaveLength(1);

    act(() => summary.click());
    const completed = grouped(3).map((call, index) => index === 0 ? {
      ...call, toolGroup: { summary: "3 tool calls · 1 failed", toolCount: 3, failedCount: 1, runningCount: 0 },
    } : index === 2 ? { ...call, status: "succeeded" as const, body: "Ran commands", durationMs: 2000 } : call);
    render(completed);
    expect(details.open).toBe(false);
    expect(summary.textContent).toBe("3 tool calls · 1 failed");
    expect(container.querySelectorAll(".agent-work-narrative__stream-entry.is-live")).toHaveLength(0);
    const commentary = rollingProjection(["I found the issue."]).agents[0]!.liveStream![0]!;
    const nextGroup = grouped(2).map((call) => ({ ...call, streamId: `later-${call.streamId}`, toolGroupId: `later-${calls[0]!.streamId}` }));
    render([...completed, commentary, ...nextGroup]);
    const rows = Array.from(container.querySelectorAll(".agent-work-narrative__stream > .agent-work-narrative__stream-entry"));
    expect(rows).toHaveLength(3);
    expect(rows[1]!.textContent).toContain("I found the issue.");
    expect(container.querySelectorAll(".agent-work-narrative__tool-group")).toHaveLength(2);
    render([calls[0]!]);
    const single = container.querySelector<HTMLDetailsElement>(".agent-work-narrative__tool")!;
    const singleSummary = single.querySelector("summary")!;

    act(() => { singleSummary.focus(); singleSummary.click(); });
    expect(single.open).toBe(true);
    render(grouped(2));
    expect(container.querySelector(".agent-work-narrative__tool-group")).toBe(single);
    expect(single.open).toBe(true);
    expect(document.activeElement).toBe(singleSummary);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // "ADR-092/093 UI-120/151/152/153/159/162 live agent output"
  {
    await assertUICase("P10RT-09/UI-121 labels reconnect observations separately from agent commentary", () => {
        const base = rollingProjection(["Provider connection interrupted; reconnecting. No final response has been received."]);
        const agent = base.agents[0]!;
        const projection: AgentActivityProjection = { ...base, agents: [{ ...agent,
          liveStream: agent.liveStream!.map((entry) => ({ ...entry, kind: "runtimeStatus" })),
        }] };

        act(() => root.render(<AgentActivityRail projection={projection} selectedAgentId="agent-m1" />));
        expect(container.textContent).toContain("Runtime connection");
        expect(container.textContent).toContain("Provider connection interrupted; reconnecting.");
        expect(container.textContent).not.toContain("Live commentary");
        expect(container.querySelector(".agent-work-narrative__stream")?.getAttribute("aria-live")).toBe("polite");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-122 identifies a selected GitHub Copilot model in live output", () => {
        const projection: AgentActivityProjection = {
          asOfPosition: "11",
          rosterCount: 1,
          activeAgentCount: 0,
          agents: [{
            agent: {
              id: "agent-copilot",
              name: "Copilot Consultant",
              role: "Software Engineer",
              color: "#5c6ac4",
              runtimeKind: "github-copilot-cli",
              configuredModel: "gpt-5.4",
            },
            responsibility: "consultant",
            status: "ready",
            activeTaskCount: 0,
            tasks: [],
            narrative: [],
            narrativeTruncated: false,
          }],
        };

        act(() => root.render(
          <AgentActivityRail
            projection={projection}
            selectedAgentId="agent-copilot"
          />,
        ));

        expect(container.textContent).toContain("GitHub Copilot · 5.4");
        expect(container.textContent).toContain("Runtime available");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-69 distinguishes an available local runtime from model startup and observed work", () => {
        const entry: AgentActivityEntry = {
          agent: {
            id: "agent-local",
            name: "Local Test Agent",
            role: "Software Engineer",
            color: "#f1b45f",
            runtimeKind: "ollama-local",
            configuredModel: "orchestra-qwen3.8:27b-262k",
          },
          responsibility: "consultant",
          status: "ready",
          activeTaskCount: 0,
          tasks: [],
          narrative: [],
          narrativeTruncated: false,
        };

        const projection = (agent: AgentActivityEntry): AgentActivityProjection => ({
          asOfPosition: "10",
          rosterCount: 1,
          activeAgentCount: agent.status === "ready" ? 0 : 1,
          agents: [agent],
        });

        act(() => root.render(
          <AgentActivityRail projection={projection(entry)} selectedAgentId="agent-local" />,
        ));
        expect(container.textContent).toContain("Runtime available");
        expect(container.textContent).not.toContain("Ready to communicate");

        act(() => root.render(
          <AgentActivityRail
            projection={projection({
              ...entry,
              status: "starting",
              control: { agentAttemptId: "attempt:local", version: 1 },
            })}
            selectedAgentId="agent-local"
          />,
        ));
        expect(container.textContent).toContain("Starting local model");

        act(() => root.render(
          <AgentActivityRail
            projection={projection({
              ...entry,
              status: "working",
              control: { agentAttemptId: "attempt:local", version: 1 },
            })}
            selectedAgentId="agent-local"
          />,
        ));
        expect(container.textContent).toContain("Working");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("interleaves selected-agent model output, work notes, and typed lifecycle facts", () => {
        const projection = {
          asOfPosition: "84",
          rosterCount: 3,
          activeAgentCount: 2,
          agents: [
            {
              agent: {
                id: "agent-m1",
                name: "M1",
                role: "Project Manager",
                color: "#f49a91",
                runtimeKind: "codex-cli",
                configuredModel: "gpt-5.6-terra",
              },
              responsibility: "manager",
              status: "responding",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
              observedAt: "2026-08-20T21:00:00.000Z",
              observed: {
                stage: "runningCommand",
                elapsedMs: 74_000,
                commandCategory: "test",
              },
              summary: "raw provider reasoning must remain hidden",
            },
            {
              agent: {
                id: "agent-c1",
                name: "C1",
                role: "Software Engineer",
                color: "#f1b45f",
                runtimeKind: "claude-code-cli",
              },
              responsibility: "consultant",
              status: "working",
              activeTaskCount: 1,
              tasks: [
                {
                  id: "task-1",
                  key: "TASK-1",
                  title: "Build the activity rail",
                  state: "IN_PROGRESS",
                  attention: "NORMAL",
                  featureTitle: "Project visibility",
                },
              ],
              narrative: [
                {
                  narrativeId: "agent-work:task-channel:message-1",
                  committedAt: "2026-08-20T21:02:00.000Z",
                  body: "I tested the keyboard path and **corrected the focus state**.",
                  source: "taskChat",
                  workItemId: "task-1",
                },
              ],
              narrativeTruncated: false,
              liveStream: [
                {
                  streamId: "agent-stream:task-channel:message-1",
                  committedAt: "2026-08-20T21:02:00.000Z",
                  kind: "workNote",
                  body: "I tested the keyboard path and **corrected the focus state**.",
                  source: "taskChat",
                  workItemId: "task-1",
                },
                {
                  streamId: "agent-stream:project-room:message-2",
                  committedAt: "2026-08-20T21:03:00.000Z",
                  kind: "modelOutput",
                  body: "The corrected result is ready for review.",
                  source: "projectChat",
                },
                {
                  streamId: "agent-runtime:commentary:message-3",
                  committedAt: "2026-08-20T21:03:30.000Z",
                  kind: "publicCommentary",
                  body: "I found the stale fence and am **verifying the retry**.",
                  source: "runtime",
                  workItemId: "task-1",
                  provisional: true,
                  status: "working",
                },
                {
                  streamId: "agent-runtime:visible:message-4",
                  committedAt: "2026-08-20T21:03:45.000Z",
                  kind: "assistantVisible",
                  body: "I am applying the verified change now.",
                  source: "runtime",
                  provisional: true,
                  status: "working",
                },
                {
                  streamId: "agent-runtime:tool:message-5",
                  committedAt: "2026-08-20T21:04:00.000Z",
                  kind: "toolActivity",
                  body: "Ran commands",
                  source: "runtime",
                  workItemId: "task-1",
                  provisional: true,
                  status: "succeeded",
                  toolCategory: "execute",
                  toolDisplayName: "npm test",
                  durationMs: 1_250,
                },
              ],
              liveStreamTruncated: false,
              providerDelta: "private provider stream must remain hidden",
            },
            {
              agent: {
                id: "agent-c2",
                name: "C2",
                role: "Quality Engineer",
                color: "#69d4a0",
              },
              responsibility: "consultant",
              status: "idle",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
            },
          ],
        } as unknown as AgentActivityProjection;

        act(() =>
          root.render(
            <AgentActivityRail projection={projection} selectedAgentId="agent-c1" />,
          ),
        );

        expect(container.textContent).toContain("Live agent output");
        expect(container.querySelector("section.agent-activity-rail--primary")).not.toBeNull();
        expect(container.querySelectorAll(".agent-activity-rail__identity")).toHaveLength(1);
        expect(container.querySelector(".agent-work-narrative__agent")).toBeNull();
        expect(
          container.querySelector(".agent-activity-rail__header .factory-agent-face"),
        ).not.toBeNull();
        expect(container.querySelector(".agent-activity-rail__identity-copy")?.textContent).toContain(
          "Software Engineer · Claude",
        );
        expect(container.textContent).toContain("Model output");
        expect(container.textContent).toContain("Work note");
        expect(container.textContent).toContain("Live commentary");
        expect(container.textContent).toContain("Visible output");
        expect(container.textContent).toContain("Tool activity");
        expect(container.textContent).toContain("C1");
        expect(container.textContent).toContain("Claude");
        expect(container.textContent).not.toContain("Build the activity rail");
        expect(container.textContent).not.toContain("TASK-1 · Project visibility");
        expect(container.textContent).toContain("corrected the focus state");
        expect(container.textContent).toContain("corrected result is ready for review");
        expect(container.textContent).toContain("verifying the retry");
        expect(container.textContent).toContain("applying the verified change now");
        expect(container.textContent).toContain("Ran commands");
        expect(container.textContent).toContain("Live");
        expect(container.textContent).toContain("Tool succeeded");
        expect(container.textContent).not.toContain("raw tool output stay hidden");
        expect(container.textContent).toContain("task-1");
        expect(container.textContent).not.toContain("Project position 84");
        expect(container.textContent).not.toContain("Showing the latest live output");
        expect(
          container.querySelector(".agent-work-narrative__stream")?.getAttribute("aria-live"),
        ).toBe("polite");
        const orderedEntries = Array.from(
          container.querySelectorAll(".agent-work-narrative__stream-entry"),
        );
        expect(orderedEntries).toHaveLength(5);
        // Both Markdown commentary and the plain live stream expose a full-text copy control.
        expect(orderedEntries.slice(0, 4).every(item => item.querySelector('[aria-label="Copy full text"]'))).toBe(true);

        // ADR-297: the kind stays available to screen readers; messages show their author instead.
        expect(orderedEntries.map((item) =>
          item.querySelector("header .sr-only")?.textContent,
        )).toEqual([
          "Work note",
          "Model output",
          "Live commentary",
          "Visible output",
          "Tool activity",
        ]);
        expect(orderedEntries.map((item) =>
          item.querySelector(".agent-work-narrative__entry-author")?.textContent,
        )).toEqual(["C1", "C1", "C1", "C1", undefined]);
        expect(container.querySelector(".agent-work-narrative__entry-kind")).toBeNull();
        expect(container.querySelectorAll(".agent-work-narrative__stream-entry.is-live")).toHaveLength(2);
        expect(container.querySelector(".agent-work-narrative__cursor")).not.toBeNull();
        expect(container.querySelector(".agent-activity-card__status.is-running")).not.toBeNull();
        expect(container.querySelector(".agent-activity-rail__signal.is-active")).not.toBeNull();
        expect(container.querySelector(".agent-activity-card__status-copy")?.textContent).toBe(
          "Working on assigned Task",
        );
        expect(container.querySelector(".agent-work-narrative__tool-label")?.textContent).toBe(
          "Ran commands",
        );
        const toolDetails = container.querySelector<HTMLDetailsElement>(
          ".agent-work-narrative__tool",
        );
        expect(toolDetails?.open).toBe(false);

        act(() => toolDetails?.querySelector("summary")?.click());
        expect(toolDetails?.open).toBe(true);
        expect(toolDetails?.textContent).toContain("Operation");
        expect(toolDetails?.textContent).toContain("npm test");
        expect(toolDetails?.textContent).toContain("Succeeded");
        expect(toolDetails?.textContent).toContain("1.3 s");
        expect(container.textContent).not.toContain("M1");
        expect(container.textContent).not.toContain("C2");
        expect(container.textContent).not.toContain("raw provider reasoning");
        expect(container.textContent).not.toContain("private provider stream");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10-08/UI-165 merges provisional visible output into the chronological live stream", () => {
        const entry: AgentActivityEntry = {
          agent: {
            id: "agent-c1",
            name: "C1",
            role: "Software Engineer",
            color: "#f1b45f",
            runtimeKind: "ollama-local",
            configuredModel: "orchestra-qwen3.8:27b-64k",
          },
          responsibility: "consultant",
          status: "working",
          activeTaskCount: 1,
          tasks: [],
          narrative: [],
          narrativeTruncated: false,
          liveStream: [{
            streamId: "agent-runtime:visible:answer-1",
            committedAt: "2026-08-24T18:00:00.000Z",
            kind: "assistantVisible",
            body: "I am implementing the requested behavior now.",
            source: "runtime",
            provisional: true,
            status: "working",
            truncated: true,
          }],
          liveStreamTruncated: false,
        };

        const projection = (agent: AgentActivityEntry): AgentActivityProjection => ({
          asOfPosition: "visible:1",
          rosterCount: 1,
          activeAgentCount: 1,
          agents: [agent],
        });

        act(() => root.render(
          <AgentActivityRail projection={projection(entry)} selectedAgentId="agent-c1" />,
        ));
        expect(container.textContent).toContain(
          "I am implementing the requested behavior now.",
        );
        expect(container.textContent).toContain("Visible output");
        expect(container.textContent).toContain("Earlier visible output was omitted");
        expect(container.querySelector(".agent-work-narrative__cursor")).not.toBeNull();
        expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
        expect(container.querySelectorAll(".agent-work-narrative__stream")).toHaveLength(1);
        expect(container.textContent).not.toContain("Project position visible:1");
        expect(container.textContent).not.toContain(
          "Provider-visible response text is provisional",
        );

        act(() => root.render(
          <AgentActivityRail
            projection={projection({ ...entry, liveStreamTruncated: true })}
            selectedAgentId="agent-c1"
          />,
        ));
        expect(container.textContent).toContain("Showing the latest live output");

        act(() => root.render(
          <AgentActivityRail
            projection={projection({ ...entry, liveStream: [] })}
            selectedAgentId="agent-c1"
          />,
        ));
        expect(container.textContent).toContain(
          "Waiting for the agent's first output",
        );
        expect(
          container.querySelector(".agent-work-narrative__empty")?.classList,
        ).toContain("agent-work-narrative__stream-entry");
        expect(container.textContent).toContain(
          "The assistant-visible response has not started yet.",
        );
        expect(container.textContent).not.toContain("Token stream");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("falls back to the compatible public-note narrative for older snapshots", () => {
        const projection: AgentActivityProjection = {
          asOfPosition: "84",
          rosterCount: 1,
          activeAgentCount: 1,
          agents: [{
            agent: { id: "agent-c1", name: "C1", role: "Engineer", color: "#f1b45f" },
            responsibility: "consultant",
            status: "working",
            activeTaskCount: 0,
            tasks: [],
            narrative: [{
              narrativeId: "agent-work:legacy",
              committedAt: "2026-08-20T21:02:00.000Z",
              body: "Legacy public work note",
              source: "taskChat",
              workItemId: "task-1",
            }],
            narrativeTruncated: false,
          }],
        };

        act(() => root.render(<AgentActivityRail projection={projection} />));
        expect(container.textContent).toContain("Work note");
        expect(container.textContent).toContain("Legacy public work note");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-151/165: a selected local provider starting late says Waiting for Ollama and then becomes ready", async () => {
        const base = rollingProjection([]);
        const entry = { ...base.agents[0]!, responsibility: "consultant" as const,
          agent: { ...base.agents[0]!.agent, runtimeKind: "ollama-local" as const }, status: "starting" as const,
          reasonCode: "PROJECT_RUNTIME_OLLAMA_WAITING" };
        act(() => root.render(<AgentActivityRail projection={{ ...base, agents: [entry] }} />));
        expect(container.querySelector('.agent-activity-rail__status')?.textContent).toContain("Waiting for Ollama");
        expect(container.textContent).not.toContain("Runtime unavailable");
        expect(container.querySelector('.agent-activity-rail__recovery[role="alert"]')).toBeNull();
        act(() => root.render(<AgentActivityRail projection={{ ...base, agents: [{ ...entry, status: "ready", reasonCode: undefined }] }} />));
        expect(container.querySelector('.agent-activity-rail__status')?.textContent).toContain("Runtime available");
        expect(container.textContent).not.toContain("Waiting for Ollama");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/151/165: automatic recovery is active without an unavailable-runtime alert, then clears on success", async () => {
        const base = rollingProjection([]);
        const recovering: AgentActivityProjection = { ...base, agents: [{ ...base.agents[0]!, status: "recovering",
          observed: { stage: "preparingResponse", elapsedMs: 1_250 },
          liveStream: [{ streamId: "prior-turn", kind: "assistantVisible", body: "The earlier attempt stopped.",
            committedAt: "2026-11-06T18:00:00.000Z", source: "runtime", status: "failed" }] }] };
        act(() => root.render(<AgentActivityRail projection={recovering} onChangeAgent={vi.fn()} />));
        expect(container.querySelector('.agent-activity-rail__status')?.textContent).toContain("Recovering automatically");
        expect(container.querySelector('.agent-activity-rail__status')?.className).toContain("is-running");
        expect(container.querySelector('.agent-activity-rail__status')?.className).toContain("--active");
        expect(container.querySelector('.agent-activity-rail__recovery[role="alert"]')).toBeNull();
        expect(container.textContent).not.toContain("Runtime unavailable");
        expect(container.textContent).toContain("The earlier attempt stopped.");
        const limited: AgentActivityProjection = { ...recovering, agents: [{ ...recovering.agents[0]!,
          agent: { ...recovering.agents[0]!.agent, runtimeKind: "claude-code-cli" }, responsibility: "consultant",
          activeTaskCount: 1, tasks: [{ id: "t", key: "TASK-1", title: "Check", state: "IN_PROGRESS", attention: "NORMAL",
            executionPhase: "recovering", providerResetAt: "2026-12-15T05:30:00Z" }] }] };
        act(() => root.render(<AgentActivityRail projection={limited} onChangeAgent={vi.fn()} />));
        expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Claude Code usage limit");
        expect(container.querySelector(".agent-activity-rail__status.is-running, .agent-activity-rail__recovery[role='alert']")).toBeNull();
        expect(container.textContent).toContain("Automatic resume scheduled");
        const held: AgentActivityProjection = { ...limited, agents: limited.agents.map(entry => ({
          ...entry, status: "failed", tasks: entry.tasks.map(task => ({ ...task, usageLimit: "provider", executionPhase: "needsYou" })),
        })) };
        act(() => root.render(<AgentActivityRail projection={held} onChangeAgent={vi.fn()} />));
        expect(container.textContent).toContain("The current profile won’t retry automatically");
        expect(container.textContent).not.toMatch(/Automatic resume|Runtime unavailable|Waiting to resume/);
        const login: AgentActivityProjection = { ...held, agents: held.agents.map(entry => ({
          ...entry, status: "failed", reasonCode: "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED", tasks: entry.tasks.map(task => ({
            id: task.id, key: task.key, title: task.title, state: task.state, attention: task.attention,
            signInRequired: true, executionPhase: "needsYou", providerResetAt: "2026-12-15T05:30:00Z",
          })),
        })) };
        act(() => root.render(<AgentActivityRail projection={login} onChangeAgent={vi.fn()} />));
        expect(container.textContent).toContain("Claude Code sign-in required");
        expect(container.textContent).not.toMatch(/Automatic resume|Runtime unavailable|Retry Agent|Waiting to resume/);
        act(() => root.render(<AgentActivityRail projection={{ ...recovering,
          agents: recovering.agents.map(({ observed: _old, ...entry }) => ({ ...entry, status: "ready" })) }} />));
        expect(container.querySelector('.agent-activity-rail__status')?.textContent).not.toContain("Recovering");
        expect(container.querySelector('.agent-activity-rail__status')?.className).not.toContain("is-running");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/123/165: runtime availability and uncertain tool outcomes retain distinct recovery paths", async () => {
        const onChangeAgent = vi.fn();
        const projection: AgentActivityProjection = {
          asOfPosition: "85",
          rosterCount: 1,
          activeAgentCount: 0,
          agents: [
            {
              agent: {
                id: "agent-m1",
                name: "M1",
                role: "Project Manager",
                color: "#f49a91",
              },
              responsibility: "manager",
              status: "failed",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
              observedAt: "2026-08-20T21:01:00.000Z",
              reasonCode: "PERSISTENT_BACKEND_UNAVAILABLE",
            },
          ],
        };

        act(() => root.render(
          <AgentActivityRail
            projection={projection}
            onChangeAgent={onChangeAgent}
          />,
        ));
        expect(container.textContent).toContain("Runtime unavailable");
        expect(container.querySelector(".agent-activity-card--failed")).not.toBeNull();
        expect(container.textContent).toContain("PERSISTENT_BACKEND_UNAVAILABLE");
        expect(container.querySelector(".agent-activity-card__status.is-running")).toBeNull();
        expect(container.querySelector(".agent-activity-rail__signal.is-active")).toBeNull();
        const notice = container.querySelector(".agent-activity-rail__recovery");
        expect(notice?.getAttribute("role")).toBe("alert");
        expect(notice?.querySelector("strong")?.textContent).toBe("! Runtime unavailable");
        expect(notice?.querySelector("code")?.textContent).toBe("PERSISTENT_BACKEND_UNAVAILABLE");
        expect(notice?.querySelector("strong > span")?.getAttribute("aria-hidden")).toBe("true");
        expect(notice?.textContent).toContain("Change the Agent or its runtime to continue.");
        expect(notice?.querySelectorAll("button")).toHaveLength(1);
        const changeManager = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Change Agent",
        );
        expect(changeManager).toBeDefined();

        act(() => changeManager?.click());
        expect(onChangeAgent).toHaveBeenCalledWith("agent-m1");

        act(() => root.render(<AgentActivityRail projection={{...projection,agents:projection.agents.map(entry=>({...entry,
          reasonCode:"PERSISTENT_BACKEND_ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE"}))}} onChangeAgent={onChangeAgent} />));
        expect(container.textContent).toContain("Muse Code cannot start its shell sandbox.");
        expect(container.textContent).toContain("muse sandbox windows setup");
        expect(container.textContent).toContain("Your saved work is preserved.");

        // UI-155/157: compact controls preserve explicit recovery and truthful pending state.
        let failRetry!: (error: Error) => void;
        type RetryResult = Awaited<ReturnType<ProjectRegistryClient["retryManager"]>>;
        let finishRetry!: (result: RetryResult) => void;
        const retry = vi.spyOn(ProjectRegistryClient.prototype, "retryManager")
          .mockReturnValueOnce(new Promise<RetryResult>((_resolve, reject) => { failRetry = reject; }))
          .mockReturnValueOnce(new Promise<RetryResult>((resolve) => { finishRetry = resolve; }));
        const bootstrap = {
          serviceBaseUrl: "http://127.0.0.1:43123",
          sessionAuthorization: "test-runtime-notice-session", contractVersion: "1", serviceVersion: "test", instanceId: "test",
        };
        try {

          const signedOut = { ...projection, agents: projection.agents.map(entry => ({ ...entry,
            agent: { ...entry.agent, runtimeKind: "codex-cli" as const }, reasonCode: "PROJECT_RUNTIME_NOT_AUTHENTICATED" })) };
          act(() => root.render(<AgentActivityRail projection={signedOut} bootstrap={bootstrap} projectId="project-1" />));
          expect(container.textContent).toContain("M1 will continue automatically once connected.");
          expect(container.textContent).toContain("Retry now");
          expect(container.textContent).not.toContain("Resume after sign-in");
          expect(retry).not.toHaveBeenCalled();

          act(() => root.render(<AgentActivityRail projection={projection} onChangeAgent={onChangeAgent}
            bootstrap={bootstrap} projectId="project-1" />));
          const actions = container.querySelector(".agent-activity-rail__recovery-actions")!;
          const retryButton = actions.querySelector<HTMLButtonElement>("button")!;
          expect(actions.querySelectorAll("button")).toHaveLength(2);
          expect(retryButton.type).toBe("button");
          expect(retryButton.textContent).toBe("Retry Agent");
          expect(retry).not.toHaveBeenCalled();

          act(() => retryButton.focus());
          expect(document.activeElement).toBe(retryButton);
          await act(async () => { retryButton.click(); await vi.dynamicImportSettled(); });
          expect(retry).toHaveBeenCalledExactlyOnceWith("project-1");
          expect(retryButton.disabled).toBe(true);
          expect(retryButton.textContent).toBe("Retrying Agent…");
          expect(actions.querySelectorAll("button")[1]?.disabled).toBe(false);

          act(() => retryButton.click());
          expect(retry).toHaveBeenCalledTimes(1);
          await act(async () => failRetry(new Error("unavailable")));
          expect(retryButton.disabled).toBe(false);
          expect(container.textContent).toContain("The retry result could not be confirmed.");
          await act(async () => { retryButton.click(); await vi.dynamicImportSettled(); });
          expect(retry).toHaveBeenCalledTimes(2);
          const renderRetryState = (status: AgentActivityEntry["status"], projectId = "project-1") => act(() => root.render(
            <AgentActivityRail projection={{ ...projection, agents: [{ ...projection.agents[0]!, status }] }}
              onChangeAgent={onChangeAgent} bootstrap={bootstrap} projectId={projectId} />));
          renderRetryState("starting");
          expect(container.querySelector("progress")?.getAttribute("aria-label")).toBe("Agent retry in progress");
          expect(container.textContent).toContain("Connecting to the Agent runtime…");
          renderRetryState("responding");
          expect(container.textContent).toContain("Retrying Agent…");
          expect(container.textContent).toContain("Preparing a response");
          renderRetryState("ready");
          expect(container.querySelector("[aria-busy=true]")).not.toBeNull();
          await act(async () => finishRetry({ retried: 1, status: "failed", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE" }));
          expect(container.querySelector("progress")).toBeNull();
          expect(container.textContent).toContain("Agent retry failed: ACP_RUNTIME_PROVIDER_UNAVAILABLE");
          renderRetryState("failed");
          retry.mockResolvedValueOnce({ retried: 1, status: "completed" });
          await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === "Retry Agent")!.click(); });
          expect(container.textContent).toContain("Agent retry finished.");

          act(() => root.render(<AgentActivityRail projection={signedOut} bootstrap={bootstrap} projectId="project-1" />));
          retry.mockResolvedValueOnce({ retried: 0, status: "failed", reasonCode: "PROJECT_RUNTIME_NOT_AUTHENTICATED" });
          await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === "Retry now")!.click(); });
          expect(container.querySelectorAll(".agent-activity-rail__recovery")).toHaveLength(1);
          expect(container.textContent).toContain("Sign-in is still required.");
          renderRetryState("ready");
          expect(container.querySelector(".agent-activity-rail__recovery")).toBeNull();
          expect(container.textContent).not.toContain("Sign-in is still required.");
          renderRetryState("failed");

          retry.mockReturnValueOnce(new Promise<RetryResult>((resolve) => { finishRetry = resolve; }));
          await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === "Retry Agent")!.click(); });
          renderRetryState("ready", "project-2");
          await act(async () => finishRetry({ retried: 1, status: "completed" }));
          expect(container.textContent).not.toContain("Agent retry finished.");
          expect(container.querySelector("progress")).toBeNull();

          const consultant = { ...projection, agents: [{ ...projection.agents[0]!, responsibility: "consultant" as const }] };

          act(() => root.render(<AgentActivityRail projection={consultant} onChangeAgent={onChangeAgent}
            bootstrap={bootstrap} projectId="project-1" />));
          expect(container.querySelector("[role=alert]")?.textContent).toContain("Change the subagent profile or its runtime to continue.");
          expect(container.querySelectorAll(".agent-activity-rail__recovery button")).toHaveLength(1);
          expect(container.querySelector(".agent-activity-rail__recovery button")?.textContent).toBe("Change subagent profile");

          const changesBeforeRecovery = onChangeAgent.mock.calls.length;
          for (const responsibility of ["manager", "consultant"] as const) {
            for (const reasonCode of ["ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", "PERSISTENT_BACKEND_ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN"]) {
              const uncertain = { ...projection, agents: [{ ...projection.agents[0]!, responsibility, reasonCode,
                observed: { stage: "preparingResponse" as const, elapsedMs: 100 } }] };
              act(() => root.render(<AgentActivityRail projection={uncertain} onChangeAgent={onChangeAgent}
                bootstrap={bootstrap} projectId="project-1" />));
              const recovery = container.querySelector(".agent-activity-rail__recovery[role=alert]")!;
              expect(recovery.querySelector("strong")?.textContent).toBe("! Recovery needed");
              expect(recovery.querySelector("code")?.textContent).toBe(reasonCode);
              expect(recovery.textContent).toContain(`It needs to be checked before the ${responsibility === "manager" ? "Agent" : "subagent"} can continue.`);
              expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Recovery needed");
              expect(container.querySelector(".agent-activity-rail__status")?.textContent).not.toContain("Preparing a response");
              expect(container.textContent).not.toContain("Runtime unavailable");
              expect(recovery.textContent).not.toContain("Change the");
              const actions = [...recovery.querySelectorAll("button")];
              expect(actions.map(button => button.textContent)).toEqual(responsibility === "manager" ? ["Retry Agent"] : []);
              if (responsibility === "manager") {
                const retryCalls = retry.mock.calls.length;
                retry.mockResolvedValueOnce({ retried: 1, status: "completed" });
                await act(async () => actions[0]!.click());
                expect(retry.mock.calls.length).toBe(retryCalls + 1);
                expect(retry.mock.calls.at(-1)).toEqual(["project-1"]);
              }
            }
          }
          expect(onChangeAgent.mock.calls.length, "receipt recovery never requests a provider change").toBe(changesBeforeRecovery);
          const uncertainManager = { ...projection, agents: [{ ...projection.agents[0]!, reasonCode: "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN" }] };
          act(() => root.render(<AgentActivityRail projection={uncertainManager} bootstrap={bootstrap} projectId="project-1" />));
          expect(container.querySelector(".agent-activity-rail__recovery[role=alert] button")?.textContent).toBe("Retry Agent");
          act(() => root.render(<AgentActivityRail projection={uncertainManager} />));
          expect(container.querySelector(".agent-activity-rail__recovery[role=alert]")?.textContent).toContain("Recovery needed");
          expect(container.querySelector(".agent-activity-rail__recovery[role=alert] button")).toBeNull();
          act(() => root.render(<AgentActivityRail projection={uncertainManager} projectSuspended onChangeAgent={onChangeAgent} />));
          expect(container.querySelector(".agent-activity-rail__recovery")).toBeNull();
          expect(container.querySelector(".agent-activity-rail__status")?.textContent).toContain("Paused");

          act(() => root.render(<AgentActivityRail projection={projection} />));
          expect(container.querySelector(".agent-activity-rail__recovery")).toBeNull();

          act(() => root.render(<AgentActivityRail projection={{ ...projection, agents: [{ ...projection.agents[0]!, status: "ready" }] }}
            onChangeAgent={onChangeAgent} />));
          expect(container.querySelector(".agent-activity-rail__recovery")).toBeNull();
        } finally {
          retry.mockRestore();
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows a bounded waiting animation only while an agent is actively working", () => {
        const projection: AgentActivityProjection = {
          asOfPosition: "86",
          rosterCount: 1,
          activeAgentCount: 1,
          agents: [{
            agent: { id: "agent-c1", name: "C1", role: "Engineer", color: "#f1b45f" },
            responsibility: "consultant",
            status: "working",
            activeTaskCount: 0,
            tasks: [],
            narrative: [],
            narrativeTruncated: false,
            liveStream: [],
            liveStreamTruncated: false,
          }],
        };

        act(() => root.render(<AgentActivityRail projection={projection} />));
        expect(container.textContent).toContain("Waiting for the agent's first output");
        expect(container.querySelectorAll(".agent-work-narrative__waiting i")).toHaveLength(3);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-62/UI-120/151 interrupts the exact selected-agent turn", async () => {
        const onInterrupt = vi.fn().mockResolvedValue(true);
        const projection: AgentActivityProjection = {
          asOfPosition: "87",
          rosterCount: 1,
          activeAgentCount: 1,
          agents: [{
            agent: {
              id: "agent-c1",
              name: "PuddingPop",
              role: "Software Engineer",
              color: "#f1b45f",
            },
            responsibility: "consultant",
            status: "working",
            activeTaskCount: 0,
            tasks: [],
            narrative: [],
            narrativeTruncated: false,
            control: {
              agentAttemptId: "attempt:live",
              version: 1,
            },
          }],
        };

        await act(async () => {
          root.render(
            <AgentActivityRail
              projection={projection}
              onInterrupt={onInterrupt}
            />,
          );
        });
        const stop = container.querySelector<HTMLButtonElement>(
          "[aria-label=\"Stop PuddingPop's current turn\"]",
        );
        expect(stop).not.toBeNull();
        expect(stop?.disabled).toBe(false);
        await act(async () => stop?.click());
        expect(onInterrupt).toHaveBeenCalledWith(
          "agent-c1",
          "attempt:live",
          1,
        );
        expect(container.textContent).toContain("Stopping current turn");
        expect(stop?.disabled).toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-55/UI-151/159/162 follows new rows until the user scrolls away", () => {

        act(() =>
          root.render(
            <AgentActivityRail projection={rollingProjection(["Opening approach"])} />,
          ),
        );
        const stream = container.querySelector<HTMLOListElement>(
          ".agent-work-narrative__stream",
        );
        expect(stream).not.toBeNull();
        if (stream === null) return;

        let streamHeight = 400;
        const clientHeight = 200;
        let streamTop = 200;
        const scrollTo = vi.fn(({ top }: ScrollToOptions) => {
          streamTop = Math.max(0, Number(top) - clientHeight);
        });
        Object.defineProperties(stream, {
          clientHeight: { configurable: true, get: () => clientHeight },
          scrollHeight: { configurable: true, get: () => streamHeight },
          scrollTop: {
            configurable: true,
            get: () => streamTop,
            set: (value: number) => {
              streamTop = value;
            },
          },
          scrollTo: { configurable: true, value: scrollTo },
        });

        streamHeight = 480;

        act(() =>
          root.render(
            <AgentActivityRail
              projection={rollingProjection(["Opening approach", "Ran commands"])}
            />,
          ),
        );
        expect(scrollTo).toHaveBeenLastCalledWith({
          top: 480,
          behavior: "smooth",
        });

        act(() => stream.dispatchEvent(new Event("scrollend")));

        act(() => stream.dispatchEvent(new Event("wheel", { bubbles: true })));
        streamTop = 40;

        act(() => stream.dispatchEvent(new Event("scroll", { bubbles: true })));
        expect(
          container.querySelector<HTMLButtonElement>(
            '[aria-label="Jump to latest M1 output"]',
          ),
        ).not.toBeNull();

        const callsBeforePausedUpdate = scrollTo.mock.calls.length;
        streamHeight = 560;

        act(() =>
          root.render(
            <AgentActivityRail
              projection={rollingProjection([
                "Opening approach",
                "Ran commands",
                "Found the failing boundary",
              ])}
            />,
          ),
        );
        expect(scrollTo).toHaveBeenCalledTimes(callsBeforePausedUpdate);

        act(() =>
          container
            .querySelector<HTMLButtonElement>(
              '[aria-label="Jump to latest M1 output"]',
            )
            ?.click(),
        );
        expect(scrollTo).toHaveBeenLastCalledWith({
          top: 560,
          behavior: "smooth",
        });
        expect(
          container.querySelector('[aria-label="Jump to latest M1 output"]'),
        ).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-55/NFR-UX-001 collapses rolling output under reduced motion", () => {
        vi.stubGlobal(
          "matchMedia",
          vi.fn(() => ({ matches: true })),
        );

        act(() =>
          root.render(
            <AgentActivityRail projection={rollingProjection(["Opening approach"])} />,
          ),
        );
        const stream = container.querySelector<HTMLOListElement>(
          ".agent-work-narrative__stream",
        );
        expect(stream).not.toBeNull();
        if (stream === null) return;
        const scrollTo = vi.fn();
        Object.defineProperties(stream, {
          scrollHeight: { configurable: true, get: () => 480 },
          scrollTo: { configurable: true, value: scrollTo },
        });

        act(() =>
          root.render(
            <AgentActivityRail
              projection={rollingProjection(["Opening approach", "Ran commands"])}
            />,
          ),
        );
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 480, behavior: "auto" });
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
  await assertUICase("UI-157/UI-151: an agent's live output says when the server has not projected it, then opens its rail", async () => {
    const onChangeAgent = vi.fn();
    // AgentLiveOutput reads only these fields of the cockpit projection.
    const cockpit = { loadedProjectId: "project-1", projectRevision: 3 } as unknown as ProjectCockpitProjection;
    const show = (projection: ProjectCockpitProjection) => root.render(<AgentLiveOutput projection={projection} agentId="agent-m1"
      projectSuspended={false} projectControlsUnavailable={false} bootstrap={undefined} onChangeAgent={onChangeAgent} />);
    await act(async () => show(cockpit));
    expect(container.querySelector("[role='alert']")?.textContent).toContain("Live output unavailable");
    const activity = rollingProjection([]);
    const visible = { streamId: "visible-1", committedAt: "2026-12-07T12:00:00.000Z", kind: "assistantVisible" as const,
      body: "Reading the brief", source: "runtime" as const, provisional: true, status: "working" as const };
    await act(async () => show({ ...cockpit, agentActivity: { ...activity, agents: [{ ...activity.agents[0]!, liveStream: [visible] }] } }));
    await act(async () => { await import("../AgentActivityRail.js"); });
    expect(container.querySelector(".agent-work-narrative__stream")?.textContent).toContain("Reading the brief");
    expect(container.textContent).not.toContain("Live output unavailable");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}, 120_000);
