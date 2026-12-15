// Verifies work hierarchy rendering, state, attention, and selection behavior; Plan mode's planning board and diagram tabs; the
// phase review flyout; and Design mode beside them (ADR-360/UI-175): the workspace, the screens a phase review draws, and the canvas.
import { StrictMode, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type {
  WorkHierarchyItem,
  WorkHierarchyProjection,
} from "../../core/work-hierarchy.js";
import type { TaskWorkingSetAuditView } from "../../core/task-working-set-audit.js";
import type { TaskUsageClientPort } from "../../core/task-usage-port.js";
import type { WorkPlanProjection } from "../../core/project-plan.js";
import type { WorkspaceAgent } from "../FactoryWorkspaceShared.js";
import { WorkHierarchyView, WorkItemDetailView } from "../WorkHierarchyView.js";
import type { AgentActivityProjection, AgentActivityTask } from "../../core/agent-activity.js";
import { AgentExecutionControlClient } from "../../client/agent-execution-control.js";
import { HumanProjectCommandsClient } from "../../client/human-project-commands.js";
import { ChatAgentWork } from "../ChatAgentWork.js";
import { formatCommittedInstant } from "../committed-instant.js";
import GovernanceWorkspaceView from "../GovernanceWorkspaceView.js";
import WorkspaceToolbar from "../WorkspaceToolbar.js";
import { ChatActionFlyout } from "../ChatActionFlyout.js";
import { assertUICase } from "../../tests/scenario-case.js";
import type { ProjectDiagramKind, ProjectDiagramSummary, ProjectDiagramView } from "../../core/project-diagrams.js";
import ProjectDiagrams from "../ProjectDiagrams.js";
import { isPlanModeView, PlanTabs, type PlanView } from "../plan-tabs.js";
import { layoutArchitecture, layoutFlowchart, layoutMindmap, layoutSequence, type DiagramBox } from "../diagram-layout.js";
import { FakeProjectDiagrams, diagramSummary, paymentSequenceView, platformArchitectureView, releaseIdeasView, signInFlowView } from "../../../../testkit/ui/fake-project-diagrams.js";
import { blankWorkPlan, parallelWorkPlan } from "../../../../testkit/ui/fake-project-plans.js";
import workspaceStyles from "../orchestra.css?inline";
import { verifyDesignWorkspaceContract } from "./design-workspace.cases.js";
import { verifyReviewDesignsContract } from "./review-designs.cases.js";
import { verifyDesignCanvasContract } from "./design-canvas.cases.js";
import { verifyWorkFlowContract } from "./work-flow.cases.js";

// ADR-360: Design mode and the phase review draw screens with a stand-in for Puck that says what it was given; the canvas cases load the real one.
vi.mock("../DesignCanvas.js", async () => ({ default: (await import("./design-workspace.cases.js")).DesignCanvasStandIn }));

/** Extract one authored CSS rule body so a layout regression fails on the real stylesheet. */
function cssRule(selector: string): string {
  const match = workspaceStyles.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*\\{([^}]*)\\}`, "u"));
  if (match === null) throw new Error(`Missing CSS rule: ${selector}`);
  return match[1]!;
}

let container: HTMLDivElement;

let root: Root;

const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

const manager: WorkspaceAgent = {
  id: "agent-manager",
  name: "Mischief Manager",
  role: "Project Manager",
  color: "#f38e87",
};

const consultant: WorkspaceAgent = {
  id: "agent-consultant",
  name: "Noodle Ninja",
  role: "Software Engineer",
  color: "#efb357",
};

/** Documents the item fixture boundary used by this contract. */ function item(
  overrides: Partial<WorkHierarchyItem> & Pick<WorkHierarchyItem, "id" | "key" | "title">,
): WorkHierarchyItem {
  return {
    level: "task",
    version: 1,
    description: "Bounded delivery scope.",
    kind: "implementation",
    workKind: "implementation",
    priority: "P1",
    state: "IN_PROGRESS",
    waitKind: "NONE",
    attention: "NORMAL",
    waitReason: null,
    reconciliationRequired: false,
    assignedTo: { kind: "agent", id: "agent-manager" },
    assignedBy: { kind: "agent", id: "agent-manager" },
    parentId: null,
    iterationId: null,
    dependencyWorkItemIds: [],
    hierarchyStatus: "linked",
    progress: { completed: 0, total: 1, percent: 0 },
    executionContract: null,
    checks: [],
    evidence: [],
    submissions: [],
    resolutionProposal: null,
    latestResolution: null,
    ...overrides,
  };
}

const request = { requestId: "cmd:eight-queens", title: "Eight Queens browser app delivery" };

const task = item({
  id: "task-1",
  key: "TASK-FA056BC2",
  level: "task",
  title: "Build and publish the Eight Queens browser app",
  description: "Implement the polished responsive Eight Queens browser app.",
  request,
  assignedTo: { kind: "agent", id: consultant.id },
  state: "CLOSED",
  progress: { completed: 1, total: 1, percent: 100 },
  executionContract: {
    action: "work",
    artifactPolicy: "projectOutput",
    previewOperationBudget: 4,
    acceptanceCriteria: [
      "The app provides a usable interactive Eight Queens board.",
      "All primary controls are keyboard accessible.",
    ],
    evidenceRequirements: ["Self-check results", "Managed Preview readiness"],
    stopCondition: "Submit only after implementation, checks, and Preview are complete.",
  },
  checks: [
    {
      key: "acceptance",
      version: 1,
      phase: "acceptance",
      required: true,
      state: "PASSED",
      verifierKind: "deterministic",
      evidenceIds: ["evidence-1"],
    },
  ],
  submissions: [
    {
      id: "submission-1",
      summary: "Noodle Ninja completed the polished Eight Queens app.",
      artifactRefs: ["result:output/index.html"],
      checkRefs: ["acceptance:output/self-check.cjs"],
      evidenceRefs: ["preview-verification:1"],
      risks: ["Preview budget prevented one clean-session retry."],
      submittedAt: "2026-08-24T18:01:42.990Z",
    },
  ],
  latestResolution: {
    code: "COMPLETED",
    summary: "Accepted on the consultant's self-check and Preview evidence.",
    evidenceIds: [],
    checkVersions: {},
  },
});

const projection: WorkHierarchyProjection = {
  asOfPosition: "104",
  truncated: false,
  items: [task],
};

// ADR-312/UI-171: the planning board fixture, the Phase 0 characters example.
const artist: WorkspaceAgent = { id: "artist", name: "Artist", role: "Artist", color: "#efb357" };

/** One committed Task filed under the plan. */
function plannedTask(overrides: Partial<WorkHierarchyItem> & Pick<WorkHierarchyItem, "id" | "key" | "title">): WorkHierarchyItem {
  return {
    level: "task", version: 1, description: "", kind: "design", workKind: "design", priority: "P1", state: "IN_PROGRESS",
    waitKind: "NONE", attention: "NORMAL", waitReason: null, reconciliationRequired: false,
    assignedTo: { kind: "agent", id: "artist.sub-1a2b3c4d5e6f" }, assignedBy: { kind: "agent", id: "lead" }, parentId: null, iterationId: null,
    dependencyWorkItemIds: [], hierarchyStatus: "linked", progress: { completed: 0, total: 1, percent: 0 }, executionContract: null,
    checks: [], evidence: [], submissions: [], resolutionProposal: null, latestResolution: null,
    request: { requestId: "request-1", title: "Character sheets", stageId: "phase-0", filedAt: "2026-09-28T10:00:00.000Z" },
    ...overrides,
  };
}

const submission = (file: string) => ({ id: `submission:${file}`, summary: "Done.", artifactRefs: [file], checkRefs: [], evidenceRefs: [], risks: [],
  submittedAt: "2026-09-28T10:30:00.000Z" });
const planItems: WorkHierarchyItem[] = [
  plannedTask({ id: "task-design", key: "EMB-1", title: "One-page game design", state: "CLOSED", submissions: [submission("docs/design.md")] }),
  plannedTask({ id: "task-ash", key: "EMB-2", title: "Ash, the ember knight", state: "CLOSED", submissions: [submission("characters/ash.md")] }),
  plannedTask({ id: "task-slime", key: "EMB-3", title: "Cinder slime", state: "IN_PROGRESS", submissions: [submission("characters/slime.md")] }),
  plannedTask({ id: "task-palette", key: "EMB-4", title: "Palette study", state: "READY" }),
  plannedTask({ id: "task-other", key: "EMB-9", title: "Fix the build script", request: { requestId: "request-9", title: "Build fix" } }),
];

const plan: WorkPlanProjection = {
  version: 7, goal: "A cozy pixel dungeon crawler for short evening sessions.", guardrails: ["Windows first"], accepted: false,
  playbook: { id: "game", title: "Game", changed: true },
  activeStageId: "phase-0", waitingOnYou: ["Approve Phase 0: Planning, or ask for another round"], progress: { done: 2, total: 8 },
  phases: [
    { id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: ["You approve the plan"], gate: "human", roundLimit: 3, status: "inReview",
      rounds: 1, progress: { done: 2, total: 6 }, execution: { counts: { notStarted: 2, queued: 1, running: 1, done: 2 } }, nodes: [
        { key: "plan:design", title: "One-page game design", owner: "team", doneWhen: "Fantasy, pillars, core loop", after: [], planTaskId: "design", workItemId: "task-design", round: 1,
          execution: { state: "done" } },
        { key: "plan:ash-sheet", title: "Ash, the ember knight", owner: "team", doneWhen: "", after: ["plan:design"], planTaskId: "ash-sheet", workItemId: "task-ash", round: 1,
          execution: { state: "done" } },
        { key: "plan:slime-sheet", title: "Cinder slime", owner: "team", doneWhen: "", after: ["plan:design"], planTaskId: "slime-sheet", workItemId: "task-slime", round: 2,
          execution: { state: "running", since: "2026-09-28T10:20:00.000Z" } },
        { key: "plan:moss-sheet", title: "Moss, the merchant", owner: "team", doneWhen: "", after: ["plan:design"], planTaskId: "moss-sheet", execution: { state: "notStarted" } },
        { key: "plan:bishop-sheet", title: "The Hollow Bishop", owner: "team", doneWhen: "", after: ["plan:design"], planTaskId: "bishop-sheet", execution: { state: "notStarted" } },
        { key: "task:task-palette", title: "Palette study", owner: "team", doneWhen: "", after: ["plan:ash-sheet"], workItemId: "task-palette", round: 1,
          execution: { state: "queued", since: "2026-09-28T10:25:00.000Z" } },
      ] },
    { id: "mechanics", number: 1, title: "Play mechanics", goal: "", doneWhen: ["You pick a prototype"], gate: "human", roundLimit: 3, status: "next",
      rounds: 0, progress: { done: 0, total: 2 }, execution: { counts: { notStarted: 2 }, startsAfter: { phase: 0, approval: true } }, nodes: [
        { key: "plan:prototypes", title: "Build three greybox prototypes", owner: "team", doneWhen: "", after: [], planTaskId: "prototypes", execution: { state: "notStarted" } },
        { key: "plan:pick", title: "Play them and pick one", owner: "you", doneWhen: "", after: ["plan:prototypes"], planTaskId: "pick", execution: { state: "notStarted" } },
      ] },
  ],
  decisions: [{ at: "2026-09-28T10:05:00.000Z", by: "agent", text: "Greybox before art." }],
  review: { stageId: "phase-0", approvalId: "approval:plan:abc", summary: "The cast and the phases are ready.", submittedAt: "2026-09-28T10:40:00.000Z",
    artifacts: ["docs/design.md"], criteria: [{ criterion: "You approve the plan", met: true, note: "" }] },
};

const planProjection: WorkHierarchyProjection = { asOfPosition: "88", truncated: false, items: planItems, plan };
const buttonsLabeled = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.textContent === label);
const buttonLabeled = (label: string) => buttonsLabeled(label)[0]!;
const planNode = (title: string) => [...container.querySelectorAll<HTMLButtonElement>(".planning-node")].find((node) => node.textContent?.includes(title))!;
/** A projected instant as the board words it: the time of day, or in the details the date too. */
const at = (value: string, full = false) =>
  new Intl.DateTimeFormat(undefined, full ? { dateStyle: "medium", timeStyle: "short" } : { timeStyle: "short" }).format(new Date(value));

// ADR-311 step 3: after Phase 0, Play mechanics is active with an open and an answered You task, and App features is next.
const { review: _planReview, ...unreviewed } = plan;
const acceptedPlan: WorkPlanProjection = {
  ...unreviewed, accepted: true, activeStageId: "mechanics", waitingOnYou: ["Choose: Pick the art style"],
  phases: [
    { ...plan.phases[0]!, status: "done" },
    // The last two carry no execution, as from an older service: the board reads the nearest state from the plan.
    { ...plan.phases[1]!, status: "active", execution: { counts: { notStarted: 1, waitingOnYou: 2, done: 1 } }, nodes: [
      plan.phases[1]!.nodes[0]!, { ...plan.phases[1]!.nodes[1]!, execution: { state: "waitingOnYou" } },
      { key: "plan:art-style", title: "Pick the art style", owner: "you", doneWhen: "One style for every sprite", after: [], planTaskId: "art-style",
        choices: ["Cozy pastel", "Retro 8-bit"] },
      { key: "plan:jump", title: "Jump feel", owner: "you", doneWhen: "", after: [], planTaskId: "jump", choices: ["Snappy", "Floaty"],
        done: { at: "2026-09-28T11:10:00.000Z", choice: "Snappy", note: "Short arc" } }] },
    { id: "features", number: 2, title: "App features", goal: "", doneWhen: [], gate: "human", roundLimit: 3, status: "next", rounds: 0,
      progress: { done: 0, total: 0 }, execution: { counts: {}, startsAfter: { phase: 1, approval: true } }, nodes: [] },
  ],
  yourTasks: [{ taskId: "art-style", stageId: "mechanics", title: "Pick the art style", doneWhen: "One style for every sprite", choices: ["Cozy pastel", "Retro 8-bit"] }],
};

// A draft whose Phase 0 runs: nothing waits for review, so every phase can be reshaped.
const drafted: WorkPlanProjection = { ...unreviewed, waitingOnYou: [],
  phases: [{ ...plan.phases[0]!, status: "active", execution: { counts: { notStarted: 2, queued: 1, running: 1, done: 2 } } }, plan.phases[1]!] };

const playbooks = [
  { id: "game", title: "Game", summary: "Design, prototype, build and polish a game.", phases: ["Planning", "Play mechanics", "App features", "Game implementation", "Polish"],
    phaseIds: ["phase-0", "play-mechanics", "app-features", "game-build", "polish"] },
  { id: "app", title: "App", summary: "Plan and build an app from its mind map and designs, then release it.", phases: ["Planning", "Core build", "Release"] },
  { id: "research-report", title: "Research report", summary: "Answer a question with cited evidence.", phases: ["Planning", "Gather evidence", "Findings", "Write the report"] },
];

/** Right-clicks an element of the board the way a mouse does. */
function rightClick(element: Element, x = 40, y = 60): void {
  act(() => { element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y })); });
}

/** Double-clicks an element of the board. */
function doubleClick(element: Element): void {
  act(() => { element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })); });
}

/** The open right-click menu's entries; the menu sits above the page. */
const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('.planning-menu [role="menuitem"]')].map((item) => item.textContent);
const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.planning-menu [role="menuitem"]')].find((item) => item.textContent === label)!;
const phaseBox = (number: number) => container.querySelectorAll<HTMLElement>(".planning-flow__phase")[number]!;

/** Sets a controlled field's value the way typing or picking does. */
function setField(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string): void {
  const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

// ADR-315/UI-172: Plan mode's diagram tabs, drawn beside the plan's layouts.
const diagramCenter = (box: DiagramBox) => box.x + box.w / 2;
const diagramBoxOf = (boxes: readonly DiagramBox[], id: string) => boxes.find((box) => box.id === id)!;
const diagramButton = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
  .find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name)!;
const settleDiagram = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const diagramFixtures = { before: [() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true), scenarioFixture0], after: [scenarioFixture1, () => vi.unstubAllGlobals()] };

/** Render one diagram tab over the fake, as Plan mode does. */
function diagramTab(props: { kind: ProjectDiagramKind; diagrams: readonly ProjectDiagramSummary[]; client: FakeProjectDiagrams; selected?: string;
  onSelect?: (name: string) => void; onOpenCode?: (ref: { path: string; line?: number }) => Promise<void> }): ReactElement {
  return (
    <ProjectDiagrams kind={props.kind} diagrams={props.diagrams} projectId="project-1" client={props.client}
      tabs={<PlanTabs view={props.kind} plan={false} diagrams onView={() => {}} />}
      onSelect={props.onSelect ?? (() => {})} {...(props.selected === undefined ? {} : { selected: props.selected })}
      {...(props.onOpenCode === undefined ? {} : { onOpenCode: props.onOpenCode })} />
  );
}

it("UI-157/NFR-MNT-001: work-hierarchy-view scenario", async () => {
  // "P8-79 authoritative Work hierarchy"
  {
    await assertUICase("UI-133/159: the list carries titles and status only, and Open raises one detail tab per Task", () => {
        const openItem = vi.fn();

        act(() => root.render(
          <WorkHierarchyView
            projection={projection}
            agents={[manager, consultant]}
            onOpenWorkItem={openItem}
            openWorkItemIds={[]}
          />,
        ));

        // P10UIHEADERS-01/UI-130/157, the title stays visible; the service's exact as-of coordinate is kept
        // for support in the title's tooltip instead of an unexplained number on screen.
        const header = container.querySelector(".work-hierarchy__header")!;
        expect(header.querySelector("h1")?.textContent).toBe("Work");
        expect(header.querySelector("h1")?.classList.contains("sr-only")).toBe(false);
        expect(header.querySelector("h1")?.getAttribute("title")).toBe("Snapshot through project event 104");
        expect(header.getAttribute("data-as-of")).toBe("104");
        expect(header.querySelector("p.sr-only")?.textContent).toContain("Tasks the Agent filed");
        expect(header.textContent).not.toContain("Project position");
        expect(openItem).not.toHaveBeenCalled();

        // ADR-270: the list holds request rows and their Tasks, expanded on open.
        const nodes = () => [...container.querySelectorAll<HTMLElement>("[data-work-item]")];
        expect(nodes().map((node) => node.dataset.workItem)).toEqual([task.id]);
        expect(container.querySelector(`[data-request="${request.requestId}"]`)?.textContent).toContain(request.title);

        // No Manager-authored prose reaches the list.
        expect(container.querySelector(".work-hierarchy__description")).toBeNull();
        expect(container.textContent).not.toContain(task.description);
        expect(container.textContent).toContain("Task · TASK-FA056BC2");
        expect(container.textContent).not.toContain("Iteration");
        expect(container.textContent).not.toContain("Feature");

        // Open delegates to the tab owner; the list never renders the detail itself.
        const taskNode = nodes().find((node) => node.dataset.workItem === task.id)!;

        // The row opens the Task; there is no second Open button.
        expect(taskNode.querySelector(".work-tree__open")).toBeNull();
        expect(taskNode.querySelector(".work-tree__disclosure")?.getAttribute("title")).toBe(task.title);
        act(() => taskNode.querySelector<HTMLButtonElement>(".work-tree__disclosure")!.click());
        expect(openItem).toHaveBeenCalledTimes(1);
        expect(openItem.mock.calls[0]![0]).toMatchObject({ id: task.id, key: task.key });
        expect(container.querySelector(".work-detail")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: Chat, Work and Task detail show one current turn and share one display clock", () => {
      const executionAgentId = `${consultant.id}.sub-123456789abc`;
      const work = item({ id: "a", key: "TASK-A", title: "Review the deployment", assignedTo: { kind: "agent", id: executionAgentId } });
      const since = "2026-11-01T12:00:00Z";
      const show = (turn?: Partial<AgentActivityTask>, current = work, position = projection.asOfPosition) => {
        const activity: AgentActivityProjection | undefined = turn === undefined ? undefined : {
          asOfPosition: position, rosterCount: 1, activeAgentCount: 1,
          agents: [{ agent: consultant, responsibility: "consultant", status: "assigned", activeTaskCount: 1,
            narrative: [], narrativeTruncated: false, tasks: [{ id: work.id, key: work.key, title: work.title,
              state: "IN_PROGRESS", attention: "NORMAL", executionAgentId, ...turn }] }],
        };
        const props = { kind: "work" as const, projectId: "test", agents: [manager, consultant],
          projection: { ...projection, items: [current] }, agentActivity: activity };
        act(() => root.render(<>
          {activity && <ChatAgentWork projection={activity} />}
          <GovernanceWorkspaceView {...props} />
          <GovernanceWorkspaceView {...props} workItemId={work.id} />
        </>));
      };
      const texts = (selector: string) => [...container.querySelectorAll(selector)].map(node => node.textContent);
      const same = (status: string, line: string, elapsed?: string) => {
        expect(texts(".chat-agent-work__strip .chat-agent-work__status, .work-tree__state")).toEqual(Array(3).fill(status));
        expect(texts(".chat-agent-work__spotlight-text, .work-execution__step")).toEqual(Array(3).fill(line));
        expect(texts(".chat-agent-work__strip time, .work-execution time")).toEqual(elapsed ? Array(3).fill(elapsed) : []);
      };
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      vi.setSystemTime(new Date("2026-11-01T12:01:00Z"));
      try {
        const queued: Partial<AgentActivityTask> = { execution: "queued", executionPhase: "localModel", timing: { basis: "queue", since } };
        show(queued);
        const row = container.querySelector(".work-tree__disclosure")!;
        expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toContain("Local model busy");
        same("Queued", "Local model busy. The turn starts when it’s free.", "1m 0s in queue");
        expect(vi.getTimerCount()).toBe(1);
        act(() => vi.advanceTimersByTime(5_000));
        same("Queued", "Local model busy. The turn starts when it’s free.", "1m 5s in queue");
        show({ executionPhase: "paused" });
        same("Paused", "This subagent is paused. Resume to continue with its saved work.");
        expect(vi.getTimerCount()).toBe(0);
        show({ report: { kind: "blocked", summary: "Missing account.", reportedAt: since }, timing: { basis: "report", since } });
        same("Blocked", "Waiting for the Agent · Missing account.", "Reported 1m 5s ago");
        show({ execution: "running", attention: "BLOCKED", currentActivity: { label: "Checking deployment", occurredAt: since } });
        same("Working", "Checking deployment");
        const retry = { workItemId: work.id, expectedVersion: work.version, agentId: executionAgentId, agentAttemptId: "stopped" };
        show({ requestTooLarge: true, retry });
        same("Model request too large", "Work saved. Retry uses a fresh conversation with the same subagent.");
        show({ executionPhase: "recovering" });
        same("Recovering", "Orchestra is recovering this turn automatically.");
        show({ state: "VERIFYING", executionPhase: "managerReview" }, { ...work, state: "VERIFYING" });
        same("Awaiting review", "The Agent needs to accept the result or request changes.");

        // All three clocks should share one timer and retire at the deadline, even
        // when the service hasn't yet delivered the new turn.
        const providerResetAt = "2026-11-01T13:06:05Z";
        show({ executionPhase: "recovering", providerResetAt, timing: { basis: "admission", since } });
        const reset = "Automatic resume scheduled for " + formatCommittedInstant(providerResetAt) + ".";
        same("Provider usage limit", reset, "1h 5m left");
        expect(vi.getTimerCount()).toBe(1);
        act(() => vi.advanceTimersByTime(64 * 60_000));
        same("Provider usage limit", reset, "1m left");
        act(() => vi.advanceTimersByTime(60_000));
        same("Provider usage limit", reset, "Waiting to resume");
        expect(vi.getTimerCount()).toBe(0);
        show({ execution: "running", currentActivity: { label: "Resumed", occurredAt: providerResetAt } });
        same("Working", "Resumed");
        show({ executionPhase: "needsYou", usageLimit: "provider", providerResetAt, timing: { basis: "admission", since } });
        same("Provider usage limit", "Provider reset · " + formatCommittedInstant(providerResetAt) + ". Work saved. The current profile won’t retry automatically.");
        show({ executionPhase: "needsYou", signInRequired: true, providerResetAt });
        same("Sign-in required", "Work saved. Sign in under Settings → Agents, then return here to resume. Keep passwords, keys and codes out of chat.");
        show({ executionPhase: "needsYou", usageLimit: "task" });
        same("Task token limit", "Work saved. Open the Task in Work to review token usage and decide whether to grant more.");
        expect(vi.getTimerCount()).toBe(0);
        show({ executionPhase: "recovering", providerResetAt: "invalid" });
        same("Recovering", "Orchestra is recovering this turn automatically.");

        // An older snapshot, a former subagent or another lifecycle must not keep a turn alive in Work.
        const stageOnly = (stage: string) => {
          expect(texts(".work-tree__state")).toEqual([stage, stage]);
          expect(container.querySelector(".work-execution")).toBeNull();
        };
        show(queued, work, "103");
        stageOnly("In progress");
        show({ ...queued, executionAgentId: `${consultant.id}.sub-123456789def` });
        stageOnly("In progress");
        show(queued, { ...work, state: "VERIFYING" });
        stageOnly("Verifying");
        show(queued, { ...work, state: "CLOSED" });
        stageOnly("Closed");
        show(undefined);
        stageOnly("In progress");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        act(() => root.render(null));
        vi.useRealTimers();
      }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159/UI-171: Work filters and the plan follow the same owner without turning a held slot into running work", () => {
      const work = planItems[2]!;
      const activity = (turn: Partial<AgentActivityTask>): AgentActivityProjection => ({
        asOfPosition: planProjection.asOfPosition, rosterCount: 1, activeAgentCount: 1,
        agents: [{ agent: artist, responsibility: "consultant", status: "assigned", activeTaskCount: 1,
          narrative: [], narrativeTruncated: false, tasks: [{ id: work.id, title: work.title, key: work.key,
            state: "IN_PROGRESS", attention: "NORMAL", executionAgentId: work.assignedTo!.id, ...turn }] }],
      });
      const show = (turn: Partial<AgentActivityTask>) => {
        const props = { projection: { ...planProjection, plan: drafted }, agentActivity: activity(turn), agents: [artist] };
        act(() => root.render(<>
          <WorkHierarchyView {...props} />
          <WorkHierarchyView {...props} mode="plan" planView="board" />
          <WorkHierarchyView {...props} mode="plan" planView="list" />
        </>));
      };
      const rows = () => Array.from(container.querySelectorAll("[data-work-item]"), row => row.getAttribute("data-work-item"));
      const boardColumn = () => planNode("Cinder slime").closest(".planning-columns__column")?.getAttribute("aria-label");
      const runLine = () => container.querySelector(".planning-list__run")?.textContent;
      show({ execution: "running", executionPhase: "preparing" });
      expect(boardColumn()).toBe("Starting");
      expect(runLine()).toContain("1 starting");
      expect(runLine()).not.toContain("running");
      expect(planNode("Cinder slime").textContent).toContain("Preparing");
      show({ executionPhase: "paused" });
      expect(boardColumn()).toBe("Paused");
      expect(runLine()).toContain("1 paused");
      act(() => diagramButton("Paused 1").click());
      expect(rows()).toEqual([work.id]);
      expect(container.querySelector(".work-tree__progress")?.textContent).toContain("2/4");
      show({ executionPhase: "recovering" });
      expect(boardColumn()).toBe("Recovering");
      expect(rows()).toEqual([]);
      show({ executionPhase: "recovering", providerResetAt: "2026-12-15T05:30:00Z" });
      expect(boardColumn()).toBe("Waiting");
      expect(runLine()).toContain("1 waiting");
      act(() => diagramButton("Show all activity").click());
      expect(rows()).toHaveLength(planItems.length);
      show({ execution: "running", attention: "BLOCKED" });
      expect(boardColumn()).toBe("Running");
      expect(runLine()).toContain("1 running");
      show({ execution: "running", executionAgentId: "former-owner" });
      expect(boardColumn()).toBe("In progress");
      expect(runLine()).not.toContain("running");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/UI-159: resume and retry use only the current Task and the chosen hold, and recovery never resets the project", async () => {
      const work = planItems[2]!;
      const executionAgentId = work.assignedTo!.id;
      const onReset = vi.fn(async () => true);
      const recovery = { bootstrap: { serviceBaseUrl: "http://127.0.0.1:43123", sessionAuthorization: "work-recovery-test", contractVersion: "1",
        serviceVersion: "test", instanceId: "test" }, projectId: "project-1", projectRevision: 7, onReset };
      const load = vi.spyOn(AgentExecutionControlClient.prototype, "load").mockImplementation(async (_, agentId) =>
        ({ agentId, version: 4, paused: true, state: "paused" as const }));
      const change = vi.spyOn(AgentExecutionControlClient.prototype, "change").mockImplementation(async (_, agentId) =>
        ({ agentId, version: 5, paused: false, state: "running" as const }));
      const submit = vi.spyOn(HumanProjectCommandsClient.prototype, "submit").mockImplementation(async (_, __, decision) => ({
        commandId: "retry", receipts: [{ clientRef: String(decision.clientRef), action: "taskRetry" as const,
          workItemId: String(decision.workItemId), status: "committed" as const }],
      }));
      const show = (turn: Partial<AgentActivityTask>, current = work, detail = false, enabled = true) => {
        const activity: AgentActivityProjection = { asOfPosition: "88", rosterCount: 1, activeAgentCount: 1, agents: [{
          agent: artist, responsibility: "consultant", status: "assigned", activeTaskCount: 1, narrative: [], narrativeTruncated: false,
          tasks: [{ id: work.id, title: work.title, key: work.key, state: "IN_PROGRESS", attention: "NORMAL", executionAgentId, ...turn }],
        }] };
        act(() => root.render(<GovernanceWorkspaceView kind="work" projectId="project-1" agents={[artist]} agentActivity={activity}
          projection={{ ...planProjection, items: [current] }} recovery={enabled ? recovery : undefined} {...(detail ? { workItemId: work.id } : {})} />));
      };
      const action = () => container.querySelector<HTMLButtonElement>(".work-recovery > button");
      try {
        show({ executionPhase: "paused" }, work, false, false);
        expect(action()).toBeNull();
        show({ executionPhase: "paused" });
        expect(load).not.toHaveBeenCalled();
        load.mockResolvedValueOnce({ agentId: executionAgentId, version: 3, paused: true, state: "paused", heldByProfile: true });
        await act(async () => action()!.click());
        expect(change).not.toHaveBeenCalled();
        await act(async () => { action()!.click(); action()!.click(); });
        expect(change).toHaveBeenCalledTimes(1);
        expect(change).toHaveBeenCalledWith("project-1", executionAgentId,
          { action: "resume", expectedVersion: 4, idempotencyKey: expect.any(String) }, expect.any(AbortSignal));
        show({ executionPhase: "profilePaused" }, work, true);
        expect(action()?.textContent).toBe("Resume profile");
        expect(container.textContent).toContain("Applies to every Task using Artist");
        await act(async () => action()!.click());
        expect(change.mock.calls.at(-1)?.[1]).toBe(artist.id);
        const retry = { workItemId: work.id, expectedVersion: work.version, agentId: executionAgentId, agentAttemptId: "attempt-1" };
        show({ retry }, { ...work, version: work.version + 1 });
        expect(action()).toBeNull();
        show({ retry, execution: "queued" });
        expect(action()).toBeNull();
        show({ retry });
        await act(async () => action()!.click());
        expect(submit).toHaveBeenCalledWith("project-1", 7, expect.objectContaining({ kind: "taskRetry", workItemId: work.id,
          expectedVersion: work.version, expectedAgentId: executionAgentId, expectedAttemptId: "attempt-1" }), expect.any(String));
        expect(action()?.disabled).toBe(true);
        show({ executionPhase: "needsYou" }, { ...work, recovery: "needsYou" });
        act(() => container.querySelector<HTMLElement>(".work-recovery > summary")!.click());
        expect(onReset).not.toHaveBeenCalled();
        await act(async () => diagramButton("Restart with a new subagent").click());
        expect(onReset).toHaveBeenCalledWith({ taskIds: [work.id] });
        onReset.mockClear();
        show({ executionPhase: "needsYou", signInRequired: true }, { ...work, signInRequired: true, recovery: "needsYou" });
        expect(container.querySelector<HTMLDetailsElement>(".work-recovery")?.open).toBe(true);
        expect(container.textContent).not.toMatch(/Restart with a new subagent|Retry with/);
        expect(onReset).not.toHaveBeenCalled();
        await act(async () => diagramButton("Resume after sign-in").click());
        expect(onReset).toHaveBeenCalledWith({ taskIds: [work.id], providerRetry: { expectedVersion: work.version, expectedAgentId: executionAgentId } });
      } finally { load.mockRestore(); change.mockRestore(); submit.mockRestore(); }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: search matches projected Task and owner fields, reveals collapsed matches and preserves group totals", () => {
      const work = item({ id: "second", key: "TASK-A3D0182E", title: "Polish the board", request });
      const show = (items: WorkHierarchyItem[]) => act(() => root.render(
        <WorkHierarchyView projection={{ ...projection, items }} agents={[manager, consultant]} onOpenWorkItem={openTask} />,
      ));
      const openTask = vi.fn();
      const rows = () => [...container.querySelectorAll<HTMLElement>("[data-work-item]")].map(node => node.dataset.workItem);
      show([task, work]);
      const field = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      const search = (text: string) => act(() => setField(field, text));
      act(() => diagramButton("Collapse request " + request.title).click());
      expect(rows()).toEqual([]);
      search("Queens  noodle FA056b");
      expect(rows()).toEqual([task.id]);
      const row = container.querySelector("[data-work-item] button")!;
      expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toContain("Assigned to Noodle Ninja");
      expect(container.querySelector(".work-tree__progress")!.textContent).toBe("1/2");
      expect(container.querySelector(".work-heading__count")!.textContent).toBe("1 of 2 Tasks");
      expect(openTask).not.toHaveBeenCalled();
      act(() => container.querySelector<HTMLButtonElement>('[data-work-item] button')!.click());
      expect(openTask).toHaveBeenCalledWith(task);
      search("delivery");
      expect(rows()).toEqual([task.id, work.id]);
      act(() => diagramButton("Closed 1").click());
      expect(rows()).toEqual([task.id]);
      search("A3d0182e");
      expect(container.textContent).toContain("No matching Tasks");
      act(() => diagramButton("Search all stages and activity").click());
      expect(rows()).toEqual([work.id]);
      search("Mischief");
      show([task, work, item({ id: "third", title: "Follow-up", key: "TASK-32FEA0DC", request })]);
      expect(rows()).toEqual(["second", "third"]);
      search("Noodle Ninja completed"); // A delivery report isn't part of the list's searchable surface.
      expect(rows()).toEqual([]);
      act(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect(field.value).toBe("");
      expect(container.querySelector("[data-request]")!.getAttribute("aria-expanded")).toBe("false");
      search("Follow-up");
      act(() => diagramButton("Clear Task search").click());
      expect(field.value).toBe("");
      expect(document.activeElement).toBe(field);
      expect(rows()).toEqual([]);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: a later projection push adds work in place without disturbing what is collapsed", () => {

        act(() => root.render(
          <WorkHierarchyView projection={{ ...projection, items: [] }} agents={[manager, consultant]} />,
        ));

        const titles = () =>
          [...container.querySelectorAll(".work-tree__title")].map((node) => node.textContent);
        expect(titles()).toEqual([]);

        // Tasks can arrive after Work opens and still receive the expanded default.
        act(() => root.render(
          <WorkHierarchyView projection={projection} agents={[manager, consultant]} />,
        ));
        expect(titles()).toEqual([request.title, task.title]);

        // Collapse the request, so there is a manual override a refresh could destroy.
        act(() => container
          .querySelector<HTMLButtonElement>(`[data-request="${request.requestId}"] .work-tree__disclosure`)!
          .click());
        expect(titles()).toEqual([request.title]);

        // The service pushes a Task in the same request and one from a new request.
        const sameRequest = item({ ...task, id: "task-2", key: "TASK-2", title: "Sign and publish" });
        const otherRequest = { requestId: "cmd:docs", title: "Write the guide" };
        const arrivedTask = item({ ...task, id: "task-3", key: "TASK-3", title: "Draft guide", request: otherRequest });

        act(() => root.render(
          <WorkHierarchyView
            projection={{
              ...projection,
              asOfPosition: "jira:99",
              items: [...projection.items, sameRequest, arrivedTask],
            }}
            agents={[manager, consultant]}
          />,
        ));
        expect(titles()).toEqual([request.title, otherRequest.title, arrivedTask.title]);
        expect(container.querySelector(".work-hierarchy__header")?.getAttribute("data-as-of")).toBe("jira:99");
        expect(
          container.querySelector(`[data-request="${request.requestId}"]`)?.getAttribute("aria-expanded"),
        ).toBe("false");
        expect(
          container.querySelector(`[data-request="${otherRequest.requestId}"]`)?.getAttribute("aria-expanded"),
        ).toBe("true");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: an all-closed project explains its empty Work list without implying a missing history", () => {
        const finished = { ...task, state: "CLOSED" as const };
        act(() => root.render(<WorkHierarchyView projection={{ ...projection, items: [finished] }} agents={[]} />));
        const closed = [...container.querySelectorAll<HTMLInputElement>(".work-status-filter input")]
          .find(box => box.closest("label")?.textContent === "Closed")!;
        act(() => closed.click());
        const empty = container.querySelector(".work-hierarchy__empty")!;
        expect(empty.textContent).toContain("No open Tasks");
        expect(empty.textContent).toContain("1 Task is closed.");
        act(() => empty.querySelector("button")!.click());
        expect(closed.checked).toBe(true);
        expect(container.querySelector("[data-work-item]")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-133: a submission ID is available as a receipt, never presented as the Agent's verdict", () => {
        const summary = "submission:" + "a".repeat(64);
        for (const code of ["COMPLETED", "FAILED"] as const) {
          const finished = item({ ...task, state: "CLOSED", latestResolution: { ...task.latestResolution!, code, summary } });
          act(() => root.render(<WorkItemDetailView projection={{ ...projection, items: [finished] }}
            workItemId={finished.id} agents={[manager, consultant]} />));
          const decision = container.querySelector(".work-hierarchy__resolution")!;
          expect(decision.querySelector("h3")?.textContent).toBe("Resolution");
          expect(decision.querySelector("p")?.textContent).toBe(code === "COMPLETED" ? "Completed" : "Failed");
          expect(decision.querySelector("details:not([open]) code")?.textContent).toBe(summary);
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1/UI-159: status checkboxes filter Tasks without changing request progress, order or navigation", () => {
        const mixed = { requestId: "request:mixed", title: "Mixed request" };
        const closedRequest = { requestId: "request:closed", title: "Closed request" };
        const running = item({ id: "running", key: "TASK-RUN", title: "Running", request: mixed });
        const closed = item({ id: "closed", key: "TASK-DONE", title: "Done", state: "CLOSED", request: mixed });
        const otherClosed = item({ id: "other", key: "TASK-OTHER", title: "Other done", state: "CLOSED", request: closedRequest });
        const ready = item({ id: "ready", key: "TASK-READY", title: "Ready task", state: "READY" });
        const items = [running, otherClosed, ready, closed];
        const before = structuredClone(items);
        const openItem = vi.fn();
        act(() => root.render(<WorkHierarchyView projection={{ ...projection, items }} agents={[]}
          onOpenWorkItem={openItem} openWorkItemIds={[closed.id]} />));

        const rows = () => [...container.querySelectorAll<HTMLElement>("[data-work-item]")].map((node) => node.dataset.workItem);
        const groups = () => [...container.querySelectorAll<HTMLElement>("[data-request]")].map((node) => node.dataset.request);
        const menu = container.querySelector<HTMLDetailsElement>(".work-status-filter")!;
        const boxes = () => [...menu.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
        const button = (text: string) => [...menu.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === text)!;
        const choose = (labels: string[]) => {
          act(() => { menu.open = true; button("Clear selection").click(); });
          for (const label of labels) act(() => boxes().find((box) => box.parentElement!.textContent === label)!.click());
        };
        expect(boxes().map((box) => box.parentElement!.textContent)).toEqual([
          "Backlog", "Ready", "Claimed", "In progress", "Verifying", "Resolved", "Closed", "Cancelled",
        ]);
        expect(boxes().every((box) => box.checked)).toBe(true);
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: All");
        expect(rows()).toEqual(["running", "closed", "other", "ready"]);

        choose(["Closed"]);
        expect(rows()).toEqual(["closed", "other"]);
        expect(groups()).toEqual([mixed.requestId, closedRequest.requestId]);
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: Closed");
        const mixedGroup = container.querySelector('[data-request="request:mixed"]')!;
        expect(mixedGroup.textContent).toContain("Request · 2 Tasks");
        expect(mixedGroup.textContent).toContain("1 shown");
        expect(mixedGroup.querySelector(".work-tree__progress")!.textContent).toBe("1/2");
        expect(mixedGroup.querySelector(".work-tree__meter[data-complete]")).toBeNull();
        expect(container.querySelector('[data-request="request:closed"] .work-tree__meter[data-complete]')).not.toBeNull();
        expect(container.querySelector('[data-work-item="closed"] .work-tree__row')!.getAttribute("data-opened")).toBe("true");
        expect(container.querySelector('[data-work-item="closed"] .work-tree__disclosure')!.getAttribute("aria-label")).toContain("open in a tab");
        act(() => container.querySelector<HTMLButtonElement>('[data-work-item="closed"] .work-tree__disclosure')!.click());
        expect(openItem).toHaveBeenCalledWith(closed);

        choose(["In progress"]);
        expect(rows()).toEqual(["running"]);
        expect(groups()).toEqual([mixed.requestId]);
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: In progress");
        choose(["In progress", "Closed"]);
        expect(rows()).toEqual(["running", "closed", "other"]);
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: In progress, Closed");
        choose(["Ready", "Closed", "In progress"]);
        expect(rows()).toEqual(["running", "closed", "other", "ready"]);
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: 3 of 8");

        choose(["Cancelled"]);
        expect(rows()).toEqual([]);
        expect(groups()).toEqual([]);
        expect(container.textContent).toContain("No tasks match the selected statuses");
        expect(container.textContent).not.toContain("No work has been filed yet");
        choose([]);
        expect(container.textContent).toContain("No statuses selected");
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: None");
        act(() => container.querySelector<HTMLButtonElement>(".work-hierarchy__empty button")!.click());
        expect(rows()).toEqual(["running", "closed", "other", "ready"]);
        expect(boxes().every((box) => box.checked)).toBe(true);

        // Hiding a request must preserve its explicit collapsed state when restored.
        act(() => container.querySelector<HTMLButtonElement>('[data-request="request:closed"] button')!.click());
        choose(["Ready"]);
        expect(rows()).toEqual(["ready"]);
        act(() => button("Show all statuses").click());
        expect(rows()).toEqual(["running", "closed", "ready"]);
        expect(container.querySelector('[data-request="request:closed"]')!.getAttribute("aria-expanded")).toBe("false");

        choose(["In progress"]);
        // A live projection moves one Task out and another in, without resetting the filter.
        act(() => root.render(<WorkHierarchyView projection={{ ...projection, asOfPosition: "105", items: [
          { ...running, state: "CLOSED" }, otherClosed, ready, { ...closed, state: "IN_PROGRESS" },
        ] }} agents={[]} onOpenWorkItem={openItem} />));
        expect(rows()).toEqual(["closed"]);
        expect(groups()).toEqual([mixed.requestId]);
        expect(menu.querySelector("summary")!.textContent).toBe("Stage: In progress");
        expect(boxes().filter((box) => box.checked).map((box) => box.parentElement!.textContent)).toEqual(["In progress"]);
        expect(container.querySelector(".work-hierarchy__header")?.getAttribute("data-as-of")).toBe("105");
        expect(items).toEqual(before);

        // Disclosure dismissal keeps checkbox semantics and returns Escape focus.
        act(() => { menu.open = true; boxes()[3]!.focus(); boxes()[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
        expect(menu.open).toBe(false);
        expect(document.activeElement).toBe(menu.querySelector("summary"));
        act(() => { menu.open = true; container.querySelector("h1")!.click(); });
        expect(menu.open).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-106/UI-159: the Work tab remembers each project's status filter across tabs and restarts", () => {
        // Leaving the Work tab reset the filter.
        window.localStorage.removeItem("orchestra.work.statusFilter.v1");
        const items = [item({ id: "running", key: "TASK-RUN", title: "Running" }),
          item({ id: "closed", key: "TASK-DONE", title: "Done", state: "CLOSED" })];
        const show = (projectId: string) => act(() => root.render(<WorkHierarchyView key={projectId} projection={{ ...projection, items }}
          agents={[]} projectId={projectId} />));
        const summary = () => container.querySelector(".work-status-filter summary")!.textContent;
        const rows = () => [...container.querySelectorAll<HTMLElement>("[data-work-item]")].map((node) => node.dataset.workItem);
        show("project-a");
        expect(summary()).toBe("Stage: All");
        const closedBox = [...container.querySelectorAll<HTMLInputElement>('.work-status-filter input[type="checkbox"]')]
          .find((box) => box.parentElement!.textContent === "Closed")!;
        act(() => closedBox.click());
        expect(summary()).toBe("Stage: 7 of 8");
        expect(rows()).toEqual(["running"]);
        // Another tab unmounts the Work view; coming back, or restarting, keeps the choice.
        act(() => root.render(<p>Diff</p>));
        show("project-a");
        expect(summary()).toBe("Stage: 7 of 8");
        expect(rows()).toEqual(["running"]);
        // Each project keeps its own, and an unreadable cache shows every status.
        show("project-b");
        expect(summary()).toBe("Stage: All");
        window.localStorage.setItem("orchestra.work.statusFilter.v1", "not json");
        show("project-a");
        expect(summary()).toBe("Stage: All");
        window.localStorage.removeItem("orchestra.work.statusFilter.v1");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-133: a Work item outside the bounded projection reports its absence instead of blanking", () => {

        act(() => root.render(
          <WorkItemDetailView
            projection={projection}
            workItemId="work-item-that-was-superseded"
            agents={[manager, consultant]}
          />,
        ));
        expect(container.textContent).toContain("This Task is no longer in the Work list.");
        expect(container.querySelector("[role=status]")?.getAttribute("title")).toContain(projection.asOfPosition);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("the Task tab carries the complete Task contract and result", () => {

        act(() => {
          root.render(
            <StrictMode>
              <WorkItemDetailView
                projection={projection}
                workItemId={task.id}
                agents={[manager, consultant]}
              />
            </StrictMode>,
          );
        });
        expect(container.querySelector(".work-detail")).not.toBeNull();
        expect(container.textContent).toContain(task.description);
        expect(container.textContent).toContain("TASK-FA056BC2");
        expect(container.textContent).toContain("Noodle Ninja");
        expect(container.textContent).toContain("The app provides a usable interactive Eight Queens board.");
        expect(container.textContent).toContain("Managed Preview readiness");
        expect(container.textContent).not.toContain("4 operations");
        expect(container.textContent).toContain("result:output/index.html");
        expect(container.textContent).toContain("Accepted on the consultant's self-check");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-397/UI-133: a Task reads as its goal and bullet points, with Done when and Checks to show above its details", () => {
        const brief = item({
          ...task,
          id: "task-brief",
          key: "TASK-BRIEF",
          description: [
            "Make the board keyboard friendly.",
            "- Start in src/board.ts, renderSquare",
            "- Focus is lost after a move",
            "  because the square remounts",
            "",
            "1. Keep the existing styles",
            "2. <b>Not markup</b>",
            "Plain closing line",
          ].join("\n"),
          executionContract: { ...task.executionContract!, acceptanceCriteria: ["- Arrow keys move focus", "Enter places a queen"],
            evidenceRequirements: ["Targeted board tests"] },
        });
        act(() => root.render(
          <WorkItemDetailView projection={{ ...projection, items: [brief] }} workItemId={brief.id} agents={[manager, consultant]} />,
        ));

        const section = container.querySelector<HTMLElement>(".work-hierarchy__description")!;
        expect(section.closest("details")).toBeNull();
        expect(section.getAttribute("aria-label")).toBe("Task brief");
        expect([...section.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual(["Instructions", "Done when", "Checks to show"]);
        const instructions = section.querySelector(".work-hierarchy__brief-part")!;
        expect([...instructions.children].map((node) => node.tagName)).toEqual(["H3", "P", "UL", "OL", "P"]);
        expect(instructions.querySelector("p")!.textContent).toBe("Make the board keyboard friendly.");
        expect([...instructions.querySelectorAll("ul > li")].map((entry) => entry.textContent)).toEqual([
          "Start in src/board.ts, renderSquare", "Focus is lost after a move because the square remounts",
        ]);
        expect([...instructions.querySelectorAll("ol > li")].map((entry) => entry.textContent)).toEqual(["Keep the existing styles", "<b>Not markup</b>"]);
        expect(instructions.querySelector("b")).toBeNull();
        const lists = [...section.querySelectorAll(".work-hierarchy__brief-part")].slice(1)
          .map((part) => [...part.querySelectorAll("li")].map((entry) => entry.textContent));
        expect(lists).toEqual([["Arrow keys move focus", "Enter places a queen"], ["Targeted board tests"]]);

        // The details keep the bookkeeping, not a second copy of the criteria.
        const details = container.querySelector(".work-hierarchy__details")!;
        expect(details.textContent).toContain("Stop condition");
        expect(details.textContent).not.toContain("Enter places a queen");
        expect(details.textContent).not.toContain("Acceptance criteria");
        expect(cssRule(".work-hierarchy__description p")).toMatch(/white-space:\s*pre-line/u);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-268: flat Tasks from one request share one request row", () => {
        const counter = { requestId: "cmd:counter", title: "Build the Counter app" };
        const build = item({ id: "task:build", key: "TASK-B", title: "Build", request: counter });
        const publish = item({ id: "task:publish", key: "TASK-P", title: "Publish", request: counter, state: "CLOSED" });
        const solo = item({ id: "task:solo", key: "TASK-S", title: "Solo" });
        act(() => {
          root.render(
            <WorkHierarchyView
              projection={{ asOfPosition: "2", truncated: false, items: [build, solo, publish] }}
              agents={[manager, consultant]}
            />,
          );
        });
        const group = container.querySelector('[data-request="cmd:counter"]');
        expect(group).not.toBeNull();
        expect(group!.textContent).toContain("Build the Counter app");
        expect(group!.textContent).toContain("Request · 2 Tasks");
        expect(group!.textContent).toContain("1/2");
        expect([...group!.querySelectorAll("[data-work-item]")].map((row) => row.getAttribute("data-work-item")))
          .toEqual(["task:build", "task:publish"]);
        expect(container.querySelector('[data-work-item="task:solo"]')?.getAttribute("data-depth")).toBe("0");
        const toggle = group!.querySelector("button")!;
        act(() => toggle.click());
        expect(group!.querySelectorAll("[data-work-item]").length).toBe(0);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows an honest empty state without inventing a delivery cycle", () => {

        act(() => {
          root.render(
            <WorkHierarchyView
              projection={{ asOfPosition: "0", truncated: false, items: [] }}
              agents={[manager, consultant]}
            />,
          );
        });
        expect(container.textContent).toContain("No work has been filed yet");
        expect(container.querySelector("[data-work-item]")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-131 keeps a completion submission distinct from evidence-gated closure", () => {
        const submittedButOpen = item({
          ...task,
          id: "task-open",
          key: "TASK-OPEN",
          title: "Submitted but not accepted",
          state: "VERIFYING",
          progress: { completed: 0, total: 1, percent: 0 },
          latestResolution: null,
          checks: [{
            key: "acceptance",
            version: 1,
            phase: "acceptance",
            required: true,
            state: "OPEN",
            verifierKind: "human",
            evidenceIds: [],
          }],
        });

        act(() => {
          root.render(
            <StrictMode>
              <WorkItemDetailView
                projection={{ ...projection, items: [submittedButOpen] }}
                workItemId="task-open"
                agents={[manager, consultant]}
              />
            </StrictMode>,
          );
        });
        const openTask = container.querySelector(".work-detail");
        expect(openTask?.textContent).toContain("Verifying");
        expect(openTask?.textContent).toContain("0 of 1 complete");
        // An open Task's submission is its latest report, never its result.
        const report = openTask!.querySelector(".work-hierarchy__result")!;
        expect([...report.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual(["Latest report", "Artifacts",
          "Check references", "Evidence references", "Reported risks"]);
        expect(openTask?.textContent).not.toContain("The Agent's decision");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UXFIX-01/UI-131: a finished Task opens on its result and the Agent's decision, before its brief and outside its details", () => {
        const finished = item({ ...task, submissions: [{ ...task.submissions[0]!,
          summary: "Built the board.\n- Keyboard moves focus\n- 12 tests pass" }] });
        act(() => root.render(
          <WorkItemDetailView projection={{ ...projection, items: [finished] }} workItemId={finished.id} agents={[manager, consultant]} />,
        ));

        const article = container.querySelector<HTMLElement>(".work-hierarchy__task")!;
        const result = article.querySelector<HTMLElement>(".work-hierarchy__result")!;
        expect(result.getAttribute("aria-label")).toBe("Task result");
        expect(result.closest("details")).toBeNull();
        expect(article.firstElementChild).toBe(result);
        expect(result.nextElementSibling?.classList.contains("work-hierarchy__description")).toBe(true);
        expect([...result.querySelectorAll(":scope > .work-hierarchy__brief-part > h3")].map((heading) => heading.textContent))
          .toEqual(["Result", "The Agent's decision"]);
        const report = result.querySelector(".work-hierarchy__brief-part")!;
        expect(report.querySelector("p")!.textContent).toBe("Built the board.");
        expect([...report.querySelectorAll(":scope > ul > li")].map((entry) => entry.textContent)).toEqual(["Keyboard moves focus", "12 tests pass"]);
        const time = report.querySelector("time")!;
        expect(time.getAttribute("dateTime")).toBe("2026-08-24T18:01:42.990Z");
        expect(time.textContent).not.toBe("2026-08-24T18:01:42.990Z");
        expect(result.textContent).toContain("result:output/index.html");
        expect(result.textContent).toContain("Preview budget prevented one clean-session retry.");
        expect(result.textContent).toContain("Accepted on the consultant's self-check and Preview evidence.");
        // The details keep the bookkeeping, not a second copy of the result.
        const details = article.querySelector(".work-hierarchy__details")!;
        expect(details.textContent).not.toContain("Built the board.");
        expect(details.textContent).not.toContain("The Agent's decision");
        expect(cssRule(".work-hierarchy__result p")).toMatch(/white-space:\s*pre-line/u);
        expect(cssRule(".work-hierarchy__resolution h3")).toMatch(/color:\s*var\(--o-positive\)/u);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-132 preserves the lifecycle while showing the server-projected wait reason", () => {
        const blocked = item({
          ...task,
          id: "task-blocked",
          key: "TASK-BLOCKED",
          state: "IN_PROGRESS",
          waitKind: "DEPENDENCY",
          attention: "BLOCKED",
          waitReason: "Waiting for the signed package candidate.",
          overlay: {
            kind: "blocked",
            reason: "Waiting for the signed package candidate.",
            startedAt: "2026-08-30T10:30:00.000Z",
            elapsed: {
              minutes: 90,
              asOf: "2026-08-30T12:00:00.000Z",
            },
          },
          reconciliationRequired: true,
        });

        act(() => {
          root.render(
            <StrictMode>
              <WorkItemDetailView
                projection={{ ...projection, items: [blocked] }}
                workItemId="task-blocked"
                agents={[manager, consultant]}
              />
            </StrictMode>,
          );
        });
        const blockedTask = container.querySelector(".work-detail");
        expect(blockedTask?.textContent).toContain("In progress");
        expect(blockedTask?.textContent).toContain("Blocked");
        expect(blockedTask?.textContent).toContain("1h 30m");
        expect(blockedTask?.querySelector(".work-hierarchy__overlay-clock time")?.getAttribute("datetime")).toBe(
          "2026-08-30T12:00:00.000Z",
        );
        expect(blockedTask?.textContent).toContain("Needs attention");
        expect(blockedTask?.textContent).toContain("Waiting for the signed package candidate.");
        expect(blockedTask?.textContent).toContain("Runtime reconciliation is required.");
        expect(blockedTask?.textContent?.match(/Waiting for the signed package candidate\./gu)).toHaveLength(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-134 offers the exact projected thread route and highlights its corresponding item", () => {
        const openThread = vi.fn();
        const linkedTask = item({
          ...task,
          correspondence: {
            conversationId: "work-channel-1",
            workItemRoute: "/project/project-1/item/task-1",
            threadRoute: "/project/project-1/channel/work-channel-1",
          },
        });
        const linkedProjection = { ...projection, items: [linkedTask] };

        act(() => {
          root.render(
            <WorkHierarchyView
              projection={linkedProjection}
              agents={[manager, consultant]}
              activeWorkItemRoute="/project/project-1/item/task-1"
            />,
          );
        });

        // The corresponding row is visible because every available branch opens initially.
        const linked = container.querySelector('[data-work-item="task-1"]');
        expect(linked?.getAttribute("data-correspondence-active")).toBe("true");

        // The thread route itself is offered by the item's detail tab.
        act(() => {
          root.render(
            <WorkItemDetailView
              projection={linkedProjection}
              workItemId="task-1"
              agents={[manager, consultant]}
              onOpenThread={openThread}
            />,
          );
        });
        const open = Array.from(container.querySelectorAll("button")).find(
          (candidate) => candidate.textContent === "Open Task thread",
        );
        expect(open).toBeDefined();

        act(() => open!.click());
        expect(openThread).toHaveBeenCalledWith(
          "/project/project-1/channel/work-channel-1",
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-115 shows only content-minimized verified continuity lineage on demand", async () => {
        const audit: TaskWorkingSetAuditView = {
          taskId: task.id,
          latestSequence: 1,
          truncatedBeforeSequence: null,
          checkpoints: [{
            sequence: 1,
            checkpointId: "checkpoint:one",
            predecessorCheckpointId: null,
            checkpointManifestSha256: "a".repeat(64),
            coveredSourceHash: "b".repeat(64),
            sourceFromSequence: 1,
            sourceThroughSequence: 8,
            taskVersion: 3,
            attemptId: "attempt:one",
            assignmentGeneration: 2,
            leaseGeneration: 2,
            fence: 4,
            logicalAgentId: consultant.id,
            runtimeProfileId: "runtime:local",
            modelProfileId: "model:gemma",
            contextReceiptId: "receipt:source",
            createdAtUnixMs: Date.parse("2026-08-30T12:00:00.000Z"),
            retentionExpiresAtUnixMs: Date.parse("2026-09-30T12:00:00.000Z"),
            subjectRevisionCount: 2,
            unresolvedItemCount: 1,
            unknownSideEffectCount: 1,
            changedResourceCount: 1,
            integrityMethod: "signature",
            integrityAlgorithm: "Ed25519",
          }],
          rehydrations: [{
            eventId: "event:rehydration",
            receiptId: "receipt:rehydration",
            receiptHash: "c".repeat(64),
            checkpointId: "checkpoint:one",
            checkpointSequence: 1,
            checkpointManifestSha256: "a".repeat(64),
            taskVersion: 4,
            logicalAgentId: "agent:successor",
            attemptId: "attempt:successor",
            destination: "ollama:gemma4",
            createdAt: "2026-08-30T12:05:00.000Z",
            authorizationGeneration: 5,
            invalidationDetailAvailable: true,
            changedAuthorityCount: 3,
            staleMemberCount: 1,
            changedResourceWarningCount: 1,
            integrityAlgorithm: "Ed25519",
          }],
          transitions: [{
            eventId: "event:handover",
            taskVersion: 4,
            action: "handover",
            lifecycle: "READY",
            occurredAt: "2026-08-30T12:04:00.000Z",
            actorKind: "agent",
            actorId: manager.id,
            assignmentGeneration: 3,
            ownerId: "agent:successor",
            submissionId: null,
          }],
        };

        act(() => {
          root.render(
            <WorkItemDetailView
              projection={projection}
              workItemId={task.id}
              agents={[manager, consultant]}
              loadTaskWorkingSetAudit={async (taskId: string) => {
                expect(taskId).toBe(task.id);
                return audit;
              }}
            />,
          );
        });

        expect(container.textContent).not.toContain("checkpoint:one");

        act(() => container.querySelector<HTMLElement>('[data-work-item="task-1"] .work-hierarchy__details > summary')!.click());
        const inspect = Array.from(container.querySelectorAll("button")).find(
          (candidate) => candidate.textContent === "Inspect continuity",
        );
        expect(inspect).toBeDefined();
        await act(async () => {
          inspect!.click();
          await Promise.resolve();
        });

        expect(container.textContent).toContain("1 verified checkpoint");
        expect(container.textContent).toContain("1 rehydration");
        expect(container.textContent).toContain("1 Task transition");
        // Its separators and ranges are real punctuation (they were once garbled).
        expect(container.querySelector(".work-hierarchy__continuity-summary")?.textContent)
          .toBe("1 verified checkpoint \u00b7 1 rehydration \u00b7 1 Task transition");
        expect(container.textContent).toContain("Coverage 1\u20138 \u00b7 ");
        expect(container.textContent).not.toMatch(/[\u00c2\u00c3]|\u00e2\u20ac/u);
        expect(container.textContent).toContain("checkpoint:one");
        expect(container.textContent).toContain("1 unknown side effect");
        expect(container.textContent).toContain("3 authority changes, 1 stale members, 1 resource warnings");
        expect(container.textContent).toContain("handover");
        expect(container.textContent).not.toContain("private agent work summary");
        expect(container.textContent).toContain("Semantic work notes and provider reasoning are not exposed");
        const lineage = [...container.querySelectorAll<HTMLDetailsElement>(".work-hierarchy__continuity-audit details")];
        expect(lineage.length).toBeGreaterThan(0);

        expect(lineage.every((details) => !details.open)).toBe(true);
        for (const details of lineage) {

          act(() => details.querySelector("summary")!.click());
          expect(details.open).toBe(true);
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: a token pause exposes exactly one grant panel above the collapsed Task details", async () => {
      const client = { loadTask: () => new Promise<never>(() => undefined), continueTask: vi.fn() } as unknown as TaskUsageClientPort;
      const limited = { ...task, state: "IN_PROGRESS", usageLimit: "task", recovery: "needsYou" } as WorkHierarchyItem;
      await act(async () => root.render(<WorkItemDetailView projection={{ ...projection, items: [limited] }}
        workItemId={task.id} agents={[manager, consultant]} taskUsage={{ projectId: "project-1", client }} />));
      expect(container.querySelectorAll(".task-usage")).toHaveLength(1);
      expect(container.querySelector("details .task-usage")).toBeNull();
      expect(client.continueTask).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-375/UI-120: a closed Task's tab loads the details its summary leaves out, and a failed load can be tried again", async () => {
        const summary = item({ id: task.id, key: task.key, title: task.title, state: "CLOSED", version: 4, detail: "summary",
          description: "", progress: task.progress, assignedTo: task.assignedTo });
        const reads: string[] = [];
        let fail = true;
        const loadTaskDetail = vi.fn(async (projectId: string, taskId: string) => {
          reads.push(`${projectId}:${taskId}`);
          if (fail) throw new Error("TASK_DETAIL_NOT_FOUND");
          const { detail: _detail, ...rest } = { ...task, version: 4 };
          return { item: rest };
        });
        const client = { loadTask: () => new Promise<never>(() => undefined), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn(),
          loadTaskDetail } as unknown as TaskUsageClientPort;
        const view = (items: readonly WorkHierarchyItem[]) => (
          <WorkItemDetailView projection={{ ...projection, items }} workItemId={task.id} agents={[manager, consultant]}
            taskUsage={{ projectId: "project-1", client }} />
        );
        await act(async () => { root.render(view([summary])); });
        expect(reads).toEqual(["project-1:task-1"]);
        expect(container.textContent).toContain("The Task's details could not be loaded.");
        expect(container.textContent).not.toContain(task.description);
        fail = false;
        await act(async () => {
          Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Try again")!.click();
        });
        expect(reads).toHaveLength(2);
        expect(container.textContent).toContain(task.description);
        expect(container.textContent).toContain("Noodle Ninja completed the polished Eight Queens app.");
        expect(container.textContent).toContain("Accepted on the consultant's self-check and Preview evidence.");
        expect(container.textContent).not.toContain("could not be loaded");
        // The same version reads nothing more; a Task left out of the list still opens from its own read.
        await act(async () => { root.render(view([summary])); });
        expect(reads).toHaveLength(2);
        await act(async () => { root.render(view([])); });
        expect(reads).toHaveLength(3);
        expect(container.textContent).toContain(task.description);
        expect(container.textContent).not.toContain("no longer in the Work list");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-133/UI-159: a long Task detail delegates vertical scrolling to the shared wrap-safe tab body", () => {
        const body = cssRule(".workspace-tabs__body--governance");
        expect(body).toMatch(/overflow-x:\s*hidden/u);
        expect(body).toMatch(/overflow-y:\s*auto/u);
        expect(body).toMatch(/overscroll-behavior:\s*contain/u);
        expect(body).toMatch(/scrollbar-gutter:\s*stable/u);

        const detail = cssRule(".work-detail");
        expect(detail).toMatch(/min-width:\s*0/u);
        expect(detail).toMatch(/width:\s*100%/u);
        expect(detail).toMatch(/overflow-wrap:\s*anywhere/u);
        expect(detail).not.toMatch(/overflow(?:-y)?:\s*(?:auto|scroll)/u);

        const longTask = item({
          ...task,
          id: "task-long",
          key: "TASK-LONG",
          title: "A Task with a very long record",
          description: "Long authored instructions. ".repeat(400),
        });

        act(() => root.render(
          <WorkItemDetailView
            projection={{ ...projection, items: [longTask] }}
            workItemId="task-long"
            agents={[manager, consultant]}
          />,
        ));

        const view = container.querySelector<HTMLElement>(".work-detail")!;
        expect(view).not.toBeNull();
        expect(view.tabIndex).toBe(-1);
        expect(view.textContent).toContain("Long authored instructions.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
  // "ADR-312 planning board"
  {
    await assertUICase("UI-171/ADR-312: Plan mode opens on the planning board in Flow, and every task and phase says how its run stands", () => {
    act(() => root.render(<WorkHierarchyView projection={planProjection} agents={[artist]} mode="plan" />));
    expect(container.querySelector(".planning-board")).not.toBeNull();
    expect(buttonLabeled("Flow").getAttribute("aria-pressed")).toBe("true");
    // Plan mode's styles size the Flow diagram to the height left under its row.
    expect(container.querySelector(".planning-board")?.getAttribute("data-layout")).toBe("flow");
    // No header, banner, grouping or phase strip above the diagram, which carries them.
    for (const removed of [".work-hierarchy__header", ".work-hierarchy__grouping", ".planning-board__goal", ".planning-board__waiting", ".planning-strip"]) {
      expect(container.querySelector(removed)).toBeNull();
    }
    // Every box is one line; the plan's box is its goal, in full as its tooltip.
    expect(container.querySelector(".planning-flow__root")?.textContent).toBe(plan.goal);
    expect(container.querySelector(".planning-flow__root")?.getAttribute("title")).toBe(plan.goal);
    // One root, two phases and a card per node; cards that come after another sit one column further right.
    expect(container.querySelectorAll(".planning-flow__node--root")).toHaveLength(1);
    expect(container.querySelectorAll(".planning-flow__node--phase")).toHaveLength(2);
    expect(container.querySelectorAll(".planning-flow__node--task")).toHaveLength(8);
    const left = (title: string) => Number.parseFloat([...container.querySelectorAll<HTMLElement>(".planning-flow__node--task")]
      .find((node) => node.textContent?.includes(title))!.style.left);
    expect(left("Ash, the ember knight")).toBeGreaterThan(left("One-page game design"));
    expect(left("Palette study")).toBeGreaterThan(left("Ash, the ember knight"));
    expect(left("Cinder slime")).toBe(left("Ash, the ember knight"));
    expect(container.querySelectorAll(".planning-flow__edges path[d]").length).toBeGreaterThanOrEqual(10);
    // A phase shows where it stands with an icon and one pip per task, not sentences; the words stay in its
    // tooltip and for screen readers.
    const pips = (number: number) => [...phaseBox(number).querySelectorAll<HTMLElement>(".planning-flow__pip")].map((pip) => pip.dataset.status);
    expect(pips(0)).toEqual(["done", "done", "inProgress", "notStarted", "notStarted", "queued"]);
    expect(pips(1)).toEqual(["notStarted", "notStarted"]);
    expect(phaseBox(0).querySelector(".planning-flow__state")).not.toBeNull();
    expect(phaseBox(0).querySelector(".planning-flow__run.sr-only")?.textContent).toBe("Waiting on you. Waiting for your approval");
    expect(phaseBox(1).getAttribute("title")).toBe("Next. Starts when Phase 0 is approved");
    expect(phaseBox(0).textContent).not.toContain("done");
    // Each phase branches in its own color, and its tasks and connectors follow it.
    const branchOf = (element: Element) => element.closest<HTMLElement>(".planning-flow__node")!.style.getPropertyValue("--branch");
    expect([branchOf(phaseBox(0)), branchOf(phaseBox(1))]).toEqual(["var(--o-branch-1)", "var(--o-branch-2)"]);
    expect(branchOf(planNode("Play them and pick one"))).toBe("var(--o-branch-2)");
    expect(new Set([...container.querySelectorAll<SVGPathElement>(".planning-flow__edges path")].map((path) => path.style.stroke)))
      .toEqual(new Set(["var(--o-branch-1)", "var(--o-branch-2)"]));
    // The plan alone establishes the lifecycle time but cannot confirm a running turn.
    const slime = planNode("Cinder slime");
    expect(slime.dataset.status).toBe("inProgress");
    expect(slime.getAttribute("title")).toBe(`Cinder slime · In progress since ${at("2026-09-28T10:20:00.000Z")} · Task EMB-3 · Artist · sub-1a2b · Round 2`);
    expect(slime.querySelector(".planning-node__round")?.textContent).toBe("2");
    expect(slime.getAttribute("aria-label")).toContain(`Cinder slime, In progress since ${at("2026-09-28T10:20:00.000Z")}, Task EMB-3`);
    expect(planNode("Palette study").dataset.status).toBe("queued");
    expect(planNode("Palette study").getAttribute("title")).toContain(`Queued since ${at("2026-09-28T10:25:00.000Z")}`);
    // Not started needs no words on its card: the hollow dot says it, and the label keeps it.
    expect(planNode("Moss, the merchant").dataset.status).toBe("notStarted");
    expect(planNode("Moss, the merchant").querySelector(".planning-node__status")).toBeNull();
    expect(planNode("Moss, the merchant").getAttribute("aria-label")).toContain("Moss, the merchant, Not started");
    // Owners are icons, named in the card's tooltip; a filed Task keeps its subagent's name.
    expect(planNode("Moss, the merchant").querySelector(".planning-node__owner")?.textContent).toBe("");
    expect(planNode("Moss, the merchant").getAttribute("title")).toBe("Moss, the merchant · Not started · Team");
    expect(planNode("Cinder slime").querySelector(".planning-node__owner")?.textContent).toBe("Artist");
    const ash = planNode("Ash, the ember knight");
    expect(ash.dataset.status).toBe("done");
    expect(ash.getAttribute("title")).toContain("characters/ash.md");
    // One line: a dot, the title and the owner.
    expect(ash.textContent).toBe("Ash, the ember knightArtist");
    act(() => slime.click());
    expect(container.querySelector(".planning-details")?.textContent).toContain(`ExecutionIn progress since ${at("2026-09-28T10:20:00.000Z", true)}`);
    // Zoom stays local to the view.
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.click());
    expect(container.querySelector(".planning-flow__zoom")?.textContent).toBe("90%");
    act(() => buttonLabeled("Fit").click());
    expect(container.querySelector(".planning-flow__zoom")?.textContent).toBe("100%");
    // Without a decision port nothing is offered to edit, and without a way out no close button shows.
    expect(container.querySelector(".planning-board__hint")).toBeNull();
    expect(container.querySelector('button[aria-label="Close the plan"]')).toBeNull();
    // The zoom sits inside the diagram's panel, not in the plan's row.
    expect(container.querySelector(".planning-flow > .planning-flow__toolbar")).not.toBeNull();
    expect(container.querySelector(".planning-board__toolbar .planning-flow__toolbar")).toBeNull();
    const close = vi.fn();
    act(() => root.render(<WorkHierarchyView projection={planProjection} agents={[artist]} mode="plan" onClosePlan={close} />));
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Close the plan"]')!.click());
    expect(close).toHaveBeenCalledTimes(1);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171: Plan shows automatic progress without an approval card for a routine review", () => {
    const current = plan.review!;
    const defaults = [{ kind: "review" as const, id: current.approvalId, immediate: true, decidesAt: current.submittedAt }];
    const show = (planView: "list" | "flow" | "board") => act(() => root.render(
      <WorkHierarchyView key={planView} projection={planProjection} agents={[artist]} mode="plan" planView={planView} humanWaitDefaults={defaults} />));
    show("flow");
    expect(phaseBox(0).getAttribute("title")).toBe("Continuing automatically");
    show("list");
    expect(container.querySelector(".planning-list__approval")?.textContent).toContain("Automatic");
    expect(container.querySelector(".planning-list__approval[data-waiting]")).toBeNull();
    show("board");
    expect(container.querySelector(".planning-columns__approval")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171: the Work tab lists Tasks by request, and the planning board shows only in Plan mode", () => {
    act(() => root.render(<WorkHierarchyView projection={planProjection} agents={[artist]} />));
    expect(container.querySelector(".planning-board")).toBeNull();
    expect(container.querySelector(".work-hierarchy__header h1")?.textContent).toBe("Work");
    expect(container.querySelector('[data-request="request-1"]')).not.toBeNull();
    expect(container.querySelector('[data-request="request-9"]')).not.toBeNull();
    expect(container.querySelector(".work-hierarchy__grouping")).toBeNull();
    // A Task filed outside the plan is listed in the Work tab; Plan mode shows only the plan.
    expect(container.querySelector(".work-tree")?.textContent).toContain("Fix the build script");
    act(() => root.render(<WorkHierarchyView projection={planProjection} agents={[artist]} mode="plan" />));
    expect(container.querySelector(".planning-board")).not.toBeNull();
    expect(container.querySelector('[aria-label="Not in the plan"]')).toBeNull();
    expect(container.querySelector(".work-hierarchy")?.textContent).not.toContain("Fix the build script");
    // Nor does the Work tab of a project without a plan draw the blank plan; Plan mode does.
    act(() => root.render(<WorkHierarchyView projection={{ asOfPosition: "88", truncated: false, items: planItems, blankPlan: blankWorkPlan(), playbooks }}
      agents={[artist]} onPlanDecision={vi.fn()} />));
    expect(container.querySelector(".planning-board")).toBeNull();
    expect(container.querySelector('[data-request="request-1"]')).not.toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/UI-133: List and Board show the same tasks by run state, and details open from any layout", () => {
    const openItem = vi.fn();
    act(() => root.render(<WorkHierarchyView projection={planProjection} agents={[artist]} onOpenWorkItem={openItem} mode="plan" />));
    act(() => buttonLabeled("List").click());
    const phases = [...container.querySelectorAll<HTMLDetailsElement>(".planning-list__phase")];
    expect(phases).toHaveLength(2);
    expect(phases[0]!.querySelectorAll(".planning-node--row")).toHaveLength(6);
    expect(phases[0]!.querySelector(".planning-list__run")?.textContent).toBe("Waiting for your approval");
    expect(phases[1]!.querySelector(".planning-list__run")?.textContent).toBe("Starts when Phase 0 is approved");
    expect(phases[0]!.querySelector(".planning-list__approval")?.textContent).toContain("Waiting on you");
    expect(phases[1]!.querySelector(".planning-list__approval")?.textContent).toContain("Not submitted");
    const pick = [...phases[1]!.querySelectorAll<HTMLElement>(".planning-node--row")].find((node) => node.textContent?.includes("Play them"))!;
    expect(pick.dataset.status).toBe("notStarted");
    act(() => buttonLabeled("Board").click());
    const column = (title: string) => container.querySelector<HTMLElement>(`[aria-label="${title}"]`)!;
    expect([...container.querySelectorAll(".planning-columns__column h2")].map((heading) => heading.textContent))
      .toEqual(["Waiting on you", "Not started", "Queued", "In progress", "Done"]);
    expect(column("Done").textContent).toContain("Ash, the ember knight");
    expect(column("In progress").textContent).toContain("Cinder slime");
    expect(column("Queued").textContent).toContain("Palette study");
    expect(column("Running")).toBeNull();
    expect(column("Not started").textContent).toContain("Moss, the merchant");
    expect(column("Waiting on you").textContent).toContain("Approve Phase 0: Planning");
    expect(column("Failed")).toBeNull();
    act(() => [...column("Done").querySelectorAll<HTMLButtonElement>(".planning-node")].find((node) => node.textContent?.includes("Ash"))!.click());
    const details = container.querySelector<HTMLElement>(".planning-details")!;
    expect(details.textContent).toContain("Phase 0: Planning");
    expect(details.textContent).toContain("characters/ash.md");
    expect(details.textContent).toContain("One-page game design");
    act(() => buttonLabeled("Open Task EMB-2").click());
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ id: "task-ash" }));
    act(() => buttonLabeled("Flow").click());
    expect(container.querySelector(".planning-details")).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close details"]')!.click());
    expect(container.querySelector(".planning-details")).toBeNull();
    // A blocked Task fails and a cancelled one stops; each says so where it sits.
    const failing: WorkPlanProjection = { ...plan, phases: [{ ...plan.phases[0]!, nodes: plan.phases[0]!.nodes.map((node) =>
      node.key === "task:task-palette" ? { ...node, execution: { state: "failed", since: "2026-09-28T10:30:00.000Z" } }
        : node.key === "plan:bishop-sheet" ? { ...node, execution: { state: "stopped" } } : node) }, plan.phases[1]!] };
    act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: failing }} agents={[artist]} onOpenWorkItem={openItem} mode="plan" />));
    act(() => buttonLabeled("Board").click());
    expect(column("Failed").textContent).toContain("Palette study");
    expect(planNode("Palette study").querySelector(".planning-node__status")?.textContent).toBe(`Failed since ${at("2026-09-28T10:30:00.000Z")}`);
    expect(column("Stopped").textContent).toContain("The Hollow Bishop");
    expect(column("Done").textContent).not.toContain("The Hollow Bishop");
    expect(planNode("The Hollow Bishop").querySelector(".planning-node__status")?.textContent).toBe("Stopped");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10PHASES-01/ADR-359/UI-170: phases run side by side; each lists the phases it comes after and waits for its own review", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const board = (projected: WorkPlanProjection) => act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: projected }}
      agents={[artist]} mode="plan" onPlanDecision={decide} />));
    board(parallelWorkPlan());
    // Flow: both phases wait for review at once, and Release waits for both.
    expect([1, 2, 3].map((number) => phaseBox(number).dataset.status)).toEqual(["inReview", "inReview", "next"]);
    expect(phaseBox(1).getAttribute("title")).toBe("Waiting on you. Waiting for your approval. After Phase 0");
    expect(phaseBox(3).getAttribute("title")).toBe("Next. Starts when Phases 1 and 2 are approved. After Phases 1 and 2");
    expect(phaseBox(3).querySelector(".planning-flow__run.sr-only")?.textContent).toBe("Next. Starts when Phases 1 and 2 are approved. After Phases 1 and 2");
    expect(phaseBox(0).getAttribute("title")).toBe("Done. Done");
    act(() => buttonLabeled("List").click());
    const phases = [...container.querySelectorAll<HTMLDetailsElement>(".planning-list__phase")];
    expect(phases.map((phase) => phase.querySelector(".planning-list__after")?.textContent ?? null))
      .toEqual([null, "After Phase 0", "After Phase 0", "After Phases 1 and 2"]);
    expect(phases.map((phase) => phase.querySelector(".planning-list__approval")?.getAttribute("data-waiting") ?? null)).toEqual([null, "true", "true", null]);
    expect(phases[3]!.querySelector(".planning-list__run")?.textContent).toBe("Starts when Phases 1 and 2 are approved");
    act(() => buttonLabeled("Board").click());
    expect([...container.querySelectorAll('[aria-label="Waiting on you"] .planning-columns__approval')].map((line) => line.textContent))
      .toEqual(["Approve Phase 1: Art", "Approve Phase 2: Backend"]);
    // While both run, the human pairs Release with Backend or makes a phase wait again; a running phase never starts waiting.
    board(parallelWorkPlan({ reviewing: false }));
    act(() => buttonLabeled("Flow").click());
    rightClick(phaseBox(3));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after", "Run alongside Phase 2", "Delete phase"]);
    await act(async () => menuItem("Run alongside Phase 2").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 9, ops: [{ op: "updateStage", stageId: "release", after: ["art"] }] });
    rightClick(phaseBox(2));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after"]);
    const released = parallelWorkPlan({ reviewing: false });
    board({ ...released, phases: released.phases.map((phase) => phase.id === "release" ? { ...phase, after: ["art"] } : phase) });
    rightClick(phaseBox(3));
    await act(async () => menuItem("Wait for Phase 2").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 9, ops: [{ op: "updateStage", stageId: "release", after: ["art", "backend"] }] });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-104/UI-157: the human approves or asks for another round through typed decisions only, in the conversation beside the plan", async () => {
    const decide = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    act(() => root.render(<ChatActionFlyout plan={plan} agents={[]} onPlanDecision={decide} />));
    const review = container.querySelector(".action-flyout")!;
    expect(review.textContent).toContain("Phase 0: Planning is ready for your review");
    expect(review.textContent).toContain("Met You approve the plan");
    // P10UXFIX-01: what decides the review stays under its scrolling text, so the message box never covers it.
    const approve = buttonLabeled("Approve and accept the plan");
    expect(approve.closest(".action-flyout__decide")).not.toBeNull();
    expect(approve.closest(".action-flyout__body")).toBeNull();
    expect(review.querySelector(".action-flyout__body")!.nextElementSibling?.classList.contains("action-flyout__decide")).toBe(true);
    await act(async () => buttonLabeled("Approve and accept the plan").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "stage", expectedVersion: 7, stageId: "phase-0", approvalId: "approval:plan:abc", decision: "approve" });
    act(() => buttonLabeled("Another round…").click());
    const send = buttonLabeled("Send back for another round");
    expect(send.disabled).toBe(true);
    // The feedback text scrolls with the review; its send button stays in the decision area and submits that form.
    expect(send.closest(".action-flyout__decide")).not.toBeNull();
    expect(send.form).toBe(container.querySelector(".action-flyout__body .action-flyout__feedback"));
    const textarea = container.querySelector<HTMLTextAreaElement>(".action-flyout__feedback textarea")!;
    act(() => setField(textarea, "  Make the slime cuter.  "));
    expect(buttonLabeled("Send back for another round").disabled).toBe(false);
    await act(async () => buttonLabeled("Send back for another round").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "stage", expectedVersion: 7, stageId: "phase-0", approvalId: "approval:plan:abc",
      decision: "anotherRound", feedback: "Make the slime cuter." });
    expect(container.querySelector(".action-flyout__feedback")).toBeNull();
    // Without a decision port the flyout shows the review but offers no controls.
    act(() => root.render(<ChatActionFlyout plan={plan} agents={[]} />));
    expect(container.querySelector(".action-flyout")).not.toBeNull();
    expect(buttonsLabeled("Approve and accept the plan")).toHaveLength(0);
    // The board itself carries no decision controls: the conversation beside it does.
    act(() => root.render(<WorkHierarchyView projection={planProjection} agents={[artist]} onPlanDecision={decide} mode="plan" />));
    expect(container.querySelector(".action-flyout")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-104/UI-170: a proposed change to an accepted plan is accepted or declined by the human", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const proposed: WorkPlanProjection = { ...unreviewed, accepted: true, waitingOnYou: ["Accept or decline the change: Add a polish phase"],
      proposal: { proposalId: "proposal-1", summary: "Add a polish phase", proposedAt: "2026-09-28T11:00:00.000Z" } };
    act(() => root.render(<ChatActionFlyout plan={proposed} agents={[]} onPlanDecision={decide} />));
    expect(container.querySelector<HTMLElement>(".action-flyout")?.dataset.kind).toBe("proposal");
    expect(container.querySelector(".action-flyout")?.textContent).toContain("Add a polish phase");
    await act(async () => buttonLabeled("Decline").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "proposal", expectedVersion: 7, proposalId: "proposal-1", decision: "decline" });
    await act(async () => buttonLabeled("Accept change").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "proposal", expectedVersion: 7, proposalId: "proposal-1", decision: "accept" });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-312: the human edits a planned task as one typed change; their own tasks are answered in the conversation", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: acceptedPlan }} agents={[artist]} onPlanDecision={decide} mode="plan" />));
    // An open You task waits on the human and is answered in the conversation, not on the board.
    expect(planNode("Pick the art style").dataset.status).toBe("waitingOnYou");
    act(() => planNode("Pick the art style").click());
    const details = () => container.querySelector<HTMLElement>(".planning-details")!;
    expect(details().textContent).toContain("ExecutionWaiting on you");
    expect(details().textContent).toContain("Cozy pastel · Retro 8-bit");
    expect(details().textContent).toContain("Waiting on you. Answer it in the conversation.");
    expect(buttonsLabeled("Cozy pastel")).toHaveLength(0);
    // An answered one shows the answer and stays as answered.
    expect(planNode("Jump feel").dataset.status).toBe("done");
    expect(planNode("Jump feel").textContent).toContain("Snappy");
    act(() => planNode("Jump feel").click());
    expect(details().textContent).toContain("Your answer");
    expect(details().textContent).toContain("Snappy (Short arc)");
    expect(container.querySelector(".planning-editor")).toBeNull();
    // A done phase's task is not edited.
    act(() => planNode("Moss, the merchant").click());
    expect(container.querySelector(".planning-editor")).toBeNull();
    // A planned task is renamed, handed to the Agent and moved to a later phase in one save.
    act(() => planNode("Build three greybox prototypes").click());
    const editor = container.querySelector<HTMLFormElement>(".planning-editor")!;
    expect(buttonLabeled("Save changes").disabled).toBe(true);
    const [owner, phase] = [...editor.querySelectorAll<HTMLSelectElement>("select")];
    expect([...phase!.options].map((option) => option.textContent)).toEqual(["Phase 1: Play mechanics", "Phase 2: App features"]);
    act(() => {
      setField(editor.querySelector<HTMLInputElement>("input")!, "  Greybox prototypes ");
      setField(owner!, "agent");
      setField(phase!, "features");
    });
    await act(async () => buttonLabeled("Save changes").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [
      { op: "updateTask", taskId: "prototypes", title: "Greybox prototypes", owner: "agent" },
      { op: "moveTask", taskId: "prototypes", stageId: "features" },
    ] });
    // Reordering sends one move within the phase; the first task cannot move up.
    expect(buttonLabeled("Move up").disabled).toBe(true);
    await act(async () => buttonLabeled("Move down").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "moveTask", taskId: "prototypes", stageId: "mechanics", before: "art-style" }] });
    act(() => planNode("Pick the art style").click());
    await act(async () => buttonLabeled("Move up").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "moveTask", taskId: "art-style", stageId: "mechanics", before: "pick" }] });
    // Without a decision port the board edits nothing.
    act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: acceptedPlan }} agents={[artist]} mode="plan" />));
    act(() => planNode("Build three greybox prototypes").click());
    expect(container.querySelector(".planning-editor")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157/ADR-312: one right-click adds or deletes a task or a phase, as one typed edit the plan's rules allow", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const openItem = vi.fn();
    const board = (projected: WorkPlanProjection, port = true) => act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: projected }}
      agents={[artist]} onOpenWorkItem={openItem} mode="plan" {...(port ? { onPlanDecision: decide } : {})} />));
    const escape = () => act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    board(acceptedPlan);
    expect(container.querySelector(".planning-board__hint")?.textContent).toBe("Right-click to add or delete · double-click a name to change it");
    // A planned task of the running phase.
    rightClick(planNode("Build three greybox prototypes"));
    expect(document.querySelector(".planning-menu")?.getAttribute("aria-label")).toBe("Build three greybox prototypes");
    expect(menuItems()).toEqual(["Rename", "Add task after", "Delete task"]);
    await act(async () => menuItem("Delete task").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "removeTask", taskId: "prototypes" }] });
    expect(document.querySelector(".planning-menu")).toBeNull();
    // A new task opens for its name as soon as the projection shows it.
    rightClick(planNode("Build three greybox prototypes"));
    await act(async () => menuItem("Add task after").click());
    const added = decide.mock.lastCall![0].ops[0];
    expect(added).toEqual({ op: "addTask", stageId: "mechanics", id: expect.stringMatching(/^task-[0-9a-f]{8}$/u), title: "New task", after: ["prototypes"] });
    const withTask: WorkPlanProjection = { ...acceptedPlan, version: 8, phases: acceptedPlan.phases.map((phase) => phase.id !== "mechanics" ? phase
      : { ...phase, nodes: [...phase.nodes, { key: `plan:${added.id}`, title: "New task", owner: "team", doneWhen: "", after: ["plan:prototypes"],
        planTaskId: added.id, execution: { state: "notStarted" } }] }) };
    board(withTask);
    const name = container.querySelector<HTMLInputElement>('input[aria-label="New name for New task"]')!;
    expect(name.value).toBe("New task");
    act(() => setField(name, "Level select"));
    await act(async () => { name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 8, ops: [{ op: "updateTask", taskId: added.id, title: "Level select" }] });
    expect(container.querySelector('input[aria-label="New name for New task"]')).toBeNull();
    // The running phase takes tasks and phases after it, and is not deleted.
    rightClick(phaseBox(1));
    expect(document.querySelector(".planning-menu")?.getAttribute("aria-label")).toBe("Phase 1");
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after"]);
    await act(async () => menuItem("Add task").click());
    expect(decide.mock.lastCall![0].ops).toEqual([{ op: "addTask", stageId: "mechanics", id: expect.stringMatching(/^task-[0-9a-f]{8}$/u), title: "New task" }]);
    rightClick(phaseBox(1));
    await act(async () => menuItem("Add phase after").click());
    expect(decide.mock.lastCall![0].ops).toEqual([{ op: "addStage", id: expect.stringMatching(/^phase-[0-9a-f]{8}$/u), title: "New phase", before: "features" }]);
    // A later phase is deleted; a done one is only renamed.
    rightClick(phaseBox(2));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after", "Delete phase"]);
    await act(async () => menuItem("Delete phase").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 8, ops: [{ op: "removeStage", stageId: "features" }] });
    rightClick(phaseBox(0));
    expect(menuItems()).toEqual(["Rename"]);
    escape();
    expect(document.querySelector(".planning-menu")).toBeNull();
    // A done phase keeps its tasks; a filed one still opens.
    rightClick(planNode("Moss, the merchant"));
    expect(document.querySelector(".planning-menu")).toBeNull();
    rightClick(planNode("Ash, the ember knight"));
    expect(menuItems()).toEqual(["Open Task"]);
    act(() => menuItem("Open Task").click());
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ id: "task-ash" }));
    // The canvas adds a phase after the others.
    rightClick(container.querySelector(".planning-flow__scroll")!);
    expect(document.querySelector(".planning-menu")?.getAttribute("aria-label")).toBe("Plan");
    expect(menuItems()).toEqual(["Add phase"]);
    await act(async () => menuItem("Add phase").click());
    expect(decide.mock.lastCall![0].ops).toEqual([{ op: "addStage", id: expect.stringMatching(/^phase-[0-9a-f]{8}$/u), title: "New phase" }]);
    // Near the window's bottom-right corner the menu opens upward and to the left, inside the window.
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      { x: 0, y: 0, left: 0, top: 0, right: 180, bottom: 160, width: 180, height: 160, toJSON: () => ({}) } as DOMRect);
    rightClick(phaseBox(1), window.innerWidth - 20, window.innerHeight - 20);
    const placed = document.querySelector<HTMLElement>(".planning-menu")!;
    expect([placed.style.left, placed.style.top]).toEqual([`${window.innerWidth - 188}px`, `${window.innerHeight - 180}px`]);
    measure.mockRestore();
    escape();
    rightClick(phaseBox(1), 40, 60);
    expect([document.querySelector<HTMLElement>(".planning-menu")!.style.left, document.querySelector<HTMLElement>(".planning-menu")!.style.top]).toEqual(["40px", "60px"]);
    escape();
    // Without a decision port the browser keeps its own menu.
    board(acceptedPlan, false);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => { planNode("Build three greybox prototypes").dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector(".planning-menu")).toBeNull();
    expect(container.querySelector(".planning-board__hint")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157/ADR-312: double-clicking the plan's title, a phase or a task renames it as one typed edit", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const board = (projected: WorkPlanProjection, port = true) => act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: projected }}
      agents={[artist]} mode="plan" {...(port ? { onPlanDecision: decide } : {})} />));
    const press = async (field: HTMLInputElement, key: string) => act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="New name for ${label}"]`);
    board(drafted);
    // A phase, saved with Enter.
    doubleClick(phaseBox(1));
    expect(field("Phase 1")?.value).toBe("Play mechanics");
    expect(field("Phase 1")?.maxLength).toBe(32);
    act(() => setField(field("Phase 1")!, "  Find the fun  "));
    await press(field("Phase 1")!, "Enter");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "updateStage", stageId: "mechanics", title: "Find the fun" }] });
    expect(field("Phase 1")).toBeNull();
    // The plan's title is its goal, saved when the field is left.
    doubleClick(container.querySelector(".planning-flow__root")!);
    const title = field("the plan")!;
    expect(title.value).toBe(plan.goal);
    expect(title.maxLength).toBe(600);
    expect(document.activeElement).toBe(title);
    act(() => setField(title, "SurfSubway, a polished subway runner"));
    await act(async () => title.blur());
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "setGoal", goal: "SurfSubway, a polished subway runner" }] });
    // A task, one of yours included; Escape keeps the name, and an unchanged name sends nothing.
    doubleClick(planNode("Play them and pick one"));
    act(() => setField(field("Play them and pick one")!, "Pick the fun one"));
    await press(field("Play them and pick one")!, "Escape");
    expect(field("Play them and pick one")).toBeNull();
    doubleClick(planNode("Play them and pick one"));
    await press(field("Play them and pick one")!, "Enter");
    expect(decide).toHaveBeenCalledTimes(2);
    doubleClick(planNode("Play them and pick one"));
    act(() => setField(field("Play them and pick one")!, "Pick the fun one"));
    await press(field("Play them and pick one")!, "Enter");
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "updateTask", taskId: "pick", title: "Pick the fun one" }] });
    // The right-click menu renames too.
    rightClick(planNode("Cinder slime"));
    act(() => menuItem("Rename").click());
    expect(field("Cinder slime")?.value).toBe("Cinder slime");
    await press(field("Cinder slime")!, "Escape");
    // An answered task and a done phase's tasks keep their names; a phase is always renamed.
    board(acceptedPlan);
    doubleClick(planNode("Jump feel"));
    doubleClick(planNode("Ash, the ember knight"));
    expect(container.querySelector('input[aria-label^="New name for"]')).toBeNull();
    doubleClick(phaseBox(0));
    expect(field("Phase 0")?.value).toBe("Planning");
    await press(field("Phase 0")!, "Escape");
    // Without a decision port nothing is renamed.
    board(acceptedPlan, false);
    doubleClick(phaseBox(1));
    doubleClick(planNode("Build three greybox prototypes"));
    doubleClick(container.querySelector(".planning-flow__root")!);
    expect(container.querySelector('input[aria-label^="New name for"]')).toBeNull();
    expect(decide).toHaveBeenCalledTimes(3);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-135/ADR-312: a drafted plan can start at a later phase, after the human confirms", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const board = (projected: WorkPlanProjection) => act(() => root.render(<WorkHierarchyView projection={{ ...planProjection, plan: projected }}
      agents={[artist]} onPlanDecision={decide} mode="plan" />));
    const escape = () => act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    board(drafted);
    // Phase 0 is where a plan starts anyway, and the running phase is not deleted.
    rightClick(phaseBox(0));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after"]);
    escape();
    rightClick(phaseBox(1));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after", "Start the plan here", "Delete phase"]);
    act(() => menuItem("Start the plan here").click());
    const confirm = container.querySelector<HTMLElement>('[role="alertdialog"][aria-label="Start the plan at Phase 1: Play mechanics"]')!;
    expect(confirm.textContent).toContain("count as done");
    act(() => buttonLabeled("Cancel").click());
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    rightClick(phaseBox(1));
    act(() => menuItem("Start the plan here").click());
    await act(async () => buttonLabeled("Start here").click());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "startAt", stageId: "mechanics" }] });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    // An accepted plan, or one whose Phase 0 waits for review, starts nowhere else.
    board(acceptedPlan);
    rightClick(phaseBox(2));
    expect(menuItems()).not.toContain("Start the plan here");
    escape();
    board(plan);
    rightClick(phaseBox(0));
    expect(menuItems()).toEqual(["Rename", "Add phase after"]);
    escape();
    rightClick(phaseBox(1));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after", "Delete phase"]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-135/ADR-312: a draft switches to another template, and the human confirms before their changes are lost", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const board = (projected: WorkPlanProjection, port = true) => act(() => root.render(<WorkHierarchyView agents={[artist]} mode="plan"
      projection={{ ...planProjection, plan: projected, playbooks }} {...(port ? { onPlanDecision: decide } : {})} />));
    const template = () => container.querySelector<HTMLButtonElement>(".planning-template__current")!;
    const templates = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Switch template"] [role="menuitem"]')];
    const titles = () => templates().map((item) => item.querySelector("strong")?.textContent);
    const pickTemplate = (title: string) => act(() => templates().find((item) => item.querySelector("strong")?.textContent === title)!.click());
    const warning = () => container.querySelector<HTMLElement>('.planning-template [role="alertdialog"]');
    // Changed since it started from Game: switching asks first.
    board(drafted);
    expect(template().textContent).toBe("Template: Game");
    expect(template().disabled).toBe(false);
    act(() => template().click());
    // Each template says what it plans below its name.
    expect(titles()).toEqual(["App", "Research report"]);
    expect(templates()[0]!.textContent).toBe("AppPlan and build an app from its mind map and designs, then release it.");
    pickTemplate("App");
    expect(warning()?.getAttribute("aria-label")).toBe("Switch to the App template");
    expect(warning()?.textContent).toContain("You changed this plan since you started from Game");
    expect(warning()?.textContent).toContain("your changes will be lost");
    act(() => buttonLabeled("Keep my plan").click());
    expect(warning()).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    act(() => template().click());
    pickTemplate("App");
    await act(async () => buttonLabeled("Switch and lose changes").click());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "switchPlaybook", playbookId: "app" }] });
    expect(warning()).toBeNull();
    // An untouched template switches at once.
    board({ ...drafted, playbook: { id: "app", title: "App", changed: false } });
    act(() => template().click());
    expect(titles()).toEqual(["Game", "Research report"]);
    await act(async () => pickTemplate("Research report"));
    expect(warning()).toBeNull();
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 7, ops: [{ op: "switchPlaybook", playbookId: "research-report" }] });
    // A plan that never came from a template asks too.
    const { playbook: _playbook, ...custom } = drafted;
    board(custom);
    expect(template().textContent).toBe("Template: Custom");
    act(() => template().click());
    pickTemplate("Game");
    expect(warning()?.textContent).toContain("It replaces this plan's phases and tasks, and they will be lost.");
    act(() => buttonLabeled("Keep my plan").click());
    // Only a draft switches: not an accepted plan, one waiting for review, or without a decision port.
    board(acceptedPlan);
    expect(template().disabled).toBe(true);
    board(plan);
    expect(template().disabled).toBe(true);
    board(drafted, false);
    expect(template().disabled).toBe(true);
    expect(decide).toHaveBeenCalledTimes(2);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-312: the Outline tab shows the plan as text and saves what the human types as one typed change", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const outline = "Goal: A cozy pixel dungeon crawler for short evening sessions.\nPhase 0: Planning\n  One-page game design\nPhase 1: Play mechanics\n";
    const board = (version: number, text: string, port = true) => act(() => root.render(<WorkHierarchyView agents={[artist]} mode="plan"
      projection={{ ...planProjection, plan: { ...acceptedPlan, version, outline: text } }} {...(port ? { onPlanDecision: decide } : {})} />));
    board(7, outline);
    act(() => buttonLabeled("Outline").click());
    const textarea = () => container.querySelector<HTMLTextAreaElement>(".planning-outline textarea")!;
    expect(textarea().value).toBe(outline);
    expect(buttonLabeled("Save outline").disabled).toBe(true);
    const typed = `${outline}  Build three greybox prototypes\nPhase 2: App features\n`;
    act(() => setField(textarea(), typed));
    await act(async () => buttonLabeled("Save outline").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "outline", expectedVersion: 7, text: typed });
    // A saved draft gives way to the next plan version.
    board(8, typed);
    expect(textarea().value).toBe(typed);
    expect(buttonLabeled("Save outline").disabled).toBe(true);
    // A draft kept while the plan changes says so; Discard shows the plan.
    act(() => setField(textarea(), `${typed}  Settings screen\n`));
    board(9, typed);
    expect(container.querySelector(".planning-outline")?.textContent).toContain("The plan changed while you were editing");
    act(() => buttonLabeled("Discard changes").click());
    expect(textarea().value).toBe(typed);
    // Without a decision port the outline is only read.
    board(9, typed, false);
    expect(textarea().readOnly).toBe(true);
    expect(buttonsLabeled("Save outline")).toHaveLength(0);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-170/ADR-409: the Plan pill sits among the views and counts what waits on you; the actions are icons with descriptions", () => {
    const openWork = vi.fn();
    const openPlan = vi.fn();
    const toolbar = (planWaiting?: number, view: "chat" | "plan" = "chat") => act(() => root.render(
      <WorkspaceToolbar projectName="Emberfall" panelOpen={false} workOpen={false} available view={view} onViewChange={vi.fn()}
        onTeam={vi.fn()} onBrowser={vi.fn()} onWork={openWork} onOpenPlan={openPlan} onTogglePanel={vi.fn()}
        {...(planWaiting === undefined ? {} : { planWaiting })} />));
    const plan = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Project navigation"] [role="tab"]')]
      .find((pill) => pill.textContent?.startsWith("Plan"))!;
    toolbar(2);
    expect(plan().querySelector<HTMLElement>(".workspace-toolbar__badge")?.dataset.count).toBe("2");
    expect(plan().dataset.tip).toBe("Plan · 2 waiting on you");
    act(() => plan().click());
    expect(openPlan).toHaveBeenCalledTimes(1);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Open Work"]')!.click());
    expect(openWork).toHaveBeenCalledTimes(1);
    // ADR-409: the actions are icons, each with its description; ADR-401: Memory inspection stays out of the toolbar.
    expect([...container.querySelectorAll<HTMLButtonElement>(".workspace-toolbar__actions > button")]
      .map((button) => [button.getAttribute("aria-label"), button.textContent, button.dataset.tip]))
      .toEqual([["Open team setup", "", "Team setup: the agents and their models"], ["New browser tab", "", "New browser tab"],
        ["Open Work", "", "Work: the Tasks and how they stand"], ["Show right panel", "", "Show the right panel"]]);
    expect(container.querySelector('button[aria-label="Open the plan"]')).toBeNull();
    toolbar(0, "plan");
    expect(plan().getAttribute("aria-selected")).toBe("true");
    expect(plan().querySelector(".workspace-toolbar__badge")).toBeNull();
    // Without a plan, Plan is still offered, to start one; Work stays in the actions.
    toolbar();
    expect(plan().textContent).toBe("Plan");
    expect(container.querySelector('button[aria-label="Open Work"]')).not.toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-135/UI-171: a project without a plan opens on the blank plan, which its first edit or a template records as one typed edit", async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const board = (projected: WorkPlanProjection, port = true) => act(() => root.render(<WorkHierarchyView agents={[artist]} mode="plan"
      projection={{ asOfPosition: "88", truncated: false, items: [], blankPlan: blankWorkPlan(), plan: projected, playbooks }}
      {...(port ? { onPlanDecision: decide } : {})} />));
    const template = () => container.querySelector<HTMLButtonElement>(".planning-template__current")!;
    const templates = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Start from a template"] [role="menuitem"]')];
    const hint = () => container.querySelector(".planning-flow__blank");
    // A blank canvas: the plan's title and Phase 0 alone, with how to begin.
    board(blankWorkPlan());
    expect(container.querySelector(".planning-flow__root")?.textContent).toBe("No goal yet");
    expect([...container.querySelectorAll(".planning-flow__phase strong")].map((title) => title.textContent)).toEqual(["Planning"]);
    expect(container.querySelectorAll(".planning-node")).toHaveLength(0);
    expect(hint()?.textContent).toContain("A blank plan.");
    expect(hint()?.textContent).toContain("start from a template to get things rolling");
    // The first edit is sent at the blank plan's version 0, which records the plan with it.
    rightClick(phaseBox(0));
    expect(menuItems()).toEqual(["Rename", "Add task", "Add phase after"]);
    await act(async () => menuItem("Add task").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 0,
      ops: [{ op: "addTask", stageId: "phase-0", id: expect.stringMatching(/^task-[0-9a-f]{8}$/u), title: "New task" }] });
    doubleClick(container.querySelector(".planning-flow__root")!);
    const title = container.querySelector<HTMLInputElement>('input[aria-label="New name for the plan"]')!;
    expect(title.value).toBe("");
    act(() => setField(title, "A tenant portal for small landlords"));
    await act(async () => title.blur());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 0, ops: [{ op: "setGoal", goal: "A tenant portal for small landlords" }] });
    // Or a template gets things rolling: every template is offered, each saying what it plans, and one starts the plan at once.
    expect(template().textContent).toBe("Start from a template");
    expect(template().disabled).toBe(false);
    act(() => template().click());
    expect(templates().map((item) => item.querySelector("strong")?.textContent)).toEqual(["Game", "App", "Research report"]);
    await act(async () => templates()[1]!.click());
    expect(container.querySelector('.planning-template [role="alertdialog"]')).toBeNull();
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "app" }] });
    // A recorded plan still empty starts from one too, at its own version; once it has tasks, a template switches it instead.
    board({ ...blankWorkPlan(), version: 2, goal: "A tenant portal for small landlords" });
    expect(template().textContent).toBe("Start from a template");
    act(() => template().click());
    await act(async () => templates()[0]!.click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 2, ops: [{ op: "applyPlaybook", playbookId: "game" }] });
    board(drafted);
    expect(template().textContent).toBe("Template: Game");
    expect(hint()).toBeNull();
    // Read-only, the blank plan offers neither.
    board(blankWorkPlan(), false);
    expect(hint()).toBeNull();
    expect(template().disabled).toBe(true);
    expect(decide).toHaveBeenCalledTimes(4);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
  await assertUICase("UI-172: a flowchart runs top to bottom, its main line straight, a decision's answer beside it and a loop up the side", () => {
    const view = signInFlowView();
    const layout = layoutFlowchart(view);
    const { boxes, connectors } = layout;
    expect(boxes.map(({ id }) => id)).toEqual(view.nodes.map(({ id }) => id));
    // Each step sits below the one before it, and the first answer keeps the main line in one column.
    for (const [upper, lower] of [["open", "form"], ["form", "check"], ["check", "valid"], ["valid", "home"], ["valid", "error"]] as const) {
      expect(diagramBoxOf(boxes, lower).y).toBeGreaterThan(diagramBoxOf(boxes, upper).y + diagramBoxOf(boxes, upper).h);
    }
    for (const id of ["form", "check", "valid", "home"]) expect(diagramCenter(diagramBoxOf(boxes, id))).toBeCloseTo(diagramCenter(diagramBoxOf(boxes, "open")), 3);
    expect(diagramCenter(diagramBoxOf(boxes, "error"))).toBeGreaterThan(diagramBoxOf(boxes, "valid").x + diagramBoxOf(boxes, "valid").w);
    // No two boxes overlap.
    for (const [index, a] of boxes.entries()) {
      for (const b of boxes.slice(index + 1)) {
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart, `${a.id} and ${b.id}`).toBe(true);
      }
    }
    // "Try again" goes back up to the form: a loop on the right-hand side, beyond every box it passes.
    const loop = connectors.find(({ key }) => key === "error->form")!;
    expect(loop.loop).toBe(true);
    expect(connectors.filter((connector) => connector.loop === true)).toHaveLength(1);
    const channel = Math.max(...[...loop.path.matchAll(/[ML](-?[\d.]+),/gu)].map((match) => Number(match[1])));
    expect(channel).toBeGreaterThan(Math.max(...["form", "check", "valid", "error"].map((id) => diagramBoxOf(boxes, id).x + diagramBoxOf(boxes, id).w)));
    // The "No" answer leaves the diamond's side and sits between the diamond and its step.
    const no = connectors.find(({ key }) => key === "valid->error")!;
    const [startX, startY] = /^M(-?[\d.]+),(-?[\d.]+)/u.exec(no.path)!.slice(1).map(Number);
    expect(startX).toBeCloseTo(diagramBoxOf(boxes, "valid").x + diagramBoxOf(boxes, "valid").w, 0);
    expect(startY).toBeCloseTo(diagramBoxOf(boxes, "valid").y + diagramBoxOf(boxes, "valid").h / 2, 0);
    expect(no.labelX).toBeGreaterThan(diagramBoxOf(boxes, "valid").x + diagramBoxOf(boxes, "valid").w);
    expect(no.labelX).toBeLessThan(diagramCenter(diagramBoxOf(boxes, "error")));
    expect(connectors.find(({ key }) => key === "valid->home")?.label).toBe("Yes");
    expect(layout.width).toBeGreaterThanOrEqual(channel);
    // The same diagram always draws the same way, and an empty one draws nothing rather than failing.
    expect(layoutFlowchart(structuredClone(view))).toEqual(layout);
    expect(layoutFlowchart({ ...view, nodes: [], edges: [] }).boxes).toEqual([]);
  }, diagramFixtures);

  await assertUICase("UI-172: a mind map spreads from its topic to both sides, each branch in its own color", () => {
    const { boxes, connectors } = layoutMindmap(releaseIdeasView());
    const topic = diagramBoxOf(boxes, "release");
    expect([topic.depth, topic.branch]).toEqual([0, undefined]);
    // Speed has two ideas and goes right; Sharing and Export, one each, go left.
    expect(["speed", "cache", "lazy"].map((id) => [diagramBoxOf(boxes, id).side, diagramBoxOf(boxes, id).branch])).toEqual([["right", 1], ["right", 1], ["right", 1]]);
    expect(["sharing", "links", "export", "pdf"].map((id) => [diagramBoxOf(boxes, id).side, diagramBoxOf(boxes, id).branch]))
      .toEqual([["left", 2], ["left", 2], ["left", 3], ["left", 3]]);
    expect(diagramBoxOf(boxes, "speed").x).toBeGreaterThan(topic.x + topic.w);
    expect(diagramBoxOf(boxes, "cache").x).toBeGreaterThan(diagramBoxOf(boxes, "speed").x + diagramBoxOf(boxes, "speed").w);
    expect(diagramBoxOf(boxes, "pdf").x + diagramBoxOf(boxes, "pdf").w).toBeLessThan(diagramBoxOf(boxes, "export").x);
    expect(diagramBoxOf(boxes, "export").x + diagramBoxOf(boxes, "export").w).toBeLessThan(topic.x);
    // Each connector takes its branch's color and gets thinner further out.
    expect(connectors.map(({ key, branch, depth }) => [key, branch, depth])).toEqual([
      ["release->speed", 1, 1], ["release->sharing", 2, 1], ["release->export", 3, 1],
      ["speed->cache", 1, 2], ["speed->lazy", 1, 2], ["sharing->links", 2, 2], ["export->pdf", 3, 2],
    ]);
    expect(layoutMindmap(releaseIdeasView({ nodes: [{ id: "alone", label: "Just a topic" }], edges: [] })).boxes).toHaveLength(1);
  }, diagramFixtures);

  await assertUICase("UI-172: an architecture runs left to right: people and clients first, stores and outside systems last, each group in its color", () => {
    const platform = platformArchitectureView();
    const view = platformArchitectureView({
      nodes: [...platform.nodes, { id: "admin", label: "Admin", shape: "person" }, { id: "backups", label: "Backed up every night", shape: "note" }],
      edges: [...platform.edges, { from: "admin", to: "core" }, { from: "backups", to: "postgres" }],
    });
    const layout = layoutArchitecture(view);
    const { boxes, connectors } = layout;
    const box = (id: string) => diagramBoxOf(boxes, id);
    const middle = (id: string) => box(id).y + box(id).h / 2;
    // Each call runs to the right into the next column.
    for (const [from, to] of [["web", "gateway"], ["gateway", "core"], ["core", "postgres"], ["core", "events"], ["core", "llm"]] as const) {
      expect(box(to).x).toBeGreaterThan(box(from).x + box(from).w);
    }
    // The admin, a person, stands with the clients; the stores and the outside API line up in the last column.
    expect(diagramCenter(box("admin"))).toBeCloseTo(diagramCenter(box("web")), 3);
    for (const id of ["events", "llm"]) expect(diagramCenter(box(id))).toBeCloseTo(diagramCenter(box("postgres")), 3);
    // A note sits just before what it explains, joined by a dotted link without an arrowhead.
    expect(box("backups").x + box("backups").w).toBeLessThan(box("postgres").x);
    expect(diagramCenter(box("backups"))).toBeCloseTo(diagramCenter(box("core")), 3);
    expect(connectors.find(({ key }) => key === "backups->postgres")?.note).toBe(true);
    // Each group takes the next color; a component without a group has none.
    expect(layout.groups).toEqual([{ name: "Clients", branch: 1 }, { name: "Edge", branch: 2 }, { name: "Services", branch: 3 }, { name: "Data", branch: 4 }]);
    expect(["web", "gateway", "core", "events", "postgres", "llm", "admin"].map((id) => box(id).branch)).toEqual([1, 2, 3, 4, 4, undefined, undefined]);
    // A dashed flow and a colored one keep their look, and their labels sit on their own runs, clear of every box and of each other.
    const publishes = connectors.find(({ key }) => key === "core->events")!;
    const prompts = connectors.find(({ key }) => key === "core->llm")!;
    expect([publishes.dashed, publishes.tone, prompts.dashed, prompts.tone]).toEqual([true, undefined, undefined, "info"]);
    const pills = [publishes, prompts].map(({ label, labelX, labelY }) => ({ label: label!, x: labelX!, y: labelY! }));
    for (const pill of pills) {
      expect(pill.x).toBeGreaterThan(box("core").x + box("core").w);
      expect(pill.x).toBeLessThan(box("postgres").x);
      for (const other of boxes) expect(pill.x < other.x || pill.x > other.x + other.w || pill.y < other.y || pill.y > other.y + other.h, `${pill.label} on ${other.id}`).toBe(true);
    }
    expect(Math.abs(pills[0]!.y - pills[1]!.y) > 17 || Math.abs(pills[0]!.x - pills[1]!.x) > 60).toBe(true);
    expect(middle("events")).not.toBe(middle("llm"));
    // No two boxes overlap, the drawing holds them all, and it always draws the same way.
    for (const [index, a] of boxes.entries()) {
      for (const b of boxes.slice(index + 1)) {
        expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} and ${b.id}`).toBe(true);
      }
    }
    expect(Math.max(...boxes.map(({ x, w }) => x + w))).toBeLessThanOrEqual(layout.width);
    expect(Math.max(...boxes.map(({ y, h }) => y + h))).toBeLessThanOrEqual(layout.height);
    expect(layoutArchitecture(structuredClone(view))).toEqual(layout);
    expect(layoutArchitecture({ ...view, nodes: [], edges: [] }).boxes).toEqual([]);
  }, diagramFixtures);

  await assertUICase("UI-172: each shape takes room for its outline, and a main line that others join keeps its branches beside it", () => {
    // Each shape draws its own outline, which takes room beyond its words.
    const part = (id: string, shape?: "database" | "queue" | "client" | "person" | "decision") => ({ id, label: "Orders", ...(shape === undefined ? {} : { shape }) });
    const parts = layoutArchitecture(platformArchitectureView({ nodes: [part("plain"), part("database", "database"), part("queue", "queue"),
      part("client", "client"), part("person", "person"), part("decision", "decision")], edges: [] }));
    const size = (id: string) => [diagramBoxOf(parts.boxes, id).w, diagramBoxOf(parts.boxes, id).h];
    const [w, h] = size("plain") as [number, number];
    expect([size("database"), size("queue"), size("client"), size("person")]).toEqual([[w, h + 16], [w + 24, h], [w, h + 14], [w, h + 14]]);
    // A decision is a diamond, wide enough for its words in its middle.
    const [diamondW, diamondH] = size("decision") as [number, number];
    expect(diamondH).toBeGreaterThanOrEqual(72);
    expect(diamondW).toBeGreaterThan(diamondH);
    // A flowchart's database stands as tall as a step with the same words, and its caps.
    const stored = layoutFlowchart(signInFlowView({ nodes: [{ id: "step", label: "Orders" }, { id: "db", label: "Orders", shape: "database" }], edges: [] }));
    expect(diagramBoxOf(stored.boxes, "db").h).toBe(diagramBoxOf(stored.boxes, "step").h + 16);
    // Two clients join the settings service, whose line runs on through a decision to the provider. The line stays
    // straight, and the stores the checkout also writes to stand just beside the provider, not a drawing's height below.
    const billing = layoutArchitecture(platformArchitectureView({ nodes: [
      { id: "signup", label: "Signup and plan choice", shape: "client", group: "Clients" }, { id: "admin", label: "Billing admin", shape: "person", group: "Clients" },
      { id: "settings", label: "Billing settings service", group: "Services" }, { id: "allowed", label: "Price allowed?", shape: "decision" },
      { id: "checkout", label: "Server-created checkout", group: "Services" }, { id: "plans", label: "Versioned plans and prices", shape: "database", group: "Data" },
      { id: "events", label: "Billing events", shape: "queue", group: "Data" }, { id: "audit", label: "Audited credits and refunds", shape: "database", group: "Data" },
      { id: "provider", label: "Payment provider", shape: "external" }, { id: "trial", label: "Trial and failed-payment grace policy", shape: "note" },
    ], edges: [
      { from: "signup", to: "settings" }, { from: "admin", to: "settings" }, { from: "settings", to: "allowed" }, { from: "allowed", to: "checkout", label: "Yes" },
      { from: "allowed", to: "plans", label: "read prices" }, { from: "checkout", to: "provider" }, { from: "checkout", to: "events", style: "dashed" },
      { from: "checkout", to: "audit" }, { from: "trial", to: "checkout" },
    ] }));
    const at = (id: string) => diagramBoxOf(billing.boxes, id);
    const middle = (id: string) => at(id).y + at(id).h / 2;
    for (const id of ["settings", "allowed", "checkout", "provider"]) expect(middle(id)).toBeCloseTo(middle("signup"), 3);
    expect(at("events").y - (at("provider").y + at("provider").h)).toBeLessThan(40);
    expect(at("audit").y - (at("events").y + at("events").h)).toBeLessThan(40);
    expect(billing.height).toBeLessThan(400);
  }, diagramFixtures);

  await assertUICase("UI-172: a sequence stands its participants in a row and runs its messages down their lifelines in order", () => {
    const view = paymentSequenceView();
    const layout = layoutSequence(view);
    const { boxes, connectors } = layout;
    const x = (id: string) => diagramCenter(diagramBoxOf(boxes, id));
    // Participants left to right in the Agent's order, their headers level and alike in height.
    expect(boxes.map(({ id }) => id)).toEqual(["shopper", "pos", "card-auth"]);
    expect(x("shopper")).toBeLessThan(x("pos"));
    expect(x("pos")).toBeLessThan(x("card-auth"));
    expect(new Set(boxes.map(({ y, h }) => `${y}:${h}`)).size).toBe(1);
    // Each participant takes the next color, as the plan's phases do, and its bars share it.
    expect(boxes.map(({ branch }) => branch)).toEqual([1, 2, 3]);
    expect(layout.bars?.slice(0, 2).map(({ branch }) => branch)).toEqual([1, 2]);
    expect(layout.lifelines?.map(({ key, x: lineX }) => [key, lineX])).toEqual(boxes.map((header) => [header.id, diagramCenter(header)]));
    // Messages run down in order, each between its two lifelines with its words on it.
    const ys = connectors.map(({ path }) => Number(/^M-?[\d.]+,(-?[\d.]+)/u.exec(path)![1]));
    expect(connectors.map(({ key }) => key)).toEqual(["0:shopper->pos", "1:pos->card-auth", "2:card-auth->pos", "3:pos->pos", "4:pos->shopper"]);
    for (let index = 1; index < ys.length; index += 1) expect(ys[index]).toBeGreaterThan(ys[index - 1]!);
    expect(ys[0]).toBeGreaterThan(boxes[0]!.y + boxes[0]!.h);
    const [taps, request, approved, receipt, handed] = connectors;
    expect(taps!.labelX).toBeCloseTo((x("shopper") + x("pos")) / 2, 3);
    expect([request!.labelX! > x("pos"), request!.labelX! < x("card-auth")]).toEqual([true, true]);
    // A reply is dashed; the approval keeps its color; a step the terminal takes itself loops out to its right.
    expect([approved!.dashed, approved!.tone, handed!.dashed, taps!.dashed]).toEqual([true, "positive", true, undefined]);
    const loopReach = Math.max(...[...receipt!.path.matchAll(/[MLQ ](-?[\d.]+),/gu)].map((match) => Number(match[1])));
    expect(loopReach).toBeGreaterThan(x("pos") + 20);
    expect(receipt!.labelX).toBeGreaterThan(loopReach);
    // Each message leaves and reaches a bar on its lifelines; the lifelines run past the last message.
    expect(layout.bars).toHaveLength(9);
    expect(Math.min(...layout.lifelines!.map(({ bottom }) => bottom))).toBeGreaterThan(ys.at(-1)!);
    expect(layout.height).toBeGreaterThan(ys.at(-1)!);
    // Words too long for the room between two lifelines move them apart.
    const wide = layoutSequence(paymentSequenceView({ edges: [{ from: "shopper", to: "pos", label: "Asks whether the loyalty card can be used here" }] }));
    expect(diagramCenter(diagramBoxOf(wide.boxes, "pos")) - diagramCenter(diagramBoxOf(wide.boxes, "shopper"))).toBeGreaterThan(x("pos") - x("shopper"));
    expect(layoutSequence(structuredClone(view))).toEqual(layout);
    expect(layoutSequence({ ...view, nodes: [], edges: [] }).boxes).toEqual([]);
  }, diagramFixtures);

  await assertUICase("UI-171/UI-172/ADR-405: Plan mode's tabs run Phases, then the optional Architecture, Flowchart and Sequence, with the phases' layouts beside Phases", () => {
    // ADR-405: the mind map has the flow's Mind map step of its own, so the row opens on Phases.
    const chosen: PlanView[] = [];
    const pressed = () => [...container.querySelectorAll("[aria-label='Plan mode'] button")].map((element) =>
      `${element.textContent}${element.getAttribute("aria-pressed") === "true" ? "*" : ""}`);
    act(() => root.render(<PlanTabs view="architecture" layout="board" plan diagrams onView={(view) => chosen.push(view)} />));
    expect(pressed()).toEqual(["Phases", "Architecture*", "Flowchart", "Sequence"]);
    const row = container.querySelector("[aria-label='Plan mode']")!;
    expect([...row.children].map((element) => element.tagName === "BUTTON" ? element.textContent : element.className)).toEqual([
      "Phases", "planning-board__divider", "Architecture", "Flowchart", "Sequence"]);
    expect(row.textContent).not.toContain("Mind map");
    // The phases' layouts show only while Phases is open, and Phases returns to the layout last used.
    expect(container.querySelector("[aria-label='Phase layout']")).toBeNull();
    act(() => diagramButton("Phases").click());
    act(() => diagramButton("Flowchart").click());
    act(() => diagramButton("Sequence").click());
    expect(chosen).toEqual(["board", "flowchart", "sequence"]);
    act(() => root.render(<PlanTabs view="list" plan diagrams onView={(view) => chosen.push(view)} />));
    expect(pressed()).toEqual(["Phases*", "Architecture", "Flowchart", "Sequence"]);
    expect([...container.querySelectorAll("[aria-label='Phase layout'] button")].map((element) =>
      [element.textContent, element.getAttribute("aria-pressed")])).toEqual([["Flow", "false"], ["List", "true"], ["Board", "false"], ["Outline", "false"]]);
    act(() => diagramButton("Outline").click());
    // Phases on show stays where it is.
    act(() => diagramButton("Phases").click());
    expect(chosen.slice(3)).toEqual(["outline", "list"]);
    // Plan mode draws its layouts and its optional diagrams; a mind map is the Mind map step's.
    expect((["flow", "outline", "architecture", "flowchart", "sequence", "mindmap"] as const).map(isPlanModeView)).toEqual([true, true, true, true, true, false]);
    // Without a plan to draw, Phases stands alone; outside Plan mode only the layouts show.
    act(() => root.render(<PlanTabs view="flow" plan={false} diagrams onView={() => {}} />));
    expect(container.querySelector("[aria-label='Phase layout']")).toBeNull();
    act(() => root.render(<PlanTabs view="list" plan diagrams={false} onView={() => {}} />));
    expect([...container.querySelectorAll("button")].map((element) => element.textContent)).toEqual(["Flow", "List", "Board", "Outline"]);
  }, diagramFixtures);

  await assertUICase("UI-172/UI-157: the Flowchart tab draws the newest flowchart, picks another and follows the Agent's newer revision", async () => {
    const signIn = signInFlowView();
    const { summary: _summary, ...withoutSummary } = signInFlowView({ name: "checkout", title: "Checkout flow" });
    const checkout: ProjectDiagramView = withoutSummary;
    const ideas = releaseIdeasView();
    const client = new FakeProjectDiagrams(new Map([[signIn.name, signIn], [checkout.name, checkout], [ideas.name, ideas]]));
    const diagrams = [diagramSummary(checkout), diagramSummary(ideas), diagramSummary(signIn)];
    const selected: string[] = [];
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams, client, onSelect: (name) => selected.push(name) })));
    await settleDiagram();
    expect(client.reads).toEqual([{ projectId: "project-1", name: "checkout" }]);
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Checkout flow");
    expect(container.querySelector(".diagram-canvas__meta")?.textContent).toContain("Diagrams/checkout");
    expect(container.querySelector(".diagram-canvas__meta")?.textContent).toContain("Revision 1");
    expect(container.querySelector(".diagram-canvas__meta")?.textContent).toContain("Agent, ");
    expect(container.querySelectorAll(".diagram-shape")).toHaveLength(6);
    expect(container.querySelector(".diagram-shape[data-shape='decision']")?.tagName).toBe("polygon");
    expect(container.querySelector(".diagram-shape[data-shape='end'][data-tone='positive']")?.tagName).toBe("rect");
    expect(container.querySelectorAll(".diagram-edge[marker-end]")).toHaveLength(6);
    expect([...container.querySelectorAll(".diagram-edge__label")].map((label) => label.textContent)).toEqual(["Yes", "No", "Try again"]);
    expect(container.querySelector(".diagram-edge[data-loop='true']")).not.toBeNull();
    // The connections, as words for screen readers.
    expect([...container.querySelectorAll("[aria-label='Connections'] li")].map((item) => item.textContent)).toContain("Password correct? to Home screen (Yes)");
    // Only flowcharts are offered on this tab.
    const picker = container.querySelector<HTMLSelectElement>("select[aria-label='Open a flowchart']")!;
    expect([...picker.options].map((option) => [option.value, option.textContent])).toEqual([["checkout", "Checkout flow"], ["sign-in", "Sign-in flow"]]);
    act(() => {
      picker.value = "sign-in";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(selected).toEqual(["sign-in"]);
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams, client, selected: "sign-in" })));
    await settleDiagram();
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow");
    // The Agent draws revision 2: the tab keeps the drawing it has until it reads the new one, then draws it in place.
    client.views.set("sign-in", signInFlowView({ revision: 2, title: "Sign-in flow, v2" }));
    let release = () => {};
    client.hold = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(client.views.get("sign-in")!), diagramSummary(checkout)],
      client, selected: "sign-in" })));
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow");
    expect(container.querySelector("[role='status']")).toBeNull();
    release();
    client.hold = undefined;
    await settleDiagram();
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow, v2");
    expect(container.querySelector(".diagram-canvas__meta")?.textContent).toContain("Revision 2");
    expect(client.reads.map(({ name }) => name)).toEqual(["checkout", "sign-in", "sign-in"]);
    // Zoom sits in the panel; Fit returns to the fitted size.
    expect(diagramButton("Fit").getAttribute("aria-pressed")).toBe("true");
    act(() => diagramButton("Zoom in").click());
    expect(container.querySelector(".planning-flow__zoom")?.textContent).toBe("110%");
    expect(diagramButton("Fit").getAttribute("aria-pressed")).toBe("false");
    act(() => diagramButton("Fit").click());
    expect(container.querySelector(".planning-flow__zoom")?.textContent).toBe("100%");
  }, diagramFixtures);

  await assertUICase("UI-172: a diagram's revision tabs open an earlier revision read-only and come back to the latest", async () => {
    // Each saved diagram revision remains available through its tab.
    const history = [7, 6, 5, 4, 3, 2, 1].map((revision) => ({ revision, title: revision === 7 ? "Sign-in flow" : `Sign-in flow, draft ${revision}`,
      savedAt: `2026-09-29T10:0${revision}:00.000Z`, savedBy: revision === 1 ? "human" as const : "agent" as const }));
    const version = (revision: number): ProjectDiagramView => {
      const entry = history.find((candidate) => candidate.revision === revision)!;
      return signInFlowView({ revision, title: entry.title, savedAt: entry.savedAt, savedBy: entry.savedBy, history });
    };
    const client = new FakeProjectDiagrams(new Map([["sign-in", version(7)], ["sign-in@3", version(3)], ["sign-in@1", version(1)]]));
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(version(7))], client })));
    await settleDiagram();
    const tabs = () => [...container.querySelectorAll<HTMLButtonElement>("[aria-label='Revisions'] button")];
    const pressed = () => tabs().map((tab) => `${tab.textContent}${tab.getAttribute("aria-pressed") === "true" ? "*" : ""}`);
    const earlierList = () => container.querySelector<HTMLSelectElement>("select[aria-label='Earlier revisions']")!;
    // The five newest as tabs, the latest first; older ones in the list after them. Each tab names what it was, who saved it and when.
    expect(pressed()).toEqual(["Latest*", "Rev 6", "Rev 5", "Rev 4", "Rev 3"]);
    expect([...earlierList().options].map((option) => option.textContent)).toEqual(["Earlier…", "Rev 2", "Rev 1"]);
    expect(tabs()[0]!.getAttribute("aria-label")).toMatch(/^Revision 7, the latest: “Sign-in flow”, saved by the Agent, /u);
    expect(tabs()[4]!.getAttribute("aria-label")).toMatch(/^Revision 3: “Sign-in flow, draft 3”, saved by the Agent, /u);
    expect(container.querySelector("button[aria-label='Remove Sign-in flow']")).not.toBeNull();

    // An earlier revision is drawn read-only and says so; removal applies to the latest, so it waits.
    await act(async () => tabs()[4]!.click());
    await settleDiagram();
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "sign-in", revision: 3 });
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow, draft 3");
    expect(container.querySelector(".diagram-canvas__meta")?.textContent).toContain("Revision 3");
    expect(container.querySelector(".diagram-canvas__earlier")?.textContent).toBe("An earlier revision");
    expect(container.querySelector(".diagram-canvas")?.getAttribute("data-earlier")).toBe("true");
    expect(pressed()).toEqual(["Latest", "Rev 6", "Rev 5", "Rev 4", "Rev 3*"]);
    expect(container.querySelector("button[aria-label^='Remove']")).toBeNull();
    // An older one, from the list.
    await act(async () => {
      earlierList().value = "1";
      earlierList().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settleDiagram();
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "sign-in", revision: 1 });
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow, draft 1");
    expect(container.querySelector(".diagram-canvas__meta")?.textContent).toContain("You, ");
    expect(earlierList().value).toBe("1");
    // Latest brings the diagram back as it is now.
    await act(async () => tabs()[0]!.click());
    await settleDiagram();
    expect(client.reads.at(-1)).toEqual({ projectId: "project-1", name: "sign-in" });
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow");
    expect(container.querySelector(".diagram-canvas__earlier")).toBeNull();
    expect(container.querySelector("button[aria-label='Remove Sign-in flow']")).not.toBeNull();

    // A diagram saved once has nothing to go back to, so it shows no tabs.
    const once = signInFlowView({ name: "once", title: "Saved once", history: [history[6]!] });
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(once)], client: new FakeProjectDiagrams(new Map([["once", once]])) })));
    await settleDiagram();
    expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Saved once");
    expect(container.querySelector("[aria-label='Revisions']")).toBeNull();
  }, diagramFixtures);

  await assertUICase("UI-172: the Architecture tab draws each component in its own outline and its group's color, names the groups and badges each by what it is", async () => {
    const platform = platformArchitectureView();
    const client = new FakeProjectDiagrams(new Map([[platform.name, platform]]));
    const onOpenCode = vi.fn(async () => {});
    await act(async () => root.render(diagramTab({ kind: "architecture", diagrams: [diagramSummary(platform)], client, onOpenCode })));
    await settleDiagram();
    expect(container.querySelector(".diagram-canvas[data-kind='architecture'] h2")?.textContent).toBe("Platform architecture");
    const legend = [...container.querySelectorAll<HTMLElement>("[aria-label='Groups'] li")];
    expect(legend.map((item) => [item.textContent, item.style.getPropertyValue("--branch")])).toEqual([
      ["Clients", "var(--o-branch-1)"], ["Edge", "var(--o-branch-2)"], ["Services", "var(--o-branch-3)"], ["Data", "var(--o-branch-4)"]]);
    // Each component is tinted in its group's color with a badge that shows what it is.
    const cards = [...container.querySelectorAll<HTMLElement>(".diagram-node[data-kind='architecture']")];
    expect(cards.map((card) => [card.dataset.shape, card.style.getPropertyValue("--branch")])).toEqual([["client", "var(--o-branch-1)"],
      ["service", "var(--o-branch-2)"], ["service", "var(--o-branch-3)"], ["queue", "var(--o-branch-4)"], ["database", "var(--o-branch-4)"], ["external", ""]]);
    expect(cards.map((card) => card.querySelectorAll(".diagram-node__badge .diagram-node__glyph").length)).toEqual([1, 1, 1, 1, 1, 1]);
    // Each draws its own outline in the same color: a client is a window with its bar and dots, a service a
    // card, a queue a pipe with its near rim, a database a cylinder with the rim of its top, and an outside
    // system a dashed card.
    const outlines = [...container.querySelectorAll<SVGElement>(".diagram-shape[data-kind='architecture']")];
    expect(outlines.map((outline) => [outline.dataset.shape, outline.tagName, outline.style.getPropertyValue("--branch")])).toEqual([
      ["client", "g", "var(--o-branch-1)"], ["service", "rect", "var(--o-branch-2)"], ["service", "rect", "var(--o-branch-3)"],
      ["queue", "g", "var(--o-branch-4)"], ["database", "g", "var(--o-branch-4)"], ["external", "rect", ""]]);
    const outline = (shape: string) => container.querySelector<SVGElement>(`.diagram-shape[data-kind='architecture'][data-shape='${shape}']`)!;
    expect([outline("client").querySelectorAll(".diagram-shape__rim").length, outline("client").querySelectorAll(".diagram-shape__dot").length]).toEqual([1, 3]);
    for (const shape of ["database", "queue"]) {
      expect(outline(shape).querySelectorAll("path")).toHaveLength(2);
      expect(outline(shape).querySelectorAll("path.diagram-shape__rim")).toHaveLength(1);
    }
    expect(container.querySelector(".diagram-edge[data-style='dashed']")).not.toBeNull();
    expect(container.querySelector(".diagram-edge[data-tone='info']")?.getAttribute("marker-end")).toMatch(/-info\)$/u);
    expect(container.querySelector(".diagram-edge__label[data-tone='info']")?.textContent).toBe("prompts");
    expect([...container.querySelectorAll("[aria-label='Connections'] li")].map((item) => item.textContent)).toContain("Core API to Event bus (publishes), without waiting");
    // A component that points at code opens it, as a flowchart's step does.
    await act(async () => diagramButton("Core API. Open service/src/transport/server.ts in Code mode").click());
    expect(onOpenCode).toHaveBeenCalledWith({ path: "service/src/transport/server.ts" });
    // A person is a figure, a check that branches the flow a diamond, and a note a folded sticky; the last two carry no badge.
    const branching = platformArchitectureView({ name: "branching", title: "Branching", nodes: [...platform.nodes,
      { id: "admin", label: "Admin", shape: "person" }, { id: "allowed", label: "Allowed?", shape: "decision" }, { id: "memo", label: "Nightly backups", shape: "note" }],
    edges: [...platform.edges, { from: "admin", to: "allowed" }, { from: "allowed", to: "core", label: "Yes" }, { from: "memo", to: "postgres" }] });
    client.views.set(branching.name, branching);
    await act(async () => root.render(diagramTab({ kind: "architecture", diagrams: [diagramSummary(branching)], client })));
    await settleDiagram();
    expect([outline("person").querySelectorAll("rect").length, outline("person").querySelectorAll("circle").length]).toEqual([1, 1]);
    expect([outline("decision").tagName, outline("note").tagName]).toEqual(["polygon", "path"]);
    const node = (id: string) => [...container.querySelectorAll<HTMLElement>(".diagram-node[data-kind='architecture']")].find((card) => card.title.startsWith(id))!;
    expect([node("Admin"), node("Allowed?"), node("Nightly backups")].map((card) => card.querySelectorAll(".diagram-node__badge").length)).toEqual([1, 0, 0]);
    await act(async () => root.render(diagramTab({ kind: "architecture", diagrams: [], client })));
    expect(container.querySelector(".project-diagrams__empty h2")?.textContent).toBe("No architecture diagrams yet");
  }, diagramFixtures);

  await assertUICase("UI-172: the Sequence tab draws its participants with their icons, their lifelines and bars, and its messages in order", async () => {
    const payment = paymentSequenceView();
    const later = paymentSequenceView({ name: "refund", title: "Card refund", savedAt: "2026-09-29T11:00:00.000Z" });
    const client = new FakeProjectDiagrams(new Map([[payment.name, payment], [later.name, later]]));
    await act(async () => root.render(diagramTab({ kind: "sequence", diagrams: [diagramSummary(later), diagramSummary(payment)], client, selected: "card-payment" })));
    await settleDiagram();
    expect(container.querySelector(".diagram-canvas[data-kind='sequence'] h2")?.textContent).toBe("Card payment");
    expect(container.querySelector<HTMLSelectElement>("select[aria-label='Open a sequence diagram']")?.value).toBe("card-payment");
    // Participants are tinted in their own colors, which their bars share, and each draws its own outline: the shopper a
    // figure, the terminal a window and the outside card service a dashed card.
    const cards = [...container.querySelectorAll<HTMLElement>(".diagram-node[data-kind='sequence']")];
    expect(cards.map((card) => card.style.getPropertyValue("--branch"))).toEqual(["var(--o-branch-1)", "var(--o-branch-2)", "var(--o-branch-3)"]);
    expect(cards.map((card) => card.querySelectorAll(".diagram-node__badge .diagram-node__glyph").length)).toEqual([1, 1, 1]);
    expect([...container.querySelectorAll<SVGElement>(".diagram-shape[data-kind='sequence']")].map((outline) => [outline.dataset.shape, outline.tagName,
      outline.style.getPropertyValue("--branch")])).toEqual([["person", "g", "var(--o-branch-1)"], ["client", "g", "var(--o-branch-2)"], ["external", "rect", "var(--o-branch-3)"]]);
    expect(container.querySelectorAll(".diagram-lifeline")).toHaveLength(3);
    expect([...container.querySelectorAll<SVGElement>(".diagram-bar")].map((bar) => bar.style.getPropertyValue("--branch")).slice(0, 2))
      .toEqual(["var(--o-branch-1)", "var(--o-branch-2)"]);
    expect(container.querySelectorAll(".diagram-bar")).toHaveLength(9);
    expect([...container.querySelectorAll("ol[aria-label='Messages'] li")].map((item) => item.textContent)).toEqual([
      "Shopper to POS terminal: Taps the card", "POS terminal to Card auth service: Authorization request", "Card auth service to POS terminal: Approved, a reply",
      "POS terminal to itself: Prints the receipt", "POS terminal to Shopper: Receipt, a reply"]);
    expect(container.querySelector(".diagram-edge__label[data-tone='positive']")?.textContent).toBe("Approved");
    expect(container.querySelectorAll(".diagram-edge[data-style='dashed']")).toHaveLength(2);
    expect(container.querySelectorAll(".diagram-edge[marker-end]")).toHaveLength(5);
    await act(async () => root.render(diagramTab({ kind: "sequence", diagrams: [], client })));
    expect(container.querySelector(".project-diagrams__empty h2")?.textContent).toBe("No sequence diagrams yet");
  }, diagramFixtures);

  await assertUICase("UI-172: an empty tab says how to ask the Agent, and a failed read offers Retry", async () => {
    const ideas = releaseIdeasView();
    const client = new FakeProjectDiagrams(new Map([[ideas.name, ideas]]));
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(ideas)], client })));
    expect(container.querySelector(".project-diagrams__empty h2")?.textContent).toBe("No flowcharts yet");
    expect(container.querySelector(".project-diagrams__empty")?.textContent).toContain("Ask the Agent in the conversation");
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector(".project-diagrams__remove")).toBeNull();
    expect(client.reads).toEqual([]);
    client.failing.add(ideas.name);
    await act(async () => root.render(diagramTab({ kind: "mindmap", diagrams: [diagramSummary(ideas)], client })));
    await settleDiagram();
    expect(container.querySelector("[role='alert']")?.textContent).toContain("Couldn’t open Release ideas.");
    client.failing.delete(ideas.name);
    await act(async () => diagramButton("Retry").click());
    await settleDiagram();
    expect(container.querySelector(".diagram-canvas[data-kind='mindmap'] h2")?.textContent).toBe("Release ideas");
    expect(container.querySelector(".diagram-node[data-depth='0']")?.textContent).toBe("Next release");
    expect(container.querySelector(".diagram-node[data-depth='1']")?.getAttribute("style")).toContain("--branch: var(--o-branch-1)");
    expect(container.querySelector(".diagram-shape")).toBeNull();
    expect([...container.querySelectorAll("[aria-label='Branches'] li")].map((item) => item.textContent)).toContain("Next release to Speed");
  }, diagramFixtures);

  await assertUICase("UI-172/UI-157: removing asks first, sends the revision shown with one idempotency key, and explains a refusal", async () => {
    const signIn = signInFlowView({ revision: 3 });
    const client = new FakeProjectDiagrams(new Map([[signIn.name, signIn]]));
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(signIn)], client })));
    await settleDiagram();
    act(() => diagramButton("Remove Sign-in flow").click());
    const dialog = () => container.querySelector("[role='alertdialog']");
    expect(dialog()?.getAttribute("aria-label")).toBe("Remove Sign-in flow");
    expect(dialog()?.textContent).toContain("Diagrams/sign-in leaves Plan mode and the Artifacts menu");
    expect(client.removals).toEqual([]);
    client.removalRefusal = "DIAGRAM_REVISION_CONFLICT";
    await act(async () => [...dialog()!.querySelectorAll("button")].find((element) => element.textContent === "Remove")!.click());
    expect(container.querySelector(".project-diagrams__notice")?.textContent).toBe("The Agent changed it since you opened it. Look at the new revision before removing it.");
    expect(dialog()).not.toBeNull();
    client.removalRefusal = undefined;
    await act(async () => [...dialog()!.querySelectorAll("button")].find((element) => element.textContent === "Remove")!.click());
    expect(dialog()).toBeNull();
    expect(client.removals.map(({ projectId, name, expectedRevision }) => [projectId, name, expectedRevision])).toEqual([["project-1", "sign-in", 3], ["project-1", "sign-in", 3]]);
    // A retry of the same confirmation reuses its identity.
    expect(client.removals[1]!.idempotencyKey).toBe(client.removals[0]!.idempotencyKey);
    act(() => diagramButton("Remove Sign-in flow").click());
    act(() => [...dialog()!.querySelectorAll("button")].find((element) => element.textContent === "Cancel")!.click());
    expect(dialog()).toBeNull();
    expect(client.removals).toHaveLength(2);
    client.removalRefusal = "DIAGRAM_NOT_FOUND";
    act(() => diagramButton("Remove Sign-in flow").click());
    await act(async () => [...dialog()!.querySelectorAll("button")].find((element) => element.textContent === "Remove")!.click());
    expect(container.querySelector(".project-diagrams__notice")?.textContent).toBe("It was already removed.");
    expect(client.removals[2]!.idempotencyKey).not.toBe(client.removals[0]!.idempotencyKey);
  }, diagramFixtures);

  await assertUICase("UI-172: a step that points at code opens it in Code mode, and says so when it cannot", async () => {
    const signIn = signInFlowView();
    const client = new FakeProjectDiagrams(new Map([[signIn.name, signIn]]));
    const onOpenCode = vi.fn(async () => {});
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(signIn)], client, onOpenCode })));
    await settleDiagram();
    const step = diagramButton("The service checks the password. Open service/src/auth/sign-in.ts, line 42 in Code mode");
    expect(step.dataset.ref).toBe("true");
    expect(step.querySelector(".diagram-node__code")).not.toBeNull();
    await act(async () => step.click());
    expect(onOpenCode).toHaveBeenCalledWith({ path: "service/src/auth/sign-in.ts", line: 42 });
    onOpenCode.mockRejectedValueOnce(new Error("PROJECT_WORKSPACE_UNAVAILABLE"));
    await act(async () => step.click());
    expect(container.querySelector(".project-diagrams__notice")?.textContent).toBe("Couldn’t open service/src/auth/sign-in.ts in Code mode.");
    // Where code cannot be opened, the step shows where it points in its tooltip instead.
    await act(async () => root.render(diagramTab({ kind: "flowchart", diagrams: [diagramSummary(signIn)], client })));
    const plain = [...container.querySelectorAll<HTMLElement>(".diagram-node")].find((node) => node.title.startsWith("The service checks the password"))!;
    expect(plain.tagName).toBe("DIV");
    expect(plain.title).toContain("service/src/auth/sign-in.ts, line 42");
  }, diagramFixtures);

  // ADR-360/UI-175: Design mode beside Plan mode's diagram tabs, the screens a phase review draws, then the real Puck canvas.
  await verifyDesignWorkspaceContract();
  await verifyReviewDesignsContract();
  await verifyDesignCanvasContract();
  await verifyWorkFlowContract();
}, 120_000);
