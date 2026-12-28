// Verifies end-to-end cockpit journeys across projects, teams, work, and recovery.
import { act } from "react";
import { checkArtifactReview } from "./artifact-review.cases.js";
import { checkVideoTimeline } from "./video-timeline.cases.js";
import { checkStudioReview } from "./studio-review.cases.js";
import { checkStudioDownload } from "./studio-download.cases.js";
import { checkAssetViewport } from "./asset-viewport.cases.js";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";
import type { PlanReviewProjection } from "../../core/plan-review.js";
import { LiveCockpitClient, type CockpitPerformanceObservation } from "../../client/live-cockpit.js";
import type { ProjectRegistryClient } from "../../client/project-registry.js";
import { ServiceRequestError } from "../../client/service-request-error.js";
import { settingsProviderAccountClient } from "../../client/provider-accounts.js";
import { providerSettingsFixture } from "./provider-settings-fixture.js";
import type {
  ApprovalEntry,
  ChatHistoryPage,
  MessageEntry,
  ProvisionalActivity,
} from "../../core/chat-activity.js";
import type { CanvasProjection } from "../../core/canvas.js";
import type { MemoryInspectorView } from "../../core/memory-inspector.js";
import type { WorkHierarchyItem } from "../../core/work-hierarchy.js";
import type { HumanProjectCommandContext, HumanFollowupTask } from "../../core/human-project-commands.js";
import type { ComposedBrief } from "@orchestra/schemas/wire";
import type { ScopeDescriptor } from "../../core/scope.js";
import type {
  ProjectRegistryProjection,
  ProjectWorkspaceTeam,
  RegisteredProject,
} from "../../core/project-registry.js";
import { LiveProjectCockpit } from "../LiveProjectCockpit.js";
import { createHumanChatDraft } from "../human-chat-draft.js";
import { ProjectCockpit, type ProjectCockpitCommands } from "../ProjectCockpit.js";
import { type ProjectCockpitProjection } from "@orchestra/schemas/wire";
import "../create-agent-runtime-connectors.js";
import {
  ProjectResumeStore,
  type ProjectResumeStorage,
} from "../project-resume-store.js";
import { APPEARANCE_STORAGE_KEY } from "../appearance.js";
import { createDefaultTeam } from "../../core/project-team.js";
import type { ProjectCreationProgress as ProjectCreationProgressValue } from "../../core/project-creation-progress.js";
import type { AgentActivityEntry, AgentActivityStatus } from "../../core/agent-activity.js";
import { chatScrollKey } from "../chat-scroll-position.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";
import { FakeProjectWorkspaceFiles, projectWorkspaceDirectoryFixture } from "../../../../testkit/ui/fake-project-workspace-files.js";
import { diagramSummary, signInFlowView } from "../../../../testkit/ui/fake-project-diagrams.js";
import { blankWorkPlan } from "../../../../testkit/ui/fake-project-plans.js";
import { projectWorkspaceBranchKey, type ProjectWorkspaceDirectory, type ProjectWorkspaceBranches, type ProjectWorkspaceSearchResponse } from "../../core/project-workspace-files.js";
import ProjectCodeBrowser from "../ProjectCodeBrowser.js";
import ProjectFolderSelector from "../ProjectFolderSelector.js";
import { reviewProjectDefinition } from "../project-creation.js";
import { readJourney } from "../project-journey.js";
import { FakeProjectGitChanges, gitChangeFixture, gitChangesSummaryFixture } from "../../../../testkit/ui/fake-project-git-changes.js";
import { GitChangesCard } from "../GitChangesCard.js";
import { CommitDiff, ProjectCommitHistory } from "../ProjectCommitHistory.js";
import { DesktopControlNotice } from "../DesktopControlNotice.js";

import { FakeProjectNavigation } from "../../../../testkit/ui/fake-project-navigation.js";
import { FakeBrowserTabs } from "../../../../testkit/ui/fake-browser-tabs.js";

const NOW = "2026-07-24T12:00:00.000Z";

let container: HTMLDivElement;

let root: Root;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  new ProjectResumeStore(window.localStorage).beginPresentation();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  document.documentElement.style.colorScheme = "";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  document.documentElement.style.colorScheme = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
};

/** Updates an input through the same DOM events as user entry. */ function setInput(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype,
    "value",
  )?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Updates a text area through the same DOM events as user entry. */ function setTextArea(input: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Finds the Resume control for the selected project. */ function currentProjectResumeButton(): HTMLButtonElement {
  const result = container.querySelector<HTMLButtonElement>('.factory-recents__card[data-current="true"] .factory-recents__resume');
  if (result === null) throw new Error("Missing current project Resume button");
  return result;
}

/** ADR-387: the text Code mode's editor shows, once its chunk has loaded; undefined while no editor is open. */
async function editorText(scope: ParentNode = container): Promise<string | undefined> {
  await act(async () => { await vi.dynamicImportSettled(); });
  return scope.querySelector(".cm-content")?.textContent ?? undefined;
}

/** Finds a rendered button by its accessible label. */ function button(name: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) =>
      candidate.textContent?.trim() === name ||
      candidate.getAttribute("aria-label") === name,
  );
  if (match === undefined) throw new Error(`button not found: ${name}`);
  return match;
}

/** ADR-409: finds one of the top bar's view pills by its name. */ function viewPill(name: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("[aria-label='Project navigation'] [role='tab']")].find(
    (candidate) => candidate.querySelector(".workspace-view-tabs__label")?.textContent === name,
  );
  if (match === undefined) throw new Error(`view pill not found: ${name}`);
  return match;
}

/** Finds the rail's one-click New project control (ADR-328). */ function newProjectButton(): HTMLButtonElement {
  const match = container.querySelector<HTMLButtonElement>('.factory-rail__project-brand [aria-label="New project"]');
  if (match === null) throw new Error("button not found: New project");
  return match;
}

/** Finds a project in the open Recents sheet; a created project shares its name with the rail's New project control. */ function recentProject(name: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>(".factory-recents__popover button")].find(
    (candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );
  if (match === undefined) throw new Error(`recent project not found: ${name}`);
  return match;
}

/** Adds an agent through the rendered team editor and waits for the roster command. */ async function addAgent(
  kind: "manager" | "consultant",
  name: string,
  _role: string,
): Promise<void> {

  act(() => button(kind === "manager" ? "Add Agent" : "Add subagent profile").click());
  const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
  const inputs = dialog.querySelectorAll<HTMLInputElement>("input");

  act(() => setInput(inputs[0]!, name));

  const save = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) =>
      candidate.textContent?.trim() ===
      (kind === "manager" ? "Assign Agent" : "Add subagent profile"),
  );
  if (save === undefined) throw new Error("agent save button not found");

  await act(async () => save.click());
}

const scope: ScopeDescriptor = {
  organization: "Acme Corp",
  environment: "Development",
  projectId: "project-1",
  projectName: "Project Alpha",
  dataClassification: "internal",
  authorizationGeneration: "auth-1",
};

const managerMessage: MessageEntry = {
  kind: "message",
  eventId: "event-manager",
  channelId: "channel-1",
  committedAt: NOW,
  reconcilesProvisionalIds: [],
  messageId: "message-manager",
  author: {
    kind: "agent",
    displayName: "Maya",
    attribution: {
      logicalRole: "Project Lead",
      attemptNumber: 1,
      executor: "Codex",
      executionLocation: "local",
    },
  },
  body: "I have split the outcome into implementation and review work.",
};

const teamConversationMessages: readonly MessageEntry[] = [
  {
    kind: "message",
    eventId: "event-delegation",
    channelId: "work-channel-1",
    committedAt: "2026-07-24T12:01:00.000Z",
    reconcilesProvisionalIds: [],
    messageId: "message-delegation",
    author: {
      kind: "agent",
      displayName: "Project Lead",
      attribution: {
        logicalAgentId: "agent:project-lead",
        logicalRole: "Project Lead",
        attemptNumber: 1,
        executor: "Codex",
        executionLocation: "local",
      },
    },
    body: "Project Lead assigned ITEM-1 to agent:developer.",
  },
  {
    kind: "message",
    eventId: "event-progress",
    channelId: "work-channel-1",
    committedAt: "2026-07-24T12:02:00.000Z",
    reconcilesProvisionalIds: [],
    messageId: "message-progress",
    author: {
      kind: "agent",
      displayName: "Developer",
      attribution: {
        logicalAgentId: "agent-eli",
        logicalRole: "Developer",
        attemptNumber: 1,
        executor: "Codex",
        executionLocation: "local",
      },
    },
    body: "Progress: the HTML implementation is ready for review.",
  },
  {
    kind: "message",
    eventId: "event-verification",
    channelId: "work-channel-1",
    committedAt: "2026-07-24T12:03:00.000Z",
    reconcilesProvisionalIds: [],
    messageId: "message-verification",
    author: {
      kind: "agent",
      displayName: "Project Lead",
      attribution: {
        logicalAgentId: "agent:project-lead",
        logicalRole: "Project Lead",
        attemptNumber: 1,
        executor: "Codex",
        executionLocation: "local",
      },
    },
    body: "Project Lead verified ITEM-1 with committed evidence.",
  },
  {
    kind: "message",
    eventId: "event-submission",
    channelId: "work-channel-1",
    committedAt: "2026-07-24T12:04:00.000Z",
    reconcilesProvisionalIds: [],
    messageId: "message-submission",
    author: {
      kind: "agent",
      displayName: "Developer",
      attribution: {
        logicalAgentId: "agent-eli",
        logicalRole: "Developer",
        attemptNumber: 1,
        executor: "Codex",
        executionLocation: "local",
      },
    },
    body: "Candidate result submitted: The HTML implementation passed its checks and is ready.",
  },
];

const approval: ApprovalEntry = {
  kind: "approval",
  eventId: "event-approval",
  channelId: "channel-1",
  committedAt: NOW,
  reconcilesProvisionalIds: [],
  approvalId: "approval-1",
  version: 4,
  status: "pending",
  riskClass: "high",
  expiresAt: "2026-07-25T12:00:00.000Z",
  requestedAction: "Publish a release",
  scopeLabel: "Acme Corp / Project Alpha",
};

const workspaceManager = {
  id: "manager-1",
  name: "Maya",
  role: "Project Manager",
  color: "#6656d9",
};

/** ADR-491: an Agent with a model; one without is asked to connect before the welcome's starters. */
const connectedWorkspaceManager = { ...workspaceManager, runtimeKind: "codex-cli" as const, configuredModel: "test-model",
  executionBackendId: "acp-runtime" };

const workspaceConsultant = {
  id: "agent-eli",
  name: "C1",
  role: "Software Engineer",
  color: "#f1b45f",
};

const provisionalActivity: ProvisionalActivity = {
  provisionalId: "provisional-1",
  scopeGeneration: 1,
  channelId: "channel-1",
  kind: "providerDelta",
  summary: "Drafting the delivery plan.",
  sequence: 1,
  status: "streaming",
};

const canvasProjection: CanvasProjection = {
  envelope: {
    schemaVersion: "canvas-envelope-v1",
    viewKind: "progress",
    tenantId: "tenant-1",
    projectId: "project-1",
    authorizedViewerClass: "project-member",
    projectionName: "ProjectCanvas",
    projectionVersion: "1",
    projectionGeneration: 7,
    snapshotGeneration: "snapshot-7",
    authorizationGeneration: "auth-1",
    asOf: NOW,
    subjectIds: ["item-1"],
    sourceCoordinates: ["work-item:item-1@3"],
    evidenceCoordinates: ["evidence:item-1@2"],
    viewModel: {
      kind: "progress",
      phaseLabel: "Phase 4",
      groups: [
        {
          groupId: "delivery",
          order: 0,
          label: "Delivery",
          facts: [
            {
              factId: "fact-1",
              order: 0,
              label: "Workspace capability reachability",
              stateLabel: "Verified",
              state: "passed",
              detail: "The packaged workspace exposes the accepted capability.",
              sourceCoordinates: ["work-item:item-1@3"],
              evidenceCoordinates: ["evidence:item-1@2"],
              actionId: "openWorkItem",
            },
          ],
        },
      ],
    },
    actions: [
      {
        actionId: "openWorkItem",
        targetId: "item-1",
        expectedVersion: 3,
        sourceCoordinate: "work-item:item-1@3",
      },
    ],
    invalidationSubjects: ["item-1"],
    presentationHints: ["accent"],
    payloadHash: `sha256:${"a".repeat(64)}`,
    auditCorrelationId: "correlation-1",
  },
};

const memoryInspectorItem = {
  recordId: "memory-1",
  version: 3,
  origin: "agentRecorded" as const,
  factKind: "memoryRecord" as const,
  title: "Project briefing preference",
  contentHash: "sha256:memory",
  content: "The user prefers a compact project briefing.",
  source: "chat:event-manager",
  derivation: ["message-manager"],
  governance: "accepted",
  epistemic: "observed",
  trust: "trusted",
  classification: "internal",
  readers: ["project-member"],
  destinations: ["provider"],
  locality: "project",
  freshAt: NOW,
  inclusionReason: "Explicit project requirement",
  availableActions: ["contradict" as const],
};

const orchestraObservedMemoryItem = {
  ...memoryInspectorItem,
  recordId: "observed:project:project-1",
  version: 4,
  origin: "orchestraObserved" as const,
  factKind: "project" as const,
  title: "Project Example",
  content: "Project: Example\nRevision: 4",
  source: "project-registry:project-1:4",
  epistemic: "verified",
  trust: "authorized_data",
  availableActions: [],
};

const deliberationMemoryItem = {
  ...memoryInspectorItem,
  recordId: "deliberation:review-1",
  version: 1,
  title: "Shared recovery review",
  content: "The timeout evidence does not cover cancellation.",
  trust: "untrusted_data",
  writtenBy: "agent-noah",
  deliberation: {
    sessionId: "design-review",
    kind: "counterclaim" as const,
    sequence: 2,
    inReplyTo: { recordId: "deliberation:review-0", version: 1 },
  },
};

const memoryInspector: MemoryInspectorView = {
  projectId: "project-1",
  turnId: "turn-1",
  hasDeliveredTurn: true,
  completenessNotice:
    "Shows what was delivered, not a complete account of what was considered.",
  observed: [orchestraObservedMemoryItem],
  current: [memoryInspectorItem],
  deliberation: [deliberationMemoryItem],
  delivered: [orchestraObservedMemoryItem, memoryInspectorItem, deliberationMemoryItem],
  knownExclusions: [
    { recordId: "memory-known-exclusion", reason: "Outside the turn purpose" },
  ],
  nonportableContext: [
    { kind: "providerSession", label: "Current provider session" },
  ],
  preview: {
    recordId: "memory-1",
    recordVersion: 3,
    verb: "contradict",
    actionHash: "memory-action-hash",
    eventPosition: "42",
    policyVersion: "memory-policy-v1",
    snapshotIds: ["snapshot-1"],
    cacheKeys: ["cache-1"],
    handoffIds: ["handoff-1"],
    nextTurnAgentIds: ["agent-manager"],
    extendsBeyondViewerAuthority: true,
  },
};

const workspacePresentation = {
  screen: "workspace" as const,
  workspaceLaunched: true,
  activeChannel: { kind: "team" as const },
  minimizedConversations: {},
};

/** Builds a work-hierarchy item for cockpit rendering. */ function hierarchyItem(
  overrides: Partial<WorkHierarchyItem> &
    Pick<WorkHierarchyItem, "id" | "key" | "level" | "title">,
): WorkHierarchyItem {
  return {
    version: 1,
    description: "Exact Project Lead-authored scope.",
    kind: overrides.level === "iteration" ? "epic" : overrides.level,
    workKind: overrides.level === "task" ? "implementation" : null,
    priority: "P1",
    state: "IN_PROGRESS",
    waitKind: "NONE",
    attention: "NORMAL",
    waitReason: null,
    reconciliationRequired: false,
    assignedTo: null,
    assignedBy: null,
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

/** Builds the cockpit projection consumed by the rendered journey. */ function projection(
  committed: ProjectCockpitProjection["committed"] = [
    managerMessage,
    approval,
  ],
  teamMessages: readonly MessageEntry[] = [],
): ProjectCockpitProjection {
  const brief: ComposedBrief = {
    projectId: "project-1", asOf: NOW, stale: false, dropped: [],
    segments: [{
      text: "Workspace implementation is active",
      claim: { id: "active", kind: "outcomeActive", value: "Workspace implementation is active", evidenceRefs: ["evidence:item-1"] },
    }],
  };
  return {
    scope,
    projects: [{ id: "project-1", name: "Project Alpha", attentionCount: 1 }],
    registryVersion: 1,
    projectRevision: 1,
    loadedProjectId: "project-1",
    channels: [
      {
        id: "channel-1",
        name: "Project room",
        kind: "projectRoom",
        unreadCount: 0,
        needsDecisionCount: 1,
      },
    ],
    selectedChannelId: "channel-1",
    selectedChannelVersion: 3,
    crossProjectAttentionCount: 1,
    committed,
    teamConversations:
      teamMessages.length === 0
        ? []
        : [
            {
              conversationId: "work-channel-1",
              workItemId: "ITEM-1",
              workItemRoute: "/project/project-1/item/ITEM-1",
              threadRoute: "/project/project-1/channel/work-channel-1",
              workItemKey: "ITEM-1",
              workItemTitle: "Build the requested outcome",
              participantIds: ["agent:project-lead", "agent-eli"],
              messages: teamMessages,
            },
          ],
    provisional: [],
    phases: [],
    now: NOW,
    brief,
    intervention: { outcome: { status: "idle" } },
    availableInterventions: [],
    dashboard: { cards: [], queue: [], totalAttentionCount: 1 },
  };
}

/** Builds a registry whose selected project has the supplied team. */ function registryWithTeam(
  team: ProjectWorkspaceTeam,
  version = 2,
): ProjectRegistryProjection {
  return {
    id: "projects:user-owner",
    tenantId: "tenant-local",
    subjectId: "user-owner",
    version,
    projects: [
      {
        id: "project-1",
        name: "Project Alpha",
        organization: "Acme Corp",
        environment: "Development",
        dataClassification: "internal",
        definitionSchemaVersion: 1,
        team,
        revision: 2,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  };
}

/** Builds the registry client used by team-edit journeys. */ function teamRegistryClient() {
  return {
    create: vi.fn(),
    importDefinition: vi.fn(),
    replaceTeam: vi.fn(

      async (_projectId: string, team: ProjectWorkspaceTeam) =>
        registryWithTeam(team),
    ),
  };
}

/** Builds the project-command client used by cockpit actions. */ function commands(
  overrides: Partial<ProjectCockpitCommands> = {},
): ProjectCockpitCommands {
  return {
    selectProject: vi.fn(),
    selectChannel: vi.fn(),
    openSection: vi.fn(),
    openRoute: vi.fn(),
    openEvidence: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(true),
    replaceWorkspaceTeam: vi.fn(async (team: ProjectWorkspaceTeam) => structuredClone(team)),
    promote: vi.fn(),
    decideApproval: vi.fn(),
    intervene: vi.fn(),
    invokeCanvasAction: vi.fn(),
    ...overrides,
  };
}

/** Renders the cockpit with deterministic clients and project state. */ function renderCockpit(
  props: Partial<React.ComponentProps<typeof ProjectCockpit>> = {},
): ProjectCockpitCommands {
  const commandSet = props.commands ?? commands();

  act(() => {
    root.render(
      <ProjectCockpit
        projection={props.projection ?? projection()}
        commands={commandSet}
        onWorkspacePresentationChange={props.onWorkspacePresentationChange}
        {...(props.codingAgentReadiness === undefined
          ? {}
          : { codingAgentReadiness: props.codingAgentReadiness })}
        {...(props.providerAccountBootstrap === undefined ? {} : { providerAccountBootstrap: props.providerAccountBootstrap })}
        {...(props.diagnostics === undefined
          ? {}
          : { diagnostics: props.diagnostics })}
        {...(props.deliveryPreview === undefined
          ? {}
          : { deliveryPreview: props.deliveryPreview })}
        {...(props.outputFiles === undefined
          ? {}
          : { outputFiles: props.outputFiles })}
        {...(props.browserTabs === undefined ? {} : { browserTabs: props.browserTabs })}
        {...(props.workspaceFiles === undefined ? {} : { workspaceFiles: props.workspaceFiles })}
        {...(props.initialWorkspacePresentation === undefined
          ? {}
          : {
              initialWorkspacePresentation:
                props.initialWorkspacePresentation,
            })}
      />,
    );
  });
  return commandSet;
}

it("UI-157/NFR-MNT-001: project-cockpit-journey scenario", async () => {
  await checkArtifactReview();
  await checkVideoTimeline();
  await checkStudioDownload();
  await checkStudioReview();
  await checkAssetViewport();
  await assertUICase("UI-120/133/157/159: Ctrl+K searches this project's history, opens messages, Tasks and files, and never sends", async () => {
    const files = new FakeProjectWorkspaceFiles(projectWorkspaceDirectoryFixture(projection().loadedProjectId));
    const observe = vi.fn<NonNullable<ProjectCockpitCommands["observeReadViews"]>>();
    const more = vi.fn(async () => true);
    const api = commands({ observeReadViews: observe, loadEarlierMessages: more });
    const closed = hierarchyItem({ id: "done", key: "TASK-42", title: "Landing page", level: "task", state: "CLOSED" });
    const view: ProjectCockpitProjection = { ...projection([managerMessage], teamConversationMessages),
      committedHistory: { hasEarlier: true, before: "older-1" },
      workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] },
      workHierarchy: { asOfPosition: "17", closedTaskCount: 1, truncated: false, items: [closed] } };
    files.searchHandler = async ({ kind, query }) => ({
      kind, query, workspaceRevision: "folder:" + "d".repeat(64), truncated: false,
      results: [{ kind: "file", name: "index.ts", relativePath: "src/index.ts" }],
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true },
    });
    await act(async () => {
      renderCockpit({ projection: view, commands: api, workspaceFiles: files, initialWorkspacePresentation: workspacePresentation });
      await vi.dynamicImportSettled();
    });
    const open = async () => {
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); await vi.dynamicImportSettled(); });
      const input = document.querySelector<HTMLInputElement>(".project-search input")!;
      expect(document.activeElement).toBe(input);
      return input;
    };
    const key = async (input: HTMLInputElement, name: string) => {
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); await vi.dynamicImportSettled(); });
    };
    expect(observe.mock.lastCall?.[1]).not.toContain("workHistory");
    let input = await open();
    expect(observe.mock.lastCall?.[1]).toContain("workHistory");
    expect(files.searchRequests).toHaveLength(0);
    await key(input, "ArrowDown");
    const list = document.querySelectorAll(".project-search [role=option]");
    expect(list[1]?.getAttribute("aria-selected")).toBe("true");
    await key(input, "ArrowUp");
    expect(list[0]?.getAttribute("aria-selected")).toBe("true");
    expect(more).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>(".project-search__history button")!.click());
    expect(more).toHaveBeenCalledWith("channel-1", "older-1");
    const messages = document.querySelectorAll<HTMLButtonElement>(".project-search__filters button")[1]!;
    act(() => messages.click());
    act(() => setInput(input, "split the outcome"));
    await key(input, "Enter");
    expect(document.querySelector(".project-search")).toBeNull();
    expect(document.activeElement?.getAttribute("data-scroll-anchor")).toBe("event-manager");
    input = await open();
    act(() => setInput(input, "ITEM-1"));
    await key(input, "Enter");
    expect(container.querySelector('[aria-label="Task thread · ITEM-1 activity"]')).not.toBeNull();
    input = await open();
    act(() => setInput(input, "task-42"));
    await key(input, "Enter");
    expect(container.querySelector('[aria-label="Task TASK-42 detail"]')).not.toBeNull();
    input = await open();
    act(() => setInput(input, "index.ts"));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 260)); });
    expect(document.querySelector(".project-search [role=option]")?.textContent).toContain("src/index.ts");
    await key(input, "Enter");
    expect(container.querySelector(".project-code-workspace")?.textContent).toContain("index.ts");
    input = await open();
    files.searchHandler = () => new Promise(() => {});
    act(() => setInput(input, "pending"));
    await vi.waitFor(() => expect(files.searchRequests.at(-1)?.query).toBe("pending"));
    const pending = files.searchRequests.at(-1)!;
    await key(input, "Escape");
    expect(pending.signal.aborted).toBe(true);
    expect(document.querySelector(".project-search")).toBeNull();
    expect(api.sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-120/159: Chat keeps submitted files when the right panel switches from Work to a file", async () => {
    const observe = vi.fn<NonNullable<ProjectCockpitCommands["observeReadViews"]>>();
    const api = commands({ observeReadViews: observe });
    const compact: ProjectCockpitProjection = { ...projection([]), loadedViews: [],
      workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] },
      workHierarchy: { asOfPosition: "17", closedTaskCount: 1, truncated: false, items: [] } };
    const receipt: MessageEntry = { ...managerMessage, taskUpdate: {
      kind: "submission", workItemId: "task:example", summary: "Video and notes delivered." } };
    const output = { workItemId: "task:example", submissionId: "submission:example", outputRevision: "f".repeat(64) };
    const read = vi.fn(async () => ({ relativePath: "notes.txt", content: "Test notes", mediaType: "text/plain",
      language: "text", byteLength: 10, truncated: false }));
    const renderView = async (view: ProjectCockpitProjection) => {
      await act(async () => { renderCockpit({ projection: view, commands: api, outputFiles: { read },
        initialWorkspacePresentation: workspacePresentation }); await vi.dynamicImportSettled(); });
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    await renderView(compact);
    expect(observe.mock.lastCall?.[1]).not.toContain("output");
    await renderView({ ...compact, committed: [receipt] });
    expect(observe.mock.lastCall?.[1]).toContain("output");
    expect(observe.mock.lastCall?.[1]).not.toContain("workHistory");
    const loaded: ProjectCockpitProjection = { ...compact, committed: [receipt], loadedViews: ["output"],
      taskOutputSummaries: [{ output, sourceMessageId: receipt.messageId, title: "Explainer", summary: "Ready",
        files: ["movie.mp4", "notes.txt"], fileCount: 2 }] };
    await renderView(loaded);
    act(() => button("Open Work").click());
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(observe.mock.lastCall?.[1]).toContain("workHistory");
    act(() => button("Open notes.txt").click());
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(observe.mock.lastCall?.[1]).toContain("output");
    expect(observe.mock.lastCall?.[1]).not.toContain("workHistory");
    expect(read).toHaveBeenCalledWith("project-1", "notes.txt", expect.any(AbortSignal), undefined, output);
    act(() => button("Hide right panel").click());
    expect(observe.mock.lastCall?.[1]).toContain("output");
    expect(container.querySelector(".delivered-files-card")?.textContent).toContain("movie.mp4");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-120/133/157: Work, Plan and agent activity request their histories when opened", async () => {
    const observe = vi.fn<NonNullable<ProjectCockpitCommands["observeReadViews"]>>();
    const api = commands({ observeReadViews: observe });
    const closed = hierarchyItem({ id: "done", key: "TASK-1", title: "Earlier work", level: "task", state: "CLOSED" });
    const compact: ProjectCockpitProjection = { ...projection([]), loadedViews: [],
      workspaceTeam: { manager: workspaceManager, consultants: [] },
      workHierarchy: { asOfPosition: "17", closedTaskCount: 1, truncated: false, items: [] },
      agentActivity: { asOfPosition: "17", rosterCount: 1, activeAgentCount: 0, agents: [{
        agent: workspaceManager, responsibility: "manager", status: "ready", activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false,
      }] } };
    const renderView = (view: ProjectCockpitProjection) => renderCockpit({ projection: view, commands: api, initialWorkspacePresentation: workspacePresentation });
    const historyRequested = () => observe.mock.lastCall?.[1].filter(view => view === "workHistory" || view === "agentHistory");
    const flush = () => act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { renderView(compact); }); await flush();
    expect(historyRequested()).toEqual([]);

    act(() => button("Open Work").click()); await flush();
    expect(historyRequested()).toEqual(["workHistory"]);
    expect(observe.mock.lastCall?.[1]).toContain("output");
    expect(container.textContent).toContain("Loading Task history");
    expect(container.textContent).not.toContain("No work has been filed");
    await act(async () => { renderView({ ...compact, loadedViews: ["workHistory"],
      workHierarchy: { ...compact.workHierarchy!, items: [closed] } }); }); await flush();
    act(() => button("Earlier work, Task TASK-1").click()); await flush();
    expect(container.querySelector('[aria-label="Task TASK-1 detail"]')).not.toBeNull();
    expect(historyRequested()).toEqual(["workHistory"]);
    act(() => button("Hide right panel").click());
    expect(historyRequested()).toEqual([]);
    act(() => viewPill("Plan").click()); await flush();
    expect(historyRequested()).toEqual(["workHistory"]);
    act(() => viewPill("Chat").click()); await flush();
    expect(historyRequested()).toEqual([]);

    act(() => button("Team setup").click()); await flush();
    expect(historyRequested()).toEqual(["agentHistory"]);
    act(() => button("Project Chat").click()); await flush();
    expect(historyRequested()).toEqual([]);
    act(() => button("Technical details").click());
    expect(historyRequested()).toEqual(["agentHistory"]);
    act(() => button("Conversation").click());
    expect(historyRequested()).toEqual([]);
    act(() => container.querySelector<HTMLButtonElement>(".factory-rail__agent-select")!.click()); await flush();
    expect(historyRequested()).toEqual(["agentHistory"]);
    expect(container.textContent).toContain("Loading activity history");
    await act(async () => { renderView({ ...compact, loadedViews: ["agentHistory"] }); }); await flush();
    expect(container.querySelector("section.agent-activity-rail")).not.toBeNull();
    expect(container.textContent).not.toContain("Loading activity history");
    expect(api.sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10REPORTLINKS-01/UI-120/173: Manager's saved-checkout report opens from Project Chat without starting work", async () => {
    const reference = "C:/Users/test/.orchestra/workspaces/autonomous/aaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb/local-01234567-89ab-4cde-8fab-0123456789ab/evidence/example-report/EXAMPLE_INDEX.md";
    const message: MessageEntry = { ...managerMessage, eventId: "evt:report-link", messageId: "message:report-link",
      body: `Review the **two saved examples** here:\n\n[Example report and index](${reference})` };
    const files = new FakeProjectWorkspaceFiles();
    const content = "# Example report and index\n\nThe **two saved examples** are available.";
    files.linkedFiles.set(`project-1\0${reference}`, { relativePath: "evidence/example-report/EXAMPLE_INDEX.md", content,
      mediaType: "text/markdown", language: "markdown", byteLength: new TextEncoder().encode(content).byteLength, truncated: false });
    const api = commands();
    await act(async () => { renderCockpit({ commands: api, workspaceFiles: files,
      projection: { ...projection([message]), workspaceTeam: { manager: workspaceManager, consultants: [] } },
      initialWorkspacePresentation: workspacePresentation }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(files.linkedFileRequests).toHaveLength(0);
    await vi.waitFor(() => {
      const link = [...container.querySelectorAll<HTMLButtonElement>(".factory-chat__timeline button.conversation-markdown__link")]
        .find(({ textContent }) => textContent === "Example report and index");
      expect(link).toBeDefined();
      expect(link?.disabled).toBe(false);
    }, { timeout: 5_000 });
    const link = [...container.querySelectorAll<HTMLButtonElement>(".factory-chat__timeline button.conversation-markdown__link")]
      .find(({ textContent }) => textContent === "Example report and index");
    expect(link).toBeDefined();
    await act(async () => { link!.click(); await vi.dynamicImportSettled(); });
    await vi.waitFor(async () => {
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(container.querySelector("aside.workspace-tabs .workspace-document")?.textContent ?? "").toContain("two saved examples");
    });
    expect(files.linkedFileRequests.map(({ projectId, reference: ref }) => [projectId, ref])).toEqual([["project-1", reference]]);
    expect(files.artifactListRequests).toHaveLength(0);
    expect(files.fileRequests).toHaveLength(0);
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.intervene).not.toHaveBeenCalled();
    await act(async () => button("Close EXAMPLE_INDEX.md").click());
    expect(container.querySelector("aside.workspace-tabs .workspace-document")).toBeNull();
    expect(document.querySelector("dialog.project-artifacts__preview")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10DESKTOPNOTICE-01/UI-157/159: names the desktop controller and its exact Task without exposing runtime identifiers", async () => {
    const agentId = `${workspaceConsultant.id}.sub-612f82d55e54`;
    const control = { desktopId: "desktop", state: "controlled" as const, observedAt: NOW, waiters: 0,
      controller: { agentId, attemptId: "attempt:desktop", taskTitle: "TASK-12345678" } };
    const task = { id: "task:desktop", key: "TASK-12345678", title: "Verify the property workspace", state: "IN_PROGRESS" as const,
      attention: "NORMAL" as const, executionAgentId: agentId, execution: "running" as const,
      control: { agentId, agentAttemptId: "attempt:desktop", version: 1 as const } };
    const team = { manager: workspaceManager, consultants: [workspaceConsultant] };
    const activity = { asOfPosition: "1", rosterCount: 2, activeAgentCount: 1,
      agents: [{ agent: workspaceConsultant, responsibility: "consultant" as const, status: "working" as const,
        activeTaskCount: 1, tasks: [task], narrative: [], narrativeTruncated: false }] };
    const stopDesktopControl = vi.fn(async () => true);
    await act(async () => {
      renderCockpit({ commands: { ...commands(), stopDesktopControl },
        projection: { ...projection([]), workspaceTeam: team, desktopControl: control, agentActivity: activity },
        initialWorkspacePresentation: workspacePresentation });
      await vi.dynamicImportSettled();
    });
    const notice = container.querySelector(".desktop-control-notice")!;
    expect(notice.textContent).toContain("C1 is using the desktop");
    expect(notice.textContent).toContain("Task: Verify the property workspace");
    expect(notice.textContent).not.toContain(agentId);
    await act(async () => { button("Stop desktop control").click(); });
    expect(stopDesktopControl).toHaveBeenCalledTimes(1);

    const renderNotice = async (lease: typeof control | undefined, onStop = stopDesktopControl) => {
      await act(async () => { root.render(<DesktopControlNotice control={lease} team={team} activity={activity} onStop={onStop} />); });
    };
    for (const controller of [
      { ...control.controller, attemptId: "attempt:old" },
      { ...control.controller, agentId: `${workspaceConsultant.id}.sub-000000000000` },
      { ...control.controller, taskTitle: "TASK-ANOTHER" },
    ]) {
      await renderNotice({ ...control, controller });
      expect(container.textContent).toContain("C1 is using the desktop");
      expect(container.textContent).not.toContain(task.title);
      expect(container.textContent).not.toContain(controller.agentId);
      expect(container.textContent).not.toContain(controller.taskTitle);
    }
    await renderNotice({ ...control, controller: { ...control.controller, agentId: "other-project.sub-000000000000", taskTitle: "Private Task" } });
    expect(container.textContent).toContain("An agent is using the desktop");
    expect(container.textContent).not.toContain("Private Task");
    expect(container.textContent).not.toContain("other-project");
    await act(async () => { root.render(<DesktopControlNotice control={{ ...control, controller: {
      agentId: workspaceManager.id, attemptId: "attempt:manager", taskTitle: "Manager" } }} team={team} activity={activity} onStop={undefined} />); });
    expect(container.textContent).toBe("Maya is using the desktop");
    expect(container.querySelector("button")).toBeNull();
    await renderNotice(undefined);
    expect(container.textContent).toBe("");
    await act(async () => { root.render(<DesktopControlNotice control={{ ...control, state: "free", controller: undefined }}
      team={team} activity={activity} onStop={stopDesktopControl} />); });
    expect(container.textContent).toBe("");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("FR-RUNTIME-003/008 UI-120 Stop and redirect retains draft and exact action through uncertain delivery", async () => {
    const sendMessage = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const api = commands({ sendMessage });
    const base = { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
      managerCommunication: { state: "responding" as const, observedAt: NOW } };
    const active: ProjectCockpitProjection = { ...base, agentActivity: { asOfPosition: "observed:1", rosterCount: 1, activeAgentCount: 1,
      agents: [{ agent: workspaceManager, responsibility: "manager", status: "responding", activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false,
        control: { agentId: workspaceManager.id, agentAttemptId: "attempt:active", version: 1 } }] } };
    await act(async () => { renderCockpit({ commands: api, projection: active, initialWorkspacePresentation: workspacePresentation }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
    expect(container.querySelector(".factory-chat__redirect")).toBeNull();
    act(() => setTextArea(input, "Keep the edits and fix the failing test."));
    await act(async () => button("Stop and redirect").click());
    const expected = ["Keep the edits and fix the failing test.", [], { agentInput: {
      mode: "redirect", agentId: workspaceManager.id, agentAttemptId: "attempt:active", expectedVersion: 1 } }];
    expect(sendMessage.mock.calls[0]).toEqual(expected);
    expect(input.value).toBe("Keep the edits and fix the failing test.");
    // Stop may settle before its HTTP response is received. Retry the original command.
    await act(async () => { renderCockpit({ commands: api, projection: { ...base, managerCommunication: { state: "ready", observedAt: NOW } } }); });
    expect([...container.querySelectorAll("button")].find((item) => item.textContent === "Stop and redirect")).toBeUndefined();
    await act(async () => button("Send").click());
    expect(sendMessage.mock.calls[1]).toEqual(expected);
    expect(input.value).toBe("");
    await act(async () => { renderCockpit({ commands: api, projection: active }); });
    act(() => setTextArea(input, "Use the current work and add a screenshot."));
    await act(async () => button("Send").click());
    expect(sendMessage.mock.calls[2]).toEqual(["Use the current work and add a screenshot.", [], { agentInput: {
      mode: "steer", agentId: workspaceManager.id, agentAttemptId: "attempt:active", expectedVersion: 1 } }]);
    // An unchanged action retains its original target when a newer attempt appears.
    sendMessage.mockResolvedValueOnce(false);
    act(() => setTextArea(input, "Retain this exact steering command."));
    await act(async () => button("Send").click());
    const originalSteer = sendMessage.mock.calls[3];
    const successor: ProjectCockpitProjection = { ...active, agentActivity: { ...active.agentActivity!,
      agents: [{ ...active.agentActivity!.agents[0]!, control: {
        agentId: workspaceManager.id, agentAttemptId: "attempt:successor", version: 1 } }] } };
    await act(async () => { renderCockpit({ commands: api, projection: successor }); });
    await act(async () => button("Send").click());
    expect(sendMessage.mock.calls[4]).toEqual(originalSteer);
    expect(input.value).toBe("");
    // Choosing an explicit redirect after uncertain steering changes the command,
    // while preserving the saved draft and targeting the currently visible attempt.
    sendMessage.mockResolvedValueOnce(false);
    act(() => setTextArea(input, "Stop this attempt and use the saved edits."));
    await act(async () => button("Send").click());
    expect(input.value).toBe("Stop this attempt and use the saved edits.");
    expect(sendMessage.mock.calls[5][2]).toEqual({ agentInput: {
      mode: "steer", agentId: workspaceManager.id, agentAttemptId: "attempt:successor", expectedVersion: 1 } });
    await act(async () => button("Stop and redirect").click());
    expect(sendMessage.mock.calls[6]).toEqual(["Stop this attempt and use the saved edits.", [], { agentInput: {
      mode: "redirect", agentId: workspaceManager.id, agentAttemptId: "attempt:successor", expectedVersion: 1 } }]);
    expect(input.value).toBe("");
    act(() => setTextArea(input, "/question"));
    expect([...container.querySelectorAll("button")].find((item) => item.textContent === "Stop and redirect")).toBeDefined();
    // A Manager profile can also own a Task's subagent. That stop control is not a conversation steering target.
    for (const [index, control] of [
      { agentId: `${workspaceManager.id}.sub-467c4ccb86bc`, agentAttemptId: "local-task-attempt", version: 1 as const, workItemId: "task:owned-work" },
      { agentId: workspaceManager.id, agentAttemptId: "direct-task-attempt", version: 1 as const, workItemId: "task:direct-work" },
      { agentAttemptId: "legacy-task-attempt", version: 1 as const, workItemId: "task:legacy-work" },
      { agentId: "another-agent", agentAttemptId: "foreign-turn", version: 1 as const },
    ].entries()) {
      const taskView: ProjectCockpitProjection = { ...active, agentActivity: { ...active.agentActivity!,
        agents: [{ ...active.agentActivity!.agents[0]!, status: "working", control }] } };
      await act(async () => { renderCockpit({ commands: api, projection: taskView }); });
      expect([...container.querySelectorAll("button")].find((item) => item.textContent === "Stop and redirect")).toBeUndefined();
      expect(input.disabled).toBe(false);
      const content = `Message the Agent while a Task is running ${index}.`;
      act(() => setTextArea(input, content));
      expect(button("Send").disabled).toBe(false);
      await act(async () => button("Send").click());
      expect(sendMessage.mock.calls.at(-1)).toEqual([content]);
      expect(input.value).toBe("");
      expect(taskView.agentActivity!.agents[0]!.control).toBe(control);
    }
    // Legacy projections without agentId still identify the Agent's conversation when no Task is bound.
    const legacy: ProjectCockpitProjection = { ...active, agentActivity: { ...active.agentActivity!,
      agents: [{ ...active.agentActivity!.agents[0]!, control: { agentAttemptId: "legacy-conversation", version: 1 } }] } };
    await act(async () => { renderCockpit({ commands: api, projection: legacy }); });
    act(() => setTextArea(input, "Steer the legacy conversation."));
    await act(async () => button("Send").click());
    expect(sendMessage.mock.calls.at(-1)).toEqual(["Steer the legacy conversation.", [], { agentInput: {
      mode: "steer", agentId: workspaceManager.id, agentAttemptId: "legacy-conversation", expectedVersion: 1 } }]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159: saved chat stays readable during recovery and failure", async () => {
    const sendMessage = vi.fn().mockResolvedValue(true);
    const api = commands({ sendMessage });
    const view = (status: "recovering" | "failed" | "ready") => ({ ...projection(),
      workspaceTeam: { manager: workspaceManager, consultants: [] },
      startupRecovery: { status, completedSteps: 2, totalSteps: 4,
        ...(status === "failed" ? { reasonCode: "PROJECT_RECOVERY_FAILED" } : {}) } });
    await act(async () => { renderCockpit({ commands: api, projection: view("recovering"), initialWorkspacePresentation: workspacePresentation }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const progress = container.querySelector<HTMLProgressElement>('[aria-label="Project recovery"]');
    expect(progress?.value).toBe(2);
    expect(progress?.max).toBe(4);
    expect(container.textContent).toContain(managerMessage.body);
    await act(async () => { renderCockpit({ commands: api, projection: view("failed") }); });
    expect(container.textContent).toContain("Project recovery needs attention");
    expect(container.textContent).toContain(managerMessage.body);
    await act(async () => { renderCockpit({ commands: api, projection: view("ready") }); });
    expect(container.querySelector('[aria-label="Project recovery"]')).toBeNull();
    expect(container.textContent).not.toContain("Project recovery needs attention");
    expect(sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("PM-134/UI-157/169 restored agent histories stay readable without redundant sidebar links", async () => {
    const sendMessage = vi.fn().mockResolvedValue(true);
    await act(async () => { renderCockpit({ commands: commands({ sendMessage }), projection: { ...projection([]),
      workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] }, managerCommunication: { state: "starting", observedAt: NOW } },
      initialWorkspacePresentation: { ...workspacePresentation, activeChannel: { kind: "pair", consultantId: workspaceConsultant.id } } }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector('[aria-label="Agent histories"]')).toBeNull();
    expect(container.querySelector('[aria-label^="View "][aria-label*=" history · "]')).toBeNull();
    expect(container.querySelector("#manager-message")).toBeNull();
    expect(container.textContent).toContain("Agent history");
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => { button("Open Project Chat").click(); await vi.dynamicImportSettled(); });
    expect(container.querySelector<HTMLTextAreaElement>("#manager-message")).not.toBeNull();
    expect(container.querySelector('[aria-label="Agent histories"]')).toBeNull();
    expect(button("Send").disabled).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10REPORTPANE-01/UI-159/173: a cited deliverable file reveals the right workspace pane", async () => {
    const id = "deliverable:task:review";
    const path = "security-performance-review.md";
    const client = new FakeProjectWorkspaceFiles(projectWorkspaceDirectoryFixture("project-1"));
    client.artifactReads = new Map([[`${id}#${path}`, {
      artifact: { id, type: "deliverable", title: "Security and performance review", version: 1,
        savedAt: NOW, savedBy: "agent", cite: `Artifacts/${id}` },
      path, content: "# Review findings\n\n**Verified report body**", mediaType: "text/markdown",
    }]]);
    const view = { ...projection([{ ...managerMessage, body: `[Read the review](Artifacts/${id}/${path})` }]),
      workspaceTeam: { manager: workspaceManager, consultants: [] } };
    await act(async () => {
      renderCockpit({ projection: view, workspaceFiles: client,
        initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true } });
      await vi.dynamicImportSettled();
    });
    const pane = () => container.querySelector('[aria-label="Contextual workspace"]');
    expect(pane()).toBeNull();
    expect(client.artifactReadRequests).toHaveLength(0);
    await act(async () => { button("Read the review").click(); await vi.dynamicImportSettled(); });
    await vi.waitFor(async () => {
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(pane()?.querySelector(".workspace-document strong")?.textContent).toBe("Verified report body");
    });
    expect(pane()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(path);
    expect(client.artifactReadRequests).toHaveLength(1);
    expect(client.artifactReadRequests[0]).toMatchObject({ projectId: "project-1", id, path });
    expect(document.querySelector("dialog.project-artifacts__preview")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("PM-134/UI-169 replies bind the exact Task, preserve uncertain retries and keep result feedback optional", async () => {
    const task: HumanFollowupTask = { workItemId: "task-reply", expectedVersion: 12, key: "TASK-12", title: "Repair the import", mode: "continue" };
    let context = { projectId: "project-1", projectRevision: 7, active: true, team: { manager: workspaceManager, consultants: [workspaceConsultant] },
      jira: { items: [] }, requirementSets: [], plans: [], followupTargetsComplete: true,
      followupTargets: [{ agentId: workspaceConsultant.id, tasks: [task], defaultTaskId: task.workItemId }] } as unknown as HumanProjectCommandContext;
    const load = vi.fn(async () => context);
    let releaseReplyContext!: (value: HumanProjectCommandContext) => void;
    load.mockImplementationOnce(() => new Promise((resolve) => { releaseReplyContext = resolve; }));

    const receipt = (workItemId: string) => ({ commandId: "human-followup:receipt", receipts: [{ clientRef: "followup", action: "consultantResponse", workItemId, status: "committed" as const }] });
    const submit = vi.fn().mockRejectedValueOnce(new Error("Connection interrupted")).mockResolvedValue(receipt(task.workItemId));
    const sendMessage = vi.fn().mockResolvedValue(true);
    const report: MessageEntry = { ...teamConversationMessages.at(-1)!, messageId: "blocked-report", eventId: "blocked-report-event",
      taskUpdate: { kind: "blocked", audience: "human", workItemId: task.workItemId, workItemTitle: task.title, summary: "The import needs your direction." } };
    const api = commands({ sendMessage, humanProjectCommands: { load, submit } });
    const view = { ...projection([], [report]), workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] },
      managerCommunication: { state: "starting" as const, observedAt: NOW } };
    await act(async () => { renderCockpit({ commands: api, projection: view, initialWorkspacePresentation: workspacePresentation }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => button("Reply").click());
    expect(container.querySelector('.human-task-reply .chat-reply-preview')?.textContent).toContain(`Replying to ${workspaceConsultant.name}`);
    expect(container.querySelector('.human-task-reply .chat-reply-preview__excerpt')?.textContent).toBe(report.taskUpdate!.summary);
    expect(container.querySelector(".human-task-reply .factory-chat__destination")?.textContent).toContain(task.title);
    expect(container.querySelector(".human-task-reply")?.textContent).toContain("Text only");
    expect(container.querySelector<HTMLInputElement>('input[type=file][aria-label="Attach files"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')?.disabled).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(container.querySelector('label[for="manager-message"]')?.textContent).toBe(`Message ${workspaceConsultant.name}`);
    let input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;

    act(() => setTextArea(input, "Fix the constraint and continue."));
    await act(async () => button("Send").click());
    expect(container.querySelector('#manager-communication-status')?.textContent)
      .toBe(`Delivering your message to ${workspaceConsultant.name}`);
    expect(submit).not.toHaveBeenCalled();
    await act(async () => releaseReplyContext(context));
    expect(container.textContent).toContain("Connection interrupted");
    expect(input.value).toBe("Fix the constraint and continue.");
    context = { ...context, followupTargets: [{ agentId: workspaceConsultant.id, tasks: [{ ...task, expectedVersion: 99 }], defaultTaskId: task.workItemId }] };
    await act(async () => button("Send").click());
    expect(load).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(submit.mock.calls[0]![4]).toBe(report.messageId);
    expect(submit.mock.calls[0]!.slice(0, 3)).toEqual(["project-1", 7, { kind: "conversation", reply: "Fix the constraint and continue.",
      consultantResponses: [{ clientRef: "followup", agentId: workspaceConsultant.id, workItemId: task.workItemId, expectedVersion: 12 }] }]);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    expect(container.textContent).not.toContain("Replying to");

    await act(async () => button("Reply").click());
    act(() => setTextArea(input, "Consult the team instead."));
    await act(async () => button(`Move draft to ${workspaceManager.name}`).click());
    expect(input.value).toBe("Consult the team instead.");
    expect(container.querySelector(".human-task-reply")).toBeNull();
    expect(container.querySelector(".factory-chat__destination")?.textContent).toContain(workspaceManager.name);
    expect(sendMessage).not.toHaveBeenCalled();

    context = { ...context, followupTargets: [{ agentId: workspaceConsultant.id, tasks: [{ ...task, mode: "reply" }], defaultTaskId: task.workItemId }] };
    const result = { ...report, messageId: "result-report", eventId: "result-report-event", taskUpdate: { ...report.taskUpdate!, kind: "submission" as const, summary: "The result is checked and submitted." } };
    await act(async () => { renderCockpit({ commands: api, projection: { ...view, teamConversations: projection([], [result]).teamConversations } }); await vi.dynamicImportSettled(); });
    await act(async () => button("Reply").click());
    input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;

    act(() => setTextArea(input, "Why this approach? Keep the explanation shorter next time."));
    await act(async () => button("Send").click());
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith("Why this approach? Keep the explanation shorter next time.", [], {
      humanCommand: { kind: "followup", agentIds: [workspaceConsultant.id], description: "Why this approach? Keep the explanation shorter next time.",
        taskReference: { workItemId: task.workItemId, expectedVersion: 12, sourceMessageId: "result-report" } } });
    expect(submit).toHaveBeenCalledTimes(2);

    expect([...container.querySelectorAll("button")].some((element) => element.textContent === "Accept")).toBe(false);

    const second = { ...task, workItemId: "task-second", key: "TASK-13", title: "Repair the export" };
    context = { ...context, followupTargets: [{ agentId: workspaceConsultant.id, tasks: [task, second] }] };

    act(() => setTextArea(input, "/followup @C1"));

    act(() => container.querySelector<HTMLButtonElement>('[role="option"]')!.click());

    act(() => setTextArea(input, input.value + "Continue the correction."));
    await act(async () => { button("Send").click(); await vi.dynamicImportSettled(); });
    expect(container.textContent).not.toContain("This command has been removed");
    expect(submit).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".human-followup-controls")).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1); // The Agent is still starting, so ordinary text waits.

    await act(async () => button("Reply").click());

    act(() => setTextArea(input, "Continue with this constraint."));
    context = { ...context, active: false };
    await act(async () => button("Send").click());
    expect(container.textContent).toContain("Resume the project before sending a follow-up");
    expect(submit).toHaveBeenCalledTimes(2);
    context = { ...context, active: true, followupTargets: [{ agentId: workspaceConsultant.id, tasks: [] }] };
    await act(async () => button("Send").click());
    expect(container.textContent).toContain("no longer available for a reply to its original owner");
    expect(submit).toHaveBeenCalledTimes(2);
    context = { ...context, followupTargets: [{ agentId: workspaceConsultant.id, tasks: [task], defaultTaskId: task.workItemId }] };
    submit.mockResolvedValueOnce({ commandId: "rejected", receipts: [{ clientRef: "followup", action: "consultantResponse", workItemId: task.workItemId, status: "rejected", reasonCode: "MANAGER_CONSULTANT_RESPONSE_VERSION_CONFLICT" }] });
    await act(async () => button("Send").click());
    expect(container.textContent).toContain("Follow-up was not applied");
    expect(input.value).toBe("Continue with this constraint.");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const image = { attachmentId: "attachment:source", versionId: "version:source", safeName: "result.png", detectedMediaType: "image/png", byteLength: 128, contentDigest: "a".repeat(64) };
    const loadAttachmentPreview = vi.fn().mockResolvedValue(undefined);
    const sent: MessageEntry = { ...managerMessage, messageId: "sent-reply", eventId: "sent-reply-event", author: { kind: "human", displayName: "You" },
      body: "Please continue from this result.", replyPreview: { messageId: result.messageId, senderName: workspaceConsultant.name,
        committedAt: result.committedAt, excerpt: result.taskUpdate.summary, attachment: image } };
    await act(async () => { renderCockpit({ projection: projection([sent]), commands: commands({ loadAttachmentPreview }) }); await vi.dynamicImportSettled(); });
    const quote = container.querySelector('.factory-message .chat-reply-preview')!;
    expect(quote.querySelector('strong')?.textContent).toBe(workspaceConsultant.name);
    expect(quote.querySelector('time')?.getAttribute('datetime')).toBe(result.committedAt);
    expect(quote.querySelector('.chat-reply-preview__excerpt')?.textContent).toBe(result.taskUpdate.summary);
    expect(quote.querySelector('[aria-label="Original attachment"]')?.textContent).toContain("result.png");
    expect(loadAttachmentPreview).toHaveBeenCalledWith(image, expect.any(AbortSignal));
    await act(async () => { renderCockpit({ projection: projection([{ ...sent, humanCommandReceipt: {
      status: "rejected", commandKind: "followup", workItemId: "task:one", reasonCode: "PERSISTENT_BACKEND_CANCELLED",
    } }]) }); await vi.dynamicImportSettled(); });
    expect(container.querySelector('.factory-message .chat-reply-preview strong')?.textContent).toBe(workspaceConsultant.name);
    expect(container.querySelector('.human-command-receipt[role="alert"] p')?.textContent)
      .toBe("The agent was stopped before a response was recorded. Your message is saved.");
    expect(container.querySelector('.human-command-receipt details')?.hasAttribute('open')).toBe(false);
    expect(container.querySelector('.human-command-receipt details code')?.textContent).toBe("PERSISTENT_BACKEND_CANCELLED");
    await act(async () => { renderCockpit({ projection: projection([{ ...sent, replyPreview: { messageId: result.messageId, unavailable: true } }]) }); await vi.dynamicImportSettled(); });
    expect(container.querySelector('.factory-message .chat-reply-preview')?.textContent).toBe("Original message is unavailable.");
    expect(container.querySelector('.factory-message .chat-reply-preview time')).toBeNull();
    expect(container.querySelector('.factory-message .chat-reply-preview [aria-label="Original attachment"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-300/UI-131/159: a Changes card shows the changes and their merge state and offers no merge", async () => {
    const change = gitChangeFixture(), git = new FakeProjectGitChanges();
    git.summaryHandler = async () => gitChangesSummaryFixture();
    const api = commands({ gitChanges: git });
    const view = { ...projection([managerMessage]), workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] }, gitChanges: [change] };
    await act(async () => { renderCockpit({ commands: api, projection: view }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const labels = () => [...container.querySelectorAll(".git-changes-card button")].map(item => item.textContent?.trim() ?? "");
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Not merged yet");
    expect(labels()).toEqual(["Show changed files", "Review changes", "Copy identifiers"]);
    expect(container.querySelector(".git-changes-card__destination")?.textContent).toContain("Submitted changes:");
    expect(git.summaryRequests).toHaveLength(0);
    for (const name of ["sendMessage", "promote", "intervene"] as const) expect(api[name]).not.toHaveBeenCalled();
    const mergedView = { ...view, gitChanges: [{ ...change, status: "integrated" as const, requestId: "request:one" }] };
    await act(async () => root.render(<ProjectCockpit projection={mergedView} commands={api} projectControlsUnavailable />));
    expect(labels()).not.toContain("Undo request");
    await act(async () => button("Show changed files").click());
    expect(git.summaryRequests).toHaveLength(1);
    expect(container.textContent).not.toContain("Changes details could not be loaded");
    expect(button("Copy identifiers").disabled).toBe(false);
    expect(git.undoRequests).toHaveLength(0);
    await act(async () => root.render(<ProjectCockpit projection={mergedView} commands={api} />));
    expect(labels()).toContain("Undo request");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, status: "integrated", integrationRef: "refs/heads/main" }} client={git} />));
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Merged into main");
    expect(container.querySelector(".git-changes-card__blocked")).toBeNull();
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, status: "blocked", mergeReasonCode: "PROJECT_GIT_MERGE_CONFLICT" }} client={git} />));
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Not merged");
    expect(container.querySelector(".git-changes-card__blocked > p")?.textContent).toBe("These changes conflict with the project branch.");
    expect(container.querySelector(".git-changes-card__blocked details code")?.textContent).toBe("PROJECT_GIT_MERGE_CONFLICT");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, status: "blocked", mergeReasonCode: "PROJECT_GIT_WORKSPACE_DIRTY" }} client={git} />));
    expect(container.querySelector(".git-changes-card__blocked > p")?.textContent).toBe("The project folder has uncommitted changes to files this merge changes, or changes staged in Git.");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, status: "blocked", blockedReason: "targetConflict" }} client={git} />));
    expect(container.querySelector(".git-changes-card__blocked > p")?.textContent).toBe("The project branch changed before these changes could be merged.");
    expect(container.querySelector(".git-changes-card__blocked details")).toBeNull();
    expect(labels().some(label => /merge/iu.test(label))).toBe(false);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10UNDO-01/ADR-343/UI-159: a merged Changes card undoes its whole request after asking and then shows Undone", async () => {
    const git = new FakeProjectGitChanges();
    const merged = { ...gitChangeFixture(), status: "integrated" as const, integrationRef: "refs/heads/main", requestId: "request:one" };
    const labels = () => [...container.querySelectorAll(".git-changes-card button")].map(item => item.textContent?.trim() ?? "");
    const press = async (label: string) => {
      const found = [...container.querySelectorAll<HTMLButtonElement>(".git-changes-card button")].find(item => item.textContent?.trim() === label);
      expect(found, label).toBeDefined();
      await act(async () => found!.click());
    };
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...gitChangeFixture(), requestId: "request:one" }} client={git} />));
    expect(labels()).not.toContain("Undo request");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, requestId: undefined }} client={git} />));
    expect(labels()).not.toContain("Undo request");
    await act(async () => root.render(<GitChangesCard projectId="one" change={merged} client={git} />));
    expect(labels()).toContain("Undo request");

    // Asking first: Cancel leaves everything as it was.
    await press("Undo request");
    expect(container.querySelector('.git-changes-card__undo[role="group"] p')?.textContent).toContain("reverses every merge of this request");
    await press("Cancel");
    expect(container.querySelector('.git-changes-card__undo[role="group"]')).toBeNull();
    expect(git.undoRequests).toHaveLength(0);

    let finish!: (value: { requestId: string; status: "undone"; commitSha: string }) => void;
    git.undoHandler = ({ requestId }) => new Promise(resolve => { finish = () => resolve({ requestId, status: "undone", commitSha: "e".repeat(40) }); });
    await press("Undo request");
    await press("Undo request");
    expect(git.undoRequests).toHaveLength(1);
    expect(git.undoRequests[0]).toMatchObject({ projectId: "one", requestId: "request:one" });
    expect(git.undoRequests[0]!.idempotencyKey).toMatch(/^request-undo:/u);
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Undoing…");
    expect(labels()).not.toContain("Undo request");
    await act(async () => finish({ requestId: "request:one", status: "undone", commitSha: "e".repeat(40) }));
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Undone");
    expect(container.querySelector('.git-changes-card__undo[role="status"]')?.textContent).toContain("eeeeeeee");
    expect(labels()).not.toContain("Undo request");

    // The recorded state shows on every card of the request after the project view refreshes.
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, candidateId: "candidate:other",
      undo: { status: "undone", recordedAt: "2026-10-03T12:00:00.000Z", commitSha: "f".repeat(40) } }} client={git} />));
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Undone");
    expect(container.querySelector('.git-changes-card__undo[role="status"] code')?.textContent).toBe("ffffffff");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, candidateId: "candidate:third",
      undo: { status: "blocked", recordedAt: "2026-10-03T12:00:00.000Z", reasonCode: "PROJECT_GIT_UNDO_CONFLICT" } }} client={git} />));
    expect(container.querySelector('.git-changes-card__undo--blocked p')?.textContent)
      .toBe("Later changes touched the same lines, so undoing would conflict. Nothing was changed. You can ask the Agent to sort it out.");
    expect(container.querySelector('.git-changes-card__undo--blocked details code')?.textContent).toBe("PROJECT_GIT_UNDO_CONFLICT");
    expect(labels()).toContain("Try undo again");

    // A refusal from the service is explained in plain words, and the human can try again later.
    git.undoHandler = async () => { throw new ServiceRequestError("REQUEST_UNDO_TASKS_ACTIVE", { headers: new Headers(), status: 409 }); };
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, requestId: "request:two" }} client={git} />));
    await press("Undo request");
    await press("Undo request");
    expect(container.querySelector('.git-changes-card__undo--blocked p')?.textContent)
      .toBe("A Task of this request is still working. Undo it once the Task has finished.");
    expect(labels()).toContain("Try undo again");
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Merged into main");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-497/UI-159: a merged card undoes its Task, or goes back to this result, after asking, and says what was reversed", async () => {
    const git = new FakeProjectGitChanges();
    const merged = { ...gitChangeFixture(), status: "integrated" as const, integrationRef: "refs/heads/main", requestId: "request:one" };
    const labels = () => [...container.querySelectorAll(".git-changes-card button")].map(item => item.textContent?.trim() ?? "");
    const press = async (label: string) => {
      const found = [...container.querySelectorAll<HTMLButtonElement>(".git-changes-card button")].find(item => item.textContent?.trim() === label);
      expect(found, label).toBeDefined();
      await act(async () => { found!.click(); await Promise.resolve(); });
    };
    await act(async () => root.render(<GitChangesCard projectId="one" change={gitChangeFixture()} client={git} />));
    expect(labels(), "nothing merged, nothing to undo").not.toContain("Undo Task");
    await act(async () => root.render(<GitChangesCard projectId="one" change={merged} client={git} />));
    expect(labels()).toContain("Undo Task");
    expect(labels(), "no later merge, nothing to go back from").not.toContain("Go back to this result");

    await press("Undo Task");
    expect(container.querySelector('.git-changes-card__undo[role="group"] p')?.textContent).toContain("reverses what this Task's merges brought");
    await press("Cancel");
    expect(git.taskUndoRequests).toHaveLength(0);
    git.taskUndoHandler = async ({ workItemId }) => ({ workItemId, status: "undone", commitSha: "d".repeat(40) });
    await press("Undo Task");
    await press("Undo Task");
    expect(git.taskUndoRequests).toEqual([{ projectId: "one", workItemId: "task:work", idempotencyKey: expect.stringMatching(/^task-undo:/u) }]);
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Undone");
    expect(container.querySelector('.git-changes-card__undo[role="status"]')?.textContent).toContain("This result was reversed in commit dddddddd");
    expect(labels()).not.toContain("Undo Task");
    expect(labels(), "a reversed result has no request undo left here").not.toContain("Undo request");

    // Going back: the card keeps this result and reverses the Task's later merges.
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, candidateId: "candidate:first", laterMerges: 2 }} client={git} />));
    expect(labels()).toContain("Go back to this result");
    git.taskUndoHandler = async ({ workItemId, keepCandidateId }) => ({ workItemId, ...(keepCandidateId === undefined ? {} : { keepCandidateId }),
      status: "undone", commitSha: "c".repeat(40) });
    await press("Go back to this result");
    expect(container.querySelector('.git-changes-card__undo[role="group"] p')?.textContent).toContain("reverses this Task's 2 later merges and keeps this one");
    await press("Go back");
    expect(git.taskUndoRequests.at(-1)).toMatchObject({ workItemId: "task:work", keepCandidateId: "candidate:first" });
    expect(container.querySelector('.git-changes-card__undo[role="status"]')?.textContent).toContain("Went back to this result in commit cccccccc");
    expect(container.querySelector(".git-changes-card__status")?.textContent, "the kept result stays merged").toBe("Merged into main");
    expect(labels()).not.toContain("Go back to this result");

    // The recorded state alone tells a reloaded card what happened, and a refusal is explained in words.
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, candidateId: "candidate:later", revertedBy: "b".repeat(40) }} client={git} />));
    expect(container.querySelector(".git-changes-card__status")?.textContent).toBe("Undone");
    expect(labels()).not.toContain("Undo Task");
    git.taskUndoHandler = async () => { throw new ServiceRequestError("TASK_UNDO_RESULT_NOT_FOUND", { headers: new Headers(), status: 409 }); };
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, candidateId: "candidate:fourth", laterMerges: 1 }} client={git} />));
    await press("Go back to this result");
    await press("Go back");
    expect(container.querySelector('.git-changes-card__undo--blocked p')?.textContent)
      .toBe("This result is no longer on the project branch, so Orchestra cannot go back to it.");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...merged, candidateId: "candidate:fifth",
      taskUndo: { status: "blocked", recordedAt: "2026-10-03T12:00:00.000Z", reasonCode: "REQUEST_UNDO_TASKS_ACTIVE" } }} client={git} />));
    expect(container.querySelector('.git-changes-card__undo--blocked p')?.textContent).toBe("This Task is still working. Undo it once it has finished.");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10CHECKS-01/ADR-344/UI-159: a Changes card shows its result's checks, says when they hold the merge and shows their output on request", async () => {
    const git = new FakeProjectGitChanges();
    const change = gitChangeFixture(), recordedAt = "2026-10-03T12:00:00.000Z";
    const labels = () => [...container.querySelectorAll(".git-changes-card button")].map(item => item.textContent?.trim() ?? "");
    const press = async (label: string) => {
      const found = [...container.querySelectorAll<HTMLButtonElement>(".git-changes-card button")].find(item => item.textContent?.trim() === label);
      expect(found, label).toBeDefined();
      await act(async () => { found!.click(); await Promise.resolve(); });
    };
    const summary = () => container.querySelector(".git-changes-card__checks > p")?.textContent;
    const rows = () => [...container.querySelectorAll(".git-changes-card__checks li")].map(item => [...item.children].map(cell => cell.textContent));
    await act(async () => root.render(<GitChangesCard projectId="one" change={change} client={git} />));
    expect(container.querySelector(".git-changes-card__checks"), "no checks, no section").toBeNull();
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, checks: { status: "running", recordedAt,
      results: [{ name: "Tests", status: "pending" }, { name: "Lint", status: "pending" }] } }} client={git} />));
    expect(summary()).toBe("Checks running…");
    expect(rows()).toEqual([["Tests", "waiting"], ["Lint", "waiting"]]);
    expect(labels(), "output is shown once the run ends").not.toContain("Show check output");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, checks: { status: "waiting", recordedAt,
      results: [{ name: "Tests", status: "pending" }] } }} client={git} />));
    expect(summary()).toBe("Checks will run again when this result settles.");

    const failed = { status: "failed" as const, recordedAt, results: [{ name: "Tests", status: "failed" as const, exitCode: 1 },
      { name: "Lint", status: "skipped" as const }] };
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, checks: failed }} client={git} />));
    expect(summary(), "a failure that does not hold the merge only reports").toBe("1 of 2 checks failed.");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, checks: { ...failed, held: true } }} client={git} />));
    expect(summary()).toBe("1 of 2 checks failed. These changes are held and have not merged.");
    expect(rows()).toEqual([["Tests", "failed (exit code 1)"], ["Lint", "skipped"]]);
    expect(container.querySelector(".git-changes-card__checks")?.getAttribute("data-status")).toBe("failed");

    // The output loads on request, for this result only; the failed check opens, the skipped one says why it did not run.
    git.checksHandler = async () => { throw new ServiceRequestError("PROJECT_GIT_REVIEW_UNAVAILABLE", { headers: new Headers(), status: 503 }); };
    await press("Show check output");
    expect(container.querySelector('.git-changes-card__checks [role="alert"]')?.textContent).toBe("The check output could not be loaded.");
    git.checksHandler = async ({ candidateId }) => ({ candidateId, status: "failed", startedAt: recordedAt, completedAt: recordedAt, checks: [
      { name: "Tests", command: "npm test", status: "failed", exitCode: 1, durationMs: 2_400, output: "expected 2, got 3\n", outputTruncated: true },
      { name: "Lint", status: "skipped" }] });
    await press("Retry check output");
    expect(git.checksRequests.map(({ projectId, candidateId }) => ({ projectId, candidateId })))
      .toEqual([{ projectId: "one", candidateId: change.candidateId }, { projectId: "one", candidateId: change.candidateId }]);
    const details = [...container.querySelectorAll<HTMLDetailsElement>(".git-changes-card__check-output details")];
    expect(details.map(item => item.open)).toEqual([true, false]);
    expect(details[0]!.querySelector("summary")?.textContent).toBe("Tests: failed (exit code 1) · 2 s");
    expect(details[0]!.querySelector(".git-changes-card__check-command")?.textContent).toBe("npm test");
    expect(details[0]!.querySelector("pre")?.textContent, "earlier output was left out").toBe("…\nexpected 2, got 3\n");
    expect(details[1]!.textContent).toContain("Not run, because an earlier check did not pass.");
    expect(labels()).not.toContain("Show check output");
    expect(container.querySelector('.git-changes-card__checks [role="alert"]')).toBeNull();

    // A newer run on the card drops the earlier output; a check that could not run says why.
    git.checksHandler = async ({ candidateId }) => ({ candidateId, status: "failed", checks: [
      { name: "Tests", command: "npm test", status: "error", reasonCode: "PROJECT_CHECKS_COMMAND_UNAVAILABLE" }] });
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, checks: { status: "failed", recordedAt: "2026-10-03T12:05:00.000Z",
      results: [{ name: "Tests", status: "error" }] } }} client={git} />));
    expect(container.querySelector(".git-changes-card__check-output")).toBeNull();
    expect(rows()).toEqual([["Tests", "could not run"]]);
    await press("Show check output");
    expect(container.querySelector(".git-changes-card__check-output details p")?.textContent)
      .toBe("The command could not start. PROJECT_CHECKS_COMMAND_UNAVAILABLE");

    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, status: "integrated", integrationRef: "refs/heads/main",
      checks: { status: "passed", recordedAt, results: [{ name: "Tests", status: "passed", exitCode: 0 }, { name: "Lint", status: "passed", exitCode: 0 }] } }} client={git} />));
    expect(summary()).toBe("All 2 checks passed.");
    expect(container.querySelector(".git-changes-card__checks")?.getAttribute("data-status")).toBe("passed");
    await act(async () => root.render(<GitChangesCard projectId="one" change={{ ...change, checks: { status: "passed", recordedAt,
      results: [{ name: "Tests", status: "passed", exitCode: 0 }] } }} />));
    expect(summary()).toBe("Check passed.");
    expect(labels(), "without a client there is no output to load").not.toContain("Show check output");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-121/131/159/160: exact-message Changes cards review immutable file/full diffs without losing draft or dispatching work", async () => {
    const change = gitChangeFixture(), git = new FakeProjectGitChanges(), api = commands({ gitChanges: git });
    const summary = gitChangesSummaryFixture();
    git.summaryHandler = async () => summary;
    git.diffHandler = async ({ candidateId, path }) => ({ candidateId, baseCommit: change.baseCommit, commitSha: change.commitSha,
      ...(path === undefined ? {} : { path }), patch: "diff --git a/src/app.ts b/src/app.ts\n-old\n+<script>new</script>\n" });
    const view = { ...projection([managerMessage, { ...managerMessage, eventId: "later", messageId: "message-later", body: "All done and merged +999 -999" }]),
      workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] }, gitChanges: [change],
      workHierarchy: { asOfPosition: "1", closedTaskCount: 1, truncated: false, items: [] },
      teamConversations: [{ ...projection([], [managerMessage]).teamConversations![0]!, messages: [], workItemId: change.workItemId,
        workItemKey: "TASK-12345678", workItemTitle: "Clean up the property workspace" }] };
    await act(async () => { renderCockpit({ commands: api, projection: view, initialWorkspacePresentation: workspacePresentation }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const card = container.querySelector<HTMLElement>(".git-changes-card")!;
    expect(card).not.toBeNull(); expect(container.querySelectorAll(".git-changes-card")).toHaveLength(1);
    expect(card.querySelector(".git-changes-card__attribution")?.textContent).toContain("TASK-12345678 · Clean up the property workspace");
    expect(git.summaryRequests).toHaveLength(0);
    await act(async () => button("Show changed files").click());
    expect(card.closest("li")?.previousElementSibling?.textContent).toContain(managerMessage.body);
    expect(card.textContent).toContain("Not merged yet");
    expect(card.textContent).toContain("4 files changed"); expect(card.textContent).toContain("+8"); expect(card.textContent).toContain("−3");
    expect(card.textContent).not.toContain("999");
    expect(card.textContent).toContain("1 binary file"); expect(card.textContent).toContain("orchestra/cleanup");
    expect(git.summaryRequests).toHaveLength(1); expect(git.summaryRequests[0]).toMatchObject({ projectId: "project-1", candidateId: change.candidateId });
    expect(card.querySelectorAll("ul li")).toHaveLength(3);

    act(() => button("Show more files").click()); expect(card.querySelectorAll("ul li")).toHaveLength(4);
    const collapse = card.querySelector<HTMLButtonElement>('[aria-expanded]')!;

    act(() => collapse.click()); expect(collapse.getAttribute("aria-expanded")).toBe("false");

    act(() => collapse.click());
    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;

    act(() => setTextArea(composer, "Keep this unsent question"));
    const transcript = container.querySelector<HTMLElement>(".factory-chat__timeline")!; transcript.scrollTop = 83;
    await act(async () => { button("Review src/app.ts").click(); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector(".git-diff-view"), container.textContent ?? "").not.toBeNull();
    expect(container.querySelector(".git-diff-view__patch code")?.textContent).toContain("+<script>new</script>");
    expect(container.querySelector(".git-diff-view script")).toBeNull();
    expect(git.diffRequests.at(-1)).toMatchObject({ projectId: "project-1", candidateId: change.candidateId, path: "src/app.ts" });
    await act(async () => { button("Review changes").click(); await vi.dynamicImportSettled(); });
    expect(git.diffRequests.at(-1)?.path).toBeUndefined();
    expect(container.querySelectorAll('.workspace-tabs [role="tab"]')).toHaveLength(2);
    expect(container.querySelector("textarea")).toBe(composer); expect(composer.value).toBe("Keep this unsent question");
    expect(transcript.scrollTop).toBe(83);
    const clipboard = vi.fn().mockResolvedValue(undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
    try {
      await act(async () => button("Copy identifiers").click());
      expect(clipboard).toHaveBeenCalledWith(expect.stringContaining(change.commitSha));
      expect(clipboard.mock.calls[0]?.[0]).toContain(change.baseCommit); expect(clipboard.mock.calls[0]?.[0]).toContain(change.branch);
      expect(card.textContent).toContain("Copied");
    } finally { if (descriptor === undefined) Reflect.deleteProperty(navigator, "clipboard"); else Object.defineProperty(navigator, "clipboard", descriptor); }
    await act(async () => { renderCockpit({ commands: api, projection: { ...view, gitChanges: [{ ...change, status: "integrated" }] } }); });
    expect(card.textContent).toContain("Merged into project"); expect(git.summaryRequests).toHaveLength(1);
    expect(card.textContent, "no request, no request undo").not.toContain("Undo request");
    expect(card.textContent, "ADR-497: a merged result can still undo its own Task").toContain("Undo Task");
    for (const key of ["sendMessage", "intervene", "promote", "decideApproval"] as const) expect(api[key]).not.toHaveBeenCalled();
    await act(async () => { renderCockpit({ commands: api, projection: { ...view, gitChanges: [{ ...change, sourceMessageId: "unknown" }] } }); });
    expect(container.querySelector(".git-changes-card")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-296/UI-131/159: a subagent result hidden by the outcome conversation keeps its Changes card there", async () => {
    const git = new FakeProjectGitChanges();
    git.summaryHandler = async () => gitChangesSummaryFixture();
    const result: MessageEntry = {
      ...managerMessage,
      eventId: "event-subagent-result",
      messageId: "message-subagent-result",
      author: { kind: "agent", displayName: "C1 · sub-1a2b", attribution: { logicalAgentId: "agent-eli.sub-1a2b3c4d5e6f",
        logicalRole: "Software Engineer", attemptNumber: 1, executor: "Codex", executionLocation: "local" } },
      body: "Candidate result submitted: @agent Kept older messages in the history view.",
      taskUpdate: { kind: "submission", workItemId: "task:work", workItemTitle: "Fix the history view",
        repositoryDelivery: "committed", summary: "Kept older messages in the history view." },
    };
    const outcome: MessageEntry = { ...managerMessage, eventId: "event-agent-outcome", messageId: "message-agent-outcome",
      committedAt: "2026-07-24T12:05:00.000Z", body: "The history view now keeps older messages." };
    const view = { ...projection([result, outcome]), workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] },
      gitChanges: [{ ...gitChangeFixture(), sourceMessageId: result.messageId }] };
    await act(async () => { renderCockpit({ commands: commands({ gitChanges: git }), projection: view }); await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const timeline = () => container.querySelector<HTMLElement>(".factory-chat__timeline")!;
    expect(timeline().querySelectorAll(".git-changes-card")).toHaveLength(1);
    const attribution = timeline().querySelector(".git-changes-card__attribution")?.textContent;
    expect(attribution).toContain("C1 · sub-1a2b");
    expect(attribution).toContain("Fix the history view");
    expect(timeline().textContent).not.toContain("Kept older messages in the history view.");
    expect(timeline().querySelector(`[data-scroll-anchor="${result.eventId}"]`)).toBeNull();
    const reply = timeline().querySelector<HTMLElement>(`[data-scroll-anchor="${outcome.eventId}"]`)!;
    expect(reply.textContent).toContain("The history view now keeps older messages.");
    expect(reply.classList.contains("factory-chat__timeline-item--continuation")).toBe(false);
    expect(reply.previousElementSibling?.querySelector(".git-changes-card")).not.toBeNull();

    act(() => button("Technical details").click());
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(timeline().textContent).toContain("Kept older messages in the history view.");
    expect(timeline().querySelectorAll(".git-changes-card")).toHaveLength(1);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-131/159: unavailable or stale candidate counts are never fabricated and blocked status is service-owned", async () => {
    const change = { ...gitChangeFixture(), status: "blocked" as const, blockedReason: "targetConflict" as const };
    const git = new FakeProjectGitChanges(); let resolveOld!: (value: ReturnType<typeof gitChangesSummaryFixture>) => void;
    git.summaryHandler = () => new Promise((resolve) => { resolveOld = resolve; });
    await act(async () => root.render(<GitChangesCard projectId="first" change={change} client={git} />));
    expect(git.summaryRequests).toHaveLength(0);
    await act(async () => button("Show changed files").click());
    expect(container.textContent).toContain("Not merged"); expect(container.textContent).toContain("The project branch changed before these changes could be merged.");
    expect(container.textContent).not.toContain("+0");
    git.summaryHandler = async () => { throw new Error("private raw detail"); };
    await act(async () => root.render(<GitChangesCard projectId="second" change={change} client={git} />));
    expect(git.summaryRequests[0]?.signal.aborted).toBe(true);
    expect(git.summaryRequests).toHaveLength(1);
    await act(async () => button("Show changed files").click());
    await act(async () => resolveOld(gitChangesSummaryFixture()));
    expect(container.textContent).not.toContain("4 files changed");
    expect(container.textContent).not.toContain("private raw detail");
    git.summaryHandler = async () => ({ ...gitChangesSummaryFixture(), commitSha: "c".repeat(40) });
    await act(async () => button("Retry changes").click());
    expect(container.textContent).not.toContain("4 files changed");
    git.summaryHandler = async () => gitChangesSummaryFixture();
    await act(async () => button("Retry changes").click());
    expect(container.textContent).toContain("4 files changed");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159/160: Code history pages repository commits, scopes files and opens exact inert diffs", async () => {
    const change = gitChangeFixture(), git = new FakeProjectGitChanges();
    const entries = Array.from({ length: 50 }, (_, index) => ({ commitSha: index.toString(16).padStart(40, "0"), parentCommit: change.baseCommit,
      subject: `Commit ${index}`, author: "Author", committedAt: NOW }));
    git.historyHandler = async ({ path, revision, offset = 0 }) => ({ revision: revision ?? change.commitSha,
      ...(path === undefined ? {} : { path }), offset,
      entries: offset === 0 ? entries : [{ ...entries[0]!, commitSha: change.commitSha, subject: "Older commit" }], ...(offset === 0 ? { nextOffset: 50 } : {}) });
    git.historyDiffHandler = async ({ revision, commitSha, path }) => ({ revision, parentCommit: change.baseCommit, commitSha,
      ...(path === undefined ? {} : { path }),
      patch: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n" });
    const openFile = vi.fn();
    await act(async () => root.render(<ProjectCommitHistory projectId="project-1" client={git} selectedPath="src/app.ts" onOpenFile={openFile} />));
    await vi.waitFor(async () => {
      await act(async () => Promise.resolve());
      expect(container.textContent).toContain("File commits");
      expect(container.textContent).toContain("Commit 49");
    });
    expect(container.textContent).not.toContain("docs/new.md");
    expect(git.historyRequests.at(-1)).toMatchObject({ projectId: "project-1", path: "src/app.ts", offset: 0 });
    await act(async () => button("Load older commits").click());
    expect(git.historyRequests.at(-1)).toMatchObject({ projectId: "project-1", revision: change.commitSha, path: "src/app.ts", offset: 50 });
    expect(container.textContent).toContain("Older commit");
    await act(async () => container.querySelector<HTMLButtonElement>(`.project-commit-history button[title="Open src/app.ts at ${change.commitSha}"]`)!.click());
    expect(openFile).toHaveBeenCalledWith("src/app.ts", change.commitSha);
    expect(git.historyDiffRequests).toHaveLength(0);
    let selectedDiff!: { readonly revision: string; readonly entry: import("../../core/project-git-changes.js").GitCommitHistoryEntry; readonly path?: string };
    await act(async () => root.render(<ProjectCommitHistory projectId="project-1" client={git} selectedPath="src/app.ts"
      onSelectDiff={selection => { selectedDiff = selection; }} />));
    await act(async () => container.querySelector<HTMLButtonElement>(`.project-commit-history button[title="Show diff for ${change.commitSha}"]`)!.click());
    expect(selectedDiff).toMatchObject({ revision: change.commitSha, entry: { commitSha: change.commitSha }, path: "src/app.ts" });
    expect(container.querySelector(".project-commit-history .git-diff-view")).toBeNull();
    await act(async () => root.render(<CommitDiff projectId="project-1" client={git} {...selectedDiff} />));
    await vi.waitFor(async () => {
      await act(async () => Promise.resolve());
      expect(container.querySelector(".git-diff-view__editor")?.textContent).toContain("new");
    });
    const fileDiff = container.querySelector<HTMLElement>(".git-diff-view")!;
    const fileLegend = fileDiff.querySelector<HTMLElement>(".git-diff-view__legend")!;
    expect(fileDiff.getAttribute("aria-label")).toBe("Diff for src/app.ts");
    expect(fileDiff.querySelector(".git-diff-view__header")).toBeNull();
    expect(fileDiff.textContent).not.toContain(change.commitSha.slice(0, 8));
    expect(fileLegend.textContent).toContain("+ Added"); expect(fileLegend.textContent).toContain("− Removed");
    expect(fileLegend.textContent).toContain("src/app.ts"); expect(fileLegend.textContent).toContain("Untrusted repository content");
    expect(fileLegend.querySelector("button")?.textContent).toBe("Raw patch");
    expect(fileDiff.querySelector('[role="region"][aria-label="Read-only editor diff"]')).not.toBeNull();
    expect(git.historyDiffRequests.at(-1)).toMatchObject({ projectId: "project-1", commitSha: change.commitSha, revision: change.commitSha, path: "src/app.ts" });
    // ADR-336: files the service left out of a commit diff are counted above it.
    const shownDiff = git.historyDiffHandler;
    git.historyDiffHandler = async ({ revision, commitSha }) => ({ revision, parentCommit: change.baseCommit, commitSha, omittedFiles: 2, patch: "" });
    await act(async () => root.render(<CommitDiff projectId="project-1" client={git} revision={selectedDiff.revision} entry={{ ...selectedDiff.entry }} />));
    await vi.waitFor(async () => {
      await act(async () => Promise.resolve());
      expect(container.querySelector(".git-diff-view__note")?.textContent).toBe("2 files are left out: private, or the changes look like they contain a credential.");
    });
    expect(container.textContent).not.toContain("No textual changes");
    git.historyDiffHandler = shownDiff;
    let resolveOld!: (value: import("../../core/project-git-changes.js").GitCommitHistory) => void;
    git.historyHandler = async () => new Promise(resolve => { resolveOld = resolve; });
    await act(async () => root.render(<ProjectCommitHistory projectId="project-old" client={git} />));
    expect(container.textContent).not.toContain("Older commit");
    git.historyHandler = async () => ({ revision: "c".repeat(40), offset: 0, entries: [] });
    await act(async () => root.render(<ProjectCommitHistory projectId="project-new" client={git} />));
    await act(async () => resolveOld({ revision: change.commitSha, offset: 0, entries }));
    expect(container.textContent).toContain("Project commits");
    expect(container.textContent).not.toContain("Commit 49");
    expect(container.textContent).toContain("No commits are available");
    git.historyHandler = async ({ revision, offset = 0 }) => ({ revision: revision ?? change.commitSha, offset, entries: [entries[0]!] });
    const api = { ...commands(), gitChanges: git };
    renderCockpit({ commands: api, projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } } });
    await act(async () => { button("Code").click(); await vi.dynamicImportSettled(); });
    expect(container.querySelector('[aria-label="Project commits"]')).toBeNull();
    await act(async () => button("Show right panel").click());
    expect(container.querySelector('[aria-label="Project commits"]')).not.toBeNull();
    await vi.waitFor(async () => { await act(async () => Promise.resolve());
      expect(container.querySelector(".project-commit-history__list button")).not.toBeNull(); });
    await act(async () => container.querySelector<HTMLButtonElement>(".project-commit-history__list button")!.click());
    await vi.waitFor(async () => { await act(async () => Promise.resolve());
      expect(container.querySelector('.project-code-workspace .workspace-tabs__body .git-diff-view__editor')?.textContent).toContain("new"); });
    expect(container.querySelector(".project-commit-history .git-diff-view")).toBeNull();
    const commitDiff = container.querySelector<HTMLElement>('.project-code-workspace .workspace-tabs__body .git-diff-view')!;
    const commitLegend = commitDiff.querySelector<HTMLElement>(".git-diff-view__legend")!;
    expect(container.querySelector('.project-code-workspace [role="tab"][aria-selected="true"]')?.textContent)
      .toContain(`Changes ${entries[0]!.commitSha.slice(0, 8)}`);
    expect(container.querySelector(".project-code-workspace__mode")?.textContent).toContain("Read-only");
    expect(commitDiff.getAttribute("aria-label")).toBe("Commit diff");
    expect(commitDiff.querySelector(".git-diff-view__header")).toBeNull();
    expect(commitLegend.textContent).toContain("+ Added"); expect(commitLegend.textContent).toContain("− Removed");
    expect(commitLegend.textContent).toContain("Untrusted repository content");
    expect(commitLegend.querySelector("button")?.textContent).toBe("Raw patch");
    expect(commitDiff.querySelector('[role="region"][aria-label="Read-only editor diff"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('.project-code-workspace [role="tab"]')!.click());
    expect(container.querySelector('.project-code-workspace .workspace-tabs__body .git-diff-view')).toBeNull();
    expect(container.querySelector('button[aria-label="Open Work"]')?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => button("Hide right panel").click());
    expect(container.querySelector('[aria-label="Project commits"]')).toBeNull();
    expect(api.sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-167/168: Team Rooms use the same identities as Live agents without adding other team members", async () => {
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 200 } as DOMRect);
    const api = commands();
    const manager = { ...workspaceManager, characterId: "mischief-manager" };
    const consultant = { ...workspaceConsultant, characterId: "noodle-ninja" };
    try {
      renderCockpit({ commands: api, initialWorkspacePresentation: workspacePresentation,
        projection: { ...projection(), workspaceTeam: { manager, consultants: [consultant] }, chatrooms: [{
          roomId: "design", topic: "Storage design", historyNotice: "All room rounds shown.", followUpCommand: "Continue team room design: ",
          rounds: [{ sessionId: "design-1", round: 1, topic: "Storage design", deadline: NOW,
            statusLabel: "Discussion in progress", transcriptNotice: "Public discussion", contributions: [],
            participants: [{ agentId: consultant.id, label: consultant.name, opening: false, peerReply: false, completionEligible: false }] }],
        }] } });
      await act(async () => { await vi.dynamicImportSettled(); });
      for (const selector of [".factory-rail__channels"]) {
        const face = container.querySelector(`${selector} [data-participant-id="${consultant.id}"] [data-character="noodle-ninja"]`);
        expect(face, selector).not.toBeNull();
        expect(container.querySelector(`${selector} [data-participant-id="${manager.id}"]`)).toBeNull();
      }
      expect(container.querySelector(".chatroom-cards")).toBeNull();
      expect(container.querySelector(".chatroom-status")).not.toBeNull();
      expect(container.querySelector(".factory-chat__timeline .chatroom-status")).toBeNull();
      const roomFace = container.querySelector<HTMLElement>(".factory-rail__channels [data-participant-id]")!;
      await act(async () => { roomFace.click(); await vi.dynamicImportSettled(); });
      expect(container.querySelector('[aria-label="Collaboration room"]')).not.toBeNull();
      for (const key of ["sendMessage", "selectProject", "selectChannel", "intervene", "promote"] as const) expect(api[key]).not.toHaveBeenCalled();
    } finally { measure.mockRestore(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159/161/169: workspace toolbar preserves drafts, canonical tabs and project isolation without dispatch", async () => {
    const loadControls = vi.fn(async (): Promise<HumanProjectCommandContext> => { throw new Error("Retired controls must not load"); });
    const submitDecision = vi.fn(async () => { throw new Error("Retired controls must not submit"); });
    const browser = new FakeBrowserTabs(), api = commands({ humanProjectCommands: { load: loadControls, submit: submitDecision } });
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 400, height: 300 } as DOMRect);
    vi.stubGlobal("ResizeObserver", class { /** Registers the element observed by this browser API fixture. */ observe() {} /** Releases the fixture observer and its retained targets. */ disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const projectView = { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] } };

    const flush = async () => act(async () => { await vi.dynamicImportSettled(); });

    const plus = () => container.querySelector<HTMLButtonElement>('.workspace-toolbar [aria-label="New browser tab"]')!;

    const address = () => container.querySelector<HTMLInputElement>('.workspace-browser-start:not([hidden]) input')!;

    const submit = async (value: string) => {

      act(() => setInput(address(), value));
      await act(async () => address().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await flush();
    };
    try {
      renderCockpit({ commands: api, browserTabs: browser, projection: projectView, initialWorkspacePresentation: workspacePresentation });
      await flush();
      expect(container.querySelector('[aria-label="Open project controls"]')).toBeNull();

      act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("textarea")!, "Keep this unfinished question"));
      expect(container.querySelector('[aria-label="Contextual workspace"]')).toBeNull();
      await act(async () => button("Code").click()); await flush();
      expect(container.querySelector("textarea")?.closest("[hidden]")).not.toBeNull();
      await act(async () => plus().click()); await flush();
      expect(document.activeElement).toBe(address());
      expect(container.querySelector('[aria-label="Resize Project Chat and project panel"]')).not.toBeNull();
      expect(container.querySelector("textarea")?.closest("[hidden]")).toBeNull();
      expect(browser.openRequests).toHaveLength(0);
      expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Keep this unfinished question");
      const blankTabMenu = container.querySelector<HTMLDetailsElement>(".factory-chat__view-menu")!;
      await act(async () => {
        blankTabMenu.open = true;
        blankTabMenu.dispatchEvent(new Event("toggle"));
      }); await flush();
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        blankTabMenu.dispatchEvent(new Event("toggle"));
      }); await flush();
      expect(document.activeElement).toBe(blankTabMenu.querySelector("summary"));
      const selectedTab = container.querySelector('.workspace-tabs [role="tab"][aria-selected="true"]')?.id;
      await act(async () => button("Hide right panel").click()); await flush();
      expect(container.querySelector('[aria-label="Contextual workspace"]')).toBeNull();
      expect(button("Show right panel").getAttribute("aria-expanded")).toBe("false");
      await act(async () => button("Show right panel").click()); await flush();
      expect(container.querySelector('.workspace-tabs [role="tab"][aria-selected="true"]')?.id).toBe(selectedTab);
      expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Keep this unfinished question");
      await act(async () => button("Open Work").click()); await flush();
      expect(button("Open Work").getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector('button[aria-label="Open Memory"]')).toBeNull();
      await act(async () => button("View").click());
      await act(async () => button("Memory").click()); await flush();
      expect(container.querySelector('.workspace-tabs [role="tab"][aria-selected="true"]')?.textContent).toContain("Memory");
      expect(button("Open Work").getAttribute("aria-pressed")).toBe("false");
      expect(container.querySelector('[aria-label="Human project controls"]')).toBeNull();
      expect(loadControls).not.toHaveBeenCalled();
      expect(submitDecision).not.toHaveBeenCalled();
      // Close detail tabs before continuing the existing canonical-browser assertions.
      await act(async () => button("Close Memory").click()); await flush();
      await act(async () => button("Close Work").click()); await flush();
      await act(async () => plus().click()); await flush();
      expect(container.querySelectorAll('.workspace-tabs [role="tab"]')).toHaveLength(2);
      await submit("example.com/guide");
      expect(browser.openRequests).toHaveLength(1);
      expect(browser.openRequests[0]!.url).toBe("https://example.com/guide");
      expect(browser.openRequests[0]!.tabId).toContain("project-1");
      const nativeHost = container.querySelector(".workspace-browser__host");
      expect(nativeHost).not.toBeNull();
      const viewMenu = container.querySelector<HTMLDetailsElement>(".factory-chat__view-menu")!;
      await act(async () => {
        viewMenu.open = true;
        viewMenu.dispatchEvent(new Event("toggle"));
      }); await flush();
      expect(browser.layoutRequests.at(-1)?.visible).toBe(false);
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        viewMenu.dispatchEvent(new Event("toggle"));
      }); await flush();
      expect(viewMenu.open).toBe(false);
      expect(document.activeElement).toBe(viewMenu.querySelector("summary"));
      expect(browser.layoutRequests.at(-1)?.visible).toBe(true);
      await act(async () => plus().click()); await flush();
      await submit("https://example.com/guide");
      expect(container.querySelectorAll('.workspace-tabs [role="tab"]')).toHaveLength(2);
      expect(browser.openRequests).toHaveLength(1);
      expect(container.querySelector(".workspace-browser__host")).toBe(nativeHost);
      expect(browser.closeRequests).toEqual([]);
      expect(container.querySelector('.workspace-tabs [role="tab"][aria-selected="true"]')?.textContent).toContain("example.com");
      for (const key of ["sendMessage", "selectProject", "selectChannel", "intervene", "promote"] as const) expect(api[key]).not.toHaveBeenCalled();
      renderCockpit({ commands: api, browserTabs: browser, projection: { ...projectView, loadedProjectId: "project-other", scope: { ...scope, projectId: "project-other" } }, initialWorkspacePresentation: workspacePresentation });
      await flush();
      expect(container.querySelector('[aria-label="Contextual workspace"]')).toBeNull();
      expect(browser.closeRequests).toContain(browser.openRequests[0]!.tabId);
      await act(async () => plus().click()); await flush();
      await submit("https://example.com/guide");
      expect(browser.openRequests).toHaveLength(2);
      expect(browser.openRequests[1]!.tabId).not.toBe(browser.openRequests[0]!.tabId);
    } finally { measure.mockRestore(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-168: separate rooms preserve Project Chat drafts and navigation does not dispatch", async () => {
    const api = commands(), snapshots = vi.fn();
    const room = { roomId: "design", mode: "debate" as const, modeLabel: "Debate", topic: "Storage design",
      historyNotice: "All room rounds shown.", followUpCommand: "/debate design ", rounds: [] };
    renderCockpit({ commands: api, onWorkspacePresentationChange: snapshots, initialWorkspacePresentation: workspacePresentation,
      projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] }, chatrooms: [room] } });
    await act(async () => { await vi.dynamicImportSettled(); });

    act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("textarea")!, "Keep my unfinished question"));
    await act(async () => { button("Debate room: Storage design").click(); await vi.dynamicImportSettled(); });
    expect(container.querySelector('[aria-label="Collaboration room"]')).not.toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    expect(button("Draft stop request").disabled).toBe(true);
    expect(snapshots.mock.lastCall?.[0].activeChannel).toEqual({ kind: "chatroom", roomId: "design" });
    await act(async () => { button("Project Chat").click(); await vi.dynamicImportSettled(); });
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Keep my unfinished question");

    act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("textarea")!, ""));
    await act(async () => { button("Debate room: Storage design").click(); await vi.dynamicImportSettled(); });
    await act(async () => { button("Ask a deeper question").click(); await vi.dynamicImportSettled(); });
    expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("/debate design ");
    for (const key of ["sendMessage", "selectProject", "selectChannel", "intervene", "promote"] as const) expect(api[key]).not.toHaveBeenCalled();
    renderCockpit({ commands: api, projection: { ...projection(), loadedProjectId: "another-project", scope: { ...scope, projectId: "another-project" },
      workspaceTeam: { manager: workspaceManager, consultants: [] } },
      initialWorkspacePresentation: { ...workspacePresentation, activeChannel: { kind: "chatroom", roomId: "design" } } });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.textContent).toContain("Room unavailable");
    expect(container.textContent).not.toContain("Storage design");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-162/UI-105/120/157/162: main Team and command views share a project-local live option and hidden views stop presentation", async () => {
    await Promise.all([import("../TeamActivityStatus.js"), import("../AgentActivityRail.js")]);
    const snapshots = vi.fn();
    const api = commands();

    const activityProject = (projectId: string): ProjectCockpitProjection => ({ ...projection([], teamConversationMessages),
      loadedProjectId: projectId, scope: { ...scope, projectId },
      projects: [{ id: projectId, name: projectId, attentionCount: 0 }],
      workspaceTeam: { manager: workspaceManager, consultants: [workspaceConsultant] },
      agentActivity: { asOfPosition: "observed:1", rosterCount: 2, activeAgentCount: 1,
        agents: [{ agent: workspaceConsultant, responsibility: "consultant", status: "working", activeTaskCount: 0,
          tasks: [], narrative: [], narrativeTruncated: false }],
        teamActivity: { projectId, truncated: false, entries: [{ activityId: `${projectId}:read`, agentId: workspaceConsultant.id,
          agentName: workspaceConsultant.name, kind: "tool", status: "working", label: "Reading files", occurredAt: NOW }] } },
    });
    renderCockpit({ projection: activityProject("project-1"), commands: api,
      initialWorkspacePresentation: workspacePresentation, onWorkspacePresentationChange: snapshots });
    await act(async () => { await vi.dynamicImportSettled(); });

    const option = () => container.querySelector<HTMLInputElement>('input[role="menuitemcheckbox"][aria-label="Show live activity"]')!;

    const lane = () => container.querySelector<HTMLElement>(".team-activity-status");
    expect(option().checked).toBe(true);
    expect(lane()?.hidden).toBe(false);

    act(() => option().click());
    expect(option().checked).toBe(false);

    act(() => button("View").click());
    const commandChat = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "Project Chat")!;

    act(() => commandChat.click());
    expect(snapshots.mock.lastCall?.[0].activeChannel.kind).toBe("command");
    expect(option().checked).toBe(false);

    act(() => button("Project Chat").click());
    expect(snapshots.mock.lastCall?.[0].activeChannel.kind).toBe("team");
    expect(option().checked).toBe(false);
    await act(async () => { button("C1, Working").click(); await vi.dynamicImportSettled(); });
    expect(lane()).toBeNull();
    await act(async () => { button("Project Chat").click(); await vi.dynamicImportSettled(); });
    expect(option().checked).toBe(false);

    act(() => option().click());
    expect(lane()?.hidden).toBe(false);
    await act(async () => { button("Code").click(); await vi.dynamicImportSettled(); });
    expect(lane()?.hidden).toBe(true);
    await act(async () => button("Chat").click());
    expect(lane()?.hidden).toBe(false);

    act(() => button("View").click());
    expect(lane()?.hidden).toBe(true);

    act(() => button("View").click());
    expect(lane()?.hidden).toBe(false);

    act(() => option().click());
    renderCockpit({ projection: activityProject("project-2"), commands: api, onWorkspacePresentationChange: snapshots });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(option().checked).toBe(true);
    expect(lane()?.querySelector<HTMLElement>("[data-activity-id]")?.dataset.activityId).toBe("project-2:read");
    expect(lane()?.textContent).not.toContain("project-1");
    renderCockpit({ projection: activityProject("project-1"), commands: api, onWorkspacePresentationChange: snapshots });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(option().checked).toBe(true);
    expect(lane()?.querySelector<HTMLElement>("[data-activity-id]")?.dataset.activityId).toBe("project-1:read");
    for (const name of ["sendMessage", "promote", "intervene", "selectProject", "selectChannel", "openRoute"] as const) {
      expect(api[name]).not.toHaveBeenCalled();
    }

    act(() => root.render(null));
    renderCockpit({ projection: { ...activityProject("project-3"), workspaceTeam: { consultants: [workspaceConsultant] } },
      commands: api, initialWorkspacePresentation: workspacePresentation });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector(".factory-chat__readonly")).not.toBeNull();
    expect(option().checked).toBe(true);
    expect(lane()?.hidden).toBe(false);
    expect(lane()?.querySelector(".team-activity-status__label")?.textContent).toBe("Reading files");

    act(() => root.render(null));
    renderCockpit({ projection: activityProject("project-1"), commands: api,
      initialWorkspacePresentation: { ...workspacePresentation, activeChannel: { kind: "workItemThread", route: "/project/project-1/channel/work-channel-1" } } });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector(".factory-chat__readonly")).not.toBeNull();
    expect(lane()).toBeNull();
    expect(option()).toBeNull();
    expect(api.sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10WS-01/UI-105/159/160: two-pane Code mode is lazy, keyboard-complete and preserves Chat separately", async () => {
    const id = projection().loadedProjectId;
    const files = new FakeProjectWorkspaceFiles(projectWorkspaceDirectoryFixture(id));
    files.fileHandler = async ({ relativePath }) => ({ relativePath, content: "export const project = '<safe>';",
      language: "text", mediaType: "text/plain", byteLength: 30, truncated: false });
    const outputRead = vi.fn();
    const snapshots = vi.fn();
    const api = renderCockpit({ workspaceFiles: files, outputFiles: { read: outputRead }, onWorkspacePresentationChange: snapshots,
      projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } } });
    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;

    act(() => setTextArea(composer, "Keep this unsent draft"));
    expect(files.directoryRequests).toHaveLength(0);
    const nav = container.querySelector('[role="tablist"][aria-label="Project navigation"]')!;
    const chat = nav.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
    expect(chat.textContent).toBe("Chat");
    // ADR-405: after Chat, the flow's steps in order: Mind map, Design, Plan and Code. End reaches Code from the keyboard.
    expect([...nav.querySelectorAll('[role="tab"]')].map(({ textContent }) => textContent)).toEqual(["Chat", "Mind map", "Design", "Plan", "Code"]);
    await act(async () => { chat.focus(); chat.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    // NFR-MNT-001: settle the lazy UI before starting the bounded DOM assertion loop.
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(async () => {
      await act(async () => Promise.resolve());
      expect(container.querySelector('[role="treeitem"][aria-label="src"]')).not.toBeNull();
      expect(container.querySelector('section[aria-label="Project code"]')).not.toBeNull();
    });

    expect(files.directoryRequests.map((request) => request.relativePath)).toEqual([""]);
    expect(files.fileRequests).toHaveLength(0);
    expect(nav.querySelector('[aria-selected="true"]')?.textContent).toBe("Code");
    expect(document.activeElement?.textContent).toBe("Code");
    expect(container.querySelector<HTMLDivElement>('.workspace-sidebar-panel--chat')?.hidden).toBe(true);
    const chatStage = container.querySelector<HTMLDivElement>('.factory-workspace__content')!;
    const codeStage = container.querySelector<HTMLElement>('section[aria-label="Project code"]')!;
    expect(chatStage.hidden).toBe(true);
    expect(codeStage.hidden).toBe(false);
    expect(codeStage.textContent).toContain("Select a file from the tree");
    const tree = container.querySelector<HTMLUListElement>('[role="tree"]')!;
    const src = tree.querySelector<HTMLLIElement>('[role="treeitem"][aria-label="src"]')!;
    await act(async () => { src.focus(); src.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(src.getAttribute("aria-expanded")).toBe("true");

    expect(files.directoryRequests.map((request) => request.relativePath)).toEqual(["", "src"]);
    expect(document.activeElement).toBe(src);
    expect(src.querySelector('[role="group"] [aria-label="App.tsx"]')).not.toBeNull();

    act(() => src.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("components");

    act(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("App.tsx");
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await vi.waitFor(async () => { await act(async () => Promise.resolve()); expect(await editorText()).toContain("export const project"); });
    expect(files.fileRequests).toHaveLength(1);
    expect(files.fileRequests[0]).toMatchObject({ projectId: id, relativePath: "src/App.tsx", workspaceRevision: "workspace:1" });
    expect(await editorText(codeStage)).toContain("export const project");
    expect(codeStage.querySelector('[aria-label="Contextual workspace"]')).toBeNull();
    expect(codeStage.querySelectorAll('[aria-label="Code files"]')).toHaveLength(1);

    expect([...codeStage.querySelectorAll('nav[aria-label="File path"] li bdi')].map((part) => part.textContent))
      .toEqual([projection().projects.find((project) => project.id === id)!.name, "src", "App.tsx"]);
    expect(chatStage.querySelector('.workspace-tabs')).toBeNull();
    expect(outputRead).not.toHaveBeenCalled();
    expect(tree.querySelector('[aria-selected="true"]')?.getAttribute("aria-label")).toBe("App.tsx");
    tree.scrollTop = 75;
    const transcript = container.querySelector<HTMLElement>(".factory-chat__timeline")!;
    expect(transcript).not.toBeNull();
    transcript.scrollTop = 89;

    act(() => button("Chat").click());
    expect(chatStage.hidden).toBe(false);
    expect(codeStage.hidden).toBe(true);
    expect(composer.value).toBe("Keep this unsent draft");
    expect(container.querySelector("textarea")).toBe(composer);
    expect(await editorText()).toContain("export const project");

    act(() => button("Code").click());
    expect(chatStage.hidden).toBe(true);
    expect(codeStage.hidden).toBe(false);
    expect(container.querySelector('[role="tree"]')).toBe(tree);
    expect(tree.scrollTop).toBe(75);
    expect(transcript.scrollTop).toBe(89);
    expect(files.directoryRequests).toHaveLength(2);
    expect(src.getAttribute("aria-expanded")).toBe("true");
    expect(snapshots.mock.lastCall?.[0]).toMatchObject({ sidebarTab: "code", expandedProjectDirectories: ["src"], selectedProjectFile: "src/App.tsx" });
    await act(async () => tree.querySelector<HTMLElement>('[aria-label="README.md"]')!.click());
    expect(codeStage.querySelectorAll('[role="tab"]')).toHaveLength(3);
    await act(async () => tree.querySelector<HTMLElement>('[aria-label="App.tsx"]')!.click());
    expect(codeStage.querySelectorAll('[role="tab"]')).toHaveLength(3);
    expect(codeStage.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("App.tsx");
    await act(async () => codeStage.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(codeStage.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("README.md");
    expect(tree.querySelector('[aria-selected="true"]')?.getAttribute("aria-label")).toBe("README.md");
    await act(async () => button("Close README.md").click());
    expect(codeStage.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(codeStage.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("App.tsx");

    act(() => button("Collapse all folders").click());
    expect(src.getAttribute("aria-expanded")).toBe("false");
    expect(tree.querySelector('[aria-label="App.tsx"]')).toBeNull();
    expect(tree.querySelectorAll('[role="treeitem"][tabindex="0"]')).toHaveLength(1);
    await act(async () => button("Close App.tsx").click());
    expect(codeStage.textContent).toContain("Select a file from the tree");
    expect(codeStage.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(codeStage.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Search");
    expect(tree.querySelector('[aria-selected="true"]')).toBeNull();
    expect(chatStage.hidden).toBe(true);
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.selectProject).not.toHaveBeenCalled();
    expect(api.selectChannel).not.toHaveBeenCalled();
    expect(api.invokeCanvasAction).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("FR-GIT-001/UI-159/160: Code selects admitted snapshots without changing open file commits or agent work", async () => {
    const branches: ProjectWorkspaceBranches = { branches: [
      { name: "main", kind: "integrated", commitSha: "a".repeat(40) },
      { name: "feature/work", kind: "candidate", commitSha: "b".repeat(40) },
      { name: "feature/work", kind: "candidate", commitSha: "c".repeat(40) },
      { name: "refs/heads/source", kind: "source", commitSha: "d".repeat(40) },
    ] };
    const listBranches = vi.fn(async () => branches);
    const files = Object.assign(new FakeProjectWorkspaceFiles(), { listBranches });
    let finishOld!: (value: ProjectWorkspaceDirectory) => void;
    files.directoryHandler = async ({ projectId, relativePath, workspaceRevision }) => {
      if (workspaceRevision === branches.branches[1]!.commitSha) return new Promise((resolve) => { finishOld = resolve; });
      return { projectId, relativePath, workspaceRevision: workspaceRevision!, entries: [{ name: "README.txt", relativePath: "README.txt", kind: "file" }] };
    };
    files.fileHandler = async ({ relativePath, workspaceRevision }) => ({ relativePath, content: workspaceRevision,
      byteLength: workspaceRevision.length, language: "text", mediaType: "text/plain", truncated: false });
    const api = renderCockpit({ workspaceFiles: files, projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } } });
    const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;

    act(() => setInput(composer, "Keep my branch-independent draft"));
    expect(listBranches).not.toHaveBeenCalled();
    await act(async () => button("Code").click());
    await act(async () => { await vi.dynamicImportSettled(); });

    const picker = () => container.querySelector<HTMLSelectElement>('[aria-label="Code branch revision"]')!;

    expect([...picker().options].map((option) => option.value)).toEqual(branches.branches.map(projectWorkspaceBranchKey));
    expect(files.directoryRequests[0]?.workspaceRevision).toBe(branches.branches[0]!.commitSha);

    const row = () => container.querySelector<HTMLElement>('[role="treeitem"][aria-label="README.txt"]')!;
    await act(async () => row().click());
    expect(await editorText()).toBe("a".repeat(40));

    const choose = async (index: number) => act(async () => {
      picker().value = projectWorkspaceBranchKey(branches.branches[index]!);
      picker().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await choose(1);
    const oldRequest = files.directoryRequests.at(-1)!;
    await choose(2);
    expect(oldRequest.signal.aborted).toBe(true);
    await act(async () => finishOld({ projectId: projection().loadedProjectId, relativePath: "", workspaceRevision: "b".repeat(40),
      entries: [{ name: "late-private.txt", relativePath: "late-private.txt", kind: "file" }] }));
    expect(container.textContent).not.toContain("late-private.txt");
    expect(await editorText()).toBe("a".repeat(40));
    expect(row().getAttribute("aria-selected")).toBe("false");
    await act(async () => row().click());
    expect(container.querySelectorAll('[aria-label="Open files"] [role="tab"]')).toHaveLength(3);
    expect(await editorText()).toBe("c".repeat(40));
    expect(row().getAttribute("aria-selected")).toBe("true");
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Open files"] [role="tab"]')];
    expect(tabs[1]?.title).toContain("a".repeat(40));
    expect(tabs[2]?.getAttribute("aria-description")).toContain("c".repeat(40));
    await act(async () => tabs[1]!.click());
    expect(await editorText()).toBe("a".repeat(40));
    expect(container.querySelector(".project-code-workspace__mode")?.textContent).toBe("Read-only · aaaaaaaa");
    listBranches.mockResolvedValueOnce({ branches: [branches.branches[0]!] });
    const readCount = files.directoryRequests.length;
    await act(async () => button("Refresh project files").click());
    expect(container.textContent).toContain("That revision is no longer listed");
    expect(files.directoryRequests).toHaveLength(readCount);
    expect(container.querySelectorAll('[aria-label="Open files"] [role="tab"]')).toHaveLength(3);
    expect(await editorText()).toBe("a".repeat(40));
    await choose(0);
    expect(files.directoryRequests.at(-1)?.workspaceRevision).toBe("a".repeat(40));

    act(() => button("Chat").click());
    expect(composer.value).toBe("Keep my branch-independent draft");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.selectProject).not.toHaveBeenCalled();
    expect(api.invokeCanvasAction).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("P10OUTSEAL-01/FR-GIT-001/UI-159/160: Files identifies the existing repository and reports refresh progress", async () => {
    const revision = `folder:${"f".repeat(64)}`;
    let finishRefresh: ((value: ProjectWorkspaceDirectory) => void) | undefined;
    let folderRead = 0;
    const files = Object.assign(new FakeProjectWorkspaceFiles(), {
      listBranches: vi.fn(async (): Promise<ProjectWorkspaceBranches> => ({ branches: [{ name: "main", kind: "integrated", commitSha: "a".repeat(40) }] })),
      listFolderDirectory: vi.fn(async (): Promise<ProjectWorkspaceDirectory> => {
        folderRead += 1;
        if (folderRead > 1) return new Promise((resolve) => { finishRefresh = resolve; });
        return { projectId: "project:one", relativePath: "", workspaceRevision: revision,
          entries: [{ kind: "file", relativePath: "human.txt", name: "human.txt" }] };
      }),
    });
    const onOpenFile = vi.fn();
    await act(async () => root.render(<ProjectCodeBrowser projectId="project:one" projectName="One" active client={files}
      expandedDirectories={[]} onExpandedDirectoriesChange={vi.fn()} onOpenFile={onOpenFile} />));
    expect(files.listFolderDirectory).toHaveBeenCalledOnce();
    expect(files.directoryRequests).toHaveLength(0);
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Code branch revision"]')?.selectedOptions[0]?.textContent).toBe("Current files");
    // The picker explains itself in its tooltip; the sidebar holds no paragraph or footer.
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Code branch revision"]')?.title).toContain("Files in the existing Git repository");
    expect(container.querySelector(".project-code-browser__header > strong")?.textContent).toBe("Files");
    expect(container.textContent).not.toMatch(/Branch \/ revision|Repository and managed storage/u);
    await act(async () => (container.querySelector('[role="treeitem"]') as HTMLElement).click());
    expect(onOpenFile).toHaveBeenCalledWith("human.txt", revision);
    act(() => button("Refresh project files").click());
    await act(async () => Promise.resolve());
    expect(container.querySelector('[aria-label="Refresh project files"]')?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".project-code-browser__refresh-status")?.textContent).toBe("Refreshing repository files…");
    await act(async () => finishRefresh?.({ projectId: "project:one", relativePath: "", workspaceRevision: revision,
      entries: [{ kind: "file", relativePath: "human.txt", name: "human.txt" }] }));
    expect(container.querySelector(".project-code-browser__refresh-status")).toBeNull();
    expect(container.querySelector('[aria-label="Refresh project files"]')?.getAttribute("aria-busy")).toBe("false");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159/160: Code search covers files, declarations, semantic/text references, stale queries and location navigation", async () => {
    const revision = `folder:${"f".repeat(64)}`, files = new FakeProjectWorkspaceFiles(projectWorkspaceDirectoryFixture(projection().loadedProjectId));
    let finishOld!: (value: ProjectWorkspaceSearchResponse) => void;
    const response = (kind: ProjectWorkspaceSearchResponse["kind"], query: string, results: ProjectWorkspaceSearchResponse["results"]): ProjectWorkspaceSearchResponse => ({
      workspaceRevision: revision, kind, query, results, truncated: false,
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true },
    });
    files.searchHandler = async ({ kind, query }) => {
      if (query === "old") return new Promise((resolve) => { finishOld = resolve; });
      if (query === "none") return response(kind, query, []);
      if (query === "error") throw new Error("PROJECT_WORKSPACE_SEARCH_UNAVAILABLE");
      if (kind === "files") return response(kind, query, [{ kind: "file", relativePath: "src/render.ts", name: "render.ts" }]);
      if (kind === "symbols") return response(kind, query, [{ kind: "symbol", relativePath: "src/render.ts", name: "RenderSettings",
        line: 1, column: 14, snippet: "export interface RenderSettings {}", resolution: "semantic" }]);
      if (kind === "functions") return response(kind, query, [{ kind: "function", relativePath: "src/render.ts", name: "render",
        line: 2, column: 17, snippet: "export function render() {}", resolution: "syntax" }]);
      return response(kind, query, [
        { kind: "reference", relativePath: "src/render.ts", name: "render", line: 3, column: 1, snippet: "render();", resolution: "semantic" },
        { kind: "reference", relativePath: "src/main.py", name: "render", line: 8, column: 1, snippet: "render()", resolution: "textual" },
      ]);
    };
    // ADR-387: results in the current folder open its files as they are now, in the editor.
    files.currentFiles.set("src/render.ts", { content: "const before = true;\nexport function render() {}\nrender();\n", language: "typescript" });
    renderCockpit({ workspaceFiles: files });
    await act(async () => button("Code").click());
    await act(async () => { await vi.dynamicImportSettled(); });
    const input = () => container.querySelector<HTMLInputElement>('[aria-label="Search project code"]')!;
    const category = () => container.querySelector<HTMLSelectElement>('[aria-label="Search category"]')!;
    const searchTab = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((tab) => tab.textContent?.includes("Search"))!;
    expect(container.querySelectorAll('.project-code-workspace [role="tab"]')).toHaveLength(1);
    expect(searchTab().getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[aria-label="Close Search"]')).toBeNull();
    expect(container.querySelector('.project-code-workspace > .workspace-tabs')).not.toBeNull();
    expect(input().placeholder).toBe("Search this project folder");
    expect(files.searchRequests).toHaveLength(0);
    act(() => setInput(input(), "old"));
    await vi.waitFor(() => expect(files.searchRequests).toHaveLength(1));
    expect(container.textContent).toContain("Searching…");
    act(() => setInput(input(), "render"));
    expect(files.searchRequests[0]!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(container.textContent).toContain("src/render.ts"));
    await act(async () => finishOld(response("files", "old", [{ kind: "file", relativePath: "old/private.ts", name: "private.ts" }])));
    expect(container.textContent).not.toContain("old/private.ts");
    await act(async () => container.querySelector<HTMLButtonElement>('.project-code-search__list button')!.click());
    expect(files.currentFileRequests.at(-1)).toMatchObject({ relativePath: "src/render.ts" });
    expect(files.fileRequests).toHaveLength(0);
    expect(container.querySelector('[aria-label="Search project code"]')).toBeNull();
    expect(container.querySelectorAll('.project-code-workspace [role="tab"]')).toHaveLength(2);
    expect(container.querySelector('.project-code-workspace [role="tab"][aria-selected="true"]')?.textContent).toContain("render.ts");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, shiftKey: true })));
    expect(searchTab().getAttribute("aria-selected")).toBe("true");
    expect(input().value).toBe("");
    await vi.waitFor(() => expect(document.activeElement).toBe(input()));

    act(() => { category().value = "functions"; category().dispatchEvent(new Event("change", { bubbles: true })); setInput(input(), "render"); });
    await vi.waitFor(() => expect(container.textContent).toContain("Parsed declaration"));
    expect(container.textContent).toContain("src/render.ts:2:17");
    await act(async () => container.querySelector<HTMLButtonElement>('.project-code-search__list button')!.click());
    await vi.waitFor(async () => { await act(async () => { await vi.dynamicImportSettled(); });
      expect(container.querySelector('[aria-label="Editor status"]')?.textContent).toContain("Ln 2, Col 17"); });

    act(() => searchTab().click());
    act(() => { category().value = "symbols"; category().dispatchEvent(new Event("change", { bubbles: true })); setInput(input(), "render"); });
    await vi.waitFor(() => expect(container.textContent).toContain("RenderSettings"));
    expect(container.textContent).toContain("Semantic");
    await act(async () => container.querySelector<HTMLButtonElement>('.project-code-search__list button')!.click());
    await vi.waitFor(async () => { await act(async () => { await vi.dynamicImportSettled(); });
      expect(container.querySelector('[aria-label="Editor status"]')?.textContent).toContain("Ln 1, Col 14"); });

    act(() => searchTab().click());
    act(() => { category().value = "references"; category().dispatchEvent(new Event("change", { bubbles: true })); setInput(input(), "render"); });
    await vi.waitFor(() => expect(container.textContent).toContain("Semantic"));
    expect(container.textContent).toContain("Text match");
    expect(container.textContent).toContain("Semantic references are resolved for TypeScript and JavaScript");
    const referenceButtons = container.querySelectorAll<HTMLButtonElement>('.project-code-search__list button');
    act(() => { referenceButtons[0]!.focus(); referenceButtons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement).toBe(referenceButtons[1]);
    act(() => setInput(input(), "none"));
    await vi.waitFor(() => expect(container.textContent).toContain("No results for “none”"));
    act(() => setInput(input(), "error"));
    await vi.waitFor(() => expect(container.textContent).toContain("Search couldn’t be completed"));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("P10CODESEARCHFIX-01/UI-159/160: switching revision cancels old searches and retry retains the selected revision", async () => {
    const { default: Search } = await import("../ProjectCodeSearch.js");
    const files = new FakeProjectWorkspaceFiles(), first = "a".repeat(40), second = "b".repeat(40);
    let finishOld!: (value: ProjectWorkspaceSearchResponse) => void;
    let failNext = true;
    const result = (revision: string, path: string): ProjectWorkspaceSearchResponse => ({ workspaceRevision: revision,
      kind: "files", query: "game", results: [{ kind: "file", relativePath: path, name: path }], truncated: false,
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } });
    files.searchHandler = async request => {
      if (request.workspaceRevision === first) return new Promise(resolve => { finishOld = resolve; });
      if (failNext) { failNext = false; throw new Error("temporary"); }
      return result(second, "game.js");
    };
    const open = vi.fn();
    const view = (revision: string) => <Search projectId="project:one" active client={files}
      scope={{ workspaceRevision: revision, label: revision.slice(0, 8), ready: true }} onOpenResult={open}>Choose a file</Search>;
    await act(async () => root.render(view(first)));
    act(() => setInput(container.querySelector<HTMLInputElement>('[aria-label="Search project code"]')!, "game"));
    await vi.waitFor(() => expect(files.searchRequests).toHaveLength(1));
    await act(async () => root.render(view(second)));
    expect(files.searchRequests[0]!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(container.textContent).toContain("Search couldn’t be completed"));
    act(() => button("Retry search").click());
    await vi.waitFor(() => expect(container.querySelector('.project-code-search__list')?.textContent).toContain("game.js"));
    await act(async () => finishOld(result(first, "old-game.js")));
    expect(container.textContent).not.toContain("old-game.js");
    expect(files.searchRequests.at(-1)?.workspaceRevision).toBe(second);
    act(() => container.querySelector<HTMLButtonElement>('.project-code-search__list button')!.click());
    expect(open).toHaveBeenCalledWith("game.js", second, undefined);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-001/UI-160: late or malformed branch observations cannot cross project or client identity", async () => {
    const original = { name: "main", kind: "integrated" as const, commitSha: "a".repeat(40) };
    for (const boundary of ["project", "client", "unmount"] as const) {
      let finish!: (value: ProjectWorkspaceBranches) => void;
      const files = Object.assign(new FakeProjectWorkspaceFiles(), {
        listBranches: vi.fn(async (): Promise<ProjectWorkspaceBranches> => ({ branches: [original] })),
      });
      files.listBranches.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const replacement = Object.assign(new FakeProjectWorkspaceFiles(), { listBranches: vi.fn(async () => ({ branches: [original] })) });
      const props = { projectId: "project:one", projectName: "One", active: true, expandedDirectories: [], onExpandedDirectoriesChange: vi.fn(), onOpenFile: vi.fn() };
      await act(async () => root.render(<ProjectCodeBrowser {...props} client={files} />));
      expect(files.directoryRequests).toHaveLength(0);
      await act(async () => root.render(boundary === "unmount" ? null : <ProjectCodeBrowser {...props}
        projectId={boundary === "project" ? "project:other" : props.projectId} client={boundary === "client" ? replacement : files} />));
      await act(async () => finish({ branches: [{ ...original, name: "late-old-branch" }] }));
      expect(container.textContent).not.toContain("late-old-branch");
      expect(props.onOpenFile).not.toHaveBeenCalled();

      act(() => root.render(null));
    }
    const malformed = Object.assign(new FakeProjectWorkspaceFiles(), { listBranches: vi.fn(async () => ({ branches: [{ ...original, name: "C:\\private" }] })) });
    await act(async () => root.render(<ProjectCodeBrowser projectId="project:one" projectName="One" active client={malformed}
      expandedDirectories={[]} onExpandedDirectoriesChange={vi.fn()} onOpenFile={vi.fn()} />));
    expect(container.textContent).toContain("Couldn’t load branches");
    expect(container.textContent).not.toContain("C:\\private");
    expect(malformed.directoryRequests).toHaveLength(0);
    expect(button("Refresh project files").disabled).toBe(false);
    expect(container.querySelector(".project-code-browser__refresh-status")).toBeNull();
    malformed.listBranches.mockResolvedValueOnce({ branches: [original] });
    // The error line carries its own Retry.
    await act(async () => button("Retry").click());
    expect(malformed.listBranches).toHaveBeenCalledTimes(2);
    expect(malformed.directoryRequests).toHaveLength(1);
    expect(container.textContent).not.toContain("Couldn’t load branches");
    malformed.listBranches.mockResolvedValueOnce({ branches: [] });
    await act(async () => button("Refresh project files").click());
    expect(button("Refresh project files").disabled).toBe(false);
    expect(container.querySelector(".project-code-browser__refresh-status")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("P10WS-01/UI-160: file browser has truthful unavailable, failed, retry, empty and paginated states", async () => {
    renderCockpit();
    await act(async () => button("Code").click());
    await vi.waitFor(async () => { await act(async () => Promise.resolve()); expect(container.textContent).toContain("Workspace files unavailable"); });
    expect(container.querySelector('[role="tree"]')).toBeNull();
    const id = projection().loadedProjectId;
    const files = new FakeProjectWorkspaceFiles();
    let failures = 1;
    files.directoryHandler = async ({ projectId, relativePath, cursor }) => {
      if (failures-- > 0) throw new Error("fixture unavailable");
      return { projectId, relativePath, workspaceRevision: "workspace:1", entries: cursor === "next"
        ? [{ name: "README.md", relativePath: "README.md", kind: "file" }]
        : relativePath === "docs" ? [] : [{ name: "docs", relativePath: "docs", kind: "directory" }],
      ...(relativePath === "" && cursor === undefined ? { nextCursor: "next" } : {}) };
    };
    renderCockpit({ workspaceFiles: files });
    await vi.waitFor(async () => { await act(async () => Promise.resolve()); expect(container.textContent).toContain("Couldn’t load files"); });
    // One line and its Retry; the reason stays in the marker's tooltip.
    expect(container.querySelector(".project-code-browser__folder-state p")).toBeNull();
    expect(files.directoryRequests).toHaveLength(1);
    await act(async () => button("Retry").click());
    expect(files.directoryRequests).toHaveLength(2);
    await act(async () => container.querySelector<HTMLElement>('[role="treeitem"][aria-label="docs"]')!.click());
    expect(container.textContent).toContain("Empty folder");
    await act(async () => button("Load more").click());
    expect(files.directoryRequests.at(-1)).toMatchObject({ projectId: id, relativePath: "", workspaceRevision: "workspace:1", cursor: "next" });

    expect([...container.querySelectorAll('[role="tree"] > [role="treeitem"]')].map((row) => row.getAttribute("aria-label"))).toEqual(["docs", "README.md"]);
    expect(files.fileRequests).toHaveLength(0);
    await act(async () => button("Refresh project files").click());
    expect(files.directoryRequests.some(({ cursor }) => cursor === "next")).toBe(true);
    expect(files.directoryRequests.at(-1)?.relativePath).toBe("docs");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("P10CODEFAIL-01/UI-159/160: stale file and folder badges explain the failure and explicitly rebind to the latest revision", async () => {
    const id = projection().loadedProjectId;
    let currentRevision = "workspace:1";
    const files = new FakeProjectWorkspaceFiles();
    files.directoryHandler = async ({ projectId, relativePath, workspaceRevision }) => {
      if (workspaceRevision !== undefined && workspaceRevision !== currentRevision) throw new Error("PROJECT_WORKSPACE_REVISION_UNAVAILABLE");
      const directory = projectWorkspaceDirectoryFixture(projectId).find((entry) => entry.relativePath === relativePath)!;
      return { ...directory, workspaceRevision: currentRevision };
    };
    files.fileHandler = async ({ relativePath, workspaceRevision }) => {
      if (workspaceRevision !== currentRevision) throw new Error("PROJECT_WORKSPACE_REVISION_UNAVAILABLE");
      return { relativePath, content: "current source", mediaType: "text/plain", language: "text", byteLength: 14, truncated: false };
    };
    renderCockpit({ workspaceFiles: files });
    await act(async () => button("Code").click());
    await act(async () => { await vi.dynamicImportSettled(); });

    const row = (name: string) => container.querySelector<HTMLElement>(`[role="treeitem"][aria-label="${name}"]`)!;
    expect(row("README.md")).not.toBeNull();
    currentRevision = "workspace:2";
    await act(async () => row("README.md").click());
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(row("README.md").querySelector(".workspace-read-failure")?.textContent).toBe("!");
    expect(row("README.md").getAttribute("aria-description")).toContain("revision is no longer available");
    expect(row("README.md").title).toContain("PROJECT_WORKSPACE_REVISION_UNAVAILABLE");

    const failedTab = () => [...container.querySelectorAll('[aria-label="Open files"] [role="tab"]')]
      .find((tab) => tab.textContent?.includes("README.md"))!;
    expect(failedTab().querySelector(".workspace-read-failure")).not.toBeNull();
    expect(await editorText()).toBeUndefined();
    // A rejected read must not silently switch the tree or the open tab to another SHA.
    expect(files.directoryRequests).toHaveLength(1);
    expect(files.fileRequests).toHaveLength(1);
    await act(async () => row("src").click());
    expect(row("src").querySelector(":scope > div .workspace-read-failure")?.textContent).toBe("!");
    expect(row("src").title).toContain("revision is no longer available");
    expect(files.directoryRequests.at(-1)).toMatchObject({ relativePath: "src", workspaceRevision: "workspace:1" });
    await act(async () => button("Refresh files").click());
    const refreshedRoot = files.directoryRequests.filter(({ relativePath }) => relativePath === "").at(-1)!;
    expect(refreshedRoot).toMatchObject({ projectId: id, relativePath: "" });
    expect(refreshedRoot.workspaceRevision).toBeUndefined();
    expect(refreshedRoot.cursor).toBeUndefined();
    expect(files.directoryRequests.at(-1)).toMatchObject({ relativePath: "src", workspaceRevision: "workspace:2" });
    expect(row("src").querySelector(":scope > div .workspace-read-failure")).toBeNull();
    expect(failedTab().querySelector(".workspace-read-failure")).not.toBeNull();
    expect(files.fileRequests).toHaveLength(1);
    await act(async () => button("Open latest revision").click());
    expect(files.fileRequests.at(-1)).toMatchObject({ projectId: id, relativePath: "README.md", workspaceRevision: "workspace:2" });
    expect(await editorText()).toBe("current source");
    expect(container.querySelectorAll('[aria-label="Open files"] [role="tab"]')).toHaveLength(2);
    expect(container.querySelector(".workspace-read-failure")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("P10WS-01/UI-101/160: cross-project and stale directory replies cannot enter the tree", async () => {
    const firstId = projection().loadedProjectId;
    const files = new FakeProjectWorkspaceFiles();
    let completeOld!: (value: ProjectWorkspaceDirectory) => void;
    files.directoryHandler = ({ projectId, relativePath }) => projectId === firstId
      ? new Promise((resolve) => { completeOld = resolve; })
      : Promise.resolve({ projectId, relativePath, workspaceRevision: "workspace:2", entries: [{ name: "current.txt", relativePath: "current.txt", kind: "file" }] });
    renderCockpit({ workspaceFiles: files });
    await act(async () => button("Code").click());
    expect(files.directoryRequests).toHaveLength(1);
    renderCockpit({ workspaceFiles: files, projection: { ...projection(), loadedProjectId: "project:other" } });
    await act(async () => button("Code").click());
    expect(files.directoryRequests[0]!.signal.aborted).toBe(true);
    await act(async () => completeOld({ projectId: firstId, relativePath: "", workspaceRevision: "workspace:1", entries: [{ name: "private-old.txt", relativePath: "private-old.txt", kind: "file" }] }));
    expect(container.querySelector('[role="tree"]')?.textContent).toContain("current.txt");
    expect(container.textContent).not.toContain("private-old.txt");
    files.directoryHandler = async () => ({ projectId: firstId, relativePath: "", workspaceRevision: "workspace:1", entries: [{ name: "wrong-project.txt", relativePath: "wrong-project.txt", kind: "file" }] });
    await act(async () => button("Refresh project files").click());
    expect(container.textContent).toContain("Couldn’t load files");
    expect(container.textContent).not.toContain("wrong-project.txt");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);
  // "mock-replica agent team workspace"
  {
    await assertUICase("P10UX-44/ADR-328/UI-106/157: application menus expose existing actions; only New project commits, at once; an open project adds Artifacts (ADR-407)", async () => {
        const api = commands({ createProject: vi.fn(), importProjectDefinition: vi.fn() });
        renderCockpit({ commands: api });
        const bar = container.querySelector('[role="menubar"]');
        expect(bar).not.toBeNull();

        expect([...bar!.querySelectorAll(':scope > button')].map((entry) => entry.textContent)).toEqual(["File", "Edit", "View", "Artifacts", "Help"]);

        act(() => button("File").click());
        expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("File");
        expect([...container.querySelectorAll('[role="menu"] [role="menuitem"]')].map((entry) => entry.textContent))
          .toEqual(expect.arrayContaining(["New project", "Import…", "Recent projects"]));

        await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((item) => item.textContent === "New project")!.click());
        expect(container.querySelector('[role="menu"]')).toBeNull();
        expect(api.createProject).toHaveBeenCalledOnce();
        expect(api.createProject).toHaveBeenCalledWith("New project", undefined, expect.any(Function));
        expect(container.querySelector('[role="dialog"] input, [role="dialog"] textarea')).toBeNull();

        act(() => button("Close project editor").click());

        act(() => button("File").click());

        // ADR-491: without native project-file dialogs, Import… opens the definition review itself.
        act(() => button("Import…").click());
        expect(container.textContent).toContain("Review definition");
        expect(api.importProjectDefinition).not.toHaveBeenCalled();

        act(() => button("Close project editor").click());

        act(() => button("File").click());

        act(() => button("Recent projects").click());
        expect(container.querySelector("dialog")?.open).toBe(true);
        expect(api.selectProject).not.toHaveBeenCalled();

        act(() => button("Close recent projects").click());

        // Settings loads lazily; load it first so a cold import in a busy parallel run cannot outlast the wait below.
        await import("../FactoryWorkspaceSettings.js");
        act(() => button("Help").click());
        await act(async () => button("Data & support…").click());
        await vi.waitFor(() => expect(container.querySelector('#factory-settings-tab-data-support')?.getAttribute("aria-selected")).toBe("true"));
        expect(api.sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-152/155/162: live roster updates stay synchronized in setup; P10UXFIX-01: a runtime the service observes cannot run explains a card without live work", async () => {
        await import("../FactoryLiveAgents.js");
        await import("../FactoryManagedRuntimeCards.js");
        let id = 0;
        const preset = createDefaultTeam(() => `sync-${++id}`);

        const bind = (agent: typeof workspaceManager) => ({ ...agent, runtimeKind: "codex-cli" as const, configuredModel: "test-model", executionBackendId: "acp-runtime" });
        const team = { manager: bind(preset.manager!), consultants: Array.from({ length: 4 }, () => bind({
          ...preset.manager!, id: `sync-${++id}`, name: `Consultant ${id}`, role: "Consultant",
        })) };
        const members = [team.manager, ...team.consultants];

        const snapshot = (status?: AgentActivityStatus): ProjectCockpitProjection => ({
          ...projection(), workspaceTeam: team,
          ...(status === undefined ? {} : { agentActivity: {
            asOfPosition: `service:${status}`, rosterCount: members.length, activeAgentCount: 0,
            agents: members.map((agent): AgentActivityEntry => ({ agent,
              responsibility: agent.id === team.manager.id ? "manager" : "consultant",
              status, activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false,
            })),
          } }),
        });
        const unavailable = [{ runtimeKind: "codex-cli", executionBackendId: "acp-runtime", connectionMode: "managedRuntime", displayName: "ACP · Codex", state: "notInstalled", reason: "notInstalled" }] as const;
        const observe = vi.fn().mockResolvedValue(unavailable);
        const readiness = { observe, refresh: vi.fn() };
        const commandSet = commands({ replaceWorkspaceTeam: vi.fn() });

        const render = (status?: AgentActivityStatus) => renderCockpit({ projection: snapshot(status), commands: commandSet, codingAgentReadiness: readiness,
          initialWorkspacePresentation: { ...workspacePresentation, screen: "setup" } });

        const labels = () => [...container.querySelectorAll(".team-profile-row__status")].map((node) => node.textContent);
        await act(async () => render());

        // The service observes Codex is not installed, so a card with no live status says why it cannot run.
        expect(labels()).toEqual(members.map(() => "Not installed"));
        expect(container.textContent).not.toContain("Needs connection");
        await act(async () => render("ready"));

        expect(labels().filter((label) => label === "Ready")).toHaveLength(1);

        expect(labels().filter((label) => label === "Runtime available")).toHaveLength(4);
        expect(observe).toHaveBeenCalledTimes(1);
        // Live work shows as the activity reports it; a failed runtime is named by the observation on the card, while the
        // rail's live faces keep the activity's own words.
        for (const [status, label, card] of [["working", "Working", "Working"], ["checking", "Checking", "Checking"],
          ["assigned", "Assigned", "Assigned"], ["failed", "Unavailable", "Not installed"]] as const) {
          await act(async () => render(status));

          expect(labels()).toEqual(members.map(() => card));
          for (const agent of members) expect(container.querySelector(`.factory-rail__agent-select[aria-label="${agent.name}, ${label}"]`)).not.toBeNull();
        }
        await act(async () => button("Project Chat").click());
        await act(async () => render("responding"));
        await act(async () => button("Team setup").click());

        expect(labels()).toEqual(members.map(() => "Responding"));
        expect(observe).toHaveBeenCalledTimes(1);
        await act(async () => button("Change runtime").click());
        expect(container.textContent).not.toContain("Loading provider availability");

        expect(labels()).toEqual(members.map(() => "Responding"));
        expect(observe).toHaveBeenCalledTimes(1);

        expect(labels()).toEqual(members.map(() => "Responding"));
        expect(readiness.refresh).not.toHaveBeenCalled();
        expect(commandSet.replaceWorkspaceTeam).not.toHaveBeenCalled();
        expect(commandSet.sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-164/167 ADR-154 removes Studio and archive surfaces even when an older sidecar sends records", async () => {
        const commandSet = commands();
        await act(async () => renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            planningStudios: [{
              id: "consultation:retired", asOfPosition: "42",
              purpose: "Retired discussion canary", question: "Old planning question",
              requirementSetVersionId: "requirement-version:old", status: "completed",
              currentRound: 2, maxRounds: 2, maxTokens: 8000, maxCostMinor: 100,
              maxWallTimeMs: 60000, stopCondition: "Two rounds settle",
              independentRevealPending: false, participants: [], responses: [], failures: [],
              createdAt: NOW, updatedAt: NOW,
            }],
          },
          commands: commandSet,
          initialWorkspacePresentation: workspacePresentation,
        }));
        expect(button("Project Chat")).toBeDefined();
        expect(container.querySelector(".factory-chat__timeline")).not.toBeNull();
        expect(container.textContent).not.toMatch(/Planning Studio|Earlier discussions|Retired discussion canary/);
        expect(container.querySelector(".planning-studio")).toBeNull();
        expect(commandSet.sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-30/UI-105/159 retains Project Chat scroll across live output and Team setup without commands", async () => {
        const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
          return this.classList.contains("factory-chat__timeline") ? 300 : 0;
        });
        const contentHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
          return this.classList.contains("factory-chat__timeline") ? 2_000 : 0;
        });
        try {
          await import("../FactoryLiveAgents.js");
          const publish = vi.fn();
          const commandSet = commands({ loadEarlierMessages: vi.fn() });
          const props = {
            projection: {
              ...projection(),
              workspaceTeam: { manager: workspaceManager, consultants: [] },
              agentActivity: {
                asOfPosition: "1", rosterCount: 1, activeAgentCount: 0,
                agents: [{ agent: workspaceManager, responsibility: "manager" as const,
                  status: "ready" as const, activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false, observedAt: NOW }],
              },
            },
            commands: commandSet,
            initialWorkspacePresentation: workspacePresentation,
            onWorkspacePresentationChange: publish,
          };
          await act(async () => renderCockpit(props));
          const original = container.querySelector<HTMLOListElement>(".factory-chat__timeline")!;
          expect(original.querySelector('[data-scroll-anchor="event-manager"]')).not.toBeNull();
          const publishesBeforeScroll = publish.mock.calls.length;

          act(() => {
            original.scrollTop = 650;
            original.dispatchEvent(new Event("scroll"));
          });
          expect(publish).toHaveBeenCalledTimes(publishesBeforeScroll);
          await act(async () => button("Maya, Ready").click());
          expect(container.querySelector(".factory-chat__timeline")).toBeNull();

          act(() => button("Project Chat").click());
          let returned = container.querySelector<HTMLOListElement>(".factory-chat__timeline")!;
          expect(returned).not.toBe(original);
          expect(returned.scrollTop).toBe(650);

          act(() => {
            returned.dispatchEvent(new Event("wheel"));
            returned.scrollTop = 250;
            returned.dispatchEvent(new Event("scroll"));
            button("Team setup").click();
          });
          expect(container.querySelector(".factory-chat__timeline")).toBeNull();

          act(() => button("Project Chat").click());
          returned = container.querySelector<HTMLOListElement>(".factory-chat__timeline")!;
          expect(returned.scrollTop).toBe(250);
          const key = chatScrollKey("project-1", "auth-1", "project:channel-1", false);
          expect(publish.mock.lastCall?.[0].chatScrollPositions[key].scrollTop).toBe(250);
          expect(commandSet.sendMessage).not.toHaveBeenCalled();
          expect(commandSet.loadEarlierMessages).not.toHaveBeenCalled();
          expect(commandSet.intervene).not.toHaveBeenCalled();
        } finally {
          height.mockRestore();
          contentHeight.mockRestore();
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-30/UI-105 restores only the selected project's cached reading position after remount", () => {
        const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
        const contentHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2_000);
        try {
          const publish = vi.fn();
          const projectOne = { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } };
          renderCockpit({ projection: projectOne, initialWorkspacePresentation: workspacePresentation,
            onWorkspacePresentationChange: publish });
          const original = container.querySelector<HTMLOListElement>(".factory-chat__timeline")!;

          act(() => { original.scrollTop = 650; original.dispatchEvent(new Event("scroll")); });
          renderCockpit({ projection: { ...projectOne, loadedProjectId: "project-2" },
            initialWorkspacePresentation: workspacePresentation });
          expect(container.querySelector<HTMLOListElement>(".factory-chat__timeline")!.scrollTop).toBe(0);
          const snapshot = publish.mock.lastCall?.[0];
          expect(snapshot.chatScrollPositions).toBeDefined();
          renderCockpit({ projection: projectOne, initialWorkspacePresentation: snapshot });
          expect(container.querySelector<HTMLOListElement>(".factory-chat__timeline")!.scrollTop).toBe(650);
        } finally {
          height.mockRestore();
          contentHeight.mockRestore();
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157: Connect shares Settings' enabled-model snapshot across reopen and explicit refresh", async () => {
        await import("../FactoryManagedRuntimeCards.js");
        const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "s".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "saved-picker" };
        const runtime = { runtimeKind: "ollama-local", displayName: "Ollama", category: "local", state: "ready", reason: "readyForAgents",
          observedAt: "2026-09-16T00:00:00.000Z", preferences: { runtimeKind: "ollama-local", enabledModelIds: ["selected:cloud"], defaultModelId: "" },
          models: [{ id: "selected:cloud", label: "Selected cloud", enabled: true, isDefault: false },
            { id: "unchecked:local", label: "Unchecked local", enabled: false, isDefault: false }] };
        const accounts = { ...providerSettingsFixture(), drivers: [], profiles: [], runtimes: [runtime] };
        const fetchPort = vi.fn<typeof fetch>().mockResolvedValue(Response.json(accounts));
        vi.stubGlobal("fetch", fetchPort);
        const client = settingsProviderAccountClient(bootstrap);
        await client.loadCached();
        const observe = vi.fn().mockResolvedValue([{ runtimeKind: "ollama-local", displayName: "Ollama", executionBackendId: "acp-runtime",
          connectionMode: "managedRuntime", state: "available", reason: "authenticated", models: runtime.models.map((model) => ({ ...model, availability: "admitted" })) }]);
        const refresh = vi.fn(); let id = 0;
        await act(async () => renderCockpit({ projection: { ...projection(), workspaceTeam: createDefaultTeam(() => `saved-model-${++id}`) },
          initialWorkspacePresentation: { ...workspacePresentation, screen: "setup" },
          providerAccountBootstrap: bootstrap, codingAgentReadiness: { observe, refresh } }));
        for (let open = 0; open < 2; open++) {
          await act(async () => button("Connect").click());
          await act(async () => button("AI model").click());
          const options = [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
          expect(options.map(({ title }) => title)).toEqual([expect.stringContaining("Selected cloud")]);
          await act(async () => options[0]!.click());
          await act(async () => button("Close connection dialog").click());
        }
        expect(fetchPort).toHaveBeenCalledTimes(1);
        expect(observe).toHaveBeenCalledTimes(1);
        expect(refresh).not.toHaveBeenCalled();
        const updated = { ...accounts, runtimes: [{ ...runtime, preferences: { ...runtime.preferences, enabledModelIds: ["unchecked:local"] },
          models: runtime.models.map((model) => ({ ...model, enabled: !model.enabled })) }] };
        fetchPort.mockResolvedValueOnce(Response.json(updated));
        await client.refresh();
        await act(async () => button("Connect").click());
        await act(async () => button("AI model").click());
        expect([...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')].map(({ title }) => title)).toEqual([expect.stringContaining("Unchecked local")]);
        expect(fetchPort).toHaveBeenCalledTimes(2);
        expect((fetchPort.mock.calls[1]![0] as URL).pathname).toBe("/settings/provider-accounts/refresh");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-368: the workspace's Phone button opens Use on phone, and its setup lands on Phone access settings", async () => {
        await import("../PhoneAccessSheet.js");
        await import("../FactoryWorkspaceSettings.js");
        const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "s".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "phone-access" };
        const { urls } = stubBrowserFetch((url) => new URL(url).pathname === "/remote-chat/access"
          ? Response.json({ version: 0, keyStorage: "available", access: { state: "off" } })
          : Response.json({ code: "RESOURCE_NOT_FOUND" }, { status: 404 }));
        await act(async () => { renderCockpit({ projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } },
          initialWorkspacePresentation: workspacePresentation, providerAccountBootstrap: bootstrap }); await vi.dynamicImportSettled(); });
        await act(async () => button("Use on phone").click());
        await vi.waitFor(() => expect(container.querySelector("dialog.phone-access-sheet h2")?.textContent).toBe("Use on phone"));
        await vi.waitFor(() => expect(container.textContent).toContain("Open phone access settings"));
        expect(urls.some((url) => new URL(url).pathname === "/remote-chat/access")).toBe(true);
        await act(async () => button("Open phone access settings").click());
        await vi.waitFor(() => expect(container.querySelector("#factory-settings-tab-phone")?.getAttribute("aria-selected")).toBe("true"));
        expect(container.textContent).not.toContain("Open phone access settings");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-155/157: startup updates Connect and reopening retains readiness without rediscovery", async () => {
        await import("../FactoryManagedRuntimeCards.js");
        const stale = [{ runtimeKind: "codex-cli", executionBackendId: "acp-runtime", connectionMode: "managedRuntime", displayName: "ACP · Codex", state: "notInstalled", reason: "notInstalled" }] as const;
        const current = [{ ...stale[0], state: "available", reason: "authenticated" }] as const;
        const observe = vi.fn().mockResolvedValue(stale);
        let publish: ((value: readonly import("../../core/coding-agent-readiness.js").AutonomousCodingAgentReadiness[]) => void) | undefined;
        const subscribe = vi.fn((listener: NonNullable<typeof publish>) => { publish = listener; return () => { publish = undefined; }; });
        const refresh = vi.fn();
        let id = 0;
        const commandSet = commands({ replaceWorkspaceTeam: vi.fn() });
        await act(async () => renderCockpit({
          projection: { ...projection(), workspaceTeam: createDefaultTeam(() => `readiness-${++id}`) },
          initialWorkspacePresentation: { ...workspacePresentation, screen: "setup" },
          commands: commandSet, codingAgentReadiness: { observe, refresh, subscribe },
        }));
        expect(observe).toHaveBeenCalledTimes(1);
        await act(async () => publish?.(current));
        await act(async () => button("Connect").click());
        expect(observe).toHaveBeenCalledTimes(1);
        expect(container.querySelector(".factory-model-picker__trigger")?.textContent).toContain("Codex");
        expect(container.textContent).not.toContain("Not installed");
        expect(container.textContent).not.toContain("Loading provider availability");
        expect(refresh).not.toHaveBeenCalled();
        expect(commandSet.replaceWorkspaceTeam).not.toHaveBeenCalled();
        await act(async () => button("Close connection dialog").click());
        await act(async () => button("Connect").click());
        expect(observe).toHaveBeenCalledTimes(1);
        expect(container.textContent).not.toContain("Refresh status");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-155/157: a failed saved observation directs recovery to Settings", async () => {
        const observe = vi.fn().mockRejectedValue(new Error("UNAVAILABLE"));
        const refresh = vi.fn();
        let id = 0;
        await act(async () => renderCockpit({
          projection: { ...projection(), workspaceTeam: createDefaultTeam(() => `failed-readiness-${++id}`) },
          initialWorkspacePresentation: { ...workspacePresentation, screen: "setup" },
          codingAgentReadiness: { observe, refresh },
        }));
        await act(async () => button("Connect").click());
        expect(container.textContent).toContain("Saved provider status could not be loaded.");
        expect(container.querySelector(".factory-model-picker__trigger")).toBeNull();
        expect(button("Manage models in Settings").disabled).toBe(false);
        expect(observe).toHaveBeenCalledTimes(1);
        expect(refresh).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-155/157: a delayed saved observation cannot overwrite status loaded after Settings", async () => {
        await import("../FactoryManagedRuntimeCards.js");
        const stale = [{ runtimeKind: "codex-cli", executionBackendId: "acp-runtime", connectionMode: "managedRuntime", displayName: "ACP · Codex", state: "notInstalled", reason: "notInstalled" }] as const;
        let resolveOpen!: (value: typeof stale) => void;
        const pending = new Promise<typeof stale>((resolve) => { resolveOpen = resolve; });
        const observe = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([{ ...stale[0], state: "available", reason: "authenticated" }]);
        const refresh = vi.fn();
        let id = 0;
        await act(async () => renderCockpit({
          projection: { ...projection(), workspaceTeam: createDefaultTeam(() => `racing-readiness-${++id}`) },
          initialWorkspacePresentation: { ...workspacePresentation, screen: "setup" },
          codingAgentReadiness: { observe, refresh },
        }));
        await act(async () => button("Connect").click());
        await act(async () => button("Manage models in Settings").click());
        await act(async () => button("Close Settings").click());
        await act(async () => button("Connect").click());
        await act(async () => resolveOpen(stale));
        expect(refresh).not.toHaveBeenCalled();
        expect(observe).toHaveBeenCalledTimes(2);
        expect(container.querySelector(".factory-model-picker__trigger")?.textContent).toContain("Codex");
        expect(container.textContent).not.toContain("Not installed");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("STAFF-130: selecting a new Manager preserves both agent identities", async () => {
        const team = createDefaultTeam(() => "lead");
        const consultant = { ...team.manager!, id: "peer", name: "Sam", role: "Consultant" };
        const replaceWorkspaceTeam = vi.fn(async (next: ProjectWorkspaceTeam) => structuredClone(next));
        await act(async () => renderCockpit({
          projection: { ...projection(), workspaceTeam: { ...team, consultants: [consultant] } },
          commands: commands({ replaceWorkspaceTeam }),
          initialWorkspacePresentation: { ...workspacePresentation, screen: "setup" },
        }));
        expect(container.querySelectorAll(".team-profile-row")).toHaveLength(2);
        act(() => button("Actions for Sam").click());
        await act(async () => button("Make Agent").click());
        const saved = replaceWorkspaceTeam.mock.calls[0]![0];
        expect(saved.manager?.id).toBe("peer");
        expect(saved.manager?.role).toBe("Manager");
        expect(saved.consultants).toEqual([{ ...team.manager, role: "Consultant" }]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["setup", "workspace"] as const, "P10UX-42/ADR-328/UI-106/157: project actions sit above Recents in the left rail on %s", async (screen) => {
        const createProject = vi.fn();
        const importProjectDefinition = vi.fn();
        const commandSet = commands({ createProject, importProjectDefinition });
        renderCockpit({
          projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } },
          commands: commandSet,
          initialWorkspacePresentation: { ...workspacePresentation, screen },
        });
        const utility = container.querySelector(".factory-rail__utility")!;

        expect([...utility.querySelectorAll("button")].map((entry) => entry.textContent?.trim()))
          .toEqual(["Import", "Recents", "Settings"]);
        expect(container.querySelector(".factory-recents__popover")).toBeNull();

        await act(async () => newProjectButton().click());
        expect(createProject).toHaveBeenCalledExactlyOnceWith("New project", undefined, expect.any(Function));
        expect(container.querySelector('[role="dialog"]')?.textContent).toContain("The project could not be created.");
        expect(container.querySelector(".factory-recents__popover")).toBeNull();

        act(() => button("Close project editor").click());

        act(() => button("Import a project").click());
        expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Import project definition");

        act(() => button("Close project editor").click());

        act(() => button("Recents").click());
        const picker = container.querySelector(".factory-recents__popover")!;
        expect(picker.querySelector('[aria-label="New project"]')).toBeNull();
        expect(picker.querySelector('[aria-label="Import a project"]')).toBeNull();
        expect(picker.querySelector('[aria-label="Recent projects"]')).not.toBeNull();

        act(() => button("Close recent projects").click());
        expect(createProject).toHaveBeenCalledOnce();
        expect(importProjectDefinition).not.toHaveBeenCalled();
        expect(commandSet.selectProject).not.toHaveBeenCalled();
        expect(commandSet.sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-328/STAFF-130/UI-106: + creates the next free New project at once and shows only its progress", async () => {
        let finish!: (value: { id: string }) => void;
        const createProject = vi.fn().mockImplementation((_name: string, _workspace: unknown, onProgress?: (progress: ProjectCreationProgressValue) => void) =>
          new Promise<{ id: string }>((resolve) => { onProgress?.({ stage: "materializing", completedFiles: 1, totalFiles: 4 }); finish = resolve; }));
        renderCockpit({ commands: commands({ createProject }), projection: { ...projection(),
          projects: ["Project Alpha", "New project", "new project 2"].map((name, index) => ({ id: `project-${index + 1}`, name, attentionCount: 0 })) } });

        await act(async () => newProjectButton().click());
        expect(createProject).toHaveBeenCalledExactlyOnceWith("New project 3", undefined, expect.any(Function));
        const dialog = container.querySelector('[role="dialog"]')!;
        expect(dialog.classList.contains("factory-project-editor--create")).toBe(true);
        expect(dialog.querySelector("h2")?.textContent).toBe("New project 3");
        expect(dialog.querySelectorAll("input, textarea, select, legend")).toHaveLength(0);
        expect(dialog.querySelector<HTMLProgressElement>('progress[aria-label="Files copied"]')?.value).toBe(1);
        expect(dialog.textContent).toContain("1 of 4 files copied");
        expect(button("Close project editor").disabled).toBe(true);
        // ADR-328 §1/ADR-491: only the stages show while it is prepared; Try again follows a failure.
        expect(dialog.querySelector("footer")).toBeNull();

        await act(async () => newProjectButton().click());
        expect(createProject).toHaveBeenCalledOnce();
        await act(async () => finish({ id: "created" }));
        expect(container.querySelector('[role="dialog"]')).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["existing", "new", "cancel", "failure", "navigation", "duplicate", "secret-material"] as const,
      "FR-GIT-001/UI-106/ADR-328: composer folder navigation %s preserves exact project identity", async outcome => {
        const resume = new ProjectResumeStore(window.localStorage);
        resume.selectProject("project-1");
        const team = { manager: workspaceManager, consultants: [] };
        const catalog: ProjectRegistryProjection = { id: "projects:user-owner", tenantId: "tenant-local", subjectId: "user-owner", version: 3,
          projects: ["Alpha", "Beta", "Gamma"].map((name, index) => ({ id: `project-${index + 1}`, name: `Project ${name}`, organization: "Local",
            environment: "Development", dataClassification: "local", definitionSchemaVersion: 1, team, revision: 1, createdAt: NOW, updatedAt: NOW })) };
        let finish!: () => void;
        const pending = new Promise<void>(resolve => { finish = resolve; });
        const openFolder = vi.fn(async (_project: RegisteredProject, _workspace: unknown, _version: number, _key: string,
          onProgress?: (progress: ProjectCreationProgressValue) => void) => {
          onProgress?.({ stage: "checking", completedFiles: 3, totalFiles: 8 });
          await pending;
          if (outcome === "duplicate") throw new Error("PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS");
          if (outcome === "secret-material") throw new ServiceRequestError("PROJECT_GIT_SECRET_MATERIAL", {
            headers: new Headers({ "x-request-id": "request:folder-source", "x-correlation-id": "correlation:folder-source" }),
          });
          return { registry: catalog, project: catalog.projects[1]!, created: outcome === "new" }; });
        const activate = vi.fn();
        const registry = { load: vi.fn(async () => catalog), create: vi.fn(), openFolder, readFolder: vi.fn(async () => ({ label: "Source folder" })),
          activate, importDefinition: vi.fn(), replaceTeam: vi.fn() };
        const select = vi.fn(async () => {
          if (outcome === "failure") throw new Error("private filesystem error");
          return outcome === "cancel" ? { status: "cancelled" as const } : { status: "selected" as const, mode: "useFolder" as const, selectionId: "selection:folder", label: "Chosen folder" };
        });
        const client = { load: vi.fn(async (id = "project-1") => ({ ...projection([]), loadedProjectId: id, registryVersion: 3, workspaceTeam: team,
          scope: { ...scope, projectId: id }, projects: catalog.projects.map(project => ({ id: project.id, name: project.name, attentionCount: 0 })) })),
          dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) };
        const registryFactory = () => registry, clientFactory = () => client;
        const diagnostics = { record: vi.fn().mockResolvedValue({ diagnosticId: "diagnostic-folder" }), reveal: vi.fn() };
        await act(async () => root.render(<LiveProjectCockpit bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }} notifications={{ presentAttention: vi.fn() }}
          projectResumeStorage={window.localStorage} projectWorkspaceSelection={{ select }} projectRegistryClientFactory={registryFactory} clientFactory={clientFactory}
          diagnostics={diagnostics} />));
        await vi.waitFor(() => expect(container.querySelector('[aria-label="Project folder"]')).not.toBeNull());
        // P10COMPOSER-01: the folder is part of the message box, in its toolbar.
        expect(container.querySelector('[aria-label="Project folder"]')?.closest(".factory-chat__composer .factory-chat__tools")).not.toBeNull();
        act(() => container.querySelector<HTMLElement>('[aria-label="Project folder"]')!.click());
        await act(async () => button("Choose folder…").click());
        expect(select).toHaveBeenCalledWith("useFolder");
        if (outcome === "cancel" || outcome === "failure") {
          expect(openFolder).not.toHaveBeenCalled();
          expect(resume.selectedProjectId()).toBe("project-1");
          if (outcome === "failure") expect(container.textContent).toContain("Your current project is unchanged");
        } else {
          expect(openFolder).toHaveBeenCalledOnce();
          // ADR-328: a project the folder creates starts with a copy of the current team.
          expect(openFolder.mock.calls[0]![0].team).toEqual({ manager: { ...workspaceManager, role: "Manager", id: expect.any(String) }, consultants: [] });
          expect(openFolder.mock.calls[0]![0].team.manager?.id).not.toBe(workspaceManager.id);
          expect(container.textContent).toContain("3 of 8 files checked");
          if (outcome === "navigation") {
            act(() => button("Recents").click());
            await act(async () => button("Project Gamma").click());
          }
          await act(async () => finish());
          expect(resume.selectedProjectId()).toBe(outcome === "navigation" ? "project-3" : outcome === "duplicate" || outcome === "secret-material" ? "project-1" : "project-2");
          expect(container.textContent).not.toContain("3 of 8 files checked");
          if (outcome === "duplicate") expect(container.textContent).toContain("This folder is linked to more than one project");
          if (outcome === "secret-material") {
            expect(container.querySelector('.project-folder-selector [role="alert"]')?.textContent).toContain("source contains credential-like text");
            expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({ code: "APP_PROJECT_CREATE_FAILED",
              reasonCode: "PROJECT_GIT_SECRET_MATERIAL", requestId: "request:folder-source", correlationId: "correlation:folder-source" }));
          }
        }
        if (outcome === "new") expect(activate).toHaveBeenCalledExactlyOnceWith("project-2");
        else expect(activate).not.toHaveBeenCalled();
        expect(registry.create).not.toHaveBeenCalled();
        expect(registry.replaceTeam).not.toHaveBeenCalled();
        expect(client.postMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("FR-GIT-001/UI-106/ADR-328: a folder chosen as soon as the selector shows keeps its progress and stops being busy when it opens", async () => {
        let answer!: () => void, finish!: () => void;
        const picked = new Promise<void>(resolve => { answer = resolve; });
        const opened = new Promise<void>(resolve => { finish = resolve; });
        const readProjectFolder = vi.fn(async () => ({ label: "Source folder" }));
        const openProjectFolder = vi.fn(async (onProgress?: (progress: ProjectCreationProgressValue | null) => void) => {
          await picked;
          onProgress?.({ stage: "checking", completedFiles: 3, totalFiles: 8 });
          await opened;
        });
        // Rendered outside act, the selector commits in one task and runs its passive effects in a later one; the click lands between.
        const committed = new Promise<number>(resolve => {
          const observer = new MutationObserver(() => {
            if (container.querySelector(".project-folder-selector") === null) return;
            observer.disconnect();
            resolve(readProjectFolder.mock.calls.length);
          });
          observer.observe(container, { childList: true, subtree: true });
        });
        root.render(<ProjectFolderSelector projectId="project-1" projects={[]} commands={{ openProjectFolder, readProjectFolder }} />);
        expect(await committed, "the folder is chosen before the selector's passive effects run").toBe(0);
        await act(async () => button("Choose folder…").click());
        // The native picker answers after those effects have run, as it does while the human picks a folder.
        await act(async () => answer());
        expect(container.textContent).toContain("3 of 8 files checked");
        await act(async () => finish());
        expect(container.textContent).not.toContain("Opening folder…");
        expect(container.textContent).toContain("Source folder");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-328/UI-106: the project name renames in place; Enter saves, Escape and an empty name cancel, a refused rename keeps it", async () => {
        new ProjectResumeStore(window.localStorage).selectProject("project-1");
        const team = { manager: workspaceManager, consultants: [] };
        let catalog: ProjectRegistryProjection = { id: "projects:user-owner", tenantId: "tenant-local", subjectId: "user-owner", version: 3,
          projects: [{ id: "project-1", name: "Project Alpha", organization: "Local", environment: "Development", dataClassification: "local",
            definitionSchemaVersion: 1, team, revision: 4, createdAt: NOW, updatedAt: NOW }] };
        const rename = vi.fn(async (projectId: string, name: string) => {
          if (name === "Refused name") throw new Error("PROJECT_REGISTRY_VERSION_CONFLICT");
          catalog = { ...catalog, version: catalog.version + 1, projects: catalog.projects.map((project) => project.id === projectId ? { ...project, name } : project) };
          return catalog;
        });
        const registry = { load: vi.fn(async () => catalog), create: vi.fn(), activate: vi.fn(), importDefinition: vi.fn(), replaceTeam: vi.fn(), rename };
        const client = { load: vi.fn(async (id = "project-1") => ({ ...projection([]), loadedProjectId: id, registryVersion: catalog.version, workspaceTeam: team,
          projectRevision: 4, scope: { ...scope, projectId: id }, projects: catalog.projects.map((project) => ({ id: project.id, name: project.name, attentionCount: 0 })) })),
          dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) };
        await act(async () => root.render(<LiveProjectCockpit bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }} notifications={{ presentAttention: vi.fn() }}
          projectResumeStorage={window.localStorage} projectRegistryClientFactory={() => registry} clientFactory={() => client} />));
        const nameButton = () => container.querySelector<HTMLButtonElement>(".factory-rail__project-brand .factory-rail__project-name");
        const field = () => container.querySelector<HTMLInputElement>('.factory-rail__project-brand input[aria-label="Project name"]');
        const startRenaming = async () => { await act(async () => { nameButton()!.click(); await vi.dynamicImportSettled(); }); return field()!; };
        const press = async (input: HTMLInputElement, key: string) => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
        await vi.waitFor(() => expect(nameButton()?.textContent).toBe("Project Alpha"));
        expect(nameButton()!.title).toBe("Rename project");
        // The name and the + stay distinct to assistive technology even for a project called "New project".
        expect(nameButton()!.getAttribute("aria-label")).toBe("Rename Project Alpha");

        let input = await startRenaming();
        expect(input.value).toBe("Project Alpha");
        act(() => setInput(input, "Discarded"));
        await press(input, "Escape");
        expect(field()).toBeNull();
        expect(nameButton()?.textContent).toBe("Project Alpha");

        input = await startRenaming();
        act(() => setInput(input, "   "));
        await act(async () => { input.blur(); });
        expect(field()).toBeNull();
        expect(rename).not.toHaveBeenCalled();

        input = await startRenaming();
        act(() => setInput(input, "  Launch site  "));
        await press(input, "Enter");
        expect(rename).toHaveBeenCalledExactlyOnceWith("project-1", "Launch site", 3, expect.any(String));
        await vi.waitFor(() => expect(nameButton()?.textContent).toBe("Launch site"));
        expect(field()).toBeNull();

        input = await startRenaming();
        act(() => setInput(input, "Refused name"));
        await press(input, "Enter");
        expect(rename).toHaveBeenLastCalledWith("project-1", "Refused name", 4, expect.any(String));
        expect(container.textContent).toContain("The project could not be renamed. Its name is unchanged.");
        expect(nameButton()?.textContent).toBe("Launch site");
        expect(registry.create).not.toHaveBeenCalled();
        expect(registry.activate).not.toHaveBeenCalled();
        expect(client.postMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-328/178/FR-GIT-001/UI-106: File → Open folder… shows the folder's setup stages and closed reasons, never a host path", async () => {
        let finishOpen!: () => void;
        const openProjectFolder = vi.fn()
          .mockRejectedValueOnce(new Error("private host path must not render"))
          .mockRejectedValueOnce(new Error("PROJECT_GIT_SECRET_MATERIAL"))
          .mockImplementationOnce((onProgress?: (progress: ProjectCreationProgressValue) => void) => new Promise<void>((resolve) => {
            onProgress?.({ stage: "checking", completedFiles: 2, totalFiles: 5 }); finishOpen = resolve; }))
          .mockResolvedValueOnce(undefined);
        renderCockpit({ commands: commands({ openProjectFolder }) });
        const dialog = () => container.querySelector('[role="dialog"]');
        const openFromMenu = async () => {
          act(() => button("File").click());
          await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((item) => item.textContent === "Open folder…")!.click());
        };

        await openFromMenu();
        expect(openProjectFolder).toHaveBeenCalledOnce();
        expect(dialog()?.querySelector("h2")?.textContent).toBe("Open folder");
        expect(dialog()?.textContent).toContain("Couldn’t open the folder. Your current project is unchanged.");
        expect(dialog()?.textContent).not.toContain("private host path");
        expect(dialog()?.querySelectorAll("input, textarea, select")).toHaveLength(0);

        await act(async () => dialog()!.querySelector<HTMLButtonElement>("footer .is-primary")!.click());
        expect(openProjectFolder).toHaveBeenCalledTimes(2);
        expect(dialog()?.textContent).toContain("source contains credential-like text");

        await act(async () => dialog()!.querySelector<HTMLButtonElement>("footer .is-primary")!.click());
        expect(openProjectFolder).toHaveBeenCalledTimes(3);
        expect(dialog()?.querySelector<HTMLProgressElement>('progress[aria-label="Files checked"]')?.value).toBe(2);
        expect(dialog()?.textContent).toContain("2 of 5 files checked");
        expect(button("Close project editor").disabled).toBe(true);
        expect(dialog()!.querySelector("footer")).toBeNull();
        expect(button("File").disabled).toBe(true);
        await act(async () => finishOpen());
        expect(dialog()).toBeNull();

        await openFromMenu();
        expect(openProjectFolder).toHaveBeenCalledTimes(4);
        expect(dialog()).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-132/UI-102: omits the redundant global scope strip across setup and ordinary work", () => {
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
          },
          initialWorkspacePresentation: {
            ...workspacePresentation,
            screen: "setup",
          },
        });

        expect(container.querySelector("[aria-label='Current project scope']")).toBeNull();
        expect(container.textContent).not.toContain("Current scope");

        act(() => button("Project Chat").click());

        expect(container.querySelector("[aria-label='Current project scope']")).toBeNull();
        expect(container.textContent).not.toContain("Current scope");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-105/UI-159 keeps Preview reachable across empty, published and restored projects", async () => {
        await import("../ProjectPreviewLaunch.js");
        vi.stubGlobal("ResizeObserver", class {

          /** Registers the element observed by this browser API fixture. */ observe() {}

          /** Releases the fixture observer and its retained targets. */ disconnect() {}

          /** Removes one target from the fixture observer. */ unobserve() {}
        });
        vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
          callback(0);
          return 1;
        });
        vi.stubGlobal("cancelAnimationFrame", () => undefined);
        const observe = vi.fn(async (projectId: string) => ({
          projectId,
          state: "absent" as const,
          sessionGeneration: 0,
          files: [],
          logs: [],
        }));
        const start = vi.fn(async (projectId: string) => ({
          projectId,
          state: "ready" as const,
          sessionGeneration: 1,
          descriptor: {
            kind: "staticWeb" as const,
            entryPoint: "index.html" as const,
            outputRevision: "a".repeat(64),
          },
          files: ["index.html"],
          logs: [],
        }));
        const client = {
          observe,
          start,
          restart: vi.fn(),
          stop: vi.fn(),
        };
        const deliveryPreview = {
          client,
          webview: {
            open: vi.fn(async () => undefined),
            layout: vi.fn(async () => undefined),
            setShellObscured: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
            probeReadiness: vi.fn(async () => ({
              readyState: "complete" as const,
              path: "/phase5/delivery-preview/content/project-1/4/index.html",
              bodyChildElementCount: 1,
            })),
          },
        };
        const projectOne = {
          ...projection(),
          projects: [
            { id: "project-1", name: "Project Alpha", attentionCount: 0 },
            { id: "project-2", name: "Empty Project", attentionCount: 0 },
          ],
          workspaceTeam: { manager: workspaceManager, consultants: [] },
          deliverySummary: {
            title: "Build the web app",
            summary: "Delivered the accepted output.",
            files: ["C:\\project\\output\\index.html"],
            fileCount: 1,
          },
        };
        const projectTwo = {
          ...projectOne,
          scope: {
            ...projectOne.scope,
            projectId: "project-2",
            projectName: "Empty Project",
          },
          loadedProjectId: "project-2",
          deliverySummary: undefined,
        };

        renderCockpit({
          projection: projectOne,
          initialWorkspacePresentation: workspacePresentation,
          deliveryPreview,
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          container.querySelector("button[aria-label='Open Preview']"),
        ).not.toBeNull();

        renderCockpit({
          projection: projectTwo,
          initialWorkspacePresentation: workspacePresentation,
          deliveryPreview,
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          container.querySelector("button[aria-label='Open Preview']"),
        ).not.toBeNull();
        // ADR-409: an icon, with its description on hover and focus.
        expect(container.querySelector<HTMLButtonElement>("button[aria-label='Open Preview']")?.dataset.tip).toBe("Open Preview: run what the team built");
        expect(observe).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();

        renderCockpit({
          projection: projectOne,
          initialWorkspacePresentation: workspacePresentation,
          deliveryPreview,
          commands: commands({ deleteProject: vi.fn() }),
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        await act(async () => {
          const restoredPreview = container.querySelector<HTMLButtonElement>(
            "button[aria-label='Open Preview']",
          );
          expect(restoredPreview).not.toBeNull();
          restoredPreview?.click();
          await Promise.resolve();
          await Promise.resolve();
        });
        await vi.waitFor(() => {
          expect(button("Preview").getAttribute("aria-selected")).toBe("true");
        });
        expect(start).toHaveBeenCalledWith("project-1");
        expect(observe).toHaveBeenCalledWith("project-1");
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(false);
        await act(async () => button("Code").click());
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(true);
        expect(container.querySelector<HTMLElement>('.factory-workspace__content')?.hidden).toBe(true);
        expect(container.querySelector('section[aria-label="Project code"]')?.textContent).toContain("Select a file from the tree");

        act(() => button("Chat").click());
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(false);
        expect(button("Preview").getAttribute("aria-selected")).toBe("true");

        act(() => button("File").click());
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(true);

        act(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        expect(container.querySelector('.application-menu-bar [role="menu"]')).toBeNull();
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(false);

        act(() => button("Recents").click());
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(true);

        act(() => button("Close recent projects").click());
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(false);

        act(() => button("Recents").click());

        act(() => button("Delete Project Alpha").click());
        expect(container.querySelector("dialog")?.open).toBe(true);
        expect(container.textContent).toContain("Delete Project Alpha?");
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(true);

        act(() => button("Cancel").click());
        expect(container.querySelector("dialog")?.open).toBe(true);
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(true);

        act(() => button("Close recent projects").click());
        expect(deliveryPreview.webview.setShellObscured).toHaveBeenLastCalledWith(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-110/P10UIRAILBRAND-01/UI-101/159: keeps Team Setup focused on the configured roster without duplicate sidebar branding", () => {
        renderCockpit();
        expect(container.querySelector(".factory-rail")).not.toBeNull();
        expect(container.querySelector(".factory-rail header")).toBeNull();
        // ADR-409: the views are pills in the top bar, on team setup too, whose bar carries the name and the views only.
        expect(container.querySelector('.factory-rail [aria-label="Project navigation"]')).toBeNull();
        expect(container.querySelector('.workspace-toolbar [aria-label="Project navigation"]')).not.toBeNull();
        expect(container.querySelector(".workspace-toolbar__actions")).toBeNull();
        // Until the team has an Agent only Code opens from the bar, and no view is raised over team setup.
        expect(["Chat", "Mind map", "Design", "Plan", "Code"].map((name) => [viewPill(name).disabled, viewPill(name).getAttribute("aria-selected")]))
          .toEqual([[true, "false"], [true, "false"], [true, "false"], [true, "false"], [false, "false"]]);
        expect(viewPill("Code").tabIndex).toBe(0);
        expect(button("Recents").getAttribute("aria-expanded")).toBe("false");
        expect(container.textContent).toContain("Your Agent assigns Tasks and reviews results.");
        expect(container.textContent).toContain("No Agent yet");
        expect(container.textContent).not.toContain("Team suggestions");
        expect(container.textContent).not.toContain("Advisory only");
        expect(button("Launch workspace").disabled).toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-101/STAFF-101: offers the singular manager slot only while it is empty", () => {
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
          },
        });

        act(() => button("Team setup").click());

        expect(
          container.querySelector('button[aria-label="Add Agent"]'),
        ).toBeNull();
        expect(
          container.querySelector('button[aria-label="Add subagent profile"]'),
        ).not.toBeNull();
        expect(container.textContent).toContain("Maya");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-101: rejects a stale add-manager editor after the slot becomes occupied", () => {
        const replaceWorkspaceTeam = vi.fn();
        const commandSet = commands({ replaceWorkspaceTeam });
        renderCockpit({ commands: commandSet });

        act(() => button("Add Agent").click());

        renderCockpit({
          commands: commandSet,
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
          },
        });

        const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
        const inputs = dialog.querySelectorAll<HTMLInputElement>("input");

        act(() => setInput(inputs[0]!, "Second manager"));


        act(() => {
          [...dialog.querySelectorAll<HTMLButtonElement>("button")]
            .find((candidate) => candidate.textContent?.trim() === "Assign Agent")
            ?.click();
        });

        expect(replaceWorkspaceTeam).not.toHaveBeenCalled();
        expect(container.textContent).toContain(
          "This project already has an Agent.",
        );
        expect(container.querySelector("[role=dialog]")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-110/UI-105/NFR-UX-001: reaches appearance and local data through Settings tabs", async () => {
        renderCockpit({
          commands: commands({
            importProjectDefinition: vi.fn(),
          }),
        });

        await act(async () => {
          button("Settings").click();
          await Promise.resolve();
        });

        await vi.waitFor(() => {
          expect(container.textContent).toContain("Editor theme");
        });
        const personalizationTab = button("Personalization");
        const dataTab = button("Data & support");
        expect(personalizationTab.getAttribute("role")).toBe("tab");
        expect(personalizationTab.getAttribute("aria-selected")).toBe("true");
        expect(dataTab.getAttribute("aria-selected")).toBe("false");
        expect(container.textContent).not.toContain("Connect a provider");
        expect(container.textContent).not.toContain("Provider access");

        act(() => dataTab.click());
        expect(personalizationTab.getAttribute("aria-selected")).toBe("false");
        expect(dataTab.getAttribute("aria-selected")).toBe("true");
        expect(container.textContent).toContain(
          "Orchestra saves a copy of its database before an update changes it",
        );
        expect(() => button("Create complete backup")).toThrow("button not found");
        expect(() => button("Export definition…")).toThrow("button not found");
        expect(button("Import definition…").disabled).toBe(false);

        act(() => personalizationTab.click());
        const darkTheme = container.querySelector<HTMLInputElement>(
          'input[name="orchestra-appearance"][value="dark"]',
        )!;

        act(() => darkTheme.click());
        expect(document.documentElement.dataset.theme).toBe("dark");
        expect(window.localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe("dark");

        for (const palette of ["paper", "graphite"]) {
          const theme = container.querySelector<HTMLInputElement>(
            `input[name="orchestra-appearance"][value="${palette}"]`,
          )!;
          act(() => theme.click());
          expect(theme.checked).toBe(true);
          expect(document.documentElement.dataset.theme).toBe("light");
          expect(document.documentElement.dataset.palette).toBe(palette);
          expect(window.localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(palette);
        }

        const systemTheme = container.querySelector<HTMLInputElement>(
          'input[name="orchestra-appearance"][value="system"]',
        )!;
        expect(systemTheme.getAttribute("aria-label")).toBe("Match system");
        act(() => systemTheme.click());
        expect(systemTheme.checked).toBe(true);
        expect(window.localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe("system");
        expect(document.documentElement.dataset.palette).toBe("graphite");
        expect(document.documentElement.dataset.theme).toBe("light");

        act(() => dataTab.click());

        act(() => button("Import definition…").click());
        expect(container.textContent).toContain("Import project definition");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-103/UI-104/UI-140/UI-141: signals attention on the project name without an all-project dashboard", () => {
        const selectProject = vi.fn();
        renderCockpit({
          projection: {
            ...projection(),
            projects: [
              { id: "project-1", name: "Project Alpha", attentionCount: 1 },
              { id: "project-2", name: "Project Beta", attentionCount: 0 },
            ],
          },
          commands: commands({ selectProject }),
        });

        act(() => button("Recents").click());
        const list = container.querySelector(".factory-recents__cards")!;
        expect(
          [...list.querySelectorAll(".factory-recents__select")].map((entry) =>
            entry.getAttribute("aria-label"),
          ),
        ).toEqual(["Project Alpha — 1 needs attention", "Project Beta"]);
        expect(container.textContent).not.toContain("All projects");
        expect(container.querySelector(".project-dashboard")).toBeNull();
        const attentionName = list.querySelector(
          ".factory-recents__name--attention",
        );
        expect(attentionName?.textContent).toBe("Project Alpha");
        expect(
          button("Project Beta").querySelector(
            ".factory-recents__name--attention",
          ),
        ).toBeNull();

        const attentionProject = list.querySelector<HTMLButtonElement>(
          '[aria-label="Project Alpha — 1 needs attention"]',
        )!;

        act(() => attentionProject.click());
        expect(selectProject).toHaveBeenCalledWith("project-1");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("orders recents with the most recently loaded project first", () => {
        const projects = [
          { id: "project-1", name: "Project Alpha", attentionCount: 0 },
          { id: "project-2", name: "Project Beta", attentionCount: 0 },
        ];
        renderCockpit({
          projection: { ...projection(), loadedProjectId: "project-1", projects },
        });
        renderCockpit({
          projection: { ...projection(), loadedProjectId: "project-2", projects },
        });

        act(() => button("Recents").click());
        const names = [
          ...container.querySelectorAll(".factory-recents__name"),
        ].map((entry) => entry.textContent);
        expect(names).toEqual(["Project Beta", "Project Alpha"]);
        expect(button("Project Beta").getAttribute("aria-current")).toBe("true");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-UX-001: keeps workflow templates out of the manager status canvas", () => {
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
          },
          initialWorkspacePresentation: {
            screen: "workspace",
            activeChannel: { kind: "agent", agentId: workspaceManager.id },
            minimizedConversations: {},
          },
        });

        expect(container.textContent).not.toContain("Choose a Project Lead");
        expect(container.textContent).not.toContain("Latest Project Lead update");
        expect(container.textContent).not.toContain("Review the team’s plan");
        expect(container.textContent).not.toContain("Current work");
        expect(container.textContent).not.toContain("Agent team");
        expect(container.textContent).not.toContain("Project status");
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-093/UI-151/152/153/159/162: opens selected-agent live output in the primary workspace", async () => {
        await import("../AgentActivityRail.js");
        await import("../FactoryLiveAgents.js");
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            agentActivity: {
              asOfPosition: "jira:17|runtime:9",
              rosterCount: 1,
              activeAgentCount: 1,
              agents: [
                {
                  agent: workspaceManager,
                  responsibility: "manager",
                  status: "responding",
                  activeTaskCount: 0,
                  tasks: [],
                  narrative: [],
                  narrativeTruncated: false,
                  observed: { stage: "preparingResponse", elapsedMs: 1400 },
                  observedAt: NOW,
                },
              ],
            },
          },
          initialWorkspacePresentation: workspacePresentation,
        });

        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.querySelector(".factory-chat__team-activity")).toBeNull();
        const liveAgent = container.querySelector<HTMLButtonElement>(
          '[aria-label="Maya, Responding"]',
        );
        expect(liveAgent).not.toBeNull();

        act(() => liveAgent?.click());
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
        expect(container.querySelector("section.agent-activity-rail--primary")).not.toBeNull();
        expect(container.textContent).toContain("Live agent output");
        expect(container.textContent).toContain("Preparing a response");
        expect(container.textContent).not.toContain("Project position jira:17|runtime:9");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-85/UI-166: expands delivered output and opens a selected file in the contextual workspace", async () => {
        await import("../AgentActivityRail.js");
        const read = vi.fn(async (_projectId: string, relativePath: string) => ({
          relativePath,
          content: "<button id=\"color-button\">Change color</button>",
          mediaType: "text/html",
          language: "html",
          byteLength: 49,
          truncated: false,
        }));
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            deliverySummary: {
              agentId: workspaceManager.id,
              title: "Interactive color app",
              summary: "A browser-ready app was delivered.",
              files: [
                "C:\\managed\\workspace\\project-output\\current\\index.html",
                "C:\\managed\\workspace\\project-output\\current\\styles.css",
              ],
              fileCount: 2,
            },
            agentActivity: {
              asOfPosition: "jira:18|runtime:10",
              rosterCount: 1,
              activeAgentCount: 0,
              agents: [
                {
                  agent: workspaceManager,
                  responsibility: "manager",
                  status: "ready",
                  activeTaskCount: 0,
                  tasks: [],
                  narrative: [],
                  narrativeTruncated: false,
                  observedAt: NOW,
                },
              ],
            },
          },
          outputFiles: { read },
          initialWorkspacePresentation: {
            screen: "workspace",
            workspaceLaunched: true,
            activeChannel: { kind: "agent", agentId: workspaceManager.id },
            minimizedConversations: {},
          },
        });

        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();

        act(() => button("Show output files for Maya").click());

        act(() => button("Open project-output/current/index.html").click());
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(read).toHaveBeenCalledWith(
          "project-1",
          "index.html",
          expect.any(AbortSignal),
          undefined,
          undefined,
        );
        expect(container.querySelector("[aria-label='Contextual workspace']")).not.toBeNull();
        expect(container.querySelector(".workspace-file")?.textContent).toContain(
          "Change color",
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-093/UI-151/153/159/162: follows the selected agent in the center workspace", async () => {
        await import("../AgentActivityRail.js");
        await import("../FactoryLiveAgents.js");
        const consultantProjectMessage: MessageEntry = {
          ...managerMessage,
          eventId: "event-consultant-project-note",
          messageId: "message-consultant-project-note",
          committedAt: "2026-07-24T12:02:30.000Z",
          author: {
            kind: "agent",
            displayName: "C1",
            attribution: {
              logicalAgentId: "agent-eli",
              logicalRole: "Software Engineer",
              attemptNumber: 1,
              executor: "Claude",
              executionLocation: "local",
            },
          },
          body: "I posted the verified implementation result to Project Chat.",
        };
        renderCockpit({
          projection: {
            ...projection(
              [managerMessage, consultantProjectMessage],
              teamConversationMessages,
            ),
            workspaceTeam: {
              manager: workspaceManager,
              consultants: [workspaceConsultant],
            },
            agentActivity: {
              asOfPosition: "jira:18|runtime:10",
              rosterCount: 2,
              activeAgentCount: 1,
              agents: [
                {
                  agent: workspaceManager,
                  responsibility: "manager",
                  status: "ready",
                  activeTaskCount: 0,
                  tasks: [],
                  narrative: [],
                  narrativeTruncated: false,
                  observedAt: NOW,
                },
                {
                  agent: workspaceConsultant,
                  responsibility: "consultant",
                  status: "working",
                  activeTaskCount: 1,
                  tasks: [
                    {
                      id: "item-1",
                      key: "ITEM-1",
                      title: "Build the workspace",
                      state: "IN_PROGRESS",
                      attention: "NORMAL",
                    },
                  ],
                  narrative: [
                    {
                      narrativeId: "agent-work:work-channel-1:message-progress",
                      committedAt: "2026-07-24T12:02:00.000Z",
                      body: "I inspected the interaction and corrected the focus behavior.",
                      source: "taskChat",
                      workItemId: "ITEM-1",
                    },
                  ],
                  narrativeTruncated: false,
                  liveStream: [
                    {
                      streamId: "agent-stream:task-channel:progress",
                      committedAt: "2026-07-24T12:02:00.000Z",
                      kind: "workNote",
                      body: "I inspected the interaction and corrected the focus behavior.",
                      source: "taskChat",
                      workItemId: "ITEM-1",
                    },
                    {
                      streamId: "agent-stream:project-room:result",
                      committedAt: "2026-07-24T12:02:30.000Z",
                      kind: "modelOutput",
                      body: "I posted the verified implementation result to Project Chat.",
                      source: "projectChat",
                    },
                  ],
                  liveStreamTruncated: false,
                },
              ],
            },
          },
          initialWorkspacePresentation: workspacePresentation,
        });

        const roster = container.querySelector<HTMLButtonElement>("#live-agents-title button")!;
        expect(roster.textContent).toBe("Agents 2");
        const agentList = container.querySelector<HTMLElement>("#workspace-agent-list")!;
        expect(roster.getAttribute("aria-controls")).toBe(agentList.id);
        act(() => roster.click());
        expect(roster.getAttribute("aria-expanded")).toBe("false");
        expect(agentList.hidden).toBe(true);
        act(() => roster.click());
        expect(agentList.hidden).toBe(false);
        expect(button("Project Chat").getAttribute("aria-current")).toBe("page");

        act(() => button("C1, Working").click());
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(container.querySelector("section.agent-activity-rail--primary")).not.toBeNull();
        expect(container.querySelector("[aria-label='C1 live output stream']")).not.toBeNull();
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
        expect(container.querySelector("#manager-message")).toBeNull();
        expect(container.textContent).toContain(
          "I inspected the interaction and corrected the focus behavior.",
        );
        expect(container.textContent).toContain(
          "I posted the verified implementation result to Project Chat.",
        );
        expect(button("C1, Working").getAttribute("aria-current")).toBe("page");

        act(() => button("Project Chat").click());
        expect(container.querySelector("section.agent-activity-rail--primary")).toBeNull();
        expect(container.querySelector("#manager-message")).not.toBeNull();
        expect(button("Project Chat").getAttribute("aria-current")).toBe("page");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-124/125: exposes observed run controls in the active workspace", () => {
        const intervene = vi.fn();
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            availableInterventions: ["pause", "stop", "retry"],
            interventionTarget: { targetId: "run-1", expectedVersion: 4 },
          },
          commands: commands({ intervene }),
          initialWorkspacePresentation: workspacePresentation,
        });

        expect(container.textContent).not.toContain("Run controls");
        expect(container.textContent).not.toContain("Pause after this step");
        expect(container.textContent).not.toContain("Cancel run");
        expect(intervene).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-UX-001: keeps approval controls out of the manager conversation", () => {
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            committed: [
              managerMessage,
              {
                ...approval,
                evidenceCoordinate: "evidence:release@2",
              },
            ],
          },
          initialWorkspacePresentation: workspacePresentation,
        });

        expect(container.textContent).not.toContain("Publish a release");
        expect(container.textContent).not.toContain("Medium risk approval");
        expect(container.querySelector(".factory-approval")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-122: keeps provisional activity visibly separate from committed truth", () => {
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            provisional: [provisionalActivity],
          },
          initialWorkspacePresentation: workspacePresentation,
        });

        expect(container.textContent).not.toContain("Drafting the delivery plan.");

        act(() => button("Technical details").click());
        expect(container.textContent).toContain("Provisional - not committed");
        expect(container.textContent).toContain("Drafting the delivery plan.");

        act(() => button("Conversation").click());
        expect(container.textContent).not.toContain("Drafting the delivery plan.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-125: promotes a committed message through its stable coordinates", () => {
        const promote = vi.fn();
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
          },
          commands: commands({ promote }),
          initialWorkspacePresentation: workspacePresentation,
        });

        act(() => button("Technical details").click());

        act(() => button("Promote").click());
        const promotionKind = container.querySelector<HTMLSelectElement>(
          ".factory-message__promotion select",
        )!;

        act(() => {
          promotionKind.value = "progress";
          promotionKind.dispatchEvent(new Event("change", { bubbles: true }));
        });

        act(() => button("Submit promotion").click());

        expect(promote).toHaveBeenCalledWith({
          sourceEventId: "event-manager",
          sourceMessageId: "message-manager",
          kind: "progress",
        });
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-150/153/159: opens a named contextual canvas without disturbing chat and invokes only its fixed action", async () => {
        await import("../ContextualCanvas.js");
        const invokeCanvasAction = vi.fn();
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            canvases: [canvasProjection],
          },
          commands: commands({ invokeCanvasAction }),
          initialWorkspacePresentation: workspacePresentation,
        });

        const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;
        composer.focus();

        act(() => container.querySelector<HTMLDetailsElement>(".factory-chat__view-menu")!.setAttribute("open", ""));

        act(() => button("Open progress").click());
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(container.textContent).toContain("Workspace capability reachability");
        expect(container.querySelector(".canvas-fact")).not.toBeNull();
        expect(document.activeElement).toBe(composer);
        expect(invokeCanvasAction).not.toHaveBeenCalled();

        act(() => button("Open record").click());
        expect(invokeCanvasAction).toHaveBeenCalledWith(canvasProjection.envelope.actions[0]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-125/MEM-110/111: separates Orchestra-observed and recorded memory and delegates only projected curation", async () => {
        const preview = vi.fn();
        const commit = vi.fn();
        renderCockpit({
          projection: {
            ...projection(),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            memoryInspector,
          },
          commands: commands({ memory: { preview, commit } }),
          initialWorkspacePresentation: workspacePresentation,
        });

        expect([...container.querySelectorAll('.factory-rail button')].some((entry) => entry.textContent?.trim() === "Memory")).toBe(false);
        expect(container.querySelector('button[aria-label="Open Memory"]')).toBeNull();
        act(() => button("View").click());
        act(() => button("Memory").click());
        await vi.waitFor(() => {
          expect(container.textContent).toContain("What the agents remember");
        });
        // Lanes open on demand; this case asserts record content across all of them.
        for (const lane of container.querySelectorAll<HTMLButtonElement>(".memory-lane__row")) {
          if (lane.getAttribute("aria-expanded") === "false") act(() => lane.click());
        }
        expect(container.querySelector('[role="menu"][aria-label="View"]')).toBeNull();
        expect(container.querySelector('.workspace-tabs [role="tab"][aria-selected="true"]')?.textContent).toContain("Memory");

        expect(container.textContent).toContain(
          "Shows what was delivered, not a complete account of what was considered.",
        );
        expect(container.textContent).toContain(
          "The user prefers a compact project briefing.",
        );
        expect(container.textContent).toContain("Facts Orchestra saw");
        expect(container.textContent).toContain("Notes agents saved");
        expect(container.textContent).toContain("Team discussion");
        expect(container.textContent).toContain("The timeout evidence does not cover cancellation.");
        expect(container.textContent).toContain("counterclaim · 2");
        expect(container.textContent).toContain("Sent with the last turn");
        expect(container.textContent).toContain("Saved by an agent→accepted→observed→Delivered");
        expect(container.textContent).toContain("Seen by Orchestra→accepted→verified→Delivered");
        expect(container.textContent).toContain("Explicit project requirement");
        expect(container.textContent).toContain("Context only one provider holds");
        expect(container.textContent).toContain("Outside the turn purpose");
        expect(container.textContent).toContain(
          "extends beyond what you are authorized to inspect",
        );
        expect(container.querySelector(".memory-record__content a")).toBeNull();

        act(() => button("Preview contradict").click());
        expect(preview).toHaveBeenCalledWith("memory-1", "contradict");

        act(() => button("Commit contradict").click());
        expect(commit).toHaveBeenCalledWith(memoryInspector.preview);
        expect(container.textContent).not.toContain("Preview promote");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-152/MEM-110/111: automatic communication is explicitly unverified and has no curation or executable link", async () => {
        renderCockpit({
          projection: { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] },
            memoryInspector: { ...memoryInspector, observed: [{ ...orchestraObservedMemoryItem,
              recordId: "observed:message:message-1:part:0", factKind: "communication",
              title: "agent-1 · committed message", content: "Historical <a href='https://invalid.example'>claim</a>",
              epistemic: "unverified", trust: "untrusted_data", availableActions: [],
            }], current: [], deliberation: [], delivered: [] } },
          initialWorkspacePresentation: workspacePresentation,
        });

        act(() => button("View").click());
        act(() => button("Memory").click());
        await vi.waitFor(() => expect(container.textContent).toContain("Automatically preserved communication — claims unverified"));
        expect(container.textContent).toContain("Seen by Orchestra→accepted→unverified→Available");
        expect(container.querySelector('[aria-label="Historical communication — unverified claims"]')).not.toBeNull();
        expect(container.querySelector(".memory-record__content a")).toBeNull();
        expect(container.textContent).not.toContain("Committed service projection");
        expect(container.textContent).not.toContain("Preview promote");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-105/ADR-027: reviews a portable definition before committing its import", async () => {
        const importProjectDefinition = vi.fn().mockResolvedValue({
          id: "imported-project",
          name: "Imported Project",
        });
        renderCockpit({
          commands: commands({ importProjectDefinition }),
        });

        act(() => button("Import a project").click());
        const definition = JSON.stringify({
          schemaVersion: 1,
          projectName: "Imported Project",
          agents: [],
          workflows: [],
          policyRefs: [],
          providerRefs: ["connection-openai"],
          channels: [{ id: "project-room", name: "Project Chat" }],
        });

        act(() =>
          setTextArea(
            container.querySelector<HTMLTextAreaElement>("textarea")!,
            definition,
          ),
        );
        await act(async () => {
          button("Review definition").click();
          await vi.dynamicImportSettled();
        });

        expect(importProjectDefinition).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Review the configuration changes");
        expect(container.textContent).toContain(
          "1 provider connections will remain unauthorized.",
        );

        await act(async () => {
          button("Confirm import").click();
          await Promise.resolve();
        });
        expect(importProjectDefinition).toHaveBeenCalledWith(definition);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10GIT-01/UI-106: lazy definition review cannot overwrite an edited or closed dialog", async () => {
        const original: import("../FactoryWorkspaceShared.js").ProjectEditor = {
          mode: "import", name: "", definition: "{}", status: "",
        };
        let current: typeof original | undefined = original;
        const update: Parameters<typeof reviewProjectDefinition>[1] = (next) => {
          current = typeof next === "function" ? next(current) : next;
        };
        const edited = { ...original, definition: "new draft" };
        const reviewing = reviewProjectDefinition(original, update);
        current = edited;
        await reviewing;
        expect(current).toBe(edited);
        const closing = reviewProjectDefinition(edited, update);
        current = undefined;
        await closing;
        expect(current).toBeUndefined();
      }, { before: [], after: [] });

    await assertUICase("adds, edits, and removes manager and consultant cards", async () => {
        renderCockpit();
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Codex", "Software Engineer");
        expect(container.textContent).toContain("Maya");
        expect(container.textContent).toContain("Codex");

        act(() => button("Actions for Codex").click());
        act(() => button("Edit Codex").click());
        const name = container
          .querySelector<HTMLElement>("[role=dialog]")!
          .querySelector<HTMLInputElement>("input")!;

        act(() => setInput(name, "Claude"));

        await act(async () => button("Save changes").click());
        expect(container.textContent).toContain("Claude");
        expect(container.textContent).not.toContain("Codex");

        act(() => button("Actions for Claude").click());
        act(() => button("Remove Claude").click());
        expect(button("Actions for Claude")).toBeDefined();
        const confirmRemoval = container.querySelector<HTMLDialogElement>("dialog[open]")!;
        expect(confirmRemoval.querySelector("h2")?.textContent).toBe("Remove Claude?");
        expect(confirmRemoval.textContent).toContain("runtime, model and instructions are removed");
        await act(async () => [...confirmRemoval.querySelectorAll("button")].find((button) => button.textContent === "Remove")!.click());
        expect(container.querySelector("[aria-label='Actions for Claude']")).toBeNull();
        expect(container.textContent).toContain("No subagent profiles yet");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("uses one Project Chat for the user, manager, and visible consultant updates", async () => {
        renderCockpit();
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Codex", "Software Engineer");
        await act(async () => { button("Launch workspace").click(); await vi.dynamicImportSettled(); });

        expect(button("Project Chat")).not.toBeNull();
        expect(
          container.querySelector(".workspace-toolbar__breadcrumb > span:first-of-type")?.textContent,
        ).toBe("Project Alpha");
        expect(container.textContent).not.toContain("Manager ↔ Consultant");
        expect(container.textContent).not.toContain(
          "Consultant updates are addressed to the manager.",
        );
        expect(container.querySelector("#manager-message")).not.toBeNull();
        expect(container.textContent).not.toContain("Project status");
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-79/UI-133/159: opens expanded Work in the right pane without replacing Project Chat or its draft", async () => {
        await import("../WorkHierarchyView.js");
        const request = { requestId: "cmd:delivery", title: "Delivery" };
        const task = hierarchyItem({ id: "task-1", key: "TASK-1", level: "task", title: "Build the requested outcome", request });
        const sendMessage = vi.fn();
        renderCockpit({
          projection: {
            ...projection([]),
            workspaceTeam: { manager: workspaceManager, consultants: [] },
            workHierarchy: {
              asOfPosition: "jira:42",
              truncated: false,
              items: [task],
            },
          },
          commands: commands({ sendMessage }),
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });

        const composer = container.querySelector<HTMLTextAreaElement>("#manager-message")!;

        act(() => setTextArea(composer, "Keep this unsent project draft"));
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();

        act(() => button("Work").click());
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        const pane = container.querySelector("[aria-label='Contextual workspace']")!;
        expect(container.querySelector("#manager-message")).toBe(composer);
        expect(composer.value).toBe("Keep this unsent project draft");
        expect(pane.contains(composer)).toBe(false);
        expect(pane.querySelector("[aria-label='Project work hierarchy']")).not.toBeNull();
        // UI-133: every request opens expanded, including its Task.
        const titles = () =>
          [...container.querySelectorAll(".work-tree__title")].map((node) => node.textContent);
        expect(titles()).toEqual([request.title, task.title]);
        // Work opens beside the active conversation. Only the conversation is the current page.
        expect(button("Project Chat").getAttribute("aria-current")).toBe("page");
        expect(button("Work").getAttribute("aria-expanded")).toBe("true");
        expect(button("Work").hasAttribute("aria-current")).toBe(false);

        act(() => container
          .querySelector<HTMLButtonElement>(`[data-request="${request.requestId}"] .work-tree__disclosure`)!
          .click());
        expect(titles()).toEqual([request.title]);

        act(() => button("Work").click());
        expect(container.querySelectorAll("[aria-label='Contextual workspace']")).toHaveLength(1);
        expect(titles()).toEqual([request.title]);

        act(() => button("Close Work").click());
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
        expect(button("Project Chat").getAttribute("aria-current")).toBe("page");
        expect(button("Work").getAttribute("aria-expanded")).toBe("false");

        act(() => button("Work").click());
        // Expansion is deliberately per-session and not persisted: reopening the pane
        // returns the tree to its expanded default rather than restoring the collapse.
        expect(titles()).toEqual([request.title, task.title]);
        expect(composer.value).toBe("Keep this unsent project draft");
        expect(sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-312: with a plan, Plan mode shows it beside the same chat, with no right panel", async () => {
        await import("../WorkHierarchyView.js");
        await import("../PlanWorkspace.js");
        const plan: import("../../core/project-plan.js").WorkPlanProjection = { version: 3, goal: "A cozy farming game", guardrails: [], accepted: false,
          activeStageId: "phase-0", waitingOnYou: [], progress: { done: 0, total: 1 }, decisions: [],
          outline: "Goal: A cozy farming game\nPhase 0: Planning\n  One-page design\n",
          phases: [{ id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: [], gate: "human", roundLimit: 3, status: "active", rounds: 0,
            progress: { done: 0, total: 1 }, nodes: [{ key: "plan:design", title: "One-page design", owner: "team", doneWhen: "", after: [], planTaskId: "design" }] }] };
        const sendMessage = vi.fn();
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], plan } },
          commands: commands({ sendMessage }),
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
        await flush();
        const composer = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
        act(() => setTextArea(composer, "Keep this unsent project draft"));
        const content = () => container.querySelector<HTMLElement>(".factory-workspace__content")!;
        const planView = () => container.querySelector<HTMLElement>("[aria-label='Plan']");

        await act(async () => viewPill("Plan").click()); await flush();
        expect(planView()?.querySelector(".planning-board")).not.toBeNull();
        // The conversation with the Agent stays on the right, with its draft.
        expect(container.querySelector(".factory-workspace--plan")).not.toBeNull();
        expect(content().hidden).toBe(false);
        expect(container.querySelector("#manager-message")).toBe(composer);
        expect(composer.value).toBe("Keep this unsent project draft");
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
        // ADR-409: the Plan pill is the view on show; the bar carries the name and the views only.
        expect(viewPill("Plan").getAttribute("aria-selected")).toBe("true");
        expect(container.querySelector(".workspace-toolbar__breadcrumb")?.textContent).toBe("Project Alpha");
        expect(button("Show right panel").getAttribute("aria-expanded")).toBe("false");
        // ADR-406: the conversation floats over the canvas, as the same element, minimizes into a chat bubble and comes
        // back with its draft.
        expect(content().classList.contains("canvas-chat")).toBe(true);
        expect(content().getAttribute("aria-label")).toBe("Chat with the Agent");
        expect(planView()?.hasAttribute("data-dock")).toBe(false);
        act(() => button("Minimize the chat").click());
        expect(content().dataset.minimized).toBe("true");
        expect(button("Open the chat").getAttribute("aria-expanded")).toBe("false");
        act(() => button("Open the chat").click());
        expect(content().dataset.minimized).toBeUndefined();
        expect(container.querySelector(".canvas-chat__bubble")).toBeNull();
        expect(container.querySelector("#manager-message")).toBe(composer);
        expect(composer.value).toBe("Keep this unsent project draft");
        // Plan mode opens with the navigation rail docked away, for the full canvas; showing it lasts for
        // this visit, and leaving Plan mode returns to the human's own choice.
        const rail = () => container.querySelector<HTMLElement>("[aria-label='Agent team workspace']")!;
        expect(rail().dataset.minimized).toBe("true");
        expect(rail().querySelector("[role='separator']")).toBeNull();
        act(() => button("Show the sidebar").click());
        expect(rail().dataset.minimized).toBeUndefined();

        // Plan mode's own row closes it, back to the conversation alone.
        await act(async () => button("Close the plan").click()); await flush();
        expect(planView()).toBeNull();
        expect(rail().dataset.minimized).toBeUndefined();
        await act(async () => viewPill("Plan").click()); await flush();
        expect(rail().dataset.minimized).toBe("true");
        // Its pill leaves it in place, and the Chat pill goes back as well.
        await act(async () => viewPill("Plan").click()); await flush();
        expect(planView()).not.toBeNull();
        await act(async () => viewPill("Chat").click()); await flush();
        expect(planView()).toBeNull();
        expect(rail().dataset.minimized).toBeUndefined();
        expect(container.querySelector(".factory-workspace--plan")).toBeNull();
        expect(content().hidden).toBe(false);
        expect(container.querySelector("#manager-message")).toBe(composer);
        expect(composer.value).toBe("Keep this unsent project draft");

        // Choosing a conversation shows it in the dock and keeps Plan mode; asking for the right panel leaves
        // it.
        await act(async () => viewPill("Plan").click()); await flush();
        act(() => button("Project Chat").click());
        expect(planView()).not.toBeNull();
        expect(content().hidden).toBe(false);
        expect(container.querySelector("#manager-message")).toBe(composer);
        await act(async () => button("Show right panel").click()); await flush();
        expect(planView()).toBeNull();
        expect(container.querySelector("[aria-label='Contextual workspace'] [aria-label='Project work hierarchy']")).not.toBeNull();
        expect(composer.value).toBe("Keep this unsent project draft");
        // Outside Plan mode the human docks the rail away and back, and the choice is remembered, Plan mode aside.
        act(() => button("Hide the sidebar").click());
        expect(rail().dataset.minimized).toBe("true");
        expect(window.localStorage.getItem("orchestra.rail.minimized")).toBe("true");
        await act(async () => viewPill("Plan").click()); await flush();
        await act(async () => button("Close the plan").click()); await flush();
        expect(rail().dataset.minimized).toBe("true");
        act(() => button("Show the sidebar").click());
        expect(rail().dataset.minimized).toBeUndefined();
        expect(window.localStorage.getItem("orchestra.rail.minimized")).toBe("false");
        expect(sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-312: Plan mode's dock switches between the chat and the Agent's activity in place", async () => {
        await import("../WorkHierarchyView.js");
        await import("../PlanWorkspace.js");
        await import("../PlanDockViews.js");
        await import("../AgentActivityRail.js");
        await import("../FactoryLiveAgents.js");
        await import("../WorkspaceConversationControls.js");
        const plan: import("../../core/project-plan.js").WorkPlanProjection = { version: 3, goal: "A cozy farming game", guardrails: [], accepted: false,
          activeStageId: "phase-0", waitingOnYou: [], progress: { done: 0, total: 1 }, decisions: [],
          outline: "Goal: A cozy farming game\nPhase 0: Planning\n  One-page design\n",
          phases: [{ id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: [], gate: "human", roundLimit: 3, status: "active", rounds: 0,
            progress: { done: 0, total: 1 }, nodes: [{ key: "plan:design", title: "One-page design", owner: "team", doneWhen: "", after: [], planTaskId: "design" }] }] };
        const sendMessage = vi.fn();
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], plan },
            agentActivity: { asOfPosition: "jira:42|runtime:9", rosterCount: 1, activeAgentCount: 1, agents: [{
              agent: workspaceManager, responsibility: "manager", status: "responding", activeTaskCount: 0, tasks: [],
              narrative: [], narrativeTruncated: false, observed: { stage: "preparingResponse", elapsedMs: 1400 }, observedAt: NOW }] } },
          commands: commands({ sendMessage }),
          // As the owner found it: the Agent's activity was open when Plan mode opened.
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true, activeChannel: { kind: "agent", agentId: workspaceManager.id } },
        });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
        await flush();
        const planView = () => container.querySelector<HTMLElement>("[aria-label='Plan']");
        const dock = () => container.querySelector<HTMLElement>(".factory-workspace__content")!;
        const activity = () => dock().querySelector("section.agent-activity-rail--primary");
        const views = () => dock().querySelector<HTMLElement>("[aria-label='Chat view']");
        const view = (name: string) => [...views()!.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === name)!;
        const viewOptions = () => container.querySelectorAll("summary[aria-label='Project view options']");
        expect(activity()).not.toBeNull();
        expect(views()).toBeNull();

        await act(async () => viewPill("Plan").click()); await flush();
        // The dock opens on the Agent's activity, and its own row switches it, since Plan mode has no workspace bar.
        expect(activity()).not.toBeNull();
        expect(view("Activity").getAttribute("aria-pressed")).toBe("true");
        expect(view("Chat").getAttribute("aria-pressed")).toBe("false");
        expect(viewOptions()).toHaveLength(0);

        await act(async () => view("Chat").click()); await flush();
        expect(planView()).not.toBeNull();
        expect(activity()).toBeNull();
        const composer = dock().querySelector<HTMLTextAreaElement>("#manager-message")!;
        expect(composer).not.toBeNull();
        expect(view("Chat").getAttribute("aria-pressed")).toBe("true");
        // The chat's view options move into the dock's row, rather than staying in the hidden workspace bar.
        expect(viewOptions()).toHaveLength(1);
        expect(dock().querySelector(".plan-dock__views summary[aria-label='Project view options']")).not.toBeNull();
        const option = (name: string) => [...dock().querySelectorAll<HTMLButtonElement>(".plan-dock__views [role='menuitem']")]
          .find((candidate) => candidate.textContent === name);
        act(() => option("Technical details")!.click());
        expect(option("Technical details")).toBeUndefined();
        act(() => option("Conversation")!.click());
        expect(option("Technical details")).not.toBeUndefined();

        // The chat and its draft come back after the activity, all in Plan mode; the view on show changes nothing.
        // (Each chat view keeps its own scroll, so the toggle above mounted a new composer.)
        act(() => setTextArea(dock().querySelector<HTMLTextAreaElement>("#manager-message")!, "Keep this unsent plan draft"));
        await act(async () => view("Activity").click()); await flush();
        expect(activity()).not.toBeNull();
        expect(dock().textContent).toContain("Preparing a response");
        await act(async () => view("Activity").click()); await flush();
        expect(activity()).not.toBeNull();
        await act(async () => view("Chat").click()); await flush();
        expect(dock().querySelector<HTMLTextAreaElement>("#manager-message")!.value).toBe("Keep this unsent plan draft");
        expect(planView()).not.toBeNull();

        // A conversation chosen elsewhere, such as an agent in the rail, shows in the floating chat, opening it if minimized.
        act(() => button("Minimize the chat").click());
        expect(dock().dataset.minimized).toBe("true");
        await act(async () => button("Maya, Responding").click()); await flush();
        expect(dock().dataset.minimized).toBeUndefined();
        expect(activity()).not.toBeNull();

        // Leaving Plan mode keeps the chosen view, and the view options return to the workspace bar.
        await act(async () => button("Close the plan").click()); await flush();
        expect(planView()).toBeNull();
        expect(views()).toBeNull();
        expect(activity()).not.toBeNull();
        expect(viewOptions()).toHaveLength(1);
        expect(container.querySelector(".workspace-toolbar summary[aria-label='Project view options']")).not.toBeNull();
        expect(sendMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-405: a new project's welcome starts a game, an app or research in the flow's Mind map step, leaving the first words for the human", async () => {
        await import("../PlanWelcome.js");
        await import("../PlanWorkspace.js");
        await import("../ProjectDiagrams.js");
        await import("../WorkHierarchyView.js");
        const sendMessage = vi.fn();
        const connected = connectedWorkspaceManager;
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: connected, consultants: [] },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], blankPlan: blankWorkPlan() } },
          commands: commands({ sendMessage }),
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
        await flush();
        const card = () => container.querySelector<HTMLElement>(".factory-chat__welcome-card");
        const composer = () => container.querySelector<HTMLTextAreaElement>("#manager-message")!;
        const mapView = () => container.querySelector<HTMLElement>("section[aria-label='Mind map']");
        const planView = () => container.querySelector<HTMLElement>("section[aria-label='Plan']");
        const shown = () => planView()?.querySelector("[aria-label='Plan mode'] button[aria-pressed='true']")?.textContent;
        const tabs = () => [...container.querySelectorAll<HTMLButtonElement>("[aria-label='Project navigation'] [role='tab']")];
        const tab = (name: string) => tabs().find((candidate) => candidate.textContent === name)!;
        // ADR-405: until the human first writes to the Agent, the conversation invites them to start with a
        // mind map: a title line, one line of text and a row of starters.
        expect(card()?.querySelector("h2")?.textContent).toBe("What would you like to make?");
        expect(card()?.querySelector("p")?.textContent).toBe("Describe your idea in chat, or choose a starting point for a mind map.");
        expect([...card()!.querySelectorAll(".factory-chat__welcome-starter")].map((starter) => [starter.textContent, starter.getAttribute("title")]))
          .toEqual([["Plan a game", "Mind map a game idea with a …"], ["Plan an app", "Mind map an app idea for …"],
            ["Plan a video", "Mind map a video about …"], ["Plan research", "Mind map a research question about …"]]);
        expect(container.textContent).not.toContain("No committed activity in this conversation yet.");
        // After Chat, the top bar's pills list the flow's steps in order, each with its own icon (ADR-409).
        expect(tabs().map((candidate) => `${candidate.textContent}${candidate.getAttribute("aria-selected") === "true" ? "*" : ""}`))
          .toEqual(["Chat*", "Mind map", "Design", "Plan", "Code"]);
        expect(tabs().map((candidate) => candidate.querySelector(".workspace-view-tabs__number")?.getAttribute("data-number") ?? null))
          .toEqual([null, "1", "2", "3", "4"]);
        expect(tab("Mind map").querySelector("svg.factory-icon")).not.toBeNull();
        // Hovering or focusing a pill describes it; the Plan pill takes the place of the bar's own Plan button.
        expect(tab("Mind map").dataset.tip).toBe("Mind map: map the project with the Agent");
        expect(tab("Plan").dataset.tip).toBe("Plan: plan the build with the Agent");
        expect(tab("Plan").querySelector(".workspace-view-tabs__icon svg.factory-icon")).not.toBeNull();
        expect(container.querySelector(".workspace-toolbar [aria-label='Open the plan']")).toBeNull();
        // The Mind map step draws the project's mind maps on the canvas, with the conversation docked beside it.
        await act(async () => tab("Mind map").click()); await flush();
        expect(mapView()?.querySelector("h1.plan-workspace__step")?.textContent).toBe("Mind map");
        expect(mapView()?.querySelector("[aria-label='Plan mode']")).toBeNull();
        expect(tab("Mind map").getAttribute("aria-selected")).toBe("true");
        await act(async () => tab("Chat").click()); await flush();
        expect(mapView()).toBeNull();
        // Plan mode opens on its phases, with the optional diagrams after them; the mind map is no longer one of its tabs.
        await act(async () => tab("Plan").click()); await flush();
        expect(shown()).toBe("Phases");
        expect(planView()?.querySelector("[aria-label='Plan mode']")?.textContent).not.toContain("Mind map");
        await act(async () => button("Close the plan").click()); await flush();
        // The card's own link opens the Mind map step too.
        await act(async () => button("Open the mind map").click()); await flush();
        expect(mapView()).not.toBeNull();
        expect(planView()).toBeNull();
        await act(async () => button("Close the mind map").click()); await flush();
        expect(mapView()).toBeNull();
        expect(composer().value).toBe("");

        // A starter opens the Mind map step and leaves its first words in the docked chat to finish.
        await act(async () => button("Plan a game").click()); await flush();
        expect(mapView()).not.toBeNull();
        expect(composer().value).toBe("Mind map a game idea with a ");
        expect(document.activeElement).toBe(composer());
        // In the step's dock the card keeps only the starters; another starter replaces words left as they were.
        expect(card()?.querySelector("h2")?.textContent).toBe("What would you like to make?");
        expect(card()?.querySelector("p")?.textContent).toBe("Pick one, then finish the sentence in the message box and send it.");
        expect(card()?.textContent).not.toContain("Open the mind map");
        await act(async () => button("Plan a video").click()); await flush();
        expect(composer().value).toBe("Mind map a video about ");
        await act(async () => button("Plan an app").click()); await flush();
        expect(composer().value).toBe("Mind map an app idea for ");
        // The human's own words stay, and a starter brings the Mind map step back from Plan mode.
        act(() => setTextArea(composer(), "Mind map an app idea for booking dog walkers"));
        await act(async () => tab("Plan").click()); await flush();
        expect(shown()).toBe("Phases");
        await act(async () => button("Plan research").click()); await flush();
        expect(mapView()).not.toBeNull();
        expect(planView()).toBeNull();
        expect(composer().value).toBe("Mind map an app idea for booking dog walkers");
        // Orchestra never sends the words for the human.
        expect(sendMessage).not.toHaveBeenCalled();

        // Once the human has written to the Agent, the project is under way and the welcome is gone.
        const said: MessageEntry = { ...managerMessage, messageId: "human-first", eventId: "human-first-event", author: { kind: "human", displayName: "You" },
          body: "Mind map a game idea with a pirate crew." };
        await act(async () => { renderCockpit({ projection: { ...projection([said]), workspaceTeam: { manager: connected, consultants: [] } },
          commands: commands({ sendMessage }) }); await vi.dynamicImportSettled(); });
        expect(container.textContent).toContain("Mind map a game idea with a pirate crew.");
        expect(card()).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-491/STAFF-130/UI-157: Project Chat asks for the Agent's model first and opens Team setup's Connect dialog", async () => {
        await import("../PlanWelcome.js");
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
            managerCommunication: { state: "failed", observedAt: NOW, reasonCode: "PROJECT_RUNTIME_BINDING_MISSING" },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], blankPlan: blankWorkPlan() } },
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector(".factory-chat__welcome-card h2")?.textContent).toBe("Connect your Agent");
        expect(container.textContent).not.toContain("Maya's runtime is not ready");
        expect(container.querySelector(".factory-connect-dialog")).toBeNull();
        await act(async () => { button("Connect Maya").click(); await vi.dynamicImportSettled(); });
        expect(container.querySelector(".factory-connect-dialog h2")?.textContent).toBe("Connect Maya");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-355: a folder opened with code offers Map this code; one click is the human's Existing code plan, and Plan mode opens on its phases", async () => {
        await import("../PlanWelcome.js");
        await import("../PlanWorkspace.js");
        await import("../ProjectDiagrams.js");
        await import("../WorkHierarchyView.js");
        const sendMessage = vi.fn();
        const decideProjectPlan = vi.fn(async (_decision: import("../../core/project-plan.js").ProjectPlanDecision) => false);
        const opened = (plan: import("../../core/project-plan.js").WorkPlanProjection, codeOrigin?: "existingFolder") => ({ ...projection([]),
          ...(codeOrigin === undefined ? {} : { codeOrigin }), workspaceTeam: { manager: connectedWorkspaceManager, consultants: [] },
          workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], ...(plan.version === 0 ? { blankPlan: plan } : { plan }) } });
        renderCockpit({ projection: opened(blankWorkPlan(), "existingFolder"), commands: commands({ sendMessage, decideProjectPlan }),
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true } });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
        await flush();
        const card = () => container.querySelector<HTMLElement>(".factory-chat__welcome-card");
        const starters = () => [...card()!.querySelectorAll<HTMLButtonElement>(".factory-chat__welcome-starter")];
        const planView = () => container.querySelector<HTMLElement>("[aria-label='Plan']");
        const pressed = (group: string) => planView()?.querySelector(`[aria-label='${group}'] button[aria-pressed='true']`)?.textContent;
        // A direct change keeps the draft and the optional mapping path creates no work until chosen.
        expect(card()?.querySelector("h2")?.textContent).toBe("What would you like to change?");
        expect(starters().map((starter) => starter.textContent)).toEqual(["Request a change", "Map this code"]);
        const draft = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
        act(() => setTextArea(draft, "Change the login button"));
        act(() => button("Request a change").click());
        expect(document.activeElement).toBe(draft);
        expect(draft.value).toBe("Change the login button");
        expect(sendMessage).not.toHaveBeenCalled();
        expect(card()?.textContent).toContain("Open Plan mode");
        expect(decideProjectPlan).not.toHaveBeenCalled();
        // One click is one plan edit as the human, at the blank plan's version 0; a refusal leaves the card to try again.
        const start = { kind: "edit", expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "existing-code" },
          { op: "setGoal", goal: "Map this code as it is into architecture and flow diagrams, then plan its first change." }] };
        await act(async () => button("Map this code").click()); await flush();
        expect(decideProjectPlan).toHaveBeenLastCalledWith(start);
        expect(card()?.querySelector("[role='alert']")?.textContent).toBe("The map could not be started. Try again.");
        expect(planView()).toBeNull();
        // Recorded, Plan mode opens on the plan's phases, where the new plan's tasks show, and the card waits for them.
        decideProjectPlan.mockResolvedValue(true);
        await act(async () => button("Map this code").click()); await flush(); await flush();
        expect(decideProjectPlan).toHaveBeenCalledTimes(2);
        expect(decideProjectPlan).toHaveBeenLastCalledWith(start);
        expect(pressed("Plan mode")).toBe("Phases");
        expect(pressed("Phase layout")).toBe("Flow");
        expect(starters().map((starter) => [starter.textContent, starter.disabled])).toEqual([["Request a change", false], ["Starting the map…", true]]);
        expect(card()?.querySelector("[role='alert']")).toBeNull();
        // Orchestra posts the start as the human's message itself; the message box is never used.
        expect(sendMessage).not.toHaveBeenCalled();

        // Once the plan has tasks, and for a project that started empty, the card is the idea starters again.
        await act(async () => button("Close the plan").click()); await flush();
        const planned = blankWorkPlan();
        const survey = { key: "plan:code-survey", title: "Code survey", owner: "team" as const, doneWhen: "", after: [], planTaskId: "code-survey" };
        for (const next of [opened({ ...planned, version: 1, phases: [{ ...planned.phases[0]!, nodes: [survey] }] }, "existingFolder"), opened(blankWorkPlan())]) {
          await act(async () => { renderCockpit({ projection: next, commands: commands({ sendMessage, decideProjectPlan }) }); await vi.dynamicImportSettled(); });
          expect(card()?.querySelector("h2")?.textContent).toBe("What would you like to make?");
          expect(starters().map((starter) => starter.textContent)).toEqual(["Plan a game", "Plan an app", "Plan a video", "Plan research"]);
        }
        expect(decideProjectPlan).toHaveBeenCalledTimes(2);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-172/ADR-315: Plan mode's Flowchart tab draws the Agent's diagram, opens a step's code in Code mode and comes back to it", async () => {
        await import("../PlanWorkspace.js");
        await import("../ProjectDiagrams.js");
        await import("../../client/project-diagrams.js");
        const id = projection().loadedProjectId;
        const view = signInFlowView();
        const permissionList = `http://127.0.0.1:49152/projects/${id}/tool-permissions?includeAutoApprovals=1`;
        const { urls } = stubBrowserFetch((url) => url.endsWith("/execution-control")
          ? Response.json({ agentId: workspaceManager.id, version: 0, paused: false, state: "running" })
          : url === permissionList ? Response.json([])
            : url.endsWith(`/projects/${id}/diagrams/sign-in`) ? Response.json({ diagram: view }) : new Response("{}", { status: 404 }));
        const files = new FakeProjectWorkspaceFiles(projectWorkspaceDirectoryFixture(id));
        files.fileHandler = async ({ relativePath }) => ({ relativePath, content: "export const signIn = true;", language: "text",
          mediaType: "text/plain", byteLength: 27, truncated: false });
        const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "s".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "diagrams" };
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], diagrams: [diagramSummary(view)] } },
          commands: commands({ b: bootstrap }),
          workspaceFiles: files,
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); await new Promise((resolve) => setTimeout(resolve, 0)); });
        await flush();
        await act(async () => viewPill("Plan").click()); await flush();
        // ADR-405: Plan mode opens on its phases, then the optional Architecture, Flowchart and Sequence; a service that
        // projects no plan at all leaves a note in their place.
        expect([...container.querySelectorAll("[aria-label='Plan mode'] button")].map((element) =>
          `${element.textContent}${element.getAttribute("aria-pressed") === "true" ? "*" : ""}`))
          .toEqual(["Phases*", "Architecture", "Flowchart", "Sequence"]);
        expect(container.querySelector(".plan-workspace__start h2")?.textContent).toBe("This project has no plan yet");
        await act(async () => button("Flowchart").click()); await flush(); await flush();
        expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow");
        expect(urls.filter((url) => url !== permissionList)).toEqual([`http://127.0.0.1:49152/projects/${id}/agents/${workspaceManager.id}/execution-control`,
          `http://127.0.0.1:49152/projects/${id}/diagrams/sign-in`]);
        expect(container.querySelectorAll(".diagram-shape")).toHaveLength(6);
        // A step that points at code opens that file in Code mode, at the revision the Code view shows.
        await act(async () => button("The service checks the password. Open service/src/auth/sign-in.ts, line 42 in Code mode").click()); await flush();
        expect(files.directoryRequests[0]).toMatchObject({ projectId: id, relativePath: "" });
        expect(viewPill("Code").getAttribute("aria-selected")).toBe("true");
        expect(container.querySelector("[aria-label='Plan']")).toBeNull();
        expect([...container.querySelectorAll("[role='tab']")].map((element) => element.textContent)).toContain("sign-in.ts");
        // Back in Plan mode, the same tab and diagram are open.
        await act(async () => viewPill("Plan").click()); await flush(); await flush();
        expect(container.querySelector("[aria-label='Plan mode'] button[aria-pressed='true']")?.textContent).toBe("Flowchart");
        expect(container.querySelector(".diagram-canvas h2")?.textContent).toBe("Sign-in flow");
      }, { before: [scenarioFixture0], after: [() => vi.unstubAllGlobals(), scenarioFixture1] });

    await assertUICase("UI-170/ADR-312: in Plan mode the conversation beside the plan answers its cards, without reopening the plan", async () => {
        await import("../WorkHierarchyView.js");
        await import("../PlanWorkspace.js");
        await import("../ChatActionFlyout.js");
        const decideProjectPlan = vi.fn(async () => true);
        const plan: import("../../core/project-plan.js").WorkPlanProjection = { version: 3, goal: "A cozy farming game", guardrails: [], accepted: false,
          activeStageId: "phase-0", waitingOnYou: ["Your task: Read the design"], progress: { done: 0, total: 1 }, decisions: [],
          phases: [{ id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: [], gate: "human", roundLimit: 3, status: "active", rounds: 0,
            progress: { done: 0, total: 1 }, nodes: [{ key: "plan:read", title: "Read the design", owner: "you", doneWhen: "", after: [], planTaskId: "read",
              execution: { state: "waitingOnYou" } }] }],
          yourTasks: [{ taskId: "read", stageId: "phase-0", title: "Read the design", doneWhen: "" }] };
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], plan } },
          commands: commands({ decideProjectPlan }),
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
        await flush();
        // The task waits in the flyout on the message box, like Codex and Claude.
        const card = () => container.querySelector<HTMLElement>(".action-flyout")!;
        const openPlan = () => [...card().querySelectorAll("button")].find((candidate) => candidate.textContent === "Open the plan");
        expect(card().querySelector(".action-flyout__eyebrow")?.textContent).toBe("Your task");
        expect(openPlan()).not.toBeUndefined();
        // ADR-409: the Plan pill carries how many things wait on the human, on its badge and in its description.
        // WCAG 2.5.3: the count is drawn from data-count, so the pill's name stays Plan and its description says what waits.
        expect([viewPill("Plan").querySelector<HTMLElement>(".workspace-toolbar__badge")?.dataset.count, viewPill("Plan").dataset.tip]).toEqual(["1", "Plan · 1 waiting on you"]);
        await act(async () => viewPill("Plan").click()); await flush();
        expect(container.querySelector("[aria-label='Plan'] .planning-board")).not.toBeNull();
        // The plan is already open beside the flyout, so it only answers.
        expect(openPlan()).toBeUndefined();
        await act(async () => [...card().querySelectorAll("button")].find((candidate) => candidate.textContent === "Mark done")!.click());
        expect(decideProjectPlan).toHaveBeenCalledWith({ kind: "edit", expectedVersion: 3, ops: [{ op: "completeTask", taskId: "read" }] });
        expect(container.querySelector("[aria-label='Plan'] .planning-board")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-171/ADR-312/ADR-405: without a plan, Plan mode opens on the blank plan's phases, and a template gets it rolling", async () => {
        await import("../PlanWorkspace.js");
        await import("../WorkHierarchyView.js");
        const decideProjectPlan = vi.fn(async () => true);
        const playbooks = [{ id: "game", title: "Game", summary: "Design, prototype, build and polish a game.", phases: ["Planning", "Play mechanics"],
          phaseIds: ["phase-0", "play-mechanics"] }];
        renderCockpit({
          projection: { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] },
            workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [], blankPlan: blankWorkPlan(), playbooks } },
          commands: commands({ decideProjectPlan }),
          initialWorkspacePresentation: { ...workspacePresentation, canvasCollapsed: true },
        });
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
        await flush();
        await act(async () => viewPill("Plan").click()); await flush(); await flush();
        const planView = container.querySelector<HTMLElement>("section[aria-label='Plan']")!;
        // ADR-405: Plan mode opens on the Phases tab, which holds the blank plan before a plan exists.
        expect(planView.querySelector("[aria-label='Plan mode'] button[aria-pressed='true']")?.textContent).toBe("Phases");
        // A blank canvas with the plan's layouts: Phase 0 alone, and how to begin.
        expect([...planView.querySelectorAll('[aria-label="Phase layout"] button')].map((tab) => tab.textContent)).toEqual(["Flow", "List", "Board", "Outline"]);
        expect([...planView.querySelectorAll(".planning-flow__phase strong")].map((title) => title.textContent)).toEqual(["Planning"]);
        expect(planView.querySelector(".planning-flow__blank")?.textContent).toContain("A blank plan.");
        expect(container.querySelector<HTMLElement>(".factory-workspace__content")!.hidden).toBe(false);
        expect(planView.querySelector('button[aria-label="Close the plan"]')).not.toBeNull();
        // A template gets things rolling, as one typed edit at the blank plan's version 0.
        await act(async () => button("Start from a template").click());
        await act(async () => planView.querySelector<HTMLButtonElement>('[aria-label="Start from a template"] [role="menuitem"]')!.click());
        expect(decideProjectPlan).toHaveBeenCalledWith({ kind: "edit", expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "game" }] });
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-134 keeps the projected Task thread and Work item in route correspondence", async () => {
        await import("../WorkHierarchyView.js");
        const openRoute = vi.fn();
        const task = hierarchyItem({
          id: "ITEM-1",
          key: "ITEM-1",
          level: "task",
          title: "Build the requested outcome",
          correspondence: {
            conversationId: "work-channel-1",
            workItemRoute: "/project/project-1/item/ITEM-1",
            threadRoute: "/project/project-1/channel/work-channel-1",
          },
        });
        renderCockpit({
          projection: {
            ...projection([], teamConversationMessages),
            workspaceTeam: {
              manager: workspaceManager,
              consultants: [workspaceConsultant],
            },
            workHierarchy: {
              asOfPosition: "jira:43",
              truncated: false,
              items: [task],
            },
          },
          commands: commands({ openRoute }),
          initialWorkspacePresentation: workspacePresentation,
        });

        act(() => button("Task thread: Build the requested outcome").click());
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(openRoute).toHaveBeenCalledWith(
          "/project/project-1/channel/work-channel-1",
        );
        expect(
          container.querySelector("[aria-label='Task thread · ITEM-1 activity']"),
        ).not.toBeNull();
        expect(container.textContent).toContain(
          "Progress: the HTML implementation is ready for review.",
        );
        // The expanded default makes the corresponding Task row immediately visible.
        expect(
          container.querySelector('[data-work-item="ITEM-1"]')?.getAttribute(
            "data-correspondence-active",
          ),
        ).toBe("true");
        expect(
          button("Task thread: Build the requested outcome").getAttribute("aria-current"),
        ).toBe("page");

        // UI-133: the thread route lives on the item's own detail tab. Opening the
        // Task from the tree raises that tab beside Work and Memory.
        expect(container.querySelector(".work-detail")).toBeNull();

        act(() => container
          .querySelector<HTMLButtonElement>('[data-work-item="ITEM-1"] .work-tree__disclosure')!
          .click());
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.querySelector(".work-detail")).not.toBeNull();

        act(() => button("Open Task thread").click());
        expect(openRoute).toHaveBeenLastCalledWith(
          "/project/project-1/channel/work-channel-1",
        );

        act(() => {
          window.history.pushState(null, "", "/project/project-1");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        expect(
          button("Task thread: Build the requested outcome").getAttribute("aria-current"),
        ).toBeNull();
        // The Task no longer claims route correspondence, whether or not its row is
        // currently revealed in the tree.
        expect(
          container
            .querySelector('[data-work-item="ITEM-1"]')
            ?.getAttribute("data-correspondence-active") ?? null,
        ).toBeNull();
        window.history.replaceState(null, "", "/");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not reserve a resizable right pane before contextual content opens", async () => {
        renderCockpit();
        await addAgent("manager", "Maya", "Project Manager");

        act(() => button("Launch workspace").click());

        expect(container.querySelector("[data-testid=workspace-pane-divider]")).toBeNull();
        expect(container.querySelector("[aria-label='Contextual workspace']")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the launched workspace and draft reachable while editing Team setup", async () => {
        const closePreview = vi.fn(async () => undefined);
        const setShellObscured = vi.fn(async () => undefined);
        renderCockpit({
          deliveryPreview: {
            client: {
              observe: vi.fn(async () => ({
                projectId: "project-1",
                state: "absent" as const,
                sessionGeneration: 0,
                files: [],
                logs: [],
              })),
              start: vi.fn(),
              restart: vi.fn(),
              stop: vi.fn(),
            },
            webview: {
              open: vi.fn(),
              layout: vi.fn(),
              setShellObscured,
              close: closePreview,
              probeReadiness: vi.fn(),
            },
          },
        });
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Eli", "Software Engineer");

        act(() => button("Launch workspace").click());
        const input = container.querySelector<HTMLInputElement>("#manager-message")!;

        act(() => setInput(input, "Keep this draft while I edit the team."));

        await act(async () => {
          button("Team setup").click();
          await Promise.resolve();
        });

        expect(container.querySelector(".team-setup h1")?.textContent).toBe("Project team");
        expect(button("Project Chat")).not.toBeNull();
        expect(button("Return to workspace")).not.toBeNull();
        expect(setShellObscured).toHaveBeenCalledWith(true);
        expect(closePreview).toHaveBeenCalledWith("project-1");

        act(() => button("Project Chat").click());
        expect(setShellObscured).toHaveBeenLastCalledWith(true);
        expect(
          container.querySelector<HTMLInputElement>("#manager-message")?.value,
        ).toBe("Keep this draft while I edit the team.");

        // ADR-409: on team setup the top bar raises no view, and its Chat goes back to the conversation and its draft.
        await act(async () => {
          button("Team setup").click();
          await Promise.resolve();
        });
        expect(container.querySelectorAll("[aria-label='Project navigation'] [aria-selected='true']")).toHaveLength(0);
        expect([viewPill("Chat").disabled, viewPill("Chat").tabIndex]).toEqual([false, 0]);
        act(() => viewPill("Chat").click());
        expect(container.textContent).not.toContain("Return to workspace");
        expect(viewPill("Chat").getAttribute("aria-selected")).toBe("true");
        expect(container.querySelector<HTMLInputElement>("#manager-message")?.value).toBe("Keep this draft while I edit the team.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not expose writable consultant or manager-consultant channels", async () => {
        renderCockpit();
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Codex", "Software Engineer");

        act(() => button("Launch workspace").click());

        expect(container.textContent).not.toContain("Manager ↔ Consultant");
        expect(container.textContent).not.toContain("maya-codex");
        expect(button("Project Chat")).not.toBeNull();
        expect(container.querySelector("#manager-message")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("projects the canonical manager-member exchange into Project Chat", async () => {
        renderCockpit({
          projection: projection(
            [managerMessage, approval],
            teamConversationMessages,
          ),
        });
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Eli", "Software Engineer");

        act(() => button("Launch workspace").click());

        expect(container.textContent).toContain(
          "I’ve assigned the next task to Eli.",
        );
        // ADR-282: subagent reports to the Agent stay out of the default conversation.
        expect(container.textContent).not.toContain(
          "I finished this task and sent the result to Maya.",
        );
        expect(container.textContent).not.toContain(
          "the HTML implementation is ready for review.",
        );
        expect(container.textContent).not.toContain(
          "Project Lead verified ITEM-1 with committed evidence.",
        );
        expect(container.textContent).toContain("Maya");
        expect(container.textContent).toContain("Eli");
        expect(container.textContent).not.toContain("Work item item-1");
        expect(container.textContent).not.toContain("Update to Maya");
        expect(container.textContent).not.toContain("Promote");
        expect(container.querySelector("#manager-message")).not.toBeNull();

        act(() => button("Technical details").click());
        expect(container.textContent).toContain(
          "Project Lead verified ITEM-1 with committed evidence.",
        );
        // Technical details still shows the whole team's traffic.
        expect(container.textContent).toContain(
          "Progress: the HTML implementation is ready for review.",
        );
        expect(container.textContent).toContain("Agent delegation · Build the requested outcome");
        expect(container.textContent).toContain("Update to Maya · Build the requested outcome");
        expect(container.textContent).not.toContain("Work item ITEM-1");
        expect(container.textContent).toContain("Promote");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/121/131/157/ADR-282: Project Chat shows each typed report addressed to the human without legacy result inference", async () => {
        const source = teamConversationMessages.find((message) => message.body.startsWith("Candidate result submitted: "))!;
        const reports: MessageEntry[] = ["Checks failed; the candidate still needs correction.", "Checks were not run for this follow-up submission."].map((summary, index) => ({
          ...source,
          eventId: `event-task-report-${index}`,
          messageId: `message-task-report-${index}`,
          body: "Candidate result submitted: APPROVE. Independent review passed. Task ID: task:opaque-id",
          taskUpdate: {
            kind: "submission",
            audience: "human",
            workItemId: "ITEM-1",
            workItemTitle: "Build the requested outcome",
            summary,
          },
        }));
        const toAgent = { ...reports[0]!, eventId: "event-task-report-agent", messageId: "message-task-report-agent",
          taskUpdate: { ...reports[0]!.taskUpdate!, audience: undefined, summary: "Reported only to the Agent." } } as MessageEntry;
        renderCockpit({ projection: projection([managerMessage], [...reports, toAgent]) });
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Eli", "Software Engineer");

        act(() => button("Launch workspace").click());
        await act(async () => { await vi.dynamicImportSettled(); });
        const updates = container.querySelectorAll(".task-update");
        expect(updates).toHaveLength(2);
        expect(updates[0]!.textContent).toContain(reports[0]!.taskUpdate!.summary);
        expect(updates[1]!.textContent).toContain(reports[1]!.taskUpdate!.summary);
        expect(updates[0]!.querySelector(".task-update__title")?.textContent).toBe("Build the requested outcome");
        expect(container.textContent).not.toContain("Reported only to the Agent.");
        expect(container.textContent).not.toContain("Independent review passed");
        expect(container.textContent).not.toContain("task:opaque-id");
        expect(container.querySelector(".delivered-files-card")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the project conversation continuously available", async () => {
        renderCockpit({
          projection: projection(
            [managerMessage, approval],
            teamConversationMessages.slice(0, 2),
          ),
        });
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Eli", "Software Engineer");

        act(() => button("Launch workspace").click());
        expect(container.textContent).toContain("assigned the next task to Eli.");
        expect(container.textContent).not.toContain("Minimize");
        expect(container.textContent).not.toContain("is minimized");
        expect(container.querySelector("#manager-message")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("sends user input only through the existing Project Lead command port", async () => {
        const sendMessage = vi.fn().mockResolvedValue(true);
        renderCockpit({ commands: commands({ sendMessage }) });
        await addAgent("manager", "Maya", "Project Manager");

        act(() => button("Launch workspace").click());
        const input = container.querySelector<HTMLInputElement>("#manager-message")!;

        act(() => setInput(input, "What is the current plan?"));
        await act(async () => {
          button("Send").click();
          await Promise.resolve();
        });
        expect(sendMessage).toHaveBeenCalledWith("What is the current plan?");
        expect(input.value).toBe("");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-35/PM-134 keeps ordinary Manager sending gated while allowing direct-command drafts", () => {
        const commandSet = commands();
        const startingProjection: ProjectCockpitProjection = {
          ...projection([]),
          workspaceTeam: { manager: connectedWorkspaceManager, consultants: [] },
          managerCommunication: {
            state: "starting",
            observedAt: "2026-08-20T17:00:00.000Z",
          },
        };
        renderCockpit({
          projection: startingProjection,
          commands: commandSet,
          initialWorkspacePresentation: workspacePresentation,
        });
        expect(container.textContent).toContain("Starting Maya's runtime");
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);

        act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("#manager-message")!, "Ordinary Manager question"));
        expect(button("Send").disabled).toBe(true);

        renderCockpit({
          projection: {
            ...startingProjection,
            managerCommunication: {
              state: "ready",
              observedAt: "2026-08-20T17:00:01.000Z",
            },
          },
          commands: commandSet,
          initialWorkspacePresentation: workspacePresentation,
        });
        expect(container.textContent).not.toContain("Maya is ready");
        expect(container.querySelector("#manager-communication-status")).toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not auto-open status, work, or output views", async () => {
        renderCockpit();
        await addAgent("manager", "Maya", "Project Manager");

        act(() => button("Launch workspace").click());
        expect(container.textContent).not.toContain("62%");
        expect(container.textContent).not.toContain("1 check(s) outstanding");
        expect(container.textContent).not.toContain("No verified delivery yet");
        expect(container.textContent).not.toContain("status-report.md");
        expect(container.textContent).not.toContain("Evidence backed");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps projected work details out of the always-on conversation shell", async () => {
        renderCockpit();
        await addAgent("manager", "Maya", "Project Manager");
        await addAgent("consultant", "Eli", "Software Engineer");

        act(() => button("Launch workspace").click());
        expect(container.querySelector('[data-item="item-1"]')).toBeNull();
        expect(container.querySelector("[data-testid='item-slide-over']")).toBeNull();
        expect(container.querySelector("#manager-message")).not.toBeNull();
        expect(container.textContent).toContain("Project Chat");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  // "live cockpit binding behind the mock presentation"
  {
    await assertUICase("ADR-300/UI-159: live Changes cards read through the production lazy client and never request a merge", async () => {
      const team = { manager: workspaceManager, consultants: [workspaceConsultant] };
      const change = gitChangeFixture();
      const resume = new ProjectResumeStore(window.localStorage);
      resume.selectProject("project-1");
      resume.markProjectResumed("project-1", "instance-1");
      resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
      const candidatePath = `/projects/project-1/workspace/candidates/${encodeURIComponent(change.candidateId)}`;
      const fetchPort = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => new URL(String(input)).pathname === `${candidatePath}/changes`
        ? Response.json(gitChangesSummaryFixture()) : new Response(null, { status: 404 }));
      vi.stubGlobal("fetch", fetchPort);
      const dispatch = vi.fn(), postMessage = vi.fn();
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "workspace-human-session",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }}
        clientFactory={() => ({ load: vi.fn().mockResolvedValue({ ...projection([managerMessage]), workspaceTeam: team, gitChanges: [change] }),
          dispatch, postMessage, watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>(resolve => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          })),
        })}
      />); await vi.dynamicImportSettled(); });
      await vi.waitFor(() => expect(button("Show changed files").disabled).toBe(false));
      await act(async () => { button("Show changed files").click(); await vi.dynamicImportSettled(); });
      await vi.waitFor(() => expect(container.querySelector(".git-changes-card__summary")?.textContent).toContain("4 files changed"));
      const candidateReads = fetchPort.mock.calls.map(([url]) => new URL(String(url)).pathname).filter(path => path.startsWith(candidatePath));
      expect(candidateReads).toEqual([`${candidatePath}/changes`]);
      expect(fetchPort.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159/UI-172/UI-173/FR-REMOTE-003: the live cockpit's clients load on first use: the project's artifacts from the Artifacts menu (ADR-407), and remote machines", async () => {
      const team = { manager: workspaceManager, consultants: [] };
      const resume = new ProjectResumeStore(window.localStorage);
      resume.selectProject("project-1");
      resume.markProjectResumed("project-1", "instance-1");
      resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
      const market = { id: "report:memory:market", type: "research", title: "Market research", mediaType: "text/markdown", version: 1, savedBy: "agent",
        savedAt: "2026-10-06T09:00:00.000Z", cite: "Artifacts/report:memory:market" };
      const fetchPort = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/projects/project-1/artifact-reviews") return Response.json({ assets: [], candidates: [], version: 0 });
        if (url.pathname === "/projects/project-1/artifacts") {
          const type = url.searchParams.get("type");
          return Response.json({ artifacts: type === null || type === "research" ? [market] : [],
            counts: { input: 0, design: 0, research: 1, asset: 0, deliverable: 0, evidence: 0 } });
        }
        if (url.pathname === "/runtime/remote-workers") return Response.json({ workers: [] });
        if (url.pathname === "/runtime/remote-workers/sharing-profiles") return Response.json({ profiles: [] });
        return new Response(null, { status: 404 });
      });
      vi.stubGlobal("fetch", fetchPort);
      const paths = () => fetchPort.mock.calls.map(([url]) => new URL(String(url)).pathname);
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "workspace-human-session",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }}
        clientFactory={() => ({ load: vi.fn().mockResolvedValue({ ...projection([managerMessage]), workspaceTeam: team }),
          dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>(resolve => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          })),
        })}
      />); await vi.dynamicImportSettled(); });
      // Nothing about remote machines or the project's artifacts is read until the human opens them.
      expect(paths().filter((path) => path.startsWith("/runtime/remote-workers") || path.includes("/artifacts"))).toEqual([]);
      // The Code step lists files only; the artifacts open from the menu bar.
      await act(async () => { button("Code").click(); await vi.dynamicImportSettled(); });
      expect(container.querySelector(".project-artifacts")).toBeNull();
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("[role='menubar'] > button")].find(({ textContent }) => textContent === "Artifacts")!.click();
        await vi.dynamicImportSettled();
      });
      const research = () => container.querySelector<HTMLButtonElement>("[role='menu'] [aria-label='Research, 1 artifact']");
      await vi.waitFor(() => expect(research()).not.toBeNull());
      await act(async () => { research()!.click(); await vi.dynamicImportSettled(); });
      await vi.waitFor(() => expect(document.querySelector("dialog.project-artifacts ul")?.textContent).toContain("Market research"));
      // Opening the menu reads the counts; only the type chosen reads its page.
      expect(fetchPort.mock.calls.map(([url]) => new URL(String(url))).filter(({ pathname }) => pathname === "/projects/project-1/artifacts")
        .map(({ searchParams }) => searchParams.get("type"))).toEqual([null, "research"]);
      await act(async () => document.querySelector<HTMLButtonElement>("dialog.project-artifacts button[aria-label='Close']")!.click());
      // Opening the menu does not load asset data. The dedicated action must work even with no previous screen designs.
      expect(paths()).not.toContain("/projects/project-1/artifact-reviews");
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("[role='menubar'] > button")].find(({ textContent }) => textContent === "Artifacts")!.click();
        await vi.dynamicImportSettled();
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[role='menu'] [aria-label='Assets']")!.click();
        await vi.dynamicImportSettled();
      });
      await vi.waitFor(() => expect(container.querySelector(".ar-workspace")?.textContent).toContain("What would you like to create?"));
      expect(paths().filter(path => path.endsWith("/artifact-reviews"))).toHaveLength(1);
      await act(async () => container.querySelector<HTMLButtonElement>(".ar-workspace [aria-label='Close Design mode']")!.click());
      // The rail opens the same library without routing through the menu.
      await act(async () => {
        container.querySelector<HTMLButtonElement>(".factory-rail [data-tip='Assets']")!.click();
        await vi.dynamicImportSettled();
      });
      await vi.waitFor(() => expect(container.querySelector(".ar-workspace")?.textContent).toContain("What would you like to create?"));
      await act(async () => container.querySelector<HTMLButtonElement>(".ar-workspace [aria-label='Close Design mode']")!.click());
      await act(async () => { button("Settings").click(); await vi.dynamicImportSettled(); });
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("[role='tab']")].find(({ textContent }) => textContent === "Remote machines")!.click();
        await vi.dynamicImportSettled();
      });
      await vi.waitFor(() => expect(paths()).toContain("/runtime/remote-workers"));
      expect(paths()).toContain("/runtime/remote-workers/sharing-profiles");
    }, { before: [scenarioFixture0], after: [() => vi.unstubAllGlobals(), scenarioFixture1] });

    await assertUICase("PM-134/UI-169 live replies retain the quoted message and exact Task through authenticated delivery", async () => {
      const team = { manager: workspaceManager, consultants: [workspaceConsultant] };
      const task = { workItemId: "task-live-reply", expectedVersion: 12, key: "TASK-12", title: "Repair the import", mode: "continue" };
      const report: MessageEntry = { ...teamConversationMessages.at(-1)!, messageId: "live-blocked-report", eventId: "live-blocked-event",
        taskUpdate: { kind: "blocked", audience: "human", workItemId: task.workItemId, workItemTitle: task.title, summary: "The import needs your direction." } };
      const resume = new ProjectResumeStore(window.localStorage);
      resume.selectProject("project-1");
      resume.markProjectResumed("project-1", "instance-1");
      resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
      const fetchPort = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (new URL(String(input)).pathname !== "/phase10/projects/project-1/commands") return new Response(null, { status: 404 });
        if (init?.method === "POST") return Response.json({ commandId: "live-reply-command", receipts: [
          { clientRef: "followup", action: "consultantResponse", workItemId: task.workItemId, status: "committed" },
        ] });
        return Response.json({ projectId: "project-1", projectRevision: 7, active: true, team, jira: { items: [] }, requirementSets: [], plans: [],
          followupTargetsComplete: true, followupTargets: [{ agentId: workspaceConsultant.id, tasks: [task], defaultTaskId: task.workItemId }] });
      });
      vi.stubGlobal("fetch", fetchPort);
      const postMessage = vi.fn();
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "workspace-human-session",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }}
        clientFactory={() => ({ load: vi.fn().mockResolvedValue({ ...projection([], [report]), workspaceTeam: team }),
          dispatch: vi.fn(), postMessage, watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          })),
        })}
      />); await vi.dynamicImportSettled(); });
      await act(async () => button("Reply").click());
      const input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
      act(() => setTextArea(input, "Continue the original Task."));
      await act(async () => { button("Send").click(); await vi.dynamicImportSettled(); });
      await vi.waitFor(() => expect(input.value).toBe(""));
      const sent = fetchPort.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(sent).toHaveLength(1);
      expect(new Headers(sent[0]![1]?.headers).get("x-orchestra-session")).toBe("workspace-human-session");
      expect(JSON.parse(String(sent[0]![1]?.body))).toMatchObject({ projectRevision: 7, replyToMessageId: report.messageId,
        decision: { kind: "conversation", reply: "Continue the original Task.", consultantResponses: [
          { clientRef: "followup", agentId: workspaceConsultant.id, workItemId: task.workItemId, expectedVersion: 12 },
        ] } });
      expect(postMessage).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("DIAGNOSTICS/UI-171: a live plan decision records its start, the plan's refusal with its request coordinates, and its completion", async () => {
      await import("../PlanWorkspace.js");
      await import("../WorkHierarchyView.js");
      const team = { manager: workspaceManager, consultants: [workspaceConsultant] };
      const resume = new ProjectResumeStore(window.localStorage);
      resume.selectProject("project-1");
      resume.markProjectResumed("project-1", "instance-1");
      resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
      const playbooks = [{ id: "game", title: "Game", summary: "Design, prototype, build and polish a game.", phases: ["Planning"], phaseIds: ["phase-0"] }];
      let refuse = true;
      const fetchPort = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => new URL(String(input)).pathname !== "/projects/project-1/plan/edits"
        ? new Response(null, { status: 404 })
        : refuse ? new Response(JSON.stringify({ code: "PLAN_VERSION_CONFLICT", title: "The plan changed" }), { status: 409,
          headers: { "content-type": "application/problem+json", "x-request-id": "request-plan-1", "x-correlation-id": "correlation-plan-1" } })
          : Response.json({ accepted: true, version: 1 }, { status: 202 }));
      vi.stubGlobal("fetch", fetchPort);
      const record = vi.fn(async (_event: object) => ({ diagnosticId: "diagnostic-plan-1" }));
      const load = vi.fn().mockResolvedValue({ ...projection([]), workspaceTeam: team,
        workHierarchy: { asOfPosition: "jira:1", truncated: false, items: [], blankPlan: blankWorkPlan(), playbooks } });
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "workspace-human-session",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }}
        diagnostics={{ record, reveal: vi.fn() }}
        clientFactory={() => ({ load, dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>(resolve => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        })) })}
      />); await vi.dynamicImportSettled(); });
      const flush = async () => act(async () => { await vi.dynamicImportSettled(); });
      await act(async () => viewPill("Plan").click()); await flush(); await flush();
      // Plan mode opens on the mind map before a plan exists; the blank plan is on its Phases tab.
      await act(async () => button("Phases").click()); await flush(); await flush();
      /** Starts the blank plan from the Game template. */
      const startFromGame = async () => {
        await act(async () => button("Start from a template").click());
        await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Start from a template"] [role="menuitem"]')!.click(); await vi.dynamicImportSettled(); });
      };
      await startFromGame();
      await vi.waitFor(() => expect(container.textContent).toContain("Orchestra could not record that plan decision."));
      const commandRecords = () => record.mock.calls.map(([event]) => event as { readonly code: string; readonly operationId?: string })
        .filter(({ code }) => code.startsWith("APP_PROJECT_COMMAND_"));
      const [started, failed] = commandRecords();
      expect(started).toEqual({ code: "APP_PROJECT_COMMAND_STARTED", severity: "info", operationId: expect.any(String) });
      // The failure names the plan's own refusal and the request coordinates that find the sidecar's records.
      expect(failed).toEqual({ code: "APP_PROJECT_COMMAND_FAILED", severity: "error", operationId: started!.operationId,
        reasonCode: "PLAN_VERSION_CONFLICT", requestId: "request-plan-1", correlationId: "correlation-plan-1" });
      expect(container.textContent).toContain("diagnostic-plan-1");
      // Retrying the same decision reuses its idempotency key, and its completion is recorded.
      refuse = false;
      await startFromGame();
      await vi.waitFor(() => expect(commandRecords().at(-1)).toEqual({ code: "APP_PROJECT_COMMAND_COMPLETED", severity: "info", operationId: started!.operationId }));
      expect(commandRecords().map(({ code }) => code)).toEqual(["APP_PROJECT_COMMAND_STARTED", "APP_PROJECT_COMMAND_FAILED",
        "APP_PROJECT_COMMAND_STARTED", "APP_PROJECT_COMMAND_COMPLETED"]);
      const sent = fetchPort.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)) as { idempotencyKey: string });
      expect(sent.map(({ idempotencyKey }) => idempotencyKey)).toEqual([started!.operationId, started!.operationId]);
      expect(JSON.stringify(record.mock.calls)).not.toContain("Game");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157/UI-151: a live Plan Version decision reaches the service through the WebView's fetch and reloads", async () => {
      const team = { manager: workspaceManager, consultants: [workspaceConsultant] };
      const resume = new ProjectResumeStore(window.localStorage);
      resume.selectProject("project-1");
      resume.markProjectResumed("project-1", "instance-1");
      resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
      const planReview = { planId: "plan-1", aggregateVersion: 2, contentHash: "a".repeat(64), actionHash: "b".repeat(64),
        version: { id: "plan-version-2", ordinal: 2, parentVersionId: "plan-version-1", proposedAt: NOW,
          requirementSetBinding: { requirementSetId: "requirements-1", requirementSetVersionId: "requirements-version-1",
            requirementSetOrdinal: 1, requirementSetContentHash: `sha256:${"c".repeat(64)}` },
          content: { templateKind: "managerAuthored", templateVersion: "managerAuthored-v1",
            milestones: [{ milestoneId: "iteration-1", title: "Delivery", featureIds: ["feature-1"] }],
            features: [{ featureId: "feature-1", milestoneId: "iteration-1", title: "Owned outcome", assignedAgentId: workspaceConsultant.id,
              assignedAgentName: workspaceConsultant.name, taskIds: ["task-1"] }],
            tasks: [{ taskId: "task-1", taskKey: "PLAN-1", featureId: "feature-1", title: "Owned outcome", requirementKeys: ["FR-1"],
              acceptanceCriterionKeys: ["AC-1"], evidenceRequirements: ["Focused evidence"] }],
            assumptions: [], openQuestions: [], risks: [] } } } as unknown as PlanReviewProjection;
      // The desktop WebView's fetch: called as another object's method, it throws before any request.
      const { urls, inits } = stubBrowserFetch(() => Response.json({ accepted: true }, { status: 202 }));
      const load = vi.fn().mockResolvedValue({ ...projection([]), workspaceTeam: team, planReview });
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "workspace-human-session",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }}
        clientFactory={() => ({ load, dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>(resolve => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        })) })}
      />); await vi.dynamicImportSettled(); });
      await vi.waitFor(() => expect(container.textContent).toContain("Accept plan"));
      const loads = load.mock.calls.length;
      await act(async () => { button("Accept plan").click(); await vi.dynamicImportSettled(); });
      // Other panes read through the same fetch; the decision is the one POST.
      const posted = () => urls.flatMap((url, index) => inits[index]?.method === "POST" ? [{ url, init: inits[index] }] : []);
      await vi.waitFor(() => expect(posted()).toHaveLength(1));
      expect(new URL(posted()[0]!.url).pathname).toBe("/projects/project-1/plans/plan-1/versions/plan-version-2/accept");
      expect(new Headers(posted()[0]!.init?.headers).get("x-orchestra-session")).toBe("workspace-human-session");
      await vi.waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(loads));
      expect(container.textContent).not.toContain("Orchestra could not commit that Plan Version decision");
    }, { before: [scenarioFixture0], after: [() => vi.unstubAllGlobals(), scenarioFixture1] });

    await assertUICase("P10GIT-01/P10OUTSEAL-01/UI-160: default Code client lazily exposes current folder files and authenticated commit snapshots", async () => {
        const team = { manager: workspaceManager, consultants: [] };
        const resume = new ProjectResumeStore(window.localStorage);
        resume.selectProject("project-1");
        resume.markProjectResumed("project-1", "instance-1");
        resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
        const commit = "a".repeat(40);
        const folderRevision = `folder:${"f".repeat(64)}`;
        const fetchPort = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname === "/projects/project-1/workspace/branches") return Response.json({
            branches: [{ name: "main", kind: "integrated", commitSha: commit }],
          });
          if (url.pathname === "/projects/project-1/workspace/folder/tree") return Response.json({
            commitSha: folderRevision, entries: [{ path: "human.txt", kind: "file", objectId: "b".repeat(64), sizeBytes: 21 }],
          });
          if (url.pathname === "/projects/project-1/workspace/folder/file") return new Response("Uncommitted human text", {
            headers: { "content-type": "application/octet-stream" },
          });
          if (url.pathname.endsWith("/folder/search")) return Response.json({
            workspaceRevision: folderRevision, kind: "files", query: url.searchParams.get("query"), results: [{ kind: "file", relativePath: "human.txt", name: "human.txt" }],
            truncated: false, coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true },
          });
          if (url.pathname.endsWith("/workspace/search")) return Response.json({
            workspaceRevision: commit, kind: "files", query: url.searchParams.get("query"), results: [{ kind: "file", relativePath: "README.md", name: "README.md" }],
            truncated: false, coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true },
          });
          if (url.pathname.endsWith("/workspace/history")) return Response.json({ revision: commit, path: "README.md", offset: 0,
            entries: [{ commitSha: commit, subject: "Visible repository commit", author: "Fixture", committedAt: NOW }],
          });
          if (url.pathname.endsWith(`/history/${commit}/diff`)) return Response.json({ revision: commit, commitSha: commit, path: "README.md",
            patch: "diff --git a/README.md b/README.md\nnew file mode 100644\n--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+Visible committed text\n",
          });
          if (url.pathname === "/projects/project-1/workspace/tree") return new Response(JSON.stringify({
            commitSha: commit, entries: [{ path: "README.md", kind: "file", objectId: "b".repeat(40), sizeBytes: 21 }],
          }), { headers: { "content-type": "application/json" } });
          if (url.pathname === "/projects/project-1/workspace/file") return new Response("Pinned workspace text", {
            headers: { "content-type": "application/octet-stream" },
          });
          return new Response(null, { status: 404 });
        });
        vi.stubGlobal("fetch", fetchPort);

        const workspaceRequests = () => fetchPort.mock.calls.filter(([url]) => String(url).includes("/workspace/"));
        const outputRead = vi.fn();
        await act(async () => root.render(<LiveProjectCockpit
          bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "workspace-human-session",
            contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
          notifications={{ presentAttention: vi.fn() }}
          outputFileClientFactory={() => ({ read: outputRead })}
          clientFactory={() => ({ load: vi.fn().mockResolvedValue({ ...projection([]), workspaceTeam: team }),
            dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            })),
          })}
        />));
        expect(workspaceRequests()).toHaveLength(0);
        await act(async () => { button("Code").click(); await vi.dynamicImportSettled(); });
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(container.querySelector('[role="treeitem"][aria-label="human.txt"]')).not.toBeNull(); });
        expect(container.querySelector('[role="treeitem"][aria-label="README.md"]')).toBeNull();
        await act(async () => { container.querySelector<HTMLElement>('[role="treeitem"][aria-label="human.txt"]')!.click();
          await vi.dynamicImportSettled(); });
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(await editorText()).toBe("Uncommitted human text"); });
        // ADR-387: a current file reads as it is now, by path alone, and opens for editing.
        expect(container.querySelector(".project-code-workspace__mode")?.textContent).toBe("Current files");
        expect(workspaceRequests()).toHaveLength(3);
        const [folderUrl, folderRequest] = workspaceRequests().find(([url]) => new URL(String(url)).pathname.endsWith("/folder/file"))!;
        expect([...new URL(String(folderUrl)).searchParams.entries()]).toEqual([["path", "human.txt"]]);
        expect(new Headers(folderRequest?.headers).get("x-orchestra-session")).toBe("workspace-human-session");

        expect(workspaceRequests().some(([url]) => new URL(String(url)).pathname.endsWith("/workspace/tree"))).toBe(false);
        const picker = container.querySelector<HTMLSelectElement>('[aria-label="Code branch revision"]')!;
        await act(async () => {
          picker.value = projectWorkspaceBranchKey({ name: "main", kind: "integrated", commitSha: commit });
          picker.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(container.querySelector('[role="treeitem"][aria-label="README.md"]')).not.toBeNull(); });
        await act(async () => { container.querySelector<HTMLElement>('[role="treeitem"][aria-label="README.md"]')!.click();
          await vi.dynamicImportSettled(); });
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(await editorText()).toBe("Pinned workspace text"); });
        expect(workspaceRequests()).toHaveLength(5);
        const [fileUrl, request] = workspaceRequests().find(([url]) => new URL(String(url)).pathname.endsWith("/workspace/file"))!;
        expect(new URL(String(fileUrl)).searchParams.get("commit")).toBe(commit);
        expect(new URL(String(fileUrl)).searchParams.get("path")).toBe("README.md");
        expect(new Headers(request?.headers).get("x-orchestra-session")).toBe("workspace-human-session");
        await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((tab) => tab.textContent?.includes("Search"))!.click());
        const searchInput = container.querySelector<HTMLInputElement>('[aria-label="Search project code"]')!;
        expect(searchInput.disabled).toBe(false);
        act(() => setInput(searchInput, "README"));
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(container.querySelector(".project-code-search__list")?.textContent).toContain("README.md"); });
        expect(container.querySelector(".project-code-search__results header")?.textContent).toContain(`main · integrated · ${commit.slice(0, 8)}`);
        const selectedSearch = workspaceRequests().find(([url]) => new URL(String(url)).pathname.endsWith("/workspace/search"))!;
        expect(new URL(String(selectedSearch[0])).searchParams.get("commit")).toBe(commit);
        await act(async () => container.querySelector<HTMLButtonElement>(".project-code-search__list button")!.click());
        expect(container.querySelector('.project-code-workspace [aria-selected="true"]')?.textContent).toContain("README.md");
        act(() => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.includes("Search"))!.click());
        act(() => {
          const select = container.querySelector<HTMLSelectElement>('[aria-label="Code branch revision"]')!;
          select.value = "folder"; select.dispatchEvent(new Event("change", { bubbles: true }));
          setInput(container.querySelector<HTMLInputElement>('[aria-label="Search project code"]')!, "human");
        });
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(container.querySelector(".project-code-search__list")?.textContent).toContain("human.txt"); });
        expect(container.querySelector(".project-code-search__list")?.textContent).not.toContain("README.md");
        act(() => setInput(container.querySelector<HTMLInputElement>('[aria-label="Search project code"]')!, ""));
        await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((tab) => tab.textContent?.includes("README.md"))!.click());
        await act(async () => button("Show right panel").click());
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(container.querySelector(".project-commit-history")?.textContent).toContain("Visible repository commit"); });
        await act(async () => container.querySelector<HTMLButtonElement>(".project-commit-history__list button")!.click());
        await vi.waitFor(async () => { await act(async () => Promise.resolve());
          expect(await editorText()).toBe("Pinned workspace text"); });
        expect(container.querySelector(".git-diff-view")).toBeNull();
        expect(container.querySelectorAll('.project-code-workspace [role="tab"]')).toHaveLength(3);
        const forwarded = workspaceRequests().filter(([url]) => /\/search|\/history/u.test(String(url)));
        expect(forwarded).toHaveLength(3);
        for (const [, init] of forwarded) expect(new Headers(init?.headers).get("x-orchestra-session")).toBe("workspace-human-session");
        expect(outputRead).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

    await assertUICase("P10UX-46/UI-159/REQ-112: continuity inspection loads the exact authenticated audit only on demand", async () => {
        const team = { manager: workspaceManager, consultants: [] };
        const resume = new ProjectResumeStore(window.localStorage);
        resume.selectProject("project-1");
        resume.markProjectResumed("project-1", "instance-1");
        resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
        const task = hierarchyItem({ id: "task:one", key: "TASK-1", level: "task", title: "Bounded audit task" });
        const fetchPort = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 404 }));
        vi.stubGlobal("fetch", fetchPort);

        const auditRequests = () => fetchPort.mock.calls.filter(([url]) => String(url).includes("/working-set-audit"));
        const dispatch = vi.fn();
        const postMessage = vi.fn();
        await act(async () => root.render(<LiveProjectCockpit
          bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "audit-human-session",
            contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
          notifications={{ presentAttention: vi.fn() }}
          clientFactory={() => ({
            load: vi.fn().mockResolvedValue({ ...projection([]), workspaceTeam: team,
              workHierarchy: { asOfPosition: "jira:42", truncated: false, items: [task] } }),
            dispatch, postMessage,
            watch: vi.fn(async (_projectId, _invalidate, signal) => new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            })),
          })}
        />));
        expect(auditRequests()).toHaveLength(0);
        await act(async () => button("Work").click());
        await act(async () => { await vi.dynamicImportSettled(); });
        // Raise the visible Task's detail tab: continuity lives on its own record.
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-work-item="task:one"] .work-tree__disclosure')!
            .click();
          await vi.dynamicImportSettled();
        });
        const details = container.querySelector<HTMLDetailsElement>(".work-hierarchy__details")!;

        act(() => details.querySelector("summary")!.click());
        expect(auditRequests()).toHaveLength(0);
        await act(async () => {
          button("Inspect continuity").click();
          await vi.dynamicImportSettled();
        });
        expect(auditRequests()).toHaveLength(1);
        const [url, init] = auditRequests()[0]!;
        expect(String(url)).toBe("http://127.0.0.1:49152/projects/project-1/tasks/task%3Aone/working-set-audit?limit=256");
        expect(init).toMatchObject({ method: "GET", cache: "no-store", credentials: "omit", redirect: "error",
          headers: { Accept: "application/json", "X-Orchestra-Session": "audit-human-session" } });
        expect(container.textContent).toContain("No retained working-set checkpoint exists for this Task.");
        fetchPort.mockImplementation(async () => new Response(JSON.stringify({ taskId: task.id, summary: "untrusted audit canary" }), { status: 200 }));
        await act(async () => button("Refresh continuity").click());
        expect(auditRequests()).toHaveLength(2);
        expect(container.textContent).toContain("Continuity audit could not be verified. No checkpoint details were shown.");
        expect(container.textContent).not.toContain("untrusted audit canary");
        expect(dispatch).not.toHaveBeenCalled();
        expect(postMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-35/NFR-UX-001/NFR-SUP-001: load failure retains diagnostic details and explicit styled recovery controls", async () => {
        const load = vi.fn().mockRejectedValue(new Error("COCKPIT_PROJECTION_INVALID"));
        const dispatch = vi.fn();
        const reveal = vi.fn();
        const client = { load, dispatch, postMessage: vi.fn(), watch: vi.fn() };
        await act(async () => {
          root.render(<LiveProjectCockpit
            bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/",
              sessionAuthorization: "session-authorization-value", contractVersion: "1.0.0",
              serviceVersion: "1.0.0", instanceId: "instance-1" }}
            notifications={{ presentAttention: vi.fn() }}
            diagnostics={{ record: vi.fn().mockResolvedValue({ diagnosticId: "diagnostic-load-1" }), reveal }}
            clientFactory={() => client}
          />);
        });
        expect(container.querySelector('[role="alert"] h1')?.textContent).toBe("Project unavailable");
        expect(container.querySelectorAll(".foundation__diagnostic")).toHaveLength(2);
        expect(container.textContent).toContain("APP_PROJECT_LOAD_FAILED");
        expect(container.textContent).toContain("diagnostic-load-1");
        expect(container.querySelectorAll(".foundation__actions button")).toHaveLength(2);
        expect(load).toHaveBeenCalledTimes(1);
        expect(dispatch).not.toHaveBeenCalled();
        await act(async () => button("Open diagnostics folder").click());
        expect(reveal).toHaveBeenCalledTimes(1);
        await act(async () => button("Try again").click());
        expect(load).toHaveBeenCalledTimes(2);
        expect(dispatch).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    for (const selected of ["selection", "recency", "native", "deleted-native", "unavailable-native", "stale-native"] as const) {
    await assertUICase(`ADR-301/302/UI-105: reopening restores ${selected} and defers older chat`, async () => {
      if (selected === "selection") new ProjectResumeStore(localStorage).selectProject("project-1");
      if (selected === "selection" || selected === "recency") localStorage.setItem("orchestra.rail.recentProjectIds", JSON.stringify(["deleted-project", "project-1"]));
      const navigation = new FakeProjectNavigation(selected === "deleted-native" ? "deleted-project" : "project-1");
      if (selected === "unavailable-native") navigation.read = async () => { throw new Error("Unavailable"); };
      let finishNavigation: ((id: string) => void) | undefined;
      if (selected === "native" || selected === "stale-native") navigation.read = vi.fn(() => new Promise<string>(resolve => { finishNavigation = resolve; }));
      const team = { manager: workspaceManager, consultants: [] };
      const registry: ProjectRegistryProjection = { id: "projects:user-owner", tenantId: "tenant-local", subjectId: "user-owner",
        version: 1, projects: [{ id: "project-1", name: "Project Alpha", organization: "Local", environment: "Development",
          dataClassification: "local", definitionSchemaVersion: 1, revision: 1, team, createdAt: NOW, updatedAt: NOW }] };
      const latest = { ...managerMessage, body: "Latest saved conversation after restarting" };
      const load = vi.fn().mockResolvedValue({ ...projection([latest]), workspaceTeam: team });
      const loadHistory = vi.fn(), activate = vi.fn(() => new Promise<void>(() => {})), postMessage = vi.fn();
      let finishRegistry: ((value: ProjectRegistryProjection) => void) | undefined;
      const readRegistry = vi.fn().mockImplementationOnce(() => new Promise<ProjectRegistryProjection>(resolve => { finishRegistry = resolve; }))
        .mockResolvedValue(registry);
      await act(async () => root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "new-instance" }}
        projectNavigation={navigation}
        notifications={{ presentAttention: vi.fn() }} clientFactory={() => ({ load, loadHistory, postMessage, dispatch: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) })}
        projectRegistryClientFactory={() => ({ load: readRegistry, activate, create: vi.fn(), importDefinition: vi.fn(), replaceTeam: vi.fn() })} />));
      if (selected === "selection" || selected === "recency") expect(container.querySelector<HTMLTextAreaElement>(".project-opening textarea")?.disabled).toBe(false);
      expect(container.querySelector(".factory-empty-project__card")).toBeNull();
      await act(async () => { finishRegistry!(registry); await vi.dynamicImportSettled(); });
      if (selected === "deleted-native" || selected === "unavailable-native") {
        expect(load).not.toHaveBeenCalled();
        expect(container.querySelector("#empty-project-title")?.textContent).toBe("Projects");
        expect(navigation.writes).toEqual([]);
        expect(activate).not.toHaveBeenCalled();
        return;
      }
      if (selected === "native" || selected === "stale-native") {
        expect(container.querySelector(".factory-empty-project__card")).toBeNull();
        expect(load).not.toHaveBeenCalled();
        if (selected === "stale-native") {
          await act(async () => root.render(<div>Another presentation</div>));
          await act(async () => { finishNavigation!("project-1"); });
          expect(load).not.toHaveBeenCalled();
          expect(navigation.writes).toEqual([]);
          expect(new ProjectResumeStore(localStorage).selectedProjectId()).toBeUndefined();
          return;
        }
        navigation.read = async () => "project-1";
        await act(async () => { finishNavigation!("project-1"); await vi.dynamicImportSettled(); });
      } else expect(navigation.reads).toBe(0);
      expect(navigation.writes).toEqual(["project-1"]);
      expect(load).toHaveBeenCalledWith("project-1", expect.any(AbortSignal), []);
      expect(load.mock.calls.every(call => call[0] === "project-1")).toBe(true);
      expect(new ProjectResumeStore(localStorage).selectedProjectId()).toBe("project-1");
      expect(container.textContent).toContain("Latest saved conversation after restarting");
      expect(container.querySelector(".factory-empty-project__card")).toBeNull();
      expect(loadHistory).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
      await act(async () => button("Resume").click());
      expect(activate).toHaveBeenCalledWith("project-1");
      expect(container.textContent).toContain("Latest saved conversation after restarting");
      expect(container.textContent).toContain("Resuming…");
      expect(container.querySelector(".factory-empty-project__card")).toBeNull();
      expect(loadHistory).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    }

    await assertUICases(["acknowledged", "retry", "redirect"], "UI-105/120: Resume and Send use the authorized room before full hydration: %s", async outcome => {
      const team = { manager: workspaceManager, consultants: [] }, registry = registryWithTeam(team);
      const store = new ProjectResumeStore(localStorage);
      store.savePresentation({ id: "project-1", revision: 1, team }, "auth-1",
        { screen: "workspace", workspaceLaunched: true, activeChannel: { kind: "team" }, activeViewFilter: "committed" });
      store.selectProject("project-1", "Project Alpha");
      const source = createHumanChatDraft();
      source.change("Send before work loads");
      const full: ProjectCockpitProjection = { ...projection([managerMessage]), workspaceTeam: team,
        managerCommunication: { state: "responding", observedAt: NOW },
        agentActivity: { asOfPosition: "observed:1", rosterCount: 1, activeAgentCount: 1,
          agents: [{ agent: workspaceManager, responsibility: "manager", status: "responding", activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false,
            control: { agentId: workspaceManager.id, agentAttemptId: "attempt:active", version: 1 } }] } };
      const snapshot = deferredSend<ProjectCockpitProjection>(), receipt = deferredSend<number>();
      const load = vi.fn().mockReturnValueOnce(snapshot.promise).mockResolvedValue(full);
      const activate = vi.fn().mockResolvedValue(undefined), postMessage = vi.fn().mockReturnValueOnce(receipt.promise).mockResolvedValue(8);
      const loadOpeningChat = vi.fn(async () => ({ messages: [], history: { hasEarlier: false }, controls: {
        channelId: full.selectedChannelId, channelVersion: 7, authorizationGeneration: full.scope.authorizationGeneration,
        state: activate.mock.calls.length ? "ready" as const : "resume" as const,
      } }));
      await act(async () => root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }} openingDraft={{ projectId: "project-1", source }}
        projectRegistryClientFactory={() => ({ ...teamRegistryClient(), load: async () => registry, activate })}
        clientFactory={() => ({ load, loadOpeningChat, postMessage, watch: vi.fn().mockResolvedValue(undefined), dispatch: vi.fn() })} />));
      expect(button("Send").disabled).toBe(true);
      await act(async () => button("Resume project").click());
      expect(activate).toHaveBeenCalledExactlyOnceWith("project-1");
      expect(load).toHaveBeenCalledTimes(1);
      expect(button("Send").disabled).toBe(false);
      await act(async () => { button("Send").click(); button("Send").click(); });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        projectId: "project-1", channelId: full.selectedChannelId, expectedVersion: 7, content: "Send before work loads",
      }), expect.any(AbortSignal));
      await act(async () => { snapshot.resolve(full); await vi.dynamicImportSettled(); });
      if (outcome !== "acknowledged") {
        await act(async () => { receipt.reject(new Error("response lost")); });
        expect(button("Stop and redirect").disabled).toBe(false);
        await act(async () => button(outcome === "retry" ? "Send" : "Stop and redirect").click());
        const [first, second] = postMessage.mock.calls.map(([command]) => command);
        expect(postMessage).toHaveBeenCalledTimes(2);
        expect(first.agentInput).toBeUndefined();
        if (outcome === "retry") expect(second).toEqual(first);
        else {
          expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
          expect(second.agentInput).toEqual({ mode: "redirect", agentId: workspaceManager.id, agentAttemptId: "attempt:active", expectedVersion: 1 });
        }
        return;
      }
      await act(async () => { button("Send").click(); source.change("Keep this new draft"); receipt.resolve(8); });
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(source.getSnapshot().draft).toBe("Keep this new draft");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["ready", "revoked"], "UI-105/120: an opening conversation and its draft survive only the authorized handoff %s", async outcome => {
      const team = { manager: workspaceManager, consultants: [] };
      const registry = registryWithTeam(team);
      const store = new ProjectResumeStore(localStorage);
      store.savePresentation({ id: "project-1", revision: 1, team }, "auth-1",
        { screen: "workspace", activeChannel: { kind: "agent", agentId: workspaceManager.id }, sidebarTab: "code" });
      const source = createHumanChatDraft();
      source.change("Started during bootstrap");
      const snapshot = deferredSend<ProjectCockpitProjection>();
      const firstMessage = { ...managerMessage, body: "First authorized conversation" };
      const full = { ...projection([{ ...managerMessage, body: "Reconciled conversation" }]), workspaceTeam: team };
      const loadOpeningChat = vi.fn(async (_id: string, _signal: AbortSignal) => ({ messages: [firstMessage], history: { hasEarlier: false } }));
      const load = vi.fn().mockReturnValueOnce(snapshot.promise).mockResolvedValue(full);
      const postMessage = vi.fn().mockResolvedValue(4), activate = vi.fn().mockResolvedValue(undefined);
      await act(async () => root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }}
        openingDraft={{ projectId: "project-1", source }}
        projectRegistryClientFactory={() => ({ ...teamRegistryClient(), load: async () => registry, activate })}
        clientFactory={() => ({ load, loadOpeningChat, postMessage, watch: vi.fn().mockResolvedValue(undefined), dispatch: vi.fn() })} />));
      const input = container.querySelector<HTMLTextAreaElement>(".project-opening textarea")!;
      expect(input.value).toBe("Started during bootstrap");
      expect(container.textContent).toContain(firstMessage.body);
      expect(loadOpeningChat).toHaveBeenCalledWith("project-1", expect.any(AbortSignal));
      expect(loadOpeningChat.mock.invocationCallOrder[0]).toBeLessThan(load.mock.invocationCallOrder[0]!);
      act(() => {
        input.focus(); setTextArea(input, "Keep typing here"); input.setSelectionRange(5, 11);
        button("Send").click();
      });
      expect(postMessage).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      if (outcome === "revoked") {
        await act(async () => snapshot.reject(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 403, headers: new Headers() })));
        expect(container.textContent).toContain("Project unavailable");
        expect(container.textContent).not.toContain(firstMessage.body);
        expect(container.querySelector("textarea")).toBeNull();
        expect(source.getSnapshot().draft).toBe("");
        return;
      }
      await act(async () => { snapshot.resolve(full); await vi.dynamicImportSettled(); });
      expect(loadOpeningChat.mock.calls[0]![1].aborted).toBe(true);
      expect(container.textContent).not.toContain(firstMessage.body);
      expect(container.textContent).toContain("Reconciled conversation");
      const live = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
      expect(live.value).toBe("Keep typing here");
      expect(document.activeElement).toBe(live);
      expect([live.selectionStart, live.selectionEnd]).toEqual([5, 11]);
      expect(button("Send").disabled).toBe(true);
      await act(async () => button("Resume project").click());
      expect(postMessage).not.toHaveBeenCalled();
      await act(async () => button("Send").click());
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: "project-1", content: "Keep typing here" }), expect.any(AbortSignal));
      expect(live.value).toBe("");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-105: opens a saved project's chat frame and local draft while the service read is pending", () => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => {
            values.set(key, value);
          },
          removeItem: (key) => {
            values.delete(key);
          },
        };
        new ProjectResumeStore(storage).selectProject("project-2");

        act(() => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={storage}
              clientFactory={() => ({
                load: vi.fn(

                  async () => await new Promise<ProjectCockpitProjection>(() => {}),
                ),
                dispatch: vi.fn(),
                postMessage: vi.fn(),
                watch: vi.fn(),
              })}
            />,
          );
        });

        expect(container.querySelector(".project-opening .factory-rail")).not.toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>(".project-opening textarea")?.disabled).toBe(false);
        expect(button("Send").disabled).toBe(true);
        expect(container.querySelector("[aria-label='Current project scope']")).toBeNull();
        expect(container.textContent).not.toContain("Scope indeterminate");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-105/PM-124/NFR-REL-001/NFR-UX-001: scopes restored-project recovery to the project and resumes only after an explicit click", async () => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => {
            values.set(key, value);
          },
          removeItem: (key) => {
            values.delete(key);
          },
        };
        const team = {
          manager: {
            id: "agent-maya",
            name: "Maya",
            role: "Project Manager",
            color: "#f49a91",
          },
          consultants: [],
        };
        const resume = new ProjectResumeStore(storage);
        resume.selectProject("project-2");
        resume.markProjectResumed("project-2", "instance-before-restart");
        resume.savePresentation(
          { id: "project-2", revision: 5, team },
          "auth-2",
          {
            screen: "workspace",
            workspaceLaunched: true,
            activeChannel: { kind: "team" },
            activeViewFilter: "committed",
          },
        );
        const restoredProjection: ProjectCockpitProjection = {
          ...projection([]),
          scope: {
            ...scope,
            projectId: "project-2",
            projectName: "Restored Project",
            authorizationGeneration: "auth-2",
          },
          projects: [
            { id: "project-1", name: "Project Alpha", attentionCount: 0 },
            { id: "project-2", name: "Restored Project", attentionCount: 0 },
          ],
          loadedProjectId: "project-2",
          registryVersion: 8,
          projectRevision: 5,
          workspaceTeam: team,
          agentActivity: {
            asOfPosition: "42",
            rosterCount: 1,
            activeAgentCount: 0,
            agents: [{
              agent: team.manager,
              responsibility: "manager",
              status: "ready",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
            }],
          },
        };
        const load = vi.fn().mockResolvedValue(restoredProjection);
        const activate = vi.fn().mockResolvedValue(undefined);
        const registry: ProjectRegistryProjection = {
          id: "projects:user-owner",
          tenantId: "tenant-local",
          subjectId: "user-owner",
          version: 8,
          projects: [{
            id: "project-2",
            name: "Restored Project",
            organization: "Local",
            environment: "Development",
            dataClassification: "local",
            definitionSchemaVersion: 1,
            team,
            revision: 5,
            createdAt: NOW,
            updatedAt: NOW,
          }],
        };
        const watch = vi.fn(
          async (
            _projectId: string,
            _onInvalidated: () => Promise<void>,
            signal: AbortSignal,
          ) =>
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        );

        const cockpit = (
          instanceId = "instance-1",
          serviceRecovering = false,
        ) => (
          <LiveProjectCockpit
            bootstrap={{
              serviceBaseUrl: "http://127.0.0.1:49152/",
              sessionAuthorization: "session-authorization-value",
              contractVersion: "1.0.0",
              serviceVersion: "1.0.0",
              instanceId,
            }}
            notifications={{ presentAttention: vi.fn() }}
            projectResumeStorage={storage}
            serviceRecovering={serviceRecovering}
            projectRegistryClientFactory={() => ({
              load: vi.fn().mockResolvedValue(registry),
              activate,
              create: vi.fn(),
              importDefinition: vi.fn(),
              replaceTeam: vi.fn(),
            })}
            clientFactory={() => ({
              load,
              dispatch: vi.fn(),
              postMessage: vi.fn(),
              watch,
            })}
          />
        );

        await act(async () => {
          root.render(cockpit());
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(load).toHaveBeenCalledWith("project-2", expect.any(AbortSignal), []);
        expect(container.textContent).toContain("Restored Project");

        act(() => button("Recents").click());
        expect(currentProjectResumeButton().title).toBe("Resume");
        expect(container.textContent).not.toContain("Leave paused");
        expect(container.querySelector(".cockpit__project-resume")).toBeNull();
        expect(container.textContent).not.toContain(
          "This project is open for inspection.",
        );
        expect(activate).not.toHaveBeenCalled();
        expect(button("Send").disabled).toBe(true);
        expect(button("Maya, Paused")).not.toBeNull();
        expect(container.querySelector('[data-agent-status="unavailable"]'))
          .not.toBeNull();

        act(() => button("Close recent projects").click());

        act(() => button("Team setup").click());
        expect(container.textContent).toContain(
          "Resume the project to use agent runtimes.",
        );
        expect(container.textContent).toContain("Unavailable · Project paused");
        expect(container.textContent).not.toContain("Needs connection");
        expect(button("Connect").disabled).toBe(true);
        expect(activate).not.toHaveBeenCalled();

        act(() => button("Project Chat").click());

        await act(async () => {
          button("Settings").click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.querySelector(".factory-settings__sidebar")).not.toBeNull();
        expect(container.querySelector(".factory-recents__resume")).toBeNull();
        expect(activate).not.toHaveBeenCalled();
        expect(resume.requiresExplicitResume("project-2", "instance-1")).toBe(true);

        await act(async () => {
          container.querySelector<HTMLButtonElement>(".factory-settings__back")!.click();
          await Promise.resolve();
        });

        expect(container.querySelector(".factory-settings__sidebar")).toBeNull();
        expect(container.querySelector(".cockpit__project-resume")).toBeNull();

        act(() => button("Recents").click());
        expect(container.querySelector(".factory-recents__resume")).not.toBeNull();
        expect(button("Send").disabled).toBe(true);
        expect(activate).not.toHaveBeenCalled();

        await act(async () => {
          currentProjectResumeButton().click();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(activate).toHaveBeenCalledTimes(1);
        expect(activate).toHaveBeenCalledWith("project-2");
        expect(container.textContent).not.toContain("Project paused");
        expect(button("Maya, Ready")).not.toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);
        expect(new ProjectResumeStore(storage).requiresExplicitResume(
          "project-2",
          "instance-1",
        ))
          .toBe(false);

        await act(async () => {
          root.render(cockpit("instance-2", true));
          await Promise.resolve();
          await Promise.resolve();
        });

        const recoveryBoundary = container.querySelector(
          ".cockpit__service-boundary",
        );
        expect(recoveryBoundary?.getAttribute("aria-busy")).toBe("true");
        expect(recoveryBoundary?.hasAttribute("inert")).toBe(true);

        act(() => button("Recents").click());
        expect(currentProjectResumeButton().title).toBe("Resume");
        expect(button("Send").disabled).toBe(true);
        expect(new ProjectResumeStore(storage).requiresExplicitResume(
          "project-2",
          "instance-2",
        ))
          .toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("loads server truth into the team-assembly screen", async () => {
        let observePerformance:
          | ((observation: CockpitPerformanceObservation) => void)
          | undefined;
        const recordDiagnostic = vi
          .fn()
          .mockResolvedValue({ diagnosticId: "diagnostic-performance-1" });
        const watch = vi.fn(
          async (
            _projectId: string,
            _onInvalidated: () => Promise<void>,
            signal: AbortSignal,
          ) =>
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        );
        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              diagnostics={{
                record: recordDiagnostic,
                reveal: vi.fn(),
              }}
              clientFactory={(_bootstrap, observer) => {
                observePerformance = observer;
                return {
                  load: vi.fn().mockResolvedValue(projection()),
                  dispatch: vi.fn(),
                  postMessage: vi.fn(),
                  watch,
                };
              }}
            />,
          );
          await Promise.resolve();
        });
        observePerformance?.({ kind: "openingChatLoaded", durationMs: 6, responseBytes: 1024 });
        observePerformance?.({
          kind: "projectionLoaded",
          durationMs: 18,
          responseBytes: 65_536,
        });
        observePerformance?.({
          kind: "invalidationBatch",
          invalidationCount: 6_000,
          reloadCount: 1,
        });
        observePerformance?.({
          kind: "feedConnection",
          state: "resumed",
        });
        await Promise.resolve();
        expect(container.querySelector(".team-setup h1")?.textContent).toBe("Project team");

        act(() => button("Recents").click());
        expect(container.textContent).toContain("Project Alpha");
        expect(recordDiagnostic).toHaveBeenCalledWith({
          code: "APP_PROJECT_PROJECTION_MEASURED",
          severity: "info",
          durationMs: 18,
          responseBytes: 65_536,
          operationId: expect.stringMatching(/^cockpit-/u),
        });
        expect(recordDiagnostic).toHaveBeenCalledWith({ code: "APP_PROJECT_OPENING_CHAT_MEASURED", severity: "info",
          durationMs: 6, responseBytes: 1024, operationId: expect.stringMatching(/^cockpit-/u) });
        expect(recordDiagnostic).toHaveBeenCalledWith({
          code: "APP_PROJECT_INVALIDATION_BATCH_MEASURED",
          severity: "info",
          invalidationCount: 6_000,
          reloadCount: 1,
          operationId: expect.stringMatching(/^cockpit-/u),
        });
        expect(recordDiagnostic).toHaveBeenCalledWith({
          code: "APP_LIVE_UPDATES_RESUMED",
          severity: "info",
          operationId: expect.stringMatching(/^cockpit-/u),
        });
        const operationIds = recordDiagnostic.mock.calls.map(call => call[0])
          .filter(record => ["APP_PROJECT_PROJECTION_MEASURED", "APP_PROJECT_OPENING_CHAT_MEASURED", "APP_PROJECT_INVALIDATION_BATCH_MEASURED", "APP_LIVE_UPDATES_RESUMED"].includes(record.code))
          .map(record => record.operationId);
        expect(new Set(operationIds).size).toBe(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-105/NFR-REL-001/003: a failed refresh preserves the workspace and stops old-generation reads until service recovery", async () => {
      const team = { manager: workspaceManager, consultants: [workspaceConsultant] };
      const resume = new ProjectResumeStore(window.localStorage);
      resume.selectProject("project-1"); resume.markProjectResumed("project-1", "instance-1");
      resume.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", workspacePresentation);
      const view = { ...projection([]), workspaceTeam: team };
      const load = vi.fn(async () => view), postMessage = vi.fn(), dispatch = vi.fn();
      const signals: AbortSignal[] = [], invalidations: (() => Promise<void>)[] = [];
      const watch = vi.fn(async (_projectId: string, invalidate: () => Promise<void>, signal: AbortSignal) => {
        signals.push(signal); invalidations.push(invalidate);
        return await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      });

      const factory = () => ({ load, postMessage, dispatch, watch });
      const registry = { ...teamRegistryClient(), activate: vi.fn(async (): Promise<void> => undefined) }, registryFactory = () => registry;
      let connection = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" };
      const disconnect = vi.fn(() => render(true));

      const render = (recovering: boolean) => root.render(<LiveProjectCockpit bootstrap={connection}
        notifications={{ presentAttention: vi.fn() }} clientFactory={factory} projectRegistryClientFactory={registryFactory}
        onServiceDisconnected={disconnect} serviceRecovering={recovering} />);
      await act(async () => { render(false); await vi.dynamicImportSettled(); });
      const input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;

      act(() => setTextArea(input, "Keep this unfinished question"));
      load.mockRejectedValueOnce(new Error("COCKPIT_TRANSPORT_FAILED"));
      connection = { ...connection, sessionAuthorization: "b".repeat(48) };
      await act(async () => render(false));
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("Keep this unfinished question");
      expect(container.textContent).not.toContain("Project unavailable");
      expect(input.closest("[inert]")).not.toBeNull();
      expect(signals.every(signal => signal.aborted)).toBe(true);
      const reads = load.mock.calls.length, watches = watch.mock.calls.length;
      await act(async () => { await invalidations[0]!(); render(true); button("Send").click(); });
      expect(load).toHaveBeenCalledTimes(reads); expect(watch).toHaveBeenCalledTimes(watches);
      expect(postMessage).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled();
      expect(input.value).toBe("Keep this unfinished question");
      let finishProjection: ((snapshot: typeof view) => void) | undefined;
      load.mockImplementationOnce(() => new Promise(resolve => { finishProjection = resolve; }));
      connection = { ...connection, instanceId: "instance-2", sessionAuthorization: "c".repeat(48) };
      await act(async () => render(false));
      expect(finishProjection).toBeDefined();
      expect(watch).toHaveBeenCalledTimes(watches);
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("Keep this unfinished question");
      await act(async () => finishProjection!(view));
      expect(watch).toHaveBeenCalledTimes(watches + 1);
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("Keep this unfinished question");
      expect(input.closest("[inert]")).toBeNull();
      expect(input.disabled).toBe(false);
      expect(button("Send").disabled).toBe(true);
      expect(resume.requiresExplicitResume("project-1", "instance-2")).toBe(true);
      expect(registry.activate).not.toHaveBeenCalled();
      const titleResume = container.querySelector<HTMLButtonElement>(".workspace-toolbar__resume")!;
      expect(titleResume.textContent).toBe("Resume");
      expect(titleResume.previousElementSibling?.getAttribute("title")).toBeTruthy();
      expect(container.querySelector(".factory-recents__card")).toBeNull();
      registry.activate.mockRejectedValueOnce(new Error("PROJECT_REGISTRY_REQUEST_FAILED"));
      await act(async () => titleResume.click());
      expect(container.textContent).toContain("The project could not be resumed");
      expect(resume.requiresExplicitResume("project-1", "instance-2")).toBe(true);
      expect(titleResume.disabled).toBe(false);
      let finishResume: (() => void) | undefined;
      registry.activate.mockImplementationOnce(() => new Promise<void>(resolve => { finishResume = resolve; }));
      await act(async () => titleResume.click());
      expect(titleResume.textContent).toBe("Resuming…");
      expect(titleResume.disabled).toBe(true);
      expect(titleResume.getAttribute("aria-busy")).toBe("true");

      act(() => titleResume.click());
      expect(registry.activate).toHaveBeenCalledTimes(2);
      expect(registry.activate).toHaveBeenLastCalledWith("project-1");
      await act(async () => finishResume!());
      expect(container.querySelector(".workspace-toolbar__resume")).toBeNull();
      expect(resume.requiresExplicitResume("project-1", "instance-2")).toBe(false);
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("Keep this unfinished question");
      expect(input.disabled).toBe(false);
      load.mockRejectedValueOnce(new Error("COCKPIT_PROJECTION_INVALID"));
      connection = { ...connection, sessionAuthorization: "d".repeat(48) };
      await act(async () => render(false));
      expect(container.textContent).toContain("Project view could not refresh");
      expect(container.textContent).toContain("Last confirmed");
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("Keep this unfinished question");
      expect(input.closest("[inert]")).toBeNull();
      expect(disconnect).toHaveBeenCalledTimes(1);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["server", "schema"], "P10COCKPITUX-01/UI-106/157: a same-project %s refresh failure keeps explicit chat available and work decisions read-only", async failure => {
      vi.useFakeTimers();
      const resume = new ProjectResumeStore(localStorage);
      resume.selectProject("project-1"); resume.markProjectResumed("project-1", "instance-1");
      const view = { ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] }, agentQuestions: [{
        questionId: `question:${"a".repeat(32)}`, messageId: "question-1", question: "Keep the saved plan?",
        choices: ["Keep saved plan"], askedAt: NOW,
      }] };
      const load = vi.fn(async () => view), postMessage = vi.fn(), dispatch = vi.fn();
      const uploadChatAttachment = vi.fn(async () => ({ attachmentId: "attachment:source", versionId: "version:source", safeName: "result.png", detectedMediaType: "image/png", byteLength: 128, contentDigest: "a".repeat(64) }));
      const watch = vi.fn(async (_id: string, _invalidate: unknown, signal: AbortSignal) =>
        new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })));
      const factory = () => ({ load, postMessage, dispatch, watch, uploadChatAttachment });
      let connection = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" };
      const render = () => root.render(<LiveProjectCockpit bootstrap={connection} notifications={{ presentAttention: vi.fn() }} clientFactory={factory} />);
      await act(async () => { render(); await vi.dynamicImportSettled(); });
      const input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
      act(() => setTextArea(input, "Preserve this draft"));
      load.mockRejectedValueOnce(failure === "schema" ? new Error("COCKPIT_PROJECTION_INVALID")
        : new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 500, headers: new Headers() }));
      connection = { ...connection, sessionAuthorization: "b".repeat(48) };
      await act(async () => render());
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("Preserve this draft");
      expect(input.closest("[inert]")).toBeNull();
      expect(container.textContent).toContain(failure === "server" ? "Updating project…" : "Your draft and messages remain available");
      if (failure === "server") expect(container.querySelector('.cockpit__command-failure[role="alert"]')).toBeNull();
      const send = () => container.querySelector<HTMLButtonElement>(".factory-chat__composer button[type=submit]")!;
      const decision = () => container.querySelector<HTMLButtonElement>(".action-flyout__options button")!;
      expect(send().disabled).toBe(false);
      expect(decision().textContent).toContain("Keep saved plan");
      expect(decision().disabled).toBe(true);
      act(() => setTextArea(input, "Continue editing while disconnected"));
      expect(input.value).toBe("Continue editing while disconnected");
      expect(postMessage).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled();
      const attachmentInput = container.querySelector<HTMLInputElement>('input[type=file][aria-label="Attach files"]')!;
      expect(attachmentInput.disabled).toBe(false);
      const file = new File(["image"], "result.png", { type: "image/png" });
      Object.defineProperty(attachmentInput, "files", { configurable: true, value: [file] });
      await act(async () => attachmentInput.dispatchEvent(new Event("change", { bubbles: true })));
      expect(uploadChatAttachment).toHaveBeenCalledExactlyOnceWith("project-1", file, expect.any(String), undefined, undefined);
      expect(postMessage).not.toHaveBeenCalled();
      load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 500, headers: new Headers() }));
      await act(async () => send().click());
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "Continue editing while disconnected", attachmentIds: ["attachment:source"] }), expect.any(AbortSignal));
      expect(input.value).toBe("");
      expect(decision().disabled).toBe(true);
      act(() => setTextArea(input, "New draft remains available"));
      load.mockRejectedValue(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 500, headers: new Headers() }));
      await act(async () => vi.advanceTimersByTimeAsync(29_999));
      expect(container.textContent).not.toContain("Retry connection");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.textContent).toContain("Updating the project is taking longer than usual");
      load.mockResolvedValue(view);
      await act(async () => button("Retry connection").click());
      expect(container.querySelector("#manager-message")).toBe(input);
      expect(input.value).toBe("New draft remains available"); expect(input.closest("[inert]")).toBeNull();
      expect(send().disabled).toBe(false);
      expect(decision().disabled).toBe(false);
      expect(container.textContent).not.toContain("Project view could not refresh");
      expect(postMessage).toHaveBeenCalledTimes(1); expect(dispatch).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases([401, 403, 404], "P10COCKPITUX-01/NFR-SEC-001: project read %s unloads the formerly readable frame and draft", async status => {
      const resume = new ProjectResumeStore(localStorage); resume.selectProject("project-1"); resume.markProjectResumed("project-1", "instance-1");
      const load = vi.fn(async () => ({ ...projection([]), workspaceTeam: { manager: workspaceManager, consultants: [] } }));
      const postMessage = vi.fn(), factory = () => ({ load, postMessage, dispatch: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) });
      let connection = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48), contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" };
      const render = () => root.render(<LiveProjectCockpit bootstrap={connection} notifications={{ presentAttention: vi.fn() }} clientFactory={factory} />);
      await act(async () => { render(); await vi.dynamicImportSettled(); });
      act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("#manager-message")!, "Must disappear after access loss"));
      load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status, headers: new Headers() }));
      connection = { ...connection, sessionAuthorization: "b".repeat(48) };
      await act(async () => render());
      expect(container.querySelector("#manager-message")).toBeNull();
      expect(container.textContent).toContain("Project unavailable");
      expect(container.textContent).not.toContain("Must disappear after access loss");
      expect(postMessage).not.toHaveBeenCalled();
      load.mockResolvedValue({ ...projection([]), scope: { ...scope, authorizationGeneration: "auth-2" }, workspaceTeam: { manager: workspaceManager, consultants: [] } });
      await act(async () => button("Try again").click());
      expect(container.querySelector<HTMLTextAreaElement>("#manager-message")!.value).toBe("");
      expect(container.textContent).not.toContain("Project unavailable");
      expect(postMessage).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases([500, 429, "accessLost", "cancel"], "P10LIVEUPDATES-01/UI-105/NFR-REL-003: initial project read handles %s without activating work", async outcome => {
      new ProjectResumeStore(localStorage).selectProject("project-1");
      const view = { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } };
      const load = vi.fn(async () => view), postMessage = vi.fn(), dispatch = vi.fn(), disconnect = vi.fn();
      const status = typeof outcome === "number" ? outcome : 500;
      load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status, headers: new Headers({ "retry-after": status === 429 ? "2" : "0" }) }));
      if (outcome === "accessLost") load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 403, headers: new Headers() }));
      vi.useFakeTimers();
      await act(async () => root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48), contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }} onServiceDisconnected={disconnect}
        clientFactory={() => ({ load, postMessage, dispatch, watch: vi.fn().mockResolvedValue(undefined) })} />));
      expect(container.textContent).toContain("Retrying automatically");
      expect(container.textContent).not.toContain("Project unavailable");
      expect(load).toHaveBeenCalledTimes(1);
      if (outcome === "cancel") {
        await act(async () => root.render(<div>Different view</div>));
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(load).toHaveBeenCalledTimes(1);
      } else {
        const delay = status === 429 ? 2_000 : 1_000;
        await act(async () => vi.advanceTimersByTimeAsync(delay - 1));
        expect(load).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        if (outcome === "accessLost") {
          expect(container.textContent).toContain("Project unavailable");
          expect(container.querySelector("#manager-message")).toBeNull();
          await act(async () => vi.advanceTimersByTimeAsync(10_000));
          expect(load).toHaveBeenCalledTimes(2);
        } else {
          expect(container.querySelector("#manager-message")).not.toBeNull();
          expect(container.textContent).not.toContain("Retrying automatically");
        }
      }
      expect(postMessage).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled(); expect(disconnect).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10COCKPITUX-01/UI-105: an unavailable project keeps authenticated navigation to another project", async () => {
      new ProjectResumeStore(localStorage).selectProject("project-1");
      const original = registryWithTeam({ manager: workspaceManager, consultants: [] });
      const registry = { ...original, projects: [...original.projects, { ...original.projects[0]!, id: "project-2", name: "Project Beta" }] };
      const alphaChat = deferredSend<ChatHistoryPage>();
      const betaSnapshot = deferredSend<ProjectCockpitProjection>();
      const loadOpeningChat = vi.fn((id: string) => id === "project-1" ? alphaChat.promise
        : Promise.resolve({ messages: [{ ...managerMessage, body: "Beta conversation" }], history: { hasEarlier: false } }));
      const load = vi.fn(async (id?: string) => {
        if (id === "project-1") throw new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 500, headers: new Headers() });
        return betaSnapshot.promise;
      });
      const postMessage = vi.fn(), activate = vi.fn(), registryClient = { ...teamRegistryClient(), load: vi.fn(async () => registry), activate };
      await act(async () => root.render(<LiveProjectCockpit bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48), contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }} clientFactory={() => ({ load, loadOpeningChat, postMessage, dispatch: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) })} projectRegistryClientFactory={() => registryClient} />));
      expect(container.textContent).toContain("Retrying automatically");
      act(() => setTextArea(container.querySelector("textarea")!, "Alpha draft"));
      await act(async () => button("Choose project").click());
      await act(async () => { button("Open Project Beta").click(); await vi.dynamicImportSettled(); });
      expect(load).toHaveBeenLastCalledWith("project-2", expect.any(AbortSignal), expect.any(Array));
      await act(async () => alphaChat.resolve({ messages: [{ ...managerMessage, body: "Late Alpha conversation" }], history: { hasEarlier: false } }));
      expect(container.textContent).toContain("Beta conversation");
      expect(container.textContent).not.toContain("Late Alpha conversation");
      expect(container.querySelector("textarea")?.value).toBe("");
      act(() => setTextArea(container.querySelector("textarea")!, "Beta draft"));
      const base = projection([]);
      await act(async () => betaSnapshot.resolve({ ...base, loadedProjectId: "project-2", workspaceTeam: original.projects[0]!.team,
        scope: { ...base.scope, projectId: "project-2", projectName: "Project Beta" }, projects: registry.projects.map(({ id, name }) => ({ id, name, attentionCount: 0 })) }));
      expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.value).toBe("Beta draft");
      expect(container.textContent).not.toContain("Project unavailable");
      expect(activate).not.toHaveBeenCalled(); expect(postMessage).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10COCKPITUX-01/NFR-REL-003: dismissing a feed failure does not declare the stopped feed healthy", async () => {
      const load = vi.fn(async () => projection([])), postMessage = vi.fn(), dispatch = vi.fn();
      const watch = vi.fn().mockRejectedValueOnce(new Error("COCKPIT_PROJECTION_INVALID")).mockResolvedValue(undefined);
      await act(async () => { root.render(<LiveProjectCockpit bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48), contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }} clientFactory={() => ({ load, postMessage, dispatch, watch })} />); await vi.dynamicImportSettled(); });
      expect(container.textContent).toContain("Live updates disconnected");
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Dismiss notification"]')!.click());
      expect(container.textContent).not.toContain("Live updates disconnected");
      expect(container.textContent).toContain("Project view could not refresh");
      expect(container.querySelector('.cockpit__service-boundary[inert]')).toBeNull();
      expect(watch).toHaveBeenCalledTimes(1);
      await act(async () => button("Refresh project view").click());
      expect(watch).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain("Project view could not refresh");
      expect(dispatch).not.toHaveBeenCalled(); expect(postMessage).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10COCKPITUX-01/UI-120/NFR-SEC-001: fresh history payloads win and authorization changes discard earlier pages", async () => {
      const resume = new ProjectResumeStore(localStorage);
      resume.selectProject("project-1"); resume.markProjectResumed("project-1", "instance-1");
      const earlier = { ...managerMessage, eventId: "earlier-event", messageId: "earlier-message", body: "Earlier authorized history" };
      const earlierCard = { ...gitChangeFixture(), sourceMessageId: earlier.messageId };
      let view: ProjectCockpitProjection = { ...projection([managerMessage]), workspaceTeam: { manager: workspaceManager, consultants: [] },
        committedHistory: { hasEarlier: true, before: "cursor-1" }, gitChangesTruncated: true };
      const load = vi.fn(async () => view), loadHistory = vi.fn(async () => ({
        messages: [earlier], history: { hasEarlier: false }, gitChanges: [earlierCard],
      }));
      const factory = () => ({ load, loadHistory, postMessage: vi.fn(), dispatch: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) });
      let connection = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48), contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" };
      const render = () => root.render(<LiveProjectCockpit bootstrap={connection} notifications={{ presentAttention: vi.fn() }} clientFactory={factory} />);
      await act(async () => { render(); await vi.dynamicImportSettled(); });
      expect(container.textContent).not.toContain("Showing up to 512 Changes cards");
      expect(container.textContent).not.toContain("Earlier authorized history");
      await act(async () => { button("Load earlier messages").click(); await vi.dynamicImportSettled(); });
      const originalDraft = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
      act(() => setTextArea(originalDraft, "Draft for the previous authorization"));
      expect(container.textContent).toContain("Earlier authorized history");
      expect(container.querySelectorAll(".git-changes-card")).toHaveLength(1);
      view = { ...view, committed: [{ ...managerMessage, body: "Current authoritative replacement" }] };
      connection = { ...connection, sessionAuthorization: "b".repeat(48) };
      await act(async () => render());
      expect(container.textContent).toContain("Earlier authorized history");
      expect(container.querySelectorAll(".git-changes-card")).toHaveLength(1);
      expect(container.textContent).toContain("Current authoritative replacement");
      expect(container.textContent).not.toContain(managerMessage.body);
      expect(container.querySelector("#manager-message")).toBe(originalDraft);
      expect(originalDraft.value).toBe("Draft for the previous authorization");
      view = { ...view, scope: { ...view.scope, authorizationGeneration: "auth-2" } };
      connection = { ...connection, sessionAuthorization: "c".repeat(48) };
      await act(async () => render());
      expect(container.textContent).not.toContain("Earlier authorized history");
      expect(container.querySelectorAll(".git-changes-card")).toHaveLength(0);
      expect(container.textContent).toContain("Current authoritative replacement");
      expect(container.querySelector("#manager-message")).not.toBe(originalDraft);
      expect(container.querySelector<HTMLTextAreaElement>("#manager-message")!.value).toBe("");
      let rejectHistory: ((error: Error) => void) | undefined;
      loadHistory.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectHistory = reject; }));
      await act(async () => button("Load earlier messages").click());
      view = { ...view, scope: { ...view.scope, authorizationGeneration: "auth-3" } };
      connection = { ...connection, sessionAuthorization: "d".repeat(48) };
      await act(async () => render());
      await act(async () => rejectHistory!(new Error("COCKPIT_TRANSPORT_FAILED")));
      expect(container.textContent).not.toContain("Earlier messages could not be loaded");
      expect(container.textContent).toContain("Current authoritative replacement");
      let resolveHistory: ((page: Awaited<ReturnType<typeof loadHistory>>) => void) | undefined;
      loadHistory.mockImplementationOnce(() => new Promise(resolve => { resolveHistory = resolve; }));
      await act(async () => button("Load earlier messages").click());
      view = { ...view, scope: { ...view.scope, authorizationGeneration: "auth-4" } };
      connection = { ...connection, sessionAuthorization: "e".repeat(48) };
      await act(async () => render());
      await act(async () => resolveHistory!({ messages: [{ ...earlier, body: "Old grant page must stay hidden" }], history: { hasEarlier: false }, gitChanges: [earlierCard] }));
      expect(container.textContent).not.toContain("Old grant page must stay hidden");
      expect(container.querySelectorAll(".git-changes-card")).toHaveLength(0);
      expect(container.textContent).toContain("Current authoritative replacement");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["recover", "accessLost", "cancel"], "P10LIVEUPDATES-01/UI-120/121/NFR-REL-001: a failed live refresh handles %s without losing its view or replay position", async outcome => {
      const resume = new ProjectResumeStore(localStorage);
      resume.selectProject("project-1"); resume.markProjectResumed("project-1", "instance-1");
      const view = { ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } };
      const load = vi.fn(async () => view), postMessage = vi.fn(), dispatch = vi.fn(), disconnect = vi.fn();
      const connection = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" };
      const checkpoints = { read: vi.fn(() => "cursor-before-refresh"), write: vi.fn(), clear: vi.fn() };
      let feed!: ReadableStreamDefaultController<Uint8Array>;
      const feedFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const close = () => feed.close();
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { feed = controller; init?.signal?.addEventListener("abort", close, { once: true }); },
          cancel() { init?.signal?.removeEventListener("abort", close); },
        }), { headers: { "Content-Type": "text/event-stream" } });
      });
      const live = new LiveCockpitClient(connection, feedFetch, checkpoints);
      const watch = vi.fn((id: string, onInvalidated: () => Promise<void | boolean>, signal: AbortSignal) => live.watch(id, onInvalidated, signal));
      const record = vi.fn(async (_entry: { readonly code: string }) => ({ diagnosticId: "diagnostic-refresh-retry" }));
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={connection}
        notifications={{ presentAttention: vi.fn() }} diagnostics={{ record, reveal: vi.fn() }} onServiceDisconnected={disconnect}
        clientFactory={() => ({ load, postMessage, dispatch, watch })} />); await vi.dynamicImportSettled(); });
      const draft = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
      act(() => setTextArea(draft, "Keep my draft while updates recover"));
      const originalCalls = load.mock.calls.length;
      vi.useFakeTimers();
      load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 500, headers: new Headers() }));
      await act(async () => feed.enqueue(new TextEncoder().encode("event: committed\nid: cursor-after-refresh\ndata: {}\n\n")));
      expect(load).toHaveBeenCalledTimes(originalCalls + 1);
      expect(container.textContent).toContain("Updating project…");
      expect(container.textContent).not.toContain("Live updates disconnected");
      expect(container.querySelector("#manager-message")).toBe(draft);
      expect(draft.value).toBe("Keep my draft while updates recover");
      expect(disconnect).not.toHaveBeenCalled();
      expect(watch).toHaveBeenCalledTimes(1);
      expect(checkpoints.write).not.toHaveBeenCalled();
      if (outcome === "recover") {
        // A failed action remains visible beside quiet automatic refresh progress.
        postMessage.mockRejectedValueOnce(new Error("COCKPIT_MESSAGE_REFUSED"));
        await act(async () => container.querySelector<HTMLButtonElement>(".factory-chat__composer button[type=submit]")!.click());
        const alerts = [...container.querySelectorAll(".cockpit__command-failure")];
        expect(alerts).toHaveLength(1);
        expect(container.querySelector('.cockpit__connection-progress[role="status"]')).not.toBeNull();
        expect(alerts.every(alert => alert.parentElement?.classList.contains("cockpit__notifications"))).toBe(true);
      }
      if (outcome === "cancel") {
        // Cancelling the effect must end the pending reload before watch can acknowledge its invalidations.
        await act(async () => root.render(<div>Another view</div>));
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(load).toHaveBeenCalledTimes(originalCalls + 1);
        expect(checkpoints.write).not.toHaveBeenCalled();
      } else if (outcome === "accessLost") {
        load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 401, headers: new Headers() }));
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(container.querySelector("#manager-message")).toBeNull();
        expect(container.textContent).toContain("Project unavailable");
        expect(disconnect).toHaveBeenCalledTimes(1);
        const failedCalls = load.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(load).toHaveBeenCalledTimes(failedCalls);
        expect(checkpoints.write).not.toHaveBeenCalled();
      } else {
        load.mockRejectedValueOnce(new ServiceRequestError("COCKPIT_PROJECTION_UNAVAILABLE", { status: 500, headers: new Headers() }));
        await act(async () => vi.advanceTimersByTimeAsync(999));
        expect(load).toHaveBeenCalledTimes(originalCalls + 1);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(load).toHaveBeenCalledTimes(originalCalls + 2);
        const fresh = { ...view, committed: [{ ...managerMessage, body: "New message after live recovery" }] };
        load.mockResolvedValue(fresh);
        await act(async () => vi.advanceTimersByTimeAsync(1_999));
        expect(load).toHaveBeenCalledTimes(originalCalls + 2);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(container.textContent).toContain("New message after live recovery");
        expect(container.textContent).not.toContain("Updating project…");
        expect(container.querySelector("#manager-message")).toBe(draft);
        expect(draft.value).toBe("Keep my draft while updates recover");
        expect(record.mock.calls.filter(([entry]) => entry.code === "APP_PROJECT_LOAD_FAILED")).toHaveLength(1);
        expect(watch).toHaveBeenCalledTimes(1);
        expect(checkpoints.write).toHaveBeenCalledExactlyOnceWith("project-1", "cursor-after-refresh");
      }
      expect(feedFetch).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledTimes(outcome === "recover" ? 1 : 0);
      expect(dispatch).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["reconnect", "dismiss"], "P10LIVEUPDATES-01/UI-157: %s works while diagnostic recording is pending and ignores its late receipt", async action => {
      let finishDiagnostic!: (value: { diagnosticId: string }) => void;
      const record = vi.fn(() => new Promise<{ diagnosticId: string }>(resolve => { finishDiagnostic = resolve; }));
      const load = vi.fn(async () => projection()), postMessage = vi.fn(), dispatch = vi.fn();
      const watch = vi.fn().mockRejectedValueOnce(new Error("COCKPIT_PROJECTION_INVALID"))
        .mockImplementation(async (_id: string, _invalidate: unknown, signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })));
      await act(async () => { root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "a".repeat(48), contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }} diagnostics={{ record, reveal: vi.fn() }}
        clientFactory={() => ({ load, postMessage, dispatch, watch })} />); await vi.dynamicImportSettled(); });
      expect(button("Reconnect live updates").disabled).toBe(false);
      expect(container.textContent).toContain("Live updates disconnected");
      await act(async () => button(action === "reconnect" ? "Reconnect live updates" : "Dismiss").click());
      await act(async () => finishDiagnostic({ diagnosticId: "diagnostic-too-late" }));
      expect(container.textContent).not.toContain("diagnostic-too-late");
      expect(container.textContent).not.toContain("Live updates disconnected");
      expect(watch).toHaveBeenCalledTimes(action === "reconnect" ? 2 : 1);
      if (action === "dismiss") expect(container.textContent).toContain("Project view could not refresh");
      expect(postMessage).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10WAKEBACKGROUND-01: recovered feeds retire only their own disconnect notice and retain the draft", async () => {
      const resume = new ProjectResumeStore(localStorage);
      resume.selectProject("project-1"); resume.markProjectResumed("project-1", "instance-1");
      const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
        contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" };
      const load = vi.fn().mockResolvedValue({ ...projection(), workspaceTeam: { manager: workspaceManager, consultants: [] } });
      const dispatch = vi.fn(), postMessage = vi.fn().mockRejectedValue(new Error("COCKPIT_MESSAGE_REFUSED")), disconnected = vi.fn();
      let finishDiagnostic!: (value: { diagnosticId: string }) => void;
      const record = vi.fn((entry: { code: string }) => entry.code === "APP_LIVE_UPDATES_DISCONNECTED"
        ? new Promise<{ diagnosticId: string }>(resolve => { finishDiagnostic = resolve; })
        : Promise.resolve({ diagnosticId: "diagnostic-command-refusal" }));
      let disconnectFeed!: (error: Error) => void;
      const watch = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { disconnectFeed = reject; }))
        .mockImplementation(async (_id: string, _reload: unknown, signal: AbortSignal) =>
          new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })));
      const clientFactory = () => ({ load, dispatch, postMessage, watch });
      const render = (recovering: boolean) => root.render(<LiveProjectCockpit bootstrap={bootstrap}
        notifications={{ presentAttention: vi.fn() }} diagnostics={{ record, reveal: vi.fn() }}
        serviceRecovering={recovering} onServiceDisconnected={disconnected} clientFactory={clientFactory} />);
      await act(async () => { render(false); await vi.dynamicImportSettled(); });
      const draft = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
      act(() => setTextArea(draft, "Preserve this unsent message"));
      await act(async () => button("Send").click());
      expect(container.textContent).toContain("That message could not be sent");
      await act(async () => disconnectFeed(new Error("COCKPIT_TRANSPORT_FAILED")));
      expect(container.textContent).toContain("Live updates disconnected");
      await act(async () => render(true));
      expect(container.textContent).not.toContain("Live updates disconnected");
      await act(async () => render(false));
      await act(async () => finishDiagnostic({ diagnosticId: "diagnostic-retired-feed" }));
      expect(watch).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain("Live updates disconnected");
      expect(container.textContent).not.toContain("diagnostic-retired-feed");
      expect(container.textContent).toContain("That message could not be sent");
      expect(container.querySelector("#manager-message")).toBe(draft);
      expect(draft.value).toBe("Preserve this unsent message");
      expect(dispatch).not.toHaveBeenCalled(); expect(postMessage).toHaveBeenCalledTimes(1);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-REL-003: offers an explicit reconnect after live updates fail", async () => {
        const load = vi.fn().mockResolvedValue(projection());
        const watch = vi
          .fn()
          .mockRejectedValueOnce(new Error("COCKPIT_TRANSPORT_FAILED"))
          .mockImplementationOnce(
            async (
              _projectId: string,
              _onInvalidated: () => Promise<void>,
              signal: AbortSignal,
            ) =>
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), { once: true });
              }),
          );
        const record = vi
          .fn()
          .mockResolvedValue({ diagnosticId: "diagnostic-feed-1" });
        const onServiceDisconnected = vi.fn();

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              diagnostics={{ record, reveal: vi.fn() }}
              onServiceDisconnected={onServiceDisconnected}
              clientFactory={() => ({
                load,
                dispatch: vi.fn(),
                postMessage: vi.fn(),
                watch,
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.textContent).toContain("Live updates disconnected");
        expect(container.textContent).toContain("diagnostic-feed-1");
        expect(container.querySelectorAll(".cockpit__command-failure")).toHaveLength(1);
        expect(button("Reconnect live updates").closest(".cockpit__notifications")).not.toBeNull();
        expect(button("Choose project")).toBeDefined();
        expect(record).toHaveBeenCalledWith(
          expect.objectContaining({
            code: "APP_LIVE_UPDATES_DISCONNECTED",
            severity: "error",
          }),
        );
        expect(onServiceDisconnected).toHaveBeenCalledTimes(1);

        await act(async () => {
          button("Reconnect live updates").click();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(load).toHaveBeenCalledTimes(2);
        expect(watch).toHaveBeenCalledTimes(2);
        expect(container.textContent).not.toContain("Live updates disconnected");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["response lost", "PROJECT_ACTIVATION_PENDING", "PROJECT_PAUSED_RESUME_REQUIRED"],
      "UI-106/NFR-REL-001: preserves the draft and retry key after %s", async (failureCode) => {
        const registry = teamRegistryClient();
        new ProjectResumeStore(window.localStorage).markProjectResumed(
          "project-1",
          "instance-1",
        );
        const postMessage = vi
          .fn()
          .mockRejectedValueOnce(new Error(failureCode))
          .mockResolvedValueOnce(4);
        const watch = vi.fn(
          async (
            _projectId: string,
            _onInvalidated: () => Promise<void>,
            signal: AbortSignal,
          ) =>
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        );
        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={window.localStorage}
              projectRegistryClientFactory={() => registry}
              clientFactory={() => ({
                load: vi.fn().mockResolvedValue(projection()),
                dispatch: vi.fn(),
                postMessage,
                watch,
              })}
            />,
          );
          await Promise.resolve();
        });
        await addAgent("manager", "Maya", "Project Manager");
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        act(() => button("Launch workspace").click());
        const input = container.querySelector<HTMLInputElement>("#manager-message")!;

        act(() => setInput(input, "Keep one intent across retry."));

        await act(async () => {
          button("Send").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(input.value).toBe("Keep one intent across retry.");
        expect(container.textContent).toContain(failureCode === "PROJECT_ACTIVATION_PENDING"
          ? "Your project is finishing team setup. Once its agents are ready, send this draft again."
          : failureCode === "PROJECT_PAUSED_RESUME_REQUIRED"
            ? "Resume this project before sending a work instruction. Your draft is still available."
            : "That message could not be sent. Your draft is still available.");
        await act(async () => {
          button("Send").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(postMessage).toHaveBeenCalledTimes(2);
        expect(postMessage.mock.calls[1]?.[0].idempotencyKey).toBe(
          postMessage.mock.calls[0]?.[0].idempotencyKey,
        );
        expect(registry.replaceTeam).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    function deferredSend<T>() {
      let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
      const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject };
    }
    for (const outcome of ["acknowledged", "failed", "recovered"] as const) {
      await assertUICase("P10CHATECHO-01/UI-120: Enter shows a scoped preview before " + outcome + " send and deferred refresh", async () => {
        const team = { manager: workspaceManager, consultants: [] };
        const store = new ProjectResumeStore(window.localStorage);
        store.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", {
          screen: "workspace", workspaceLaunched: true, activeChannel: { kind: "team" }, activeViewFilter: "committed",
        });
        store.selectProject("project-1"); store.markProjectResumed("project-1", "instance-send");
        const initial = { ...projection([]), workspaceTeam: team };
        const receipt = deferredSend<{ version: number; messageId?: string }>();
        const refresh = deferredSend<ProjectCockpitProjection>();
        const load = vi.fn().mockResolvedValueOnce(initial).mockImplementation(() => refresh.promise);
        const postMessage = vi.fn();
        const postMessageReceipt = vi.fn().mockImplementationOnce(() => receipt.promise).mockResolvedValue({ version: 4, messageId: "message:sent" });
        const watch = vi.fn(async (_project: string, _changed: () => Promise<void>, signal: AbortSignal) =>
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })));
        const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-send" };
        const clientFactory = () => ({ load, dispatch: vi.fn(), postMessage, postMessageReceipt, watch });
        const show = (serviceRecovering = false) => <LiveProjectCockpit bootstrap={bootstrap} notifications={{ presentAttention: vi.fn() }}
          clientFactory={clientFactory} serviceRecovering={serviceRecovering} />;
        await act(async () => { root.render(show()); await vi.dynamicImportSettled(); });
        const input = container.querySelector<HTMLTextAreaElement>("#manager-message")!;
        expect(input).not.toBeNull();
        act(() => setInput(input, "Show my message immediately."));
        act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
        expect(postMessageReceipt).toHaveBeenCalledTimes(1); expect(postMessage).not.toHaveBeenCalled();
        const preview = () => container.querySelector<HTMLElement>("[data-outgoing-message]");
        expect(preview()?.textContent).toContain("Show my message immediately.");
        expect(preview()?.textContent).toContain("Sending…");
        expect(load).toHaveBeenCalledTimes(1);
        if (outcome === "recovered") {
          await act(async () => { root.render(show(true)); });
          await act(async () => { receipt.resolve({ version: 4, messageId: "message:sent" }); });
          expect(preview()).toBeNull();
          await act(async () => { root.render(show()); });
          expect(postMessageReceipt).toHaveBeenCalledTimes(1);
        } else if (outcome === "failed") {
          await act(async () => { receipt.reject(new Error("response lost")); });
          expect(preview()).toBeNull(); expect(input.value).toBe("Show my message immediately.");
          const firstKey = postMessageReceipt.mock.calls[0]![0].idempotencyKey;
          await act(async () => { button("Send").click(); });
          expect(postMessageReceipt.mock.calls[1]![0].idempotencyKey).toBe(firstKey);
        } else await act(async () => { receipt.resolve({ version: 4, messageId: "message:sent" }); });
        if (outcome !== "recovered") expect(preview()?.textContent).toContain("Sent");
        expect(input.value).toBe(""); expect(load.mock.calls.length).toBeGreaterThan(1);
        const committed: MessageEntry = { kind: "message", eventId: "event:sent", channelId: "channel-1", committedAt: NOW,
          reconcilesProvisionalIds: [], messageId: "message:sent", author: { kind: "human", displayName: "You" }, body: "Show my message immediately." };
        await act(async () => { refresh.resolve({ ...initial, selectedChannelVersion: 4, committed: [committed] }); });
        expect(preview()).toBeNull();
        const timeline = container.querySelector(".factory-chat__timeline")!;
        expect(timeline.textContent?.split("Show my message immediately.")).toHaveLength(2);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    }

    for (const cause of ["deadline", "reconnect", "committed"] as const) {
      await assertUICase("NFR-REL-001: " + cause + " retires a stalled send without losing its draft or replaying the write", async () => {
        const team = { manager: workspaceManager, consultants: [] };
        const store = new ProjectResumeStore(window.localStorage);
        store.savePresentation({ id: "project-1", revision: 1, team }, "auth-1", {
          screen: "workspace", workspaceLaunched: true, activeChannel: { kind: "team" }, activeViewFilter: "committed",
        });
        store.selectProject("project-1"); store.markProjectResumed("project-1", "instance-send");
        const stalled = deferredSend<{ version: number }>();
        const retry = deferredSend<{ version: number }>();
        // Neither the retired transport nor diagnostics cooperates with cancellation.
        const postMessageReceipt = vi.fn().mockReturnValueOnce(stalled.promise).mockReturnValueOnce(retry.promise);
        const record = vi.fn(() => new Promise<never>(() => {}));
        const initial = { ...projection([]), workspaceTeam: team };
        const load = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue({ ...initial, selectedChannelVersion: 9 });
        const watch = vi.fn(async (_project: string, _changed: () => Promise<void>, signal: AbortSignal) =>
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })));
        const confirmMessageReceipt = vi.fn().mockResolvedValue(cause === "committed" ? { version: 4, messageId: "message:sent" } : undefined);
        const clientFactory = () => ({ load, watch, dispatch: vi.fn(), postMessage: vi.fn(), postMessageReceipt, confirmMessageReceipt });
        const show = (sessionAuthorization: string) => <LiveProjectCockpit clientFactory={clientFactory}
          diagnostics={{ record, reveal: vi.fn() }} notifications={{ presentAttention: vi.fn() }} bootstrap={{ sessionAuthorization,
            serviceBaseUrl: "http://127.0.0.1:49152/", contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-send" }} />;
        await act(async () => { root.render(show("a".repeat(48))); await vi.dynamicImportSettled(); });
        vi.useFakeTimers();
        const input = () => container.querySelector<HTMLTextAreaElement>("#manager-message")!;
        act(() => setInput(input(), "One message only."));
        await act(async () => button("Send").click());
        const [command, signal] = postMessageReceipt.mock.calls[0]!;
        expect(signal.aborted).toBe(false);
        if (cause === "committed") {
          await act(async () => vi.advanceTimersByTimeAsync(30_000));
          expect(confirmMessageReceipt).toHaveBeenCalledWith(command, initial.scope.authorizationGeneration);
          expect(input().value).toBe("");
          expect(postMessageReceipt).toHaveBeenCalledOnce();
          expect(container.textContent).not.toContain("Delivery is unconfirmed");
          return;
        }
        if (cause === "deadline") {
          await act(async () => vi.advanceTimersByTimeAsync(30_000));
          expect(container.textContent).toContain("Delivery is unconfirmed");
          expect(record).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: "COCKPIT_MESSAGE_RECEIPT_TIMEOUT" }));
        } else {
          await act(async () => root.render(show("b".repeat(48))));
        }
        expect(signal.aborted).toBe(true);
        expect(input().value).toBe("One message only.");
        expect(postMessageReceipt).toHaveBeenCalledOnce();
        expect(container.querySelector("[data-outgoing-message]")).toBeNull();
        await act(async () => button("Send").click());
        expect(postMessageReceipt.mock.calls[1]![0]).toEqual(command);
        expect(postMessageReceipt.mock.calls[1]![1].aborted).toBe(false);
        await act(async () => stalled.resolve({ version: 4 }));
        expect(input().value).toBe("One message only.");
        expect(container.querySelector("[data-outgoing-message]")?.textContent).toContain("Sending");
        await act(async () => retry.resolve({ version: 4 }));
        expect(input().value).toBe("");
        expect(postMessageReceipt).toHaveBeenCalledTimes(2);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    }

    await assertUICase("NFR-REL-001: unsent drafts and uncertain delivery IDs stay with their original project and access grant", async () => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => values.set(key, value),
          removeItem: (key) => values.delete(key),
        };
        const team = { manager: workspaceManager, consultants: [] };
        const resume = new ProjectResumeStore(storage);
        for (const [projectId, generation] of [["project-1", "auth-1"], ["project-2", "auth-2"]]) {
          resume.savePresentation(
            { id: projectId, revision: 1, team },
            generation,
            {
              screen: "workspace",
              workspaceLaunched: true,
              activeChannel: { kind: "team" },
              activeViewFilter: "committed",
            },
          );
        }
        resume.selectProject("project-1");
        resume.markProjectResumed("project-1", "instance-1");
        resume.markProjectResumed("project-2", "instance-1");

        const scopedProjection = (projectId: string): ProjectCockpitProjection => ({
          ...projection(),
          scope: {
            ...scope,
            projectId,
            projectName: projectId === "project-1" ? "Project Alpha" : "Project Beta",
            authorizationGeneration: projectId === "project-1" ? "auth-1" : "auth-2",
          },
          projects: [
            { id: "project-1", name: "Project Alpha", attentionCount: 0 },
            { id: "project-2", name: "Project Beta", attentionCount: 0 },
          ],
          loadedProjectId: projectId,
          projectRevision: 1,
          workspaceTeam: team,
          channels: [{
            id: `channel-${projectId}`,
            name: "Project room",
            kind: "projectRoom",
            unreadCount: 0,
            needsDecisionCount: 0,
          }],
          selectedChannelId: `channel-${projectId}`,
        });
        const load = vi.fn(async (projectId?: string) =>
          scopedProjection(projectId ?? "project-1")
        );
        const uploadChatAttachment = vi.fn(async () => ({
          attachmentId: "attachment:beta", versionId: "version:beta", safeName: "beta-only.txt",
          detectedMediaType: "text/plain", byteLength: 4, contentDigest: `sha256:${"b".repeat(64)}`,
        }));
        const postMessage = vi
          .fn()
          .mockRejectedValueOnce(new Error("response lost"))
          .mockResolvedValueOnce(4);
        const watch = vi.fn(
          async (
            _projectId: string,
            _onInvalidated: () => Promise<void>,
            signal: AbortSignal,
          ) =>
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        );

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={storage}
              clientFactory={() => ({
                load,
                dispatch: vi.fn(),
                postMessage,
                uploadChatAttachment,
                watch,
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        let input = container.querySelector<HTMLInputElement>("#manager-message")!;

        act(() => setInput(input, "Use the same text in each project."));
        await act(async () => {
          button("Send").click();
          await Promise.resolve();
          await Promise.resolve();
        });

        act(() => button("Recents").click());
        await act(async () => {
          button("Project Beta").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        input = container.querySelector<HTMLInputElement>("#manager-message")!;
        expect(input.value).toBe("");

        act(() => setInput(input, "Use the same text in each project."));
        await act(async () => {
          button("Send").click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(postMessage).toHaveBeenCalledTimes(2);
        expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
          projectId: "project-1",
          channelId: "channel-project-1",
        });
        expect(postMessage.mock.calls[1]?.[0]).toMatchObject({
          projectId: "project-2",
          channelId: "channel-project-2",
        });
        expect(postMessage.mock.calls[1]?.[0].idempotencyKey).not.toBe(
          postMessage.mock.calls[0]?.[0].idempotencyKey,
        );
        const switchTo = async (name: string) => {
          act(() => button("Recents").click());
          await act(async () => { button(name).click(); await vi.dynamicImportSettled(); });
          return container.querySelector<HTMLTextAreaElement>("#manager-message")!;
        };
        const betaText = "Draft only in Beta.";
        act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("#manager-message")!, betaText));
        const fileInput = container.querySelector<HTMLInputElement>('input[type=file][aria-label="Attach files"]')!;
        Object.defineProperty(fileInput, "files", { configurable: true, value: [new File(["Beta"], "beta-only.txt", { type: "text/plain" })] });
        await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
        expect(container.textContent).toContain("beta-only.txt");
        const alpha = await switchTo("Project Alpha");
        expect(container.textContent).not.toContain("beta-only.txt");
        expect([...values.values()].join("")).not.toContain("beta-only.txt");
        expect(alpha.value).toBe("Use the same text in each project.");
        expect([...values.values()].join("")).not.toContain(betaText);
        postMessage.mockResolvedValueOnce(5);
        await act(async () => button("Send").click());
        expect(postMessage.mock.calls[2]?.[0]).toEqual(postMessage.mock.calls[0]?.[0]);
        expect((await switchTo("Project Beta")).value).toBe(betaText);
        expect(container.textContent).toContain("beta-only.txt");
        expect(uploadChatAttachment).toHaveBeenCalledTimes(1);
        expect((await switchTo("Project Alpha")).value).toBe("");
        load.mockImplementationOnce(async () => {
          const beta = scopedProjection("project-2");
          return { ...beta, scope: { ...beta.scope, authorizationGeneration: "replaced-grant" } };
        });
        const changed = await switchTo("Project Beta");
        expect(changed?.value ?? "").toBe("");
        expect(container.textContent).not.toContain(betaText);
        expect(container.textContent).not.toContain("beta-only.txt");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: does not expose fixed run intervention controls in the chat shell", async () => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => {
            values.set(key, value);
          },
          removeItem: (key) => {
            values.delete(key);
          },
        };
        const team = { manager: workspaceManager, consultants: [] };
        const resume = new ProjectResumeStore(storage);
        resume.selectProject("project-1");
        resume.savePresentation(
          { id: "project-1", revision: 2, team },
          "auth-1",
          workspacePresentation,
        );
        const activeProjection: ProjectCockpitProjection = {
          ...projection(),
          registryVersion: 3,
          projectRevision: 2,
          workspaceTeam: team,
          availableInterventions: ["pause"],
          interventionTarget: { targetId: "run-1", expectedVersion: 7 },
        };
        const dispatch = vi
          .fn()
          .mockRejectedValueOnce(new Error("response lost after commit"))
          .mockResolvedValueOnce(undefined);
        const record = vi
          .fn()
          .mockResolvedValue({ diagnosticId: "diagnostic-command-1" });
        const reveal = vi.fn();
        const watch = vi.fn(
          async (
            _projectId: string,
            _onInvalidated: () => Promise<void>,
            signal: AbortSignal,
          ) =>
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        );

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              diagnostics={{ record, reveal }}
              projectResumeStorage={storage}
              clientFactory={() => ({
                load: vi.fn().mockResolvedValue(activeProjection),
                dispatch,
                postMessage: vi.fn(),
                watch,
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.textContent).not.toContain("Pause after this step");
        expect(container.textContent).not.toContain("Retry same action");
        expect(container.textContent).not.toContain("Run controls");
        expect(dispatch).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalledWith(
          expect.objectContaining({ code: "APP_PROJECT_COMMAND_STARTED" }),
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("preserves the assembled team while refreshing server truth after a message", async () => {
        const registry = teamRegistryClient();
        new ProjectResumeStore(window.localStorage).markProjectResumed(
          "project-1",
          "instance-1",
        );
        const load = vi.fn().mockResolvedValue(projection());
        const watch = vi.fn(
          async (
            _projectId: string,
            _onInvalidated: () => Promise<void>,
            signal: AbortSignal,
          ) =>
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        );
        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={window.localStorage}
              projectRegistryClientFactory={() => registry}
              clientFactory={() => ({
                load,
                dispatch: vi.fn(),
                postMessage: vi.fn().mockResolvedValue(4),
                watch,
              })}
            />,
          );
          await Promise.resolve();
        });
        await addAgent("manager", "Maya", "Project Manager");
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        await addAgent("consultant", "Eli", "Software Engineer");
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        act(() => button("Launch workspace").click());
        const input = container.querySelector<HTMLInputElement>("#manager-message")!;

        act(() => setInput(input, "Create a small HTML page."));

        await act(async () => {
          button("Send").click();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(registry.replaceTeam).toHaveBeenCalledTimes(2);
        expect(load).toHaveBeenCalledTimes(4);
        expect(button("Project Chat")).not.toBeNull();
        expect(container.textContent).not.toContain("Consultant updates");
        expect(container.querySelector("#manager-message")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["empty", "welcome"] as const, "P10-02/UI-101: first launch guides project creation and agent connection", async (seed) => {
      const initial = registryWithTeam({ consultants: [] }, 1);
      const registry = { ...initial, projects: seed === "welcome" ? [{ ...initial.projects[0]!, id: "welcome", name: "Welcome", revision: 1 }] : [] };
      const activate = vi.fn(), create = vi.fn(), load = vi.fn();
      const select = vi.fn().mockResolvedValue({ status: "cancelled" });
      await act(async () => root.render(<LiveProjectCockpit
        bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
        notifications={{ presentAttention: vi.fn() }} projectResumeStorage={window.localStorage}
        {...(seed === "welcome" ? { projectWorkspaceSelection: { select } } : {})}
        clientFactory={() => ({ load, dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn() })}
        projectRegistryClientFactory={() => ({ load: vi.fn(async () => registry), activate, create, importDefinition: vi.fn(),
          replaceTeam: vi.fn(), openFolder: vi.fn() })} />));
      const landing = container.querySelector<HTMLElement>('main[aria-labelledby="empty-project-title"]')!;
      expect(landing.querySelector("h1")?.textContent).toBe("Start your first project");
      // ADR-491: the project opens in Project Chat, where its Connect card asks for the Agent's model.
      expect(landing.textContent).toContain("Your project opens in Project Chat, where you choose the model your Agent runs on.");
      expect(landing.textContent).not.toContain("Team setup");
      expect(landing.textContent).not.toContain("Nothing runs until you resume");
      expect(landing.querySelector(".is-primary")?.textContent?.trim()).toBe("New project");
      // The agents panel has its own actions, checked in first-start-agents.checks.tsx.
      const actions = [...landing.querySelectorAll(".factory-empty-project__actions button")].map(action => action.textContent?.trim());
      expect(actions).toEqual(seed === "welcome" ? ["New project", "Open folder…", "Import…"] : ["New project", "Import…"]);
      if (seed === "welcome") {
        expect(landing.textContent).toContain("open a folder you already use");
        await act(async () => button("Open folder…").click());
        expect(select).toHaveBeenCalledExactlyOnceWith("useFolder");
        act(() => button("Recents").click());
        expect(recentProject("Welcome")).toBeDefined();
      } else {
        expect(landing.textContent).toContain("Create a new workspace or import a project.");
      }
      expect(load).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-101/UI-103: an empty launch runs no project until the user selects one", async () => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => values.set(key, value),
          removeItem: (key) => values.delete(key),
        };
        const catalog = {
          id: "projects:user-owner",
          tenantId: "tenant-local",
          subjectId: "user-owner",
          version: 2,
          projects: [{
            id: "project-1",
            name: "Project Alpha",
            organization: "Local",
            environment: "Development",
            dataClassification: "local",
            definitionSchemaVersion: 1,
            team: { consultants: [] },
            revision: 1,
            createdAt: "2026-08-10T00:00:00.000Z",
            updatedAt: "2026-08-10T00:00:00.000Z",
          }],
        };
        const loadProject = vi.fn().mockResolvedValue(projection());
        const activate = vi.fn().mockResolvedValue(undefined);
        const create = vi.fn();

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={storage}
              clientFactory={() => ({
                load: loadProject,
                dispatch: vi.fn(),
                postMessage: vi.fn(),
                watch: vi.fn().mockResolvedValue(undefined),
              })}
              projectRegistryClientFactory={() => ({
                load: vi.fn().mockResolvedValue(catalog),
                activate,
                create,
                importDefinition: vi.fn(),
                replaceTeam: vi.fn(),
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.querySelector("#empty-project-title")?.textContent).toBe("Projects");
        expect(container.textContent).toContain("Choose Resume to continue agent work.");
        expect(container.querySelector(".factory-empty-project__card")).not.toBeNull();
        // The opening screen lists the projects, each to open or resume.
        const recents = container.querySelector<HTMLElement>(".factory-empty-project__recents")!;
        expect(recents.querySelector("h2")?.textContent).toBe("Recent projects");
        expect([...recents.querySelectorAll(".factory-empty-project__open")].map((open) => open.textContent)).toEqual(["Project Alpha"]);
        expect(recents.querySelector<HTMLButtonElement>('[aria-label="Resume Project Alpha"]')?.disabled).toBe(false);
        expect(recents.querySelector(".factory-empty-project__all")).toBeNull();
        expect(container.textContent).toContain("Open a project to look around.");
        expect(container.querySelector(".factory-empty-project__actions")?.textContent)
          .toContain("New project");
        expect(container.querySelector(".factory-empty-project__actions")?.textContent)
          .toContain("Import…");
        expect(loadProject).not.toHaveBeenCalled();

        // ADR-328: New project creates at once; this registry refuses it, so the card reports why and nothing runs.
        await act(async () => {
          container.querySelector<HTMLButtonElement>(
            ".factory-empty-project__actions .is-primary",
          )?.click();
        });
        expect(create).toHaveBeenCalledOnce();
        expect(create.mock.calls[0]![0].name).toBe("New project");
        expect(container.querySelector('[role="dialog"]')?.textContent)
          .toContain("The project could not be created.");
        expect(activate).not.toHaveBeenCalled();

        act(() => button("Close project editor").click());

        await act(async () => {
          button("Settings").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.querySelector(".factory-settings__sidebar")).not.toBeNull();
        expect(container.querySelector(".factory-settings__sidebar h1")?.textContent).toBe("Settings");
        expect(container.querySelector(".factory-settings__search input")?.getAttribute("aria-keyshortcuts")).toContain("Control+f");

        act(() => container.querySelector<HTMLButtonElement>(".factory-settings__back")!.click());
        expect(container.querySelector(".factory-settings__sidebar")).toBeNull();

        act(() => button("Recents").click());
        await act(async () => {
          button("Project Alpha").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(activate).not.toHaveBeenCalled();
        expect(loadProject).toHaveBeenCalledWith(
          "project-1",
          expect.any(AbortSignal),
          [],
        );
        expect(container.textContent).toContain("Project paused");

        act(() => button("Recents").click());
        await act(async () => {
          currentProjectResumeButton().click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(activate).toHaveBeenCalledTimes(1);
        expect(activate).toHaveBeenCalledWith("project-1");

        act(() => button("Recents").click());
        await act(async () => { currentProjectResumeButton().click(); });
        expect(activate).toHaveBeenCalledTimes(2);
        expect(activate).toHaveBeenLastCalledWith("project-1");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-328/178/UI-101: the opening screen's Open folder shows the folder's setup stages and closed reason, and copies the newest team", async () => {
        const newest = { manager: { ...workspaceConsultant, role: "Manager" }, consultants: [] };
        const summary = (id: string, name: string, team: ProjectWorkspaceTeam): RegisteredProject => ({ id, name, organization: "Local", environment: "Development",
          dataClassification: "local", definitionSchemaVersion: 1, team, revision: 1, createdAt: NOW, updatedAt: NOW });
        let catalog: ProjectRegistryProjection = { id: "projects:user-owner", tenantId: "tenant-local", subjectId: "user-owner", version: 2,
          projects: [summary("project-1", "Project Alpha", { manager: workspaceManager, consultants: [] }), summary("project-2", "Project Beta", newest)] };
        const select = vi.fn().mockResolvedValueOnce({ status: "cancelled" })
          .mockResolvedValue({ status: "selected", mode: "useFolder", selectionId: "selection:folder", label: "Source folder" });
        const gates: (() => void)[] = [];
        const openFolder = vi.fn(async (project: RegisteredProject, _workspace: unknown, _version: number, _key: string,
          onProgress?: (progress: ProjectCreationProgressValue) => void) => {
          onProgress?.({ stage: "checking", completedFiles: 2, totalFiles: 6 });
          await new Promise<void>((resolve) => gates.push(resolve));
          if (openFolder.mock.calls.length === 1) throw new Error("PROJECT_GIT_SECRET_MATERIAL");
          catalog = { ...catalog, version: 3, projects: [...catalog.projects, { ...project, revision: 1, createdAt: NOW, updatedAt: NOW }] };
          return { registry: catalog, project: catalog.projects.at(-1)!, created: true };
        });
        const activate = vi.fn().mockResolvedValue(undefined);
        const registry = { load: vi.fn(async () => catalog), create: vi.fn(), activate, openFolder, importDefinition: vi.fn(), replaceTeam: vi.fn() };
        const client = { load: vi.fn(async (id: string) => ({ ...projection([]), loadedProjectId: id, registryVersion: catalog.version, scope: { ...scope, projectId: id },
          projects: catalog.projects.map((project) => ({ id: project.id, name: project.name, attentionCount: 0 })) })),
          dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) };
        await act(async () => root.render(<LiveProjectCockpit bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
          contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }} notifications={{ presentAttention: vi.fn() }}
          projectResumeStorage={window.localStorage} projectWorkspaceSelection={{ select }} projectRegistryClientFactory={() => registry} clientFactory={() => client} />));
        const actions = () => container.querySelector(".factory-empty-project__actions")!;
        const openButton = () => [...actions().querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Open folder…")!;
        expect([...actions().querySelectorAll("button")].map((entry) => entry.textContent?.trim())).toEqual(["New project", "Open folder…", "Import…"]);

        await act(async () => openButton().click());
        expect(select).toHaveBeenCalledExactlyOnceWith("useFolder");
        expect(openFolder).not.toHaveBeenCalled();
        expect(container.querySelector(".factory-empty-project [role=\"alert\"], .project-creation-progress")).toBeNull();
        expect(openButton().disabled).toBe(false);

        await act(async () => openButton().click());
        expect(openFolder).toHaveBeenCalledOnce();
        expect(openFolder.mock.calls[0]![0].team).toEqual({ manager: { ...newest.manager, id: expect.any(String) }, consultants: [] });
        expect(openFolder.mock.calls[0]![0].team.manager?.id).not.toBe(workspaceConsultant.id);
        expect(container.textContent).toContain("2 of 6 files checked");
        expect(openButton().disabled).toBe(true);
        await act(async () => gates.shift()!());
        expect(container.querySelector(".factory-empty-project [role=\"alert\"]")?.textContent).toContain("source contains credential-like text");
        expect(container.querySelector(".project-creation-progress")).toBeNull();
        expect(activate).not.toHaveBeenCalled();

        await act(async () => openButton().click());
        expect(openFolder).toHaveBeenCalledTimes(2);
        expect(container.querySelector(".factory-empty-project [role=\"alert\"]")).toBeNull();
        await act(async () => gates.shift()!());
        const created = openFolder.mock.calls[1]![0];
        expect(activate).toHaveBeenCalledExactlyOnceWith(created.id);
        expect(new ProjectResumeStore(window.localStorage).selectedProjectId()).toBe(created.id);
        expect(registry.create).not.toHaveBeenCalled();
        expect(client.postMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["empty", "loaded"] as const, "ADR-328/STAFF-130/UI-106: %s New project copies the current team with new identities and Try again repeats it after a setup failure", async (entry) => {
        if (entry === "loaded") new ProjectResumeStore(window.localStorage).selectProject("project-1");
        const bound = { runtimeKind: "codex-cli" as const, configuredModel: "test-model", executionBackendId: "acp-runtime" };
        const team: ProjectWorkspaceTeam = {
          manager: { ...workspaceManager, ...bound, role: "Manager" },
          consultants: [{ ...workspaceConsultant, ...bound, role: "Consultant", roleInstructions: "Review every change." }],
        };
        let catalog: ProjectRegistryProjection = {
          id: "projects:user-owner", tenantId: "tenant-local", subjectId: "user-owner", version: 2,
          projects: [{ id: "project-1", name: "Project Alpha", organization: "Local", environment: "Development",
            dataClassification: "local", definitionSchemaVersion: 1, team, revision: 1, createdAt: NOW, updatedAt: NOW }],
        };
        const create = vi.fn().mockRejectedValueOnce(new Error("setup failed"))
          .mockImplementation(async (project) => {
            catalog = { ...catalog, version: 3, projects: [...catalog.projects, { ...project, revision: 1, createdAt: NOW, updatedAt: NOW }] };
            return catalog;
          });
        const activate = vi.fn().mockResolvedValue(undefined);
        const registry = { load: vi.fn(async () => catalog), create, activate, importDefinition: vi.fn(), replaceTeam: vi.fn() };
        const client = { load: vi.fn(async (id?: string) => ({ ...projection(), loadedProjectId: id ?? "project-1", workspaceTeam: team,
          scope: { ...scope, projectId: id ?? "project-1" } })),
          dispatch: vi.fn(), postMessage: vi.fn(), watch: vi.fn().mockResolvedValue(undefined) };
        await act(async () => {
          root.render(<LiveProjectCockpit bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value", contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-1" }}
            notifications={{ presentAttention: vi.fn() }} projectResumeStorage={window.localStorage}
            projectRegistryClientFactory={() => registry} clientFactory={() => client} />);
        });

        const dialog = () => container.querySelector('[role="dialog"]')!;
        await act(async () => newProjectButton().click());
        expect(create).toHaveBeenCalledOnce();
        expect(dialog().querySelector("h2")?.textContent).toBe("New project");
        expect(dialog().textContent).toContain("could not be created");
        expect(dialog().querySelector<HTMLButtonElement>("footer .is-primary")!.textContent).toBe("Try again");
        expect(create.mock.calls[0]![4]).toBeUndefined();
        expect(activate).not.toHaveBeenCalled();

        await act(async () => dialog().querySelector<HTMLButtonElement>("footer .is-primary")!.click());
        expect(create).toHaveBeenCalledTimes(2);
        const created = create.mock.calls[1]![0] as RegisteredProject;
        expect(created.name).toBe("New project");
        expect(created.team).toEqual({
          manager: { ...team.manager, id: expect.any(String) },
          consultants: [{ ...team.consultants[0], id: expect.any(String) }],
        });
        const ids = [created.team.manager!.id, created.team.consultants[0]!.id];
        expect(new Set(ids).size).toBe(2);
        expect(ids).not.toContain(workspaceManager.id);
        expect(ids).not.toContain(workspaceConsultant.id);
        expect(activate).toHaveBeenCalledExactlyOnceWith(created.id);
        expect(new ProjectResumeStore(window.localStorage).requiresExplicitResume(created.id, "instance-1")).toBe(false);
        expect(client.postMessage).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(
      (["empty", "loaded"] as const).flatMap((entry) =>
        (["success", "create-failure", "secret-lookalike", "missing-receipt", "activation-failure",
          "restart-before-create", "restart-after-activate", "recovering", "recovering-after-activate", "navigation", "navigation-failure",
          "parallel-create", "definition-import", "definition-import-activation-failure", "navigation-before-create",
          "navigation-round-trip-before-create"] as const)
          .map((outcome) => [entry, outcome] as const)),
      "P10CREATE-04/UI-105/106/ADR-161: fresh creation activates only its acknowledged exact project and instance",

      async (entry, outcome) => {
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("TEST_REQUEST_DISABLED")));
        const resume = new ProjectResumeStore(window.localStorage);
        if (entry === "loaded") resume.selectProject("project-1");
        let catalog = registryWithTeam({ manager: workspaceManager, consultants: [] });
        const newerNavigation = outcome === "navigation-before-create" || outcome === "navigation-round-trip-before-create";
        if (newerNavigation) catalog = { ...catalog, projects: [...catalog.projects, {
          ...catalog.projects[0]!, id: "project-2", name: "Project Beta",
        }] };
        let finishCreate!: () => void;
        const createGate = new Promise<void>((resolve) => { finishCreate = resolve; });
        const create = vi.fn<ProjectRegistryClient["create"]>(async (project) => {
          await createGate;
          if (outcome === "create-failure") throw new Error("PROJECT_CREATE_REJECTED");
          if (outcome === "secret-lookalike") throw new Error("PROJECT_GIT_SECRET_MATERIAL: private source text");
          if (outcome !== "missing-receipt") catalog = {
            ...catalog, version: catalog.version + 1,
            projects: [...catalog.projects, { ...project, revision: 1, createdAt: NOW, updatedAt: NOW }],
          };
          return catalog;
        });
        let finishActivation!: () => void;
        let rejectActivation!: (reason: Error) => void;
        const activation = new Promise<void>((resolve, reject) => { finishActivation = resolve; rejectActivation = reject; });
        const activate = vi.fn().mockReturnValue(activation);
        const importDefinition = vi.fn<ProjectRegistryClient["importDefinition"]>(async (projectId, _definition, _version, _key, _signal, team) => {
          catalog = { ...catalog, version: catalog.version + 1, projects: [...catalog.projects, {
            ...catalog.projects[0]!, id: projectId, name: "Imported project", team: team ?? { consultants: [] },
          }] };
          return catalog;
        });
        const registry = { load: vi.fn(async () => catalog), create, activate, importDefinition, replaceTeam: vi.fn() };
        let readiness: "starting" | "ready" = "starting";
        const changes = new Map<string, () => Promise<void>>();
        const client = {
          load: vi.fn(async (id: string) => {
            const project = catalog.projects.find((candidate) => candidate.id === id)!;
            return { ...projection([]), loadedProjectId: id, registryVersion: catalog.version,
              projectRevision: project.revision, workspaceTeam: project.team,
              scope: { ...scope, projectId: id, projectName: project.name },
              projects: catalog.projects.map(({ id: projectId, name }) => ({ id: projectId, name, attentionCount: 0 })),
              managerCommunication: { state: readiness, observedAt: NOW },
            };
          }),
          dispatch: vi.fn(), postMessage: vi.fn(),
          watch: vi.fn(async (id: string, onChange: () => Promise<void>, signal: AbortSignal) => {
            changes.set(id, onChange);
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          }),
        };
        const select = vi.fn(async (mode: "useFolder" | "importFolder") => ({
          status: "selected" as const, mode, selectionId: `workspace-selection:${mode}`, label: "Fixture folder",
        }));
        const diagnostics = { record: vi.fn().mockResolvedValue({ diagnosticId: "diagnostic-create-resume" }), reveal: vi.fn() };

        const clientFactory = () => client;

        const registryFactory = () => registry;

        const cockpit = (instanceId = "instance-1", serviceRecovering = false) => <LiveProjectCockpit
          bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value",
            contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId }}
          notifications={{ presentAttention: vi.fn() }} projectResumeStorage={window.localStorage}
          diagnostics={diagnostics} serviceRecovering={serviceRecovering} projectWorkspaceSelection={{ select }}
          projectRegistryClientFactory={registryFactory} clientFactory={clientFactory} />;
        await act(async () => { root.render(cockpit()); });
        if (outcome === "definition-import" || outcome === "definition-import-activation-failure") {
          // ADR-491: without native project-file dialogs, Import… opens the definition review itself.
          act(() => button(entry === "empty" ? "Import…" : "Import a project").click());
          const definition = JSON.stringify({ schemaVersion: 1, projectName: "Imported project", agents: [], workflows: [],
            policyRefs: [], providerRefs: [], channels: [{ id: "project-room", name: "Project Chat" }] });

          act(() => setTextArea(container.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, definition));
          await act(async () => { button("Review definition").click(); await vi.dynamicImportSettled(); });
          expect(importDefinition).not.toHaveBeenCalled();
          expect(activate).not.toHaveBeenCalled();
          await act(async () => button("Confirm import").click());
          expect(importDefinition).toHaveBeenCalledOnce();
          const importedId = importDefinition.mock.calls[0]![0];
          expect(importDefinition.mock.calls[0]![1]).toBe(definition);
          // ADR-491: the import copies the current team as New project does, then activates exactly the imported project.
          const importedTeam = importDefinition.mock.calls[0]![5]!;
          expect(importedTeam).toEqual({ manager: { ...workspaceManager, role: "Manager", id: expect.any(String) }, consultants: [] });
          expect(importedTeam.manager?.id).not.toBe(workspaceManager.id);
          expect(activate).toHaveBeenCalledExactlyOnceWith(importedId);
          // ADR-492: an imported definition takes the guided journey's steps like a new project.
          expect(readJourney(importedId)).toEqual({ status: "active", skipped: [], land: true });
          expect(resume.selectedProjectId()).toBe(importedId);
          expect(resume.requiresExplicitResume(importedId, "instance-1")).toBe(true);
          const fails = outcome === "definition-import-activation-failure";
          await act(async () => { if (fails) rejectActivation(new Error("PROJECT_ACTIVATION_REJECTED")); else finishActivation(); });
          // ADR-161 §4: a failed activation leaves the import selected and paused, with its Resume failure.
          expect(resume.selectedProjectId()).toBe(importedId);
          expect(resume.requiresExplicitResume(importedId, "instance-1")).toBe(fails);
          expect(container.textContent?.includes("The project could not be resumed")).toBe(fails);
          expect(container.textContent?.includes("Project paused")).toBe(fails);
          expect(container.textContent).not.toContain("could not be imported");
          expect(catalog.projects.filter(({ id }) => id === importedId)).toHaveLength(1);
          expect(activate).toHaveBeenCalledOnce();
          expect(create).not.toHaveBeenCalled();
          expect(client.postMessage).not.toHaveBeenCalled();
          expect(client.dispatch).not.toHaveBeenCalled();
          return;
        }

        const dialog = () => container.querySelector('[role="dialog"]')!;
        expect(create).not.toHaveBeenCalled();
        // ADR-328: one click creates the project in an Orchestra workspace with a copy of the current team.
        await act(async () => newProjectButton().click());
        const newId = create.mock.calls[0]![0].id;
        expect(create).toHaveBeenCalledOnce();
        expect(create.mock.calls[0]![0].name).toBe("New project");
        expect(create.mock.calls[0]![0].team).toEqual({ manager: { ...workspaceManager, role: "Manager", id: expect.any(String) }, consultants: [] });
        expect(create.mock.calls[0]![0].team.manager?.id).not.toBe(workspaceManager.id);
        expect(create.mock.calls[0]![4]).toBeUndefined();
        expect(select).not.toHaveBeenCalled();
        expect(dialog().textContent).toContain("Creating project");
        expect(dialog().querySelectorAll("input, textarea")).toHaveLength(0);
        const report = create.mock.calls[0]![5]!;
        act(() => report({ stage: "inspecting" }));
        expect(dialog().textContent).toContain("Inspecting the project folder");
        expect(dialog().querySelector("progress")?.hasAttribute("value")).toBe(false);
        act(() => report({ stage: "checking", completedFiles: 9, totalFiles: 20 }));
        expect(dialog().textContent).toContain("9 of 20 files checked");
        expect(dialog().querySelector("progress")?.value).toBe(9);
        expect(dialog().querySelector("progress")?.max).toBe(20);
        act(() => report(null));
        expect(dialog().textContent).toContain("Progress updates are temporarily unavailable");
        expect(dialog().querySelector("progress")?.hasAttribute("value")).toBe(false);
        act(() => report({ stage: "saving" }));
        expect(dialog().textContent).toContain("Saving the project");
        // ADR-328 §1/ADR-491: the card has no buttons while the project is prepared, so nothing can create it twice.
        expect(dialog().querySelector("footer")).toBeNull();
        expect(create).toHaveBeenCalledOnce();
        expect(activate).not.toHaveBeenCalled();
        expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(true);
        if (newerNavigation) {
          // Models a newer explicit selection delivered while the creation receipt is delayed.
          act(() => button("Recents").click());
          await act(async () => button("Project Beta").click());
          if (outcome === "navigation-round-trip-before-create") {

            act(() => button("Recents").click());
            await act(async () => button("Project Alpha").click());
          }
        }
        if (outcome === "restart-before-create" || outcome === "recovering") {
          await act(async () => { root.render(cockpit(outcome === "recovering" ? "instance-1" : "instance-2", outcome === "recovering")); });
        }
        await act(async () => { finishCreate(); });
        if (outcome === "create-failure" || outcome === "missing-receipt" || outcome === "secret-lookalike") {
          expect(dialog().textContent).toContain("could not be created");
          expect(container.textContent).not.toContain("private source text");
          expect(dialog().querySelector<HTMLButtonElement>("footer .is-primary")!.disabled).toBe(false);
          expect(dialog().querySelector<HTMLButtonElement>("footer .is-primary")!.textContent).toBe("Try again");
          expect(dialog().querySelector("h2")?.textContent).toBe("New project");
          const failure = dialog().textContent;
          act(() => report({ stage: "checking", completedFiles: 20, totalFiles: 20 }));
          expect(dialog().textContent).toBe(failure);
          expect(create.mock.calls[0]![6]?.aborted).toBe(true);
          expect(activate).not.toHaveBeenCalled();
          expect(catalog.projects).toHaveLength(1);
          expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(true);
        } else if (newerNavigation) {
          const selected = outcome === "navigation-before-create" ? "project-2" : "project-1";
          expect(resume.selectedProjectId()).toBe(selected);
          expect(catalog.projects.filter(({ id }) => id === newId)).toHaveLength(1);
          expect(activate).not.toHaveBeenCalled();
          expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(true);
          await act(async () => { await changes.get(selected)!(); });

          act(() => button("Recents").click());
          await act(async () => recentProject("New project").click());
          expect(activate).not.toHaveBeenCalled();
          expect(container.textContent).toContain("Project paused");

          act(() => button("Recents").click());
          await act(async () => button("Resume New project").click());
          expect(activate).toHaveBeenCalledExactlyOnceWith(newId);
          await act(async () => { finishActivation(); });
          expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(false);
          expect(create).toHaveBeenCalledOnce();
        } else if (outcome === "restart-before-create" || outcome === "recovering") {
          expect(activate).not.toHaveBeenCalled();
          expect(resume.selectedProjectId()).toBe(entry === "loaded" ? "project-1" : undefined);
          expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(true);
          expect(resume.requiresExplicitResume(newId, "instance-2")).toBe(true);
        } else {
          expect(activate).toHaveBeenCalledExactlyOnceWith(newId);
          expect(resume.selectedProjectId()).toBe(newId);
          expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(true);
          expect(container.querySelector('[role="dialog"]')).toBeNull();
          expect(container.textContent).toContain("Project paused");

          const openWorkspace = [...container.querySelectorAll<HTMLButtonElement>("button")]
            .find((entry) => entry.textContent?.trim() === "Open workspace");
          if (openWorkspace !== undefined) act(() => openWorkspace.click());
          expect(button("Send").disabled).toBe(true);
          await act(async () => { await changes.get(newId)!(); });
          expect(activate).toHaveBeenCalledOnce();

          act(() => button("Recents").click());
          expect(button("Resuming New project").disabled).toBe(true);

          act(() => button("Close recent projects").click());
          if (outcome === "parallel-create") {
            let finishSecondActivation!: () => void;
            activate.mockReturnValueOnce(new Promise<void>((resolve) => { finishSecondActivation = resolve; }));

            await act(async () => newProjectButton().click());
            const secondId = create.mock.calls[1]![0].id;
            expect(secondId).not.toBe(newId);
            expect(create.mock.calls[1]![0].name).toBe("New project 2");

            expect(activate.mock.calls.map(([id]) => id)).toEqual([newId, secondId]);
            expect(resume.selectedProjectId()).toBe(secondId);
            await act(async () => { finishActivation(); });
            expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(false);
            expect(resume.requiresExplicitResume(secondId, "instance-1")).toBe(true);
            expect(resume.selectedProjectId()).toBe(secondId);

            act(() => button("Recents").click());
            expect(button("Resuming New project 2").disabled).toBe(true);

            act(() => button("Close recent projects").click());
            await act(async () => { finishSecondActivation(); });
            expect(resume.requiresExplicitResume(secondId, "instance-1")).toBe(false);
            expect(create).toHaveBeenCalledTimes(2);
            expect(activate).toHaveBeenCalledTimes(2);
            expect(client.postMessage).not.toHaveBeenCalled();
            expect(client.dispatch).not.toHaveBeenCalled();
            return;
          }
          if (outcome === "restart-after-activate") await act(async () => { root.render(cockpit("instance-2")); });
          if (outcome === "recovering-after-activate") await act(async () => { root.render(cockpit("instance-1", true)); });
          if (outcome === "navigation" || outcome === "navigation-failure") {

            act(() => button("Recents").click());
            await act(async () => button("Project Alpha").click());
            expect(resume.selectedProjectId()).toBe("project-1");
          }
          const fails = outcome === "activation-failure" || outcome === "navigation-failure";
          const invalidated = outcome === "restart-after-activate" || outcome === "recovering-after-activate";
          await act(async () => { if (fails) rejectActivation(new Error("PROJECT_ACTIVATION_REJECTED")); else finishActivation(); });
          expect(create).toHaveBeenCalledOnce();
          expect(catalog.projects.filter(({ id }) => id === newId)).toHaveLength(1);
          expect(activate).toHaveBeenCalledOnce();
          // ADR-492: the new project begins its guided journey, opening on its first step once its flow is read.
          expect(readJourney(newId)?.status).toBe("active");
          expect(resume.requiresExplicitResume("project-1", "instance-1")).toBe(true);
          expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(fails || invalidated);
          expect(resume.requiresExplicitResume(newId, "instance-2")).toBe(true);
          expect(container.textContent).not.toContain("The project could not be created");
          if (outcome === "navigation" || outcome === "navigation-failure") {
            expect(resume.selectedProjectId()).toBe("project-1");
            expect(container.textContent).toContain("Project paused");
            expect(container.textContent).not.toContain("The project could not be resumed");
          } else if (outcome === "activation-failure") {
            expect(resume.selectedProjectId()).toBe(newId);
            expect(container.textContent).toContain("The project could not be resumed");
            expect(container.textContent).toContain("diagnostic-create-resume");
            expect(button("Send").disabled).toBe(true);
            expect(diagnostics.record).toHaveBeenCalledWith(expect.objectContaining({
              code: "APP_PROJECT_COMMAND_FAILED", operationId: `project-resume:${newId}`,
            }));
            activate.mockResolvedValue(undefined);

            act(() => button("Recents").click());
            await act(async () => button("Resume New project").click());
            expect(activate).toHaveBeenCalledTimes(2);
            expect(create).toHaveBeenCalledOnce();
            expect(resume.requiresExplicitResume(newId, "instance-1")).toBe(false);
          } else if (!invalidated) {
            expect(container.textContent).not.toContain("Project paused");
            // Direct-command drafts are available; ordinary sending waits for runtime readiness.
            expect(container.querySelector<HTMLTextAreaElement>("#manager-message")!.disabled).toBe(false);

            act(() => setTextArea(container.querySelector<HTMLTextAreaElement>("#manager-message")!, "Ordinary Manager question"));
            expect(button("Send").disabled).toBe(true);
            readiness = "ready";
            await act(async () => { await changes.get(newId)!(); });
            expect(container.querySelector<HTMLTextAreaElement>("#manager-message")!.disabled).toBe(false);
            await act(async () => { await changes.get(newId)!(); });
            expect(activate).toHaveBeenCalledOnce();
          } else {
            expect(container.textContent).toContain("Project paused");
            expect(button("Send").disabled).toBe(true);
          }
        }
        expect(client.postMessage).not.toHaveBeenCalled();
        expect(client.dispatch).not.toHaveBeenCalled();
        expect(registry.importDefinition).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["success", "failure", "restart"], "P10UX-38/UI-106: Resume addresses an unloaded pill and fences %s", async (outcome) => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => values.set(key, value),
          removeItem: (key) => values.delete(key),
        };
        const resume = new ProjectResumeStore(storage);
        const team = { manager: workspaceManager, consultants: [] };
        const registry: ProjectRegistryProjection = {
          id: "projects:owner", tenantId: "tenant-local", subjectId: "user-owner", version: 1,
          projects: ["Alpha", "Beta"].map((name) => ({
            id: name.toLowerCase(), name, organization: "Local", environment: "Development", dataClassification: "local",
            definitionSchemaVersion: 1, revision: 1, createdAt: NOW, updatedAt: NOW, team,
          })),
        };
        let settle!: () => void;
        let reject!: (error: Error) => void;
        const activation = new Promise<void>((resolve, fail) => { settle = resolve; reject = fail; });
        const activate = vi.fn().mockReturnValue(activation);
        const registryPort = { load: vi.fn().mockResolvedValue(registry), activate, create: vi.fn(), importDefinition: vi.fn(), replaceTeam: vi.fn() };
        const clientPort = {
          load: vi.fn(async (id: string) => ({ ...projection([]), loadedProjectId: id, workspaceTeam: team,
            scope: { ...scope, projectId: id, projectName: id === "beta" ? "Beta" : "Alpha" },
            projects: registry.projects.map(({ id, name }) => ({ id, name, attentionCount: 0 })),
          })),
          dispatch: vi.fn(), postMessage: vi.fn(),
          watch: vi.fn(async (_id: string, _invalidate: unknown, signal: AbortSignal) =>
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))),
        };

        const registryFactory = () => registryPort;

        const clientFactory = () => clientPort;

        const cockpit = (instanceId = "instance-1") => <LiveProjectCockpit
          bootstrap={{ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-authorization-value", contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId }}
          notifications={{ presentAttention: vi.fn() }} projectResumeStorage={storage}
          projectRegistryClientFactory={registryFactory} clientFactory={clientFactory} />;
        await act(async () => { root.render(cockpit()); });

        act(() => button("Recents").click());
        expect(activate).not.toHaveBeenCalled();
        await act(async () => { button("Resume Beta").click(); });
        expect(activate).toHaveBeenCalledExactlyOnceWith("beta");
        expect(clientPort.load).toHaveBeenCalledWith("beta", expect.any(AbortSignal), []);
        expect(resume.requiresExplicitResume("beta", "instance-1")).toBe(true);

        act(() => button("Recents").click());
        expect(button("Resuming Beta").disabled).toBe(true);
        expect(button("Resume Alpha").disabled).toBe(true);

        act(() => button("Close recent projects").click());
        if (outcome === "restart") await act(async () => { root.render(cockpit("instance-2")); });
        await act(async () => { if (outcome === "failure") reject(new Error("activation-rejected")); else settle(); });
        expect(activate).toHaveBeenCalledOnce();
        expect(resume.requiresExplicitResume("alpha", "instance-1")).toBe(true);
        expect(resume.requiresExplicitResume("beta", "instance-1")).toBe(outcome !== "success");
        expect(resume.requiresExplicitResume("beta", "instance-2")).toBe(true);
        if (outcome === "failure") expect(container.textContent).toContain("The project could not be resumed");
        if (outcome === "success") {

          act(() => button("Recents").click());
          await act(async () => { button("Resume Beta").click(); });
          expect(activate).toHaveBeenCalledTimes(2);
          expect(activate).toHaveBeenLastCalledWith("beta");
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-101/UI-105/ADR-139: switching projects opens the new project paused until its own Resume action", async () => {
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => values.set(key, value),
          removeItem: (key) => values.delete(key),
        };
        const team = { manager: workspaceManager, consultants: [] };
        const resume = new ProjectResumeStore(storage);
        for (const [projectId, generation] of [
          ["project-1", "auth-1"],
          ["project-2", "auth-2"],
        ]) {
          resume.savePresentation(
            { id: projectId, revision: 1, team },
            generation,
            {
              screen: "workspace",
              workspaceLaunched: true,
              activeChannel: { kind: "team" },
            },
          );
        }
        resume.selectProject("project-1");
        resume.markProjectResumed("project-1", "instance-1");
        const projects = [
          {
            id: "project-1",
            name: "Project Alpha",
            organization: "Local",
            environment: "Development",
            dataClassification: "local",
            definitionSchemaVersion: 1,
            team,
            revision: 1,
            createdAt: NOW,
            updatedAt: NOW,
          },
          {
            id: "project-2",
            name: "Project Beta",
            organization: "Local",
            environment: "Development",
            dataClassification: "local",
            definitionSchemaVersion: 1,
            team,
            revision: 1,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ];
        const catalog: ProjectRegistryProjection = {
          id: "projects:user-owner",
          tenantId: "tenant-local",
          subjectId: "user-owner",
          version: 2,
          projects,
        };

        const scopedProjection = (projectId: string): ProjectCockpitProjection => ({
          ...projection(),
          scope: {
            ...scope,
            projectId,
            projectName: projectId === "project-1" ? "Project Alpha" : "Project Beta",
            authorizationGeneration: projectId === "project-1" ? "auth-1" : "auth-2",
          },
          projects: [
            { id: "project-1", name: "Project Alpha", attentionCount: 0 },
            { id: "project-2", name: "Project Beta", attentionCount: 0 },
          ],
          loadedProjectId: projectId,
          workspaceTeam: team,
        });
        const load = vi.fn(async (projectId?: string) =>
          scopedProjection(projectId ?? "project-1")
        );
        const activate = vi.fn().mockResolvedValue(undefined);

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={storage}
              projectRegistryClientFactory={() => ({
                load: vi.fn().mockResolvedValue(catalog),
                activate,
                create: vi.fn(),
                importDefinition: vi.fn(),
                replaceTeam: vi.fn(),
              })}
              clientFactory={() => ({
                load,
                dispatch: vi.fn(),
                postMessage: vi.fn(),
                watch: vi.fn().mockResolvedValue(undefined),
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.textContent).not.toContain("Project paused");
        expect(activate).not.toHaveBeenCalled();

        act(() => button("Recents").click());
        await act(async () => {
          button("Project Beta").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(load).toHaveBeenLastCalledWith("project-2", expect.any(AbortSignal), expect.any(Array));
        expect(container.textContent).toContain("Project paused");
        expect(button("Send").disabled).toBe(true);
        expect(activate).not.toHaveBeenCalled();

        act(() => button("Recents").click());
        await act(async () => {
          currentProjectResumeButton().click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(activate).toHaveBeenCalledTimes(1);
        expect(activate).toHaveBeenCalledWith("project-2");
        expect(container.textContent).not.toContain("Project paused");

        act(() => button("Recents").click());
        await act(async () => {
          button("Project Alpha").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.textContent).not.toContain("Project paused");
        expect(activate).toHaveBeenCalledTimes(1);

        const questions = ["Keep the outline?", "Choose the next screen?"].map((question, i) => ({
          questionId: "question:" + String(i).repeat(32), messageId: "q-" + i, question, askedAt: NOW,
        }));
        load.mockImplementation(async (id = "project-1") => ({ ...scopedProjection(id), agentQuestions: questions }));
        vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
          const projectId = new URL(url).pathname.split("/")[2];
          return Response.json({ projectId, paused: false, items: projectId === "project-2" ?
            [{ id: questions[1]!.questionId, title: questions[1]!.question, kind: "question" }] : [] });
        }));
        await act(async () => { button("Needs you").click(); await import("../DecisionInbox.js"); });
        const row = document.querySelector<HTMLButtonElement>(".decision-inbox li button")!;
        expect(row.textContent).toContain("Choose the next screen?");
        await act(async () => { row.click(); await vi.dynamicImportSettled(); });
        expect(container.textContent).toContain("Choose the next screen?");
        expect(container.textContent).not.toContain("Keep the outline?");
        expect(activate).toHaveBeenCalledTimes(1);
        expect(button("Show all requests")).toBeDefined();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-101/ADR-139: readiness is event-driven after one explicit activation", async () => {
        vi.useFakeTimers();
        const values = new Map<string, string>();
        const storage: ProjectResumeStorage = {
          getItem: (key) => values.get(key) ?? null,
          setItem: (key, value) => {
            values.set(key, value);
          },
          removeItem: (key) => {
            values.delete(key);
          },
        };
        new ProjectResumeStore(storage).selectProject("project-1");
        const catalog: ProjectRegistryProjection = {
          id: "projects:user-owner",
          tenantId: "tenant-local",
          subjectId: "user-owner",
          version: 2,
          projects: [{
            id: "project-1",
            name: "Project Alpha",
            organization: "Local",
            environment: "Development",
            dataClassification: "local",
            definitionSchemaVersion: 1,
            team: { consultants: [] },
            revision: 1,
            createdAt: "2026-08-10T00:00:00.000Z",
            updatedAt: "2026-08-10T00:00:00.000Z",
          }],
        };
        const activate = vi.fn().mockResolvedValue(undefined);
        const load = vi.fn()
          .mockResolvedValueOnce({
            ...projection(),
            managerCommunication: {
              state: "starting",
              observedAt: "2026-08-22T18:00:00.000Z",
            },
          })
          .mockResolvedValue({
            ...projection(),
            managerCommunication: {
              state: "ready",
              observedAt: "2026-08-22T18:00:01.000Z",
            },
          });
        let publishProjectChange: (() => Promise<void>) | undefined;
        const watch = vi.fn(

          async (_projectId: string, onChange: () => Promise<void>) => {
            publishProjectChange = onChange;
          },
        );
        const registry = {
          load: vi.fn().mockResolvedValue(catalog),
          activate,
          create: vi.fn(),
          importDefinition: vi.fn(),
          replaceTeam: vi.fn(),
        };

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              projectResumeStorage={storage}
              projectRegistryClientFactory={() => registry}
              clientFactory={() => ({
                load,
                dispatch: vi.fn(),
                postMessage: vi.fn(),
                watch,
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(activate).not.toHaveBeenCalled();
        expect(load).toHaveBeenCalledTimes(1);
        await act(async () => {
          vi.advanceTimersByTime(5_000);
          await Promise.resolve();
        });
        expect(activate).not.toHaveBeenCalled();
        expect(load).toHaveBeenCalledTimes(1);

        act(() => button("Recents").click());
        await act(async () => {
          currentProjectResumeButton().click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(activate).toHaveBeenCalledTimes(1);
        expect(load).toHaveBeenCalledTimes(2);

        await act(async () => {
          await publishProjectChange?.();
          await Promise.resolve();
        });
        expect(load).toHaveBeenCalledTimes(3);
        expect(activate).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases([
      { selected: false, remaining: false }, { selected: false, remaining: true },
      { selected: true, remaining: false }, { selected: true, remaining: true },
    ], "P10UX-43/MEM-105: inline deletion preserves Recents across loaded/empty workspaces", async ({ selected, remaining }) => {
        const project = {
          id: "project-1",
          name: "Project Alpha",
          organization: "Local",
          environment: "Development",
          dataClassification: "local",
          definitionSchemaVersion: 1,
          team: { consultants: [] },
          revision: 1,
          createdAt: "2026-08-10T00:00:00.000Z",
          updatedAt: "2026-08-10T00:00:00.000Z",
        };
        let registry: ProjectRegistryProjection = {
          id: "projects:user-owner",
          tenantId: "tenant-local",
          subjectId: "user-owner",
          version: 2,
          projects: [project, ...(remaining ? [{ ...project, id: "project-2", name: "Project Beta" }] : [])],
        };
        const loadCatalog = vi.fn(async () => registry);
        const remove = vi.fn(async () => {
          registry = { ...registry, version: 3, projects: registry.projects.filter(({ id }) => id !== project.id) };
          return registry;
        });
        const resume = new ProjectResumeStore(window.localStorage);
        if (selected) resume.selectProject(project.id);
        const loadProject = vi.fn().mockResolvedValue({ ...projection(), projects: registry.projects.map(({ id, name }) => ({ id, name, attentionCount: 0 })) });
        const activate = vi.fn();

        await act(async () => {
          root.render(
            <LiveProjectCockpit
              bootstrap={{
                serviceBaseUrl: "http://127.0.0.1:49152/",
                sessionAuthorization: "session-authorization-value",
                contractVersion: "1.0.0",
                serviceVersion: "1.0.0",
                instanceId: "instance-1",
              }}
              notifications={{ presentAttention: vi.fn() }}
              clientFactory={() => ({
                load: loadProject,
                dispatch: vi.fn(),
                postMessage: vi.fn(),
                watch: vi.fn().mockResolvedValue(undefined),
              })}
              projectRegistryClientFactory={() => ({
                load: loadCatalog,
                activate,
                delete: remove,
                create: vi.fn(),
                importDefinition: vi.fn(),
                replaceTeam: vi.fn(),
              })}
              deliveryPreviewClientFactory={() => ({
                observe: vi.fn(),
                start: vi.fn(),
                restart: vi.fn(),
                stop: vi.fn().mockResolvedValue({
                  projectId: "project-1",
                  state: "stopped",
                  sessionGeneration: 0,
                  files: [],
                  logs: [],
                }),
              })}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        act(() => button("Recents").click());
        expect(container.querySelectorAll('.factory-recents__card[data-current="true"]')).toHaveLength(selected ? 1 : 0);
        const deleteButton = button("Delete Project Alpha");
        expect(deleteButton.className).toContain("factory-recents__delete");

        act(() => deleteButton.click());
        expect(container.textContent).toContain("Delete Project Alpha?");
        expect(container.textContent).toContain("Immutable audit facts and hashes are retained");
        expect(container.textContent).toContain("Local conversations, attachments, outputs, workspaces, and derived views");
        expect(container.textContent).toContain("This cannot be undone from Orchestra.");
        expect(container.textContent).toContain("Active agent work must already be finished or stopped.");
        expect(container.querySelector("dialog")?.open).toBe(true);
        expect(remove).not.toHaveBeenCalled();

        await act(async () => {
          button("Delete project").click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(remove).toHaveBeenCalledWith(
          "project-1",
          1,
          2,
          expect.any(String),
        );
        expect(loadCatalog).toHaveBeenCalledTimes(selected ? 3 : 2);
        expect(loadProject).toHaveBeenCalledTimes(selected ? 1 : 0);
        expect(activate).not.toHaveBeenCalled();
        expect(resume.selectedProjectId()).toBeUndefined();
        expect(container.querySelector("#empty-project-title")?.textContent).toBe("Projects");
        expect(container.textContent).not.toContain("Project Alpha");
        expect(container.querySelector("dialog")?.open).toBe(true);
        expect(container.querySelectorAll(".factory-recents__card")).toHaveLength(remaining ? 1 : 0);
        expect(container.textContent).toContain(remaining ? "Project Beta" : "No recent projects yet.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
