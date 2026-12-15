// Verifies workspace chat, attachments, mentions, reviews, and delivery summaries.
import { act, cloneElement, useRef, useState } from "react";
import { AgentMentionComposer } from "../AgentMentionComposer.js";
import { OpenAssetReview } from "../CanvasModePanes.js";
import { editAgentMentions, type AgentMention } from "../../core/human-chat-command.js";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type {
  CommittedChatEntry,
  ErrorEntry,
  MessageEntry,
  ProvisionalActivity,
} from "../../core/chat-activity.js";
import {
  FactoryWorkspaceChat,
  latestUnansweredHumanMessageId,
  projectNarrativeBody,
  projectNarrativeConsultant,
} from "../FactoryWorkspaceChat.js";
import { entriesForWorkspaceChannel, isOutcomeConversationEntry, outcomeCardOnlyMessageIds } from "../factory-chat-projection.js";
import type { OutgoingChatMessage } from "../outgoing-chat-message.js";
import type { WorkspaceAgent } from "../FactoryWorkspaceShared.js";
import { observedAgentModelLabels, runtimeModelLabel } from "../FactoryWorkspaceShared.js";
import type { ProviderAccountProjection } from "../../core/provider-account.js";
import type { ManagerCommunicationProjection } from "@orchestra/schemas/wire";
import type { ProjectDeliverySummaryProjection } from "../../core/delivery-summary.js";
import type { CanvasProjection } from "../../core/canvas.js";
import type { RequirementReviewProjection } from "../../core/requirement-review.js";
import type { AgentActivityProjection, TeamActivityEntry } from "../../core/agent-activity.js";
import { TeamActivityStatus } from "../TeamActivityStatus.js";
import { AgentInputDelivery } from "../AgentInputDelivery.js";
import { verifyOverview } from "./project-overview.cases.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";
import { parallelWorkPlan } from "../../../../testkit/ui/fake-project-plans.js";
import { verifyChatImageGalleryContract } from "./chat-image-gallery.cases.js";
import { verifyAgentProgressLineContract } from "./agent-progress-line.cases.js";
import { verifyProjectFolderSelectorContract } from "./project-folder-selector.cases.js";
import { verifyNativeToolPermissionContract } from "./native-tool-permission-prompt.cases.js";
import { verifyResearchRunCardContract } from "./research-run-card.cases.js";
import { verifyChatAgentWorkContract } from "./chat-agent-work.cases.js";
import { verifyComposerDesignContract } from "./human-chat-composer-design.cases.js";
import { verifyRetiredChatCommandsContract } from "./retired-chat-commands.cases.js";
import { verifyCanvasChatContract } from "./canvas-chat.cases.js";
import { verifyChatInputResponsivenessContract } from "./chat-input-responsiveness.cases.js";
import { verifyAccessibilityContract } from "./accessibility.cases.js";
import orchestraStyles from "../orchestra.css?inline";
import workspaceAppearanceStyles from "../workspace-appearance.css?raw";
import overviewStyles from "../journey-overview.css?raw";
import projectFolderSelectorStyles from "../project-folder-selector.css?raw";

/** Extract one authored CSS rule body so chat-column regressions fail on the shared stylesheet. */
function cssRule(styles: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = styles.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "u"));
  if (match === null) throw new Error(`Missing CSS rule: ${selector}`);
  return match[1]!.replace(/\s+/gu, " ").trim();
}

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

const manager: WorkspaceAgent = {
  id: "agent-maya",
  name: "Maya",
  role: "Project Manager",
  color: "#f49a91",
};

const eng1: WorkspaceAgent = {
  id: "agent-eng1",
  name: "Eng1",
  role: "Software Engineer",
  color: "#f6b757",
};

const eng2: WorkspaceAgent = {
  id: "agent-eng2",
  name: "Eng2",
  role: "Software Engineer",
  color: "#d7cf55",
};

const humanMessage: MessageEntry = {
  kind: "message",
  eventId: "event-user-1",
  channelId: "channel-project",
  committedAt: "2026-07-30T20:00:00.000Z",
  reconcilesProvisionalIds: [],
  messageId: "message-user-1",
  author: { kind: "human", displayName: "You" },
  body: "Can you show me the latest progress?",
};

const managerMessage: MessageEntry = {
  kind: "message",
  eventId: "event-manager-1",
  channelId: "channel-project",
  committedAt: "2026-07-30T20:00:01.000Z",
  reconcilesProvisionalIds: ["turn-manager-1"],
  messageId: "message-manager-1",
  author: {
    kind: "agent",
    displayName: "Maya",
    attribution: {
      logicalAgentId: "agent-maya",
      logicalRole: "Project Manager",
      attemptNumber: 1,
      executor: "Codex",
      executionLocation: "local",
    },
  },
  body: "The team is making progress.",
};

const managerResponseFailure: ErrorEntry = {
  kind: "error",
  eventId: "manager-response-failure:message-user-1",
  channelId: "channel-project",
  committedAt: "2026-07-30T20:00:01.000Z",
  reconcilesProvisionalIds: [],
  stableCode: "MANAGER_TURN_CONSULTANT_RESPONSES_INVALID",
  summary: "Maya could not complete this response. Send a follow-up to retry.",
};

const managerFollowup: MessageEntry = {
  ...managerMessage,
  eventId: "event-manager-2",
  committedAt: "2026-07-30T20:00:02.000Z",
  messageId: "message-manager-2",
  body: "The acceptance checks are running now.",
};

const deliveredMessage: MessageEntry = {
  ...managerMessage,
  eventId: "event-manager-delivered",
  messageId: "message-manager-delivered",
  body:
    "Done — the team completed and independently reviewed your request. " +
    "You can open the finished result in Output. " +
    "Output files: C:\\project\\output\\index.html, C:\\project\\output\\.npm-cache\\debug.log.",
};

const streaming: ProvisionalActivity = {
  provisionalId: "turn-manager-1",
  scopeGeneration: 1,
  channelId: "channel-project",
  kind: "providerDelta",
  summary: "raw provider text that must not appear in observed activity",
  sequence: 1,
  status: "streaming",
  observed: {
    stage: "runningCommand",
    elapsedMs: 74_000,
    workItemId: "TASK-12",
    commandCategory: "test",
    checkName: "Browser acceptance",
    diagnosticId: "diagnostic-activity-12",
  },
};

const scenarioFixture0 = async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await Promise.all([
    import("../ConsultationProgressBanner.js"),
    import("../ManagerCommunicationStatus.js"),
    import("../RequirementReviewPanel.js"),
    import("../TaskUpdateMessage.js"),
    import("../TeamActivityStatus.js"),
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => {

  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  container.remove();
};

/** Builds the chat projection supplied to the workspace shell. */ function chat(
  entries: readonly CommittedChatEntry[],
  provisional: readonly ProvisionalActivity[],
  deliverySummaryProjection?: ProjectDeliverySummaryProjection,
  consultants: readonly WorkspaceAgent[] = [],
  managerCommunication?: ManagerCommunicationProjection,
  canvases: readonly CanvasProjection[] = [],
  onOpenCanvas = vi.fn(),
  requirementReview?: RequirementReviewProjection,
  activity?: {
    readonly agentActivity: AgentActivityProjection;
    readonly onSelectAgent: (agentId: string) => void;
  },
) {
  return (
    <FactoryWorkspaceChat
      channelTitle="Project Chat"
      selectedAgent={manager}
      manager={manager}
      consultants={consultants}
      canSend
      {...(managerCommunication === undefined
        ? {}
        : { managerCommunication })}
      {...(activity === undefined
        ? {}
        : {
            agentActivity: activity.agentActivity,
            onSelectAgent: activity.onSelectAgent,
          })}
      visibleEntries={entries}
      teamConversations={[]}
      visibleProvisional={provisional}
      canvases={canvases}
      {...(requirementReview === undefined ? {} : { requirementReview })}
      showProvisional={false}
      draft=""
      sending={false}
      {...(deliverySummaryProjection === undefined
        ? {}
        : { deliverySummary: deliverySummaryProjection })}
      commands={{ promote: vi.fn() }}
      onShowProvisional={vi.fn()}
      onDraftChange={vi.fn()}
      onSubmit={vi.fn()}
      onSelectManager={vi.fn()}
      onOpenOutput={vi.fn()}
      onOpenCanvas={onOpenCanvas}
    />
  );
}

/** Builds the requirement review state shown in the canvas. */ function requirementReviewProjection(): RequirementReviewProjection {
  const statement = { key: "FR-1", text: "Offer accessible themes", sourceKeys: ["source-1"] };
  return {
    requirementSetId: "requirements-1",
    aggregateVersion: 2,
    headGeneration: 0,
    version: {
      id: "version-2",
      ordinal: 2,
      contentHash: "hash-2",
      createdAt: "2026-08-21T20:00:00.000Z",
      content: {
        desiredOutcome: "Add focused personalization with safe defaults",
        functionalRequirements: [statement],
        nonfunctionalRequirements: [],
        constraints: [],
        exclusions: [],
        assumptions: [],
        openQuestions: [],
        acceptanceCriteria: [{
          ...statement,
          key: "AC-1",
          requirementKeys: ["FR-1"],
          verifierKind: "human",
          evidenceSchemaId: "evidence-v1",
        }],
        risks: [],
        dependencies: [],
        sources: [{ key: "source-1", kind: "projectChat", ref: "message:1", required: true }],
      },
    },
    semanticDiff: {
      toVersionId: "version-2",
      desiredOutcomeChanged: true,
      changes: [{ section: "functionalRequirements", key: "FR-1", kind: "added" }],
      materiality: "material",
      materialReasons: ["first accepted baseline"],
    },
    semanticDiffHash: "a".repeat(64),
    impact: {
      asOf: "project-feed:2",
      materiality: "material",
      affectedPlanVersionIds: [],
      affectedPlanTaskIds: [],
      affectedWorkItemIds: [],
      affectedAttemptIds: [],
      affectedCheckIds: [],
      affectedEvidenceIds: [],
      scheduleEffects: [],
      budgetEffects: [],
      reworkRefs: [],
      riskRefs: [],
      approvalRefs: [],
      safeBoundaryHolds: [],
      unknownCategories: [],
    },
    impactHash: "b".repeat(64),
    actionHash: "c".repeat(64),
    blockers: {
      missingRequiredSourceKeys: [],
      invalidCriterionKeys: [],
      policyHold: false,
      requiredApprovalsSatisfied: true,
      unknownImpactBlocks: false,
    },
  };
}

/** Builds the active review canvas around a selected artifact. */ function activeReviewCanvas(): CanvasProjection {
  return {
    envelope: {
      schemaVersion: "canvas-envelope-v1",
      viewKind: "vision",
      tenantId: "tenant-1",
      projectId: "project-1",
      authorizedViewerClass: "project-member",
      projectionName: "ProjectVisionCanvas",
      projectionVersion: "project-canvas-v1",
      projectionGeneration: 2,
      snapshotGeneration: "project-feed:2",
      authorizationGeneration: "local-auth-1",
      asOf: "2026-08-21T23:42:27.240Z",
      subjectIds: ["requirement-set-1", "consultation-1"],
      sourceCoordinates: ["consultation:consultation-1@2"],
      evidenceCoordinates: [],
      viewModel: {
        kind: "vision",
        desiredOutcome: "Choose personalization options",
        groups: [{
          groupId: "consultations",
          order: 2,
          label: "Consultations",
          facts: [{
            factId: "consultation:consultation-1",
            order: 0,
            label: "Review personalization options",
            stateLabel: "Review in progress",
            state: "provisional",
            detail: "1 of 2 specialists finished · 1 response · 0 failures",
            sourceCoordinates: ["consultation:consultation-1@2"],
            evidenceCoordinates: [],
          }],
        }],
      },
      actions: [],
      invalidationSubjects: ["consultation:consultation-1"],
      presentationHints: ["quiet"],
      payloadHash: `sha256:${"a".repeat(64)}`,
      auditCorrelationId: "canvas:vision:project-1:2",
    },
  };
}

/** Builds the delivery summary shown beside the conversation. */ function deliverySummary(): ProjectDeliverySummaryProjection {
  return {
    sourceMessageId: deliveredMessage.messageId,
    title: "Build the web app",
    summary: "Delivered a self-contained web app.",
    files: ["C:\\project\\output\\index.html"],
    fileCount: 1,
  };
}

/** Builds the attachment-composer state used by chat tests. */ function attachmentComposer(onSelectFiles: (files: readonly File[]) => void) {
  return (
    <FactoryWorkspaceChat
      channelTitle="Project Chat"
      selectedAgent={manager}
      manager={manager}
      consultants={[]}
      canSend
      visibleEntries={[]}
      teamConversations={[]}
      visibleProvisional={[]}
      showProvisional={false}
      draft=""
      sending={false}
      commands={{ promote: vi.fn() }}
      onShowProvisional={vi.fn()}
      onDraftChange={vi.fn()}
      onSelectFiles={onSelectFiles}
      onSubmit={vi.fn()}
      onSelectManager={vi.fn()}
      onOpenOutput={vi.fn()}
    />
  );
}

/** Builds a drag-and-drop transfer event for attachment tests. */ function transferEvent(
  type: string,
  property: "clipboardData" | "dataTransfer",
  value: object,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, property, { value });
  return event;
}

it("UI-157/NFR-MNT-001: factory-workspace-chat scenario", async () => {
  await verifyOverview();
  await verifyChatImageGalleryContract();
  await assertUICase("UI-120/UI-159: search focuses and scrolls only the transcript, overriding the old reading position", async () => {
    const positions = new Map([["project-chat", { scrollTop: 350 }]]);
    const located = vi.fn();
    const render = (id?: string) => act(async () => {
      root.render(cloneElement(chat([humanMessage, managerMessage, managerFollowup], []), {
        scrollRestoration: { key: "project-chat", positions },
        messageTarget: id ? { id } : undefined, onMessageLocated: located,
      }));
    });
    await render();
    const timeline = container.querySelector<HTMLOListElement>(".factory-chat__timeline")!;
    const row = timeline.querySelector<HTMLElement>('[data-scroll-anchor="event-manager-1"]')!;
    Object.defineProperties(timeline, {
      clientHeight: { value: 400 }, clientTop: { value: 2 }, scrollHeight: { value: 2000 },
    });
    timeline.scrollTop = 350;
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 600, 404));
    let targetTop = 900, height = 80;
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(0, 102 + targetTop - timeline.scrollTop, 600, height));
    // A browser would scroll every enclosing viewport, moving the menu and toolbar off screen.
    row.scrollIntoView = vi.fn(() => { container.scrollTop = 115; });
    await render(managerMessage.eventId);
    expect(container.scrollTop).toBe(0);
    expect(document.activeElement).toBe(row);
    expect(timeline.scrollTop).toBe(740);
    expect(positions.get("project-chat")).toMatchObject({ scrollTop: 740, anchorId: managerMessage.eventId });
    expect(located).toHaveBeenCalledWith(undefined);
    await render();
    expect(timeline.scrollTop).toBe(740);
    height = 610;
    targetTop = 480;
    await render(managerMessage.eventId);
    expect(timeline.scrollTop).toBe(480);
    height = 40;
    targetTop = 1960;
    await render(managerMessage.eventId);
    expect(timeline.scrollTop).toBe(1600);
    expect(container.scrollTop).toBe(0);
    act(() => row.blur());
    expect(row.hasAttribute("tabindex")).toBe(false);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-120/122: outgoing human messages show sending and sent without inventing committed activity", async () => {
    const outgoing: OutgoingChatMessage = { idempotencyKey: "outgoing-one", projectId: "project-1", channelId: "channel-project",
      content: "First line\n<img src=untrusted> **plain text**", attachmentCount: 2, state: "sending" };
    const view = (messages: readonly OutgoingChatMessage[] | undefined, canSend = true, selectedAgent = manager, entries = [humanMessage]) =>
      cloneElement(chat(entries, []), { projectId: "project-1", canSend, selectedAgent,
        ...(messages === undefined ? {} : { outgoingMessages: messages }) });
    await act(async () => root.render(view([outgoing])));
    const bubble = container.querySelector(".factory-message--outgoing")!;
    expect(bubble.classList.contains("factory-message--human")).toBe(true);
    expect(bubble.getAttribute("data-outgoing-message")).toBe(outgoing.idempotencyKey);
    expect(bubble.getAttribute("aria-label")).toBe("Your outgoing message");
    expect(bubble.querySelector(".factory-message__outgoing-text")?.textContent).toBe(outgoing.content);
    expect(bubble.querySelector("img, time, a")).toBeNull();
    expect(bubble.querySelector('[role="status"]')?.textContent).toBe("Sending…");
    expect(bubble.textContent).toContain("2 attachments");
    expect(container.querySelectorAll(".factory-chat__timeline .factory-message")).toHaveLength(2);
    expect(container.querySelector(".factory-chat__timeline > li:last-child .factory-message")).toBe(bubble);
    await act(async () => root.render(view([{ ...outgoing, state: "sent", messageId: "message:committed", channelVersion: 4 }])));
    expect(container.querySelector(".factory-message--outgoing")).toBe(bubble);
    expect(bubble.querySelector('[role="status"]')?.textContent).toBe("Sent");
    expect(bubble.querySelector("time")).toBeNull();
    expect(cssRule(orchestraStyles, ".factory-message__outgoing-text")).toContain("white-space: pre-wrap");
    await act(async () => root.render(view([{ ...outgoing, content: "", attachmentCount: 1 }], true, manager, [])));
    expect(container.querySelector(".factory-message__outgoing-text")).toBeNull();
    expect(container.querySelector(".factory-message--outgoing")?.textContent).toContain("1 attachment");
    expect(container.querySelector(".factory-chat__empty")).toBeNull();
    for (const hidden of [view(undefined), view([]), view([outgoing], false), view([outgoing], true, eng1)]) {
      await act(async () => root.render(hidden));
      expect(container.querySelector(".factory-message--outgoing")).toBeNull();
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-174/UI-120: main chat mounts generated images and releases previews when local service disconnects", async () => {
    const revoke = vi.fn();
    const BrowserURL = URL;
    vi.stubGlobal("URL", class extends BrowserURL {
      static createObjectURL = () => "blob:main-chat-image";
      static revokeObjectURL = revoke;
    });
    const image = { imageId: "generated-one", position: 1, safeName: "image-one.png", mediaType: "image/png" as const,
      byteLength: 3, contentDigest: "a".repeat(64) };
    const load = vi.fn(async () => new Blob(["png"], { type: "image/png" }));
    const view = (disabled: boolean) => cloneElement(chat([humanMessage], []), {
      chatImageGallery: { galleryId: "gallery-one", totalCount: 1, images: [image] },
      imagePreviewsDisabled: disabled, commands: { promote: vi.fn(), loadChatImage: load },
    });
    await act(async () => root.render(view(false)));
    const gallery = container.querySelector("[aria-label='Generated images']")!;
    expect(gallery.closest(".factory-chat__timeline")).not.toBeNull();
    expect(gallery.querySelector("img")?.getAttribute("src")).toBe("blob:main-chat-image");
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => root.render(view(true)));
    expect(container.querySelector("[aria-label='Generated images'] img")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:main-chat-image");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // ADR-348: the progress line above the message box runs inside this scenario (P10TEST-01 scenario budget).
  await verifyAgentProgressLineContract();
  await assertUICase("UI-106/159 keeps the current folder accessible and dismisses without selecting another project",
    verifyProjectFolderSelectorContract, { before: [], after: [] });
  await assertUICase("UI-125: a non-Claude agent uses the same card for a scoped one-time choice",
    verifyNativeToolPermissionContract, { before: [], after: [] });
  await assertUICase("UI-125/FR-RUNTIME-008: the composer exposes a separate project setting between tool requests", async () => {
    const b = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "s".repeat(48),
      contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "approval" };
    let grant = { enabled: false, version: 0 };
    let conflict = false;
    let unavailable = false;
    const onSubmit = vi.fn();
    const { inits, urls } = stubBrowserFetch((url, init) => {
      if (url.endsWith("/execution-control")) return Response.json({ agentId: manager.id, version: 0, paused: false, state: "running" });
      if (url.endsWith("/manager-takeover")) return Response.json({ enabled: false, version: 0 });
      if (url.includes("/other/tool-permissions")) return Response.json([]);
      if (init?.method === "POST") {
        if (conflict) {
          grant = { enabled: true, version: 4 };
          return new Response(null, { status: 409 });
        }
        grant = { enabled: !grant.enabled, version: grant.version + 1 };
        return Response.json(grant);
      }
      if (unavailable) return new Response(null, { status: 503 });
      return Response.json({ requests: [], autoApprovals: [], projectApproval: grant });
    });
    const render = async (projectId: string, suspended = false) => {
      await act(async () => {
        root.render(cloneElement(chat([humanMessage], []), {
          projectId, projectName: "StoreFront", projectSuspended: suspended,
          draft: "Keep my draft", commands: { promote: vi.fn(), b }, onSubmit,
        }));
      });
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    const posts = () => inits.filter(init => init?.method === "POST");
    const trigger = () => container.querySelector<HTMLButtonElement>(".factory-chat__tools .chat-approval__trigger")!;
    const toggle = () => container.querySelector<HTMLButtonElement>(".chat-approval [role=switch]")!;
    const refresh = async () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await render("store");
    expect(urls.filter(url => url.includes("/tool-permissions?"))).toHaveLength(1);
    expect(trigger().textContent).toContain("Approve for me");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".native-tool-permission")).toBeNull();
    await act(async () => trigger().click());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector(".chat-approval__panel")?.textContent).toContain("StoreFront");
    expect(posts()).toHaveLength(0);
    await act(async () => {
      toggle().focus();
      toggle().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(toggle()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await act(async () => trigger().click());
    await act(async () => toggle().click());
    expect(posts()[0]?.body).toBe(JSON.stringify({ enabled: true, expectedVersion: 0 }));
    expect(urls).toContain("http://127.0.0.1:49152/projects/store/tool-permissions/project-approval");
    expect(trigger().dataset.enabled).toBe("true");
    expect(container.querySelector(".native-tool-permission")).toBeNull();
    await act(async () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(toggle()).toBeNull();
    await act(async () => trigger().click());
    unavailable = true;
    await refresh();
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    await act(async () => toggle().click());
    expect(posts()).toHaveLength(1);
    unavailable = false;
    await refresh();
    conflict = true;
    await act(async () => toggle().click());
    expect(posts()).toHaveLength(2);
    expect(container.querySelector(".chat-approval__panel")?.textContent).toContain("changed elsewhere");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await act(async () => trigger().click());
    await act(async () => container.querySelector<HTMLButtonElement>(".chat-approval__notice button")!.click());
    expect(container.querySelector(".chat-approval__notice")).toBeNull();
    await act(async () => trigger().click());
    conflict = false;
    await act(async () => toggle().click());
    expect(posts()[2]?.body).toBe(JSON.stringify({ enabled: false, expectedVersion: 4 }));
    expect(trigger().dataset.enabled).toBe("false");
    expect(container.querySelector<HTMLTextAreaElement>("#manager-message")!.value).toBe("Keep my draft");
    expect(onSubmit).not.toHaveBeenCalled();
    await render("store", true);
    expect(trigger()).toBeNull();
    await render("other");
    expect(trigger()).toBeNull();
    expect(posts()).toHaveLength(3);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-125/FR-RUNTIME-008: automatic Manager takeover is opt-in and independent of project tool approval", async () => {
    const b = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "s".repeat(48),
      contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "takeover" };
    let grant = { enabled: false, version: 0 };
    let conflict = false;
    let unavailable = false;
    const { inits, urls } = stubBrowserFetch((url, init) => {
      if (url.endsWith("/execution-control")) return Response.json({ agentId: manager.id, version: 0, paused: false, state: "running" });
      if (url.endsWith("/manager-takeover")) {
        if (unavailable) return new Response(null, { status: 503 });
        if (init?.method === "POST") {
          if (conflict) {
            grant = { enabled: false, version: 4 };
            return new Response(null, { status: 409 });
          }
          grant = { enabled: !grant.enabled, version: grant.version + 1 };
        }
        return Response.json(grant);
      }
      return Response.json({ requests: [], autoApprovals: [], projectApproval: { enabled: true, version: 8 } });
    });
    const render = async (projectId: string) => {
      await act(async () => {
        root.render(cloneElement(chat([humanMessage], []), {
          projectId, projectName: "Aquarium", commands: { promote: vi.fn(), b }, onSubmit: vi.fn(),
        }));
      });
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    const posts = () => inits.filter(init => init?.method === "POST");
    const trigger = () => container.querySelector<HTMLButtonElement>(".chat-approval__trigger")!;
    const toggle = () => container.querySelector<HTMLButtonElement>(".chat-approval__takeover [role=switch]")!;
    await render("aquarium");
    expect(urls.some(url => url.endsWith("/manager-takeover"))).toBe(false);
    await act(async () => trigger().click());
    expect(urls).toContain("http://127.0.0.1:49152/projects/aquarium/manager-takeover");
    expect(trigger().dataset.enabled).toBe("true");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector(".chat-approval__takeover")?.textContent).toContain("different account");
    expect(posts()).toHaveLength(0);
    await act(async () => toggle().click());
    expect(posts()[0]?.body).toBe(JSON.stringify({ enabled: true, expectedVersion: 0 }));
    const headers = new Headers(posts()[0]?.headers);
    expect(headers.get("X-Orchestra-Session")).toBe(b.sessionAuthorization);
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    await act(async () => trigger().click());
    await act(async () => trigger().click());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle().click());
    expect(posts()[1]?.body).toBe(JSON.stringify({ enabled: false, expectedVersion: 1 }));
    expect(new Headers(posts()[1]?.headers).get("Idempotency-Key")).not.toBe(headers.get("Idempotency-Key"));
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(trigger().dataset.enabled).toBe("true");
    conflict = true;
    await act(async () => toggle().click());
    expect(container.querySelector(".chat-approval__takeover")?.textContent).toContain("changed elsewhere");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    unavailable = true;
    await render("other");
    await act(async () => trigger().click());
    expect(urls).toContain("http://127.0.0.1:49152/projects/other/manager-takeover");
    expect(toggle()).toBeNull();
    unavailable = false;
    await act(async () => container.querySelector<HTMLButtonElement>(".chat-approval__takeover button")!.click());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(posts()).toHaveLength(3);
    expect(urls.some(url => url.endsWith("/project-approval"))).toBe(false);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await verifyResearchRunCardContract();
  await verifyChatAgentWorkContract();
  await verifyComposerDesignContract();
  await verifyRetiredChatCommandsContract();
  await verifyCanvasChatContract();
  await verifyChatInputResponsivenessContract();
  await assertUICase("UI-120/123/159: a same-id refresh keeps selected text while authorship, time, delivery and content stay live", async () => {
    const show = async (entry: MessageEntry) => {
      await act(async () => root.render(chat([entry, managerMessage], [])));
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    await show(humanMessage);
    const row = container.querySelector<HTMLElement>('[data-scroll-anchor="event-user-1"]')!;
    const text = row.querySelector(".conversation-markdown p")!.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, 0, text, 7);
    expect(selection.toString()).toBe("Can you");
    const changed: MessageEntry = { ...humanMessage, author: { kind: "human", displayName: "Alex" },
      committedAt: "2026-08-01T12:00:00.000Z",
      humanCommandReceipt: { workItemId: "task-1", status: "rejected", reasonCode: "TASK_CHANGED" } };
    await show(changed);
    expect(row.querySelector("header strong")?.textContent).toBe("Alex");
    expect(row.querySelector("time")?.dateTime).toBe(changed.committedAt);
    expect(row.querySelector('[role="alert"]')?.textContent).toContain("TASK_CHANGED");
    expect(row.querySelector(".conversation-markdown p")?.firstChild).toBe(text);
    expect(selection.toString()).toBe("Can you");
    await show({ ...changed, body: "Check the updated Task.",
      humanCommandReceipt: { workItemId: "task-1", commandKind: "question", status: "committed" } });
    expect(row.textContent).toContain("Check the updated Task.");
    expect(row.textContent).not.toContain(humanMessage.body);
    expect(row.textContent).toContain("Question sent");
    expect(row.querySelector('[role="alert"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // NFR-UX-001/P10-08: the app's accessibility checks across its views run inside this scenario (P10TEST-01 scenario budget).
  await verifyAccessibilityContract();
  await assertUICase("UI-120/165 projected delivery keeps cancelled text and retries only the queued input", async () => {
    const input = { agentId: manager.id, agentAttemptId: "attempt-manager", version: 2, state: "queued" as const };
    const cancel = vi.fn().mockRejectedValueOnce(new Error("uncertain transport")).mockResolvedValue(true);
    const view = (delivery: NonNullable<MessageEntry["agentInput"]>) => <AgentInputDelivery projectId="project-1"
      messageId={humanMessage.messageId} input={delivery} onCancel={cancel} />;
    await act(async () => root.render(view(input)));
    expect(container.textContent).toContain("Queued");
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(container.textContent).toContain("Couldn’t cancel this message");
    expect(container.textContent).not.toContain("Cancelled");
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(cancel.mock.calls[1]).toEqual(cancel.mock.calls[0]);
    expect(cancel.mock.calls[0]?.slice(0, 3)).toEqual(["project-1", humanMessage.messageId, input]);
    expect(container.textContent).toContain("Queued"); // Click acknowledgement does not update the projection.
    await act(async () => root.render(view({ ...input, version: 3, state: "cancelled" })));
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("Cancelled · Message saved");
    expect(latestUnansweredHumanMessageId([{ ...humanMessage, agentInput: { ...input, state: "cancelled" } }], manager, [])).toBeUndefined();
    expect(latestUnansweredHumanMessageId([{ ...humanMessage, agentInput: { ...input, state: "failed" } }], manager, [])).toBeUndefined();
    await act(async () => root.render(view({ ...input, state: "delivered" })));
    expect(container.textContent).toContain("Delivered to agent");
    expect(container.querySelector("button")).toBeNull();
    await act(async () => root.render(view({ ...input, state: "dispatching" })));
    expect(container.textContent).toContain("Sending to agent");
    expect(container.querySelector("button")).toBeNull();
    await act(async () => { root.render(chat([{ ...humanMessage, agentInput: { ...input, state: "cancelled" } }], [])); await vi.dynamicImportSettled(); });
    expect(container.textContent).toContain(humanMessage.body);
    expect(container.textContent).toContain("Cancelled · Message saved");
    expect(container.textContent).not.toContain("Waiting for Maya");
    await act(async () => { root.render(chat([{ ...humanMessage, agentInput: { ...input, state: "dispatching" } }], [])); await vi.dynamicImportSettled(); });
    expect(container.textContent).toContain(humanMessage.body);
    expect(container.textContent).toContain("Sending to agent");
    expect(container.textContent).not.toContain("Cancel queued message");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("PM-134/UI-169 selected mentions retain identity across filtering, editing and direct commands", async () => {
    let selected: readonly AgentMention[] = [];
    const sent = vi.fn();

    /** Renders mention behavior with deterministic roster data. */ function MentionFixture() {
      const [draft, changeDraft] = useState("@");
      const [mentions, changeMentions] = useState<readonly AgentMention[]>([]);
      const inputRef = useRef<HTMLTextAreaElement>(null);
      return <AgentMentionComposer inputRef={inputRef} draft={draft} mentions={mentions}
        agents={[eng1, eng2, { ...eng1, id: "duplicate-name", role: "Security Engineer" }]} disabled={false}
        placeholder="Message" onSubmit={sent} onChange={(value, tokens) => { changeDraft(value); changeMentions(tokens); selected = tokens; }} />;
    }
    await act(async () => root.render(<MentionFixture />));
    expect(container.querySelectorAll('[role="option"]').length).toBe(3);
    const input = container.querySelector<HTMLTextAreaElement>("textarea")!;

    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
      input.setSelectionRange(value.length, value.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type("@Eng2");
    expect(container.querySelectorAll('[role="option"]').length).toBe(1);

    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(input.value).toBe("@Eng2 ");
    expect(selected).toEqual([{ agentId: eng2.id, label: eng2.name, start: 0, end: 5 }]);
    expect(container.querySelector("mark")?.textContent).toBe("@Eng2");
    expect(sent).not.toHaveBeenCalled();
    type("@Eng2 @Eng1");
    expect(container.querySelectorAll('[role="option"]').length).toBe(2);

    act(() => container.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]!.click());
    expect(selected.map(({ agentId }) => agentId)).toEqual([eng2.id, "duplicate-name"]);
    const first = selected[0]!;

    act(() => { input.focus(); input.setSelectionRange(first.end, first.end); input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true })); });
    expect(selected.map(({ agentId }) => agentId)).toEqual(["duplicate-name"]);
    expect(input.value).not.toContain("@Eng2");
    expect(editAgentMentions("@Eng1", "@EngX", [{ agentId: eng1.id, label: "Eng1", start: 0, end: 5 }])).toEqual([]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // "PM-123/UI-120/157 manager response indicator"
  {
    await assertUICase("REQ-103/UI-157 keeps a proposed Requirement Set in the Manager's Markdown conversation", async () => {
        const proposalMessage: MessageEntry = {
          ...managerMessage,
          body: "## Personalization proposal\n\n- Add accessible themes\n- Preserve safe defaults\n\n**Decision needed:** Accept this proposal or request changes.",
        };
        await act(async () => {
          root.render(chat(
            [proposalMessage],
            [],
            undefined,
            [],
            undefined,
            [],
            vi.fn(),
            requirementReviewProjection(),
          ));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        const message = container.querySelector(".factory-message");
        const decision = container.querySelector(".requirement-review--chat");
        expect(message?.querySelector("[data-markdown-profile='orchestra.markdown.v1']")).not.toBeNull();
        expect(message?.textContent).toContain("Personalization proposal");
        expect(message?.textContent).toContain("Decision needed:");
        expect(decision?.textContent).toContain("Accept requirements");
        if (message === null || decision === null) {
          throw new Error("expected the proposal message and its decision controls");
        }
        expect(message.compareDocumentPosition(decision)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-103/UI-152/UI-162 keeps active specialist review visible in chat", async () => {
        const openCanvas = vi.fn();
        await act(async () => {
          root.render(chat([], [], undefined, [], undefined, [activeReviewCanvas()], openCanvas));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(container.textContent).toContain("Team review in progress");
        expect(container.textContent).toContain("Review personalization options");
        expect(container.textContent).toContain("1 of 2 specialists finished");

        act(() => container.querySelector<HTMLButtonElement>(".consultation-progress > button")?.click());
        expect(openCanvas).toHaveBeenCalledWith("vision");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("PM-134/UI-169 permits composing direct commands while Manager readiness still gates ordinary sends", async () => {
        await act(async () => {
          root.render(chat([], [], undefined, [], {
            state: "starting",
            observedAt: "2026-08-20T17:00:00.000Z",
            agents: [
              { agentId: "agent-m1", name: "Maya", role: "manager", state: "ready", observedAt: "2026-08-20T17:00:00.000Z" },
              { agentId: "agent-c1", name: "C1", role: "consultant", state: "starting", observedAt: "2026-08-20T17:00:00.000Z" },
            ],
          }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).toContain("Starting Maya's runtime");
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);
        expect(
          container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')
            ?.disabled,
        ).toBe(true);

        await act(async () => {
          root.render(chat([], [], undefined, [], {
            state: "ready",
            observedAt: "2026-08-20T17:00:01.000Z",
            agents: [
              { agentId: "agent-m1", name: "Maya", role: "manager", state: "ready", observedAt: "2026-08-20T17:00:01.000Z" },
              { agentId: "agent-c1", name: "C1", role: "consultant", state: "ready", observedAt: "2026-08-20T17:00:01.000Z" },
            ],
          }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).not.toContain("Maya is ready");
        expect(container.querySelector("#manager-communication-status")).toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);

        await act(async () => {
          root.render(chat([], [], undefined, [], {
            state: "ready",
            observedAt: "2026-08-20T17:00:02.000Z",
            agents: [
              { agentId: "agent-m1", name: "Maya", role: "manager", state: "ready", observedAt: "2026-08-20T17:00:02.000Z" },
              { agentId: "agent-c1", name: "C1", role: "consultant", state: "failed", observedAt: "2026-08-20T17:00:02.000Z", reasonCode: "PERSISTENT_BACKEND_START_FAILED" },
            ],
          }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).not.toContain("Maya is ready");
        expect(container.querySelector("#manager-communication-status")).toBeNull();
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);

        await act(async () => {
          root.render(chat([], [], undefined, [], {
            state: "failed",
            observedAt: "2026-08-20T17:00:03.000Z",
            reasonCode: "PERSISTENT_BACKEND_START_FAILED",
            agents: [
              { agentId: "agent-m1", name: "Maya", role: "manager", state: "failed", observedAt: "2026-08-20T17:00:03.000Z", reasonCode: "PERSISTENT_BACKEND_START_FAILED" },
              { agentId: "agent-c1", name: "C1", role: "consultant", state: "ready", observedAt: "2026-08-20T17:00:03.000Z" },
            ],
          }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).toContain("Maya's runtime is not ready");
        expect(container.textContent).toContain("PERSISTENT_BACKEND_START_FAILED");
        expect(container.querySelector<HTMLTextAreaElement>("#manager-message")?.disabled)
          .toBe(false);
        expect(container.textContent).not.toContain("Trying again");
        await act(async () => {
          root.render(chat([], [], undefined, [], {
            state: "failed", observedAt: "2026-08-20T17:00:04.000Z", reasonCode: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE",
          }));
        });
        expect(container.textContent).toContain("Maya's model request was too large");
        expect(container.textContent).not.toMatch(/runtime is not ready|PROVIDER_REQUEST_TOO_LARGE|Trying again/);
        // ADR-373: a project whose start failed says when Orchestra tries again.
        await act(async () => {
          root.render(chat([], [], undefined, [], {
            state: "failed",
            observedAt: "2026-08-20T17:00:03.000Z",
            reasonCode: "PROJECT_ROSTER_RUNTIME_NOT_READY",
            retryAt: "2026-08-20T17:00:33.000Z",
          }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.querySelector(".factory-chat__communication-retry")?.textContent)
          .toBe(`Trying again at ${new Date("2026-08-20T17:00:33.000Z").toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/121/157/162 keeps the observation lane once across updates when there are no assigned subagent Tasks", async () => {
        const onSelectAgent = vi.fn();
        const agentActivity: AgentActivityProjection = {
          asOfPosition: "jira:42|runtime:19",
          rosterCount: 3,
          activeAgentCount: 2,
          agents: [
            {
              agent: manager,
              responsibility: "manager",
              status: "responding",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
            },
            {
              agent: eng1,
              responsibility: "consultant",
              status: "working",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
            },
            {
              agent: eng2,
              responsibility: "consultant",
              status: "ready",
              activeTaskCount: 0,
              tasks: [],
              narrative: [],
              narrativeTruncated: false,
            },
          ],
          teamActivity: {
            projectId: "project-1",
            truncated: false,
            entries: [{
              activityId: "edit-1",
              agentId: eng1.id,
              agentName: eng1.name,
              label: "Using edit",
              kind: "tool",
              status: "working",
              occurredAt: "2026-09-20T18:00:00.000Z",
            }],
          },
        };
        const render = async (projection: AgentActivityProjection) => {
          root.render(cloneElement(chat(
            [],
            [],
            undefined,
            [eng1, eng2],
            {
              state: "ready",
              observedAt: "2026-09-20T18:00:00.000Z",
              agents: [
                { agentId: manager.id, name: manager.name, role: "manager", state: "ready", observedAt: "2026-09-20T18:00:00.000Z" },
                { agentId: eng1.id, name: eng1.name, role: "consultant", state: "ready", observedAt: "2026-09-20T18:00:00.000Z" },
              ],
            },
            [],
            vi.fn(),
            undefined,
            { agentActivity: projection, onSelectAgent },
          ), {
            projectId: "project-1",
            liveActivity: { projectId: "project-1", enabled: true, visible: true, onEnabledChange: vi.fn() },
          }));
          await vi.dynamicImportSettled();
        };
        await act(async () => {
          await render(agentActivity);
        });

        const activity = container.querySelector<HTMLElement>('[data-activity-id="edit-1"]')!;
        expect(activity.textContent).toContain("Eng1Using edit");
        expect(activity.closest(".team-activity-status")?.parentElement?.classList.contains("factory-chat"))
          .toBe(true);
        expect(container.querySelector("#manager-communication-status")).toBeNull();
        expect(container.textContent).not.toContain("Maya is ready");
        expect(container.querySelectorAll('[data-activity-id="edit-1"]')).toHaveLength(1);
        expect(container.querySelector(".factory-chat__team-activity")).toBeNull();

        act(() =>
          activity.querySelector<HTMLButtonElement>(".team-activity-status__agent")?.click(),
        );
        expect(onSelectAgent).toHaveBeenCalledWith("agent-eng1");

        const completed: AgentActivityProjection = {
          ...agentActivity,
          teamActivity: {
            ...agentActivity.teamActivity!,
            entries: [{
              ...agentActivity.teamActivity!.entries[0]!,
              label: "Used edit",
              status: "succeeded",
            }],
          },
        };
        await act(async () => {
          await render(completed);
        });
        expect(container.querySelectorAll('[data-activity-id="edit-1"]')).toHaveLength(1);
        expect(container.querySelectorAll('[data-activity-id="edit-1"] .team-activity-status__label')).toHaveLength(1);
        expect(container.querySelector('[data-activity-id="edit-1"]')?.textContent).toContain("Eng1Used edit");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/165: main chat keeps Manager and parallel agent work visible, respecting pause and view preferences", async () => {
        const projection: AgentActivityProjection = {
          asOfPosition: "42", rosterCount: 3, activeAgentCount: 3,
          agents: [eng1, eng2].map((agent, index) => ({ agent, responsibility: "consultant", status: "working",
            activeTaskCount: 1, narrative: [], narrativeTruncated: false,
            tasks: [{ id: `task-${index}`, key: `TASK-${index}`, title: `Work by ${agent.name}`,
              state: "IN_PROGRESS", attention: "NORMAL", execution: index === 0 ? "running" : "queued" }],
          })),
          teamActivity: { projectId: "project-test", truncated: false, entries: [{
            activityId: "running-tool", agentId: eng1.id, agentName: eng1.name,
            kind: "tool", status: "working", label: "Rotating tool", occurredAt: "2026-10-05T06:00:00Z",
          }] },
        };
        const content = chat([humanMessage], [], undefined, [eng1, eng2],
          { state: "responding", observedAt: "2026-10-05T06:00:00Z" }, [], vi.fn(), undefined,
          { agentActivity: projection, onSelectAgent: vi.fn() });
        const liveActivity = { projectId: "project-test", enabled: true, visible: true, onEnabledChange: vi.fn() };
        const render = async (extra = {}) => { await act(async () => {
          root.render(cloneElement(content, { projectId: "project-test", liveActivity, ...extra }));
          await vi.dynamicImportSettled();
        }); };
        await render();
        expect(container.querySelector("#manager-communication-status")?.textContent).toContain("Maya is preparing a response");
        // P10COMPOSER-01: who is working is the message box's first line; the Agent's own line stays above the box.
        const work = container.querySelector(".chat-agent-work");
        expect(work?.parentElement?.classList.contains("factory-chat__composer")).toBe(true);
        expect(work?.parentElement?.firstElementChild).toBe(work);
        expect(container.querySelector("#manager-communication-status")?.closest(".factory-chat__composer")).toBeNull();
        expect(container.querySelectorAll(".chat-agent-work__owner")).toHaveLength(2);
        expect(container.querySelector(".chat-agent-work__spotlight")?.textContent).toBe("Eng1WorkingWork by Eng1");
        expect(container.querySelectorAll(".chat-agent-work__row")).toHaveLength(0);
        await act(async () => container.querySelector<HTMLButtonElement>(".chat-agent-work__strip")!.click());
        expect(container.querySelectorAll(".chat-agent-work__row")).toHaveLength(2);
        expect(container.querySelector(".chat-agent-work")?.closest(".factory-chat__timeline")).toBeNull();
        expect(container.querySelector(".team-activity-status")).toBeNull();
        await render({ projectSuspended: true });
        expect(container.querySelector(".chat-agent-work")).toBeNull();
        expect(container.querySelectorAll(".chat-progress__spinner")).toHaveLength(0);
        await render({ liveActivity: { ...liveActivity, enabled: false } });
        expect(container.querySelector(".chat-agent-work")).toBeNull();
        await render({ selectedAgent: eng1 });
        expect(container.querySelector(".chat-agent-work")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/121, ADR-348: shows the current Agent turn as one progress line above the message box and clears it on completion", async () => {
        const onSelectAgent = vi.fn();
        const responding: AgentActivityProjection = {
          asOfPosition: "runtime:31",
          rosterCount: 1,
          activeAgentCount: 1,
          agents: [{
            agent: manager,
            responsibility: "manager",
            status: "responding",
            activeTaskCount: 0,
            tasks: [],
            narrative: [],
            narrativeTruncated: false,
            liveStream: [
              { streamId: "old", committedAt: "2026-07-30T19:59:00.000Z", kind: "assistantVisible", body: "Previous turn", source: "runtime" },
              { streamId: "chat", committedAt: "2026-07-30T20:00:02.000Z", kind: "modelOutput", body: "Already in Project Chat", source: "projectChat" },
              { streamId: "progress", committedAt: "2026-07-30T20:00:02.000Z", kind: "publicCommentary", body: "Checking the current request", source: "runtime" },
              { streamId: "tools", committedAt: "2026-07-30T20:00:03.000Z", kind: "toolActivity", body: "Ran commands", source: "runtime",
                toolGroup: { summary: "3 tool calls", toolCount: 3, failedCount: 0, runningCount: 1 } },
              { streamId: "visible", committedAt: "2026-07-30T20:00:04.000Z", kind: "assistantVisible", body: "I am checking the tests now.", source: "runtime" },
            ],
          }],
        };
        const communication: ManagerCommunicationProjection = {
          state: "responding",
          observedAt: "2026-07-30T20:00:00.000Z",
        };
        await act(async () => {
          root.render(chat([humanMessage], [], undefined, [], communication, [], vi.fn(), undefined,
            { agentActivity: responding, onSelectAgent }));
          await vi.dynamicImportSettled();
        });
        const line = container.querySelector<HTMLElement>(".chat-progress");
        // One quiet line beside the message box, never a message in the conversation.
        expect(line?.parentElement?.classList.contains("factory-chat")).toBe(true);
        expect(line?.closest(".factory-chat__timeline")).toBeNull();
        expect(container.querySelector(".factory-chat__manager-execution")).toBeNull();
        expect(line?.querySelector(".chat-progress__spinner")?.getAttribute("aria-hidden")).toBe("true");
        expect(container.querySelectorAll("#manager-communication-status")).toHaveLength(1);
        expect(line?.querySelector("#manager-communication-status")?.textContent).toBe("Maya is working");
        expect(line?.querySelector(".chat-progress__agent")?.textContent).toBe("Maya");
        // An unfinished tool group stays current even when a newer public note arrives.
        expect(line?.querySelector(".chat-progress__step")?.textContent).toBe("3 tool calls");
        expect(line?.querySelector(".chat-progress__steps")).toBeNull();
        const toggle = line?.querySelector<HTMLButtonElement>(".chat-progress__toggle");
        expect(toggle?.textContent).toBe("Show steps");
        expect(toggle?.getAttribute("aria-expanded")).toBe("false");
        act(() => toggle?.click());
        const steps = line?.querySelector<HTMLElement>(".chat-progress__steps");
        expect(toggle?.textContent).toBe("Hide steps");
        expect(toggle?.getAttribute("aria-expanded")).toBe("true");
        expect(toggle?.getAttribute("aria-controls")).toBe(steps?.id);
        expect(steps?.textContent).toContain("since");
        expect(steps?.textContent).toContain("Checking the current request");
        expect(steps?.textContent).toContain("3 tool calls");
        expect(steps?.textContent).toContain("I am checking the tests now.");
        expect(steps?.textContent).not.toContain("Previous turn");
        expect(steps?.textContent).not.toContain("Already in Project Chat");
        act(() => steps?.querySelector<HTMLButtonElement>("header button")?.click());
        expect(onSelectAgent).toHaveBeenCalledWith(manager.id);

        await act(async () => {
          root.render(chat([humanMessage, managerMessage], [], undefined, [],
            { state: "ready", observedAt: "2026-07-30T20:00:05.000Z" }, [], vi.fn(), undefined,
            { agentActivity: { ...responding, activeAgentCount: 0, agents: [{ ...responding.agents[0]!, status: "ready" }] }, onSelectAgent }));
          await vi.dynamicImportSettled();
        });
        expect(container.querySelector(".chat-progress")).toBeNull();
        expect(container.textContent).toContain("The team is making progress.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10MANAGERSTATUS-01: zero-Task reviews name their purpose and ended turns ignore unanswered history and stale activity", async () => {
        const review: ManagerCommunicationProjection = { state: "responding", observedAt: "2026-07-30T20:00:00.000Z",
          activity: "reviewingCompletedWork" };
        const managerActivity: AgentActivityProjection = { asOfPosition: "runtime:review", rosterCount: 1, activeAgentCount: 1,
          agents: [{ agent: manager, responsibility: "manager", status: "responding", activeTaskCount: 0, tasks: [],
            narrative: [], narrativeTruncated: false, liveStream: [{ streamId: "review-tool", source: "runtime", kind: "toolActivity",
              status: "working", body: "Reading the saved checks", committedAt: "2026-07-30T20:00:02.000Z" }] }] };
        const render = async (communication: ManagerCommunicationProjection | undefined, withSteps = true, sending = false) => {
          await act(async () => {
            root.render(cloneElement(chat([humanMessage], [streaming], undefined, [], communication, [], vi.fn(), undefined,
              { agentActivity: { ...managerActivity, agents: [{ ...managerActivity.agents[0]!,
                liveStream: withSteps ? managerActivity.agents[0]!.liveStream : [] }] }, onSelectAgent: vi.fn() }), { sending }));
            await vi.dynamicImportSettled();
          });
        };
        // A settled request review is a live Manager turn even though it owns no Task.
        await render(review, false);
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Maya is reviewing completed work");
        expect(container.querySelectorAll(".chat-progress__spinner")).toHaveLength(1);
        expect(container.querySelector(".chat-progress__step")).toBeNull();
        // Its tool remains current without replacing the review purpose, including for screen readers.
        await render(review);
        expect(container.querySelector(".chat-progress__step")?.textContent).toBe("Reading the saved checks");
        expect(container.querySelector(".chat-progress__task")?.textContent).toBe("Reviewing completed work");
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Maya is reviewing completed work");
        expect(container.querySelector(".chat-progress__toggle")?.textContent).toBe("Show steps");
        // Missing or forward-compatible unknown purpose does not guess a review from zero Tasks.
        await render({ ...review, activity: "unknown" });
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Maya is working");
        expect(container.querySelector(".chat-progress__task")).toBeNull();
        // Both normal completion and cancellation project ready. An unanswered input and stale running tool are history.
        for (const reason of ["completed", "cancelled"]) {
          await render({ ...review, state: "ready", observedAt: reason === "completed"
            ? "2026-07-30T20:00:03.000Z" : "2026-07-30T20:00:04.000Z" });
          expect(container.querySelector(".chat-progress, .chat-progress__spinner, #manager-communication-status")).toBeNull();
        }
        await render({ ...review, state: "failed", reasonCode: "MANAGER_TURN_CANCELLED" });
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Maya's runtime is not readyMANAGER_TURN_CANCELLED");
        expect(container.querySelector(".chat-progress, .chat-progress__spinner")).toBeNull();
        expect(container.textContent).not.toContain("reviewing completed work");
        await render({ state: "starting", observedAt: review.observedAt });
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Starting Maya's runtime");
        expect(container.querySelectorAll(".chat-progress__spinner")).toHaveLength(1);
        // A legacy missing lifecycle projection may retain a neutral waiting note, never a stale busy indicator.
        await render(undefined);
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Waiting for Maya");
        expect(container.querySelector(".chat-progress__spinner")).toBeNull();
        await render({ state: "ready", observedAt: review.observedAt }, false, true);
        expect(container.querySelector("#manager-communication-status")?.textContent).toBe("Delivering your message to Maya");
        expect(container.querySelectorAll(".chat-progress__spinner")).toHaveLength(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-121 shows only the Manager's active assigned Task activity in Project Chat", async () => {
        const managerActivity: AgentActivityProjection = {
          asOfPosition: "runtime:32",
          rosterCount: 1,
          activeAgentCount: 1,
          agents: [{
            agent: manager,
            responsibility: "manager",
            status: "working",
            activeTaskCount: 1,
            tasks: [{ id: "task-current", key: "TASK-CURRENT", title: "Check the project", state: "IN_PROGRESS", attention: "NORMAL" }],
            narrative: [],
            narrativeTruncated: false,
            control: { agentAttemptId: "attempt-1", version: 1, workItemId: "task-current" },
            liveStream: [
              { streamId: "old-task", committedAt: "2026-07-30T19:59:00.000Z", kind: "publicCommentary", body: "Unrelated Task", source: "runtime", workItemId: "task-other" },
              { streamId: "current-task", committedAt: "2026-07-30T20:00:00.000Z", kind: "publicCommentary", body: "Running the current Task", source: "runtime", workItemId: "task-current" },
            ],
          }],
        };
        await act(async () => {
          root.render(chat([humanMessage], [], undefined, [],
            { state: "ready", observedAt: "2026-07-30T19:58:00.000Z" }, [], vi.fn(), undefined,
            { agentActivity: managerActivity, onSelectAgent: vi.fn() }));
          await vi.dynamicImportSettled();
        });
        const line = () => container.querySelector<HTMLElement>(".chat-progress");
        expect(line()?.querySelector(".chat-progress__step")?.textContent).toBe("Running the current Task");
        expect(line()?.querySelector(".chat-progress__task")?.textContent).toBe("Working on Check the project");
        act(() => line()?.querySelector<HTMLButtonElement>(".chat-progress__toggle")?.click());
        expect(line()?.querySelector(".chat-progress__steps")?.textContent).toContain("Running the current Task");
        expect(line()?.textContent).not.toContain("Unrelated Task");
        await act(async () => {
          root.render(chat([humanMessage], [], undefined, [],
            { state: "ready", observedAt: "2026-07-30T19:58:00.000Z" }, [], vi.fn(), undefined,
            { agentActivity: { ...managerActivity, agents: [{ ...managerActivity.agents[0]!, liveStream: [] }] }, onSelectAgent: vi.fn() }));
          await vi.dynamicImportSettled();
        });
        // Before the first step, the line names the Task; there are no steps to open yet.
        expect(line()?.querySelector(".chat-progress__step")?.textContent).toBe("Working on Check the project");
        expect(line()?.querySelector(".chat-progress__toggle")).toBeNull();
        expect(line()?.querySelector(".chat-progress__steps")).toBeNull();
        await act(async () => {
          root.render(chat([humanMessage], [], undefined, [],
            { state: "ready", observedAt: "2026-07-30T19:58:00.000Z" }, [], vi.fn(), undefined,
            { agentActivity: { ...managerActivity, agents: [{ ...managerActivity.agents[0]!, status: "recovering", control: undefined, liveStream: [] }] }, onSelectAgent: vi.fn() }));
          await vi.dynamicImportSettled();
        });
        expect(line()?.querySelector("#manager-communication-status")?.textContent).toBe("Maya is recovering");
        expect(line()?.querySelector(".chat-progress__step")?.textContent).toBe("Recovering Check the project");
        await act(async () => {
          root.render(chat([humanMessage], [], undefined, [],
            { state: "failed", observedAt: "2026-07-30T19:58:00.000Z", reasonCode: "PERSISTENT_BACKEND_UNAVAILABLE" }, [], vi.fn(), undefined,
            { agentActivity: { ...managerActivity, agents: [{ ...managerActivity.agents[0]!, status: "recovering", activeTaskCount: 0,
              tasks: [], control: undefined, liveStream: [] }] }, onSelectAgent: vi.fn() }));
          await vi.dynamicImportSettled();
        });
        expect(line()?.querySelector("#manager-communication-status")?.textContent).toBe("Maya is recovering");
        expect(line()?.querySelector(".chat-progress__step")?.textContent).toBe("Recovering automatically");
        expect(line()?.textContent).not.toContain("Runtime unavailable");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-408: the Agent's Pause ends its progress line, a paused Agent says so with Resume, and its step shows once", async () => {
        const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "s".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "pause" };
        const permissionList = "http://127.0.0.1:49152/projects/project-1/tool-permissions?includeAutoApprovals=1";
        let held = { agentId: manager.id, version: 0, paused: false, state: "running" };
        const { urls, inits } = stubBrowserFetch((url, init) => {
          if (url === permissionList && init?.method !== "POST") return Response.json([]);
          if (!url.endsWith(`/projects/project-1/agents/${manager.id}/execution-control`)) return new Response("{}", { status: 404 });
          if (init?.method === "POST") {
            const { action } = JSON.parse(String(init.body)) as { action: string };
            held = { ...held, version: held.version + 1, paused: action === "pause", state: action === "pause" ? "paused" : "running" };
          }
          return Response.json(held);
        });
        const working: AgentActivityProjection = {
          asOfPosition: "runtime:40", rosterCount: 2, activeAgentCount: 1,
          agents: [{ agent: manager, responsibility: "manager", status: "responding", activeTaskCount: 0, tasks: [], narrative: [],
            narrativeTruncated: false, liveStream: [{ streamId: "hand-out", committedAt: "2026-10-14T09:00:02.000Z", kind: "toolActivity",
              body: "Handing out Tasks", source: "runtime", status: "working" }] },
          { agent: eng1, responsibility: "consultant", status: "ready", activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false }],
          // The Agent's own entry comes first, so the team activity line would show it if it were not left out.
          teamActivity: { projectId: "project-1", truncated: false, entries: [
            { activityId: "agent-step", agentId: manager.id, agentName: manager.name, label: "Handing out Tasks", kind: "tool", status: "working",
              occurredAt: "2026-10-14T09:00:02.000Z" },
            { activityId: "edit-1", agentId: eng1.id, agentName: eng1.name, label: "Using edit", kind: "tool", status: "working",
              occurredAt: "2026-10-14T09:00:03.000Z" },
          ] },
        };
        const flush = async () => act(async () => { await vi.dynamicImportSettled(); await new Promise((resolve) => setTimeout(resolve, 0)); });
        await act(async () => {
          root.render(cloneElement(chat([humanMessage], [], undefined, [eng1], { state: "responding", observedAt: "2026-10-14T09:00:00.000Z" },
            [], vi.fn(), undefined, { agentActivity: working, onSelectAgent: vi.fn() }), {
            projectId: "project-1", commands: { promote: vi.fn(), b: bootstrap },
            liveActivity: { projectId: "project-1", enabled: true, visible: true, onEnabledChange: vi.fn() },
          }));
        });
        await flush();
        // The Agent's step shows once, on its progress line; the team activity line shows the subagent's.
        expect(container.querySelector(".chat-progress__step")?.textContent).toBe("Handing out Tasks");
        expect(container.querySelector('[data-activity-id="agent-step"]')).toBeNull();
        expect(container.querySelector('[data-activity-id="edit-1"]')?.textContent).toContain("Eng1Using edit");
        // Pause is the progress line's last control; the old standalone control is gone.
        expect(container.querySelector(".agent-execution-controls")).toBeNull();
        const pause = container.querySelector<HTMLButtonElement>(".chat-progress .chat-progress__hold")!;
        expect([pause.textContent, pause.getAttribute("aria-label")]).toEqual(["Pause", "Pause Maya"]);
        await act(async () => pause.click());
        await flush();
        expect(JSON.parse(String(inits.findLast((init) => init?.method === "POST")?.body))).toMatchObject({ action: "pause", expectedVersion: 0 });
        // Paused, one quiet line takes the progress line's place, with Resume at its end.
        expect(container.querySelectorAll(".chat-progress")).toHaveLength(1);
        expect(container.querySelector(".chat-progress--held #manager-communication-status")?.textContent).toBe("Maya is paused");
        expect(container.querySelector('[data-activity-id="agent-step"]')).toBeNull();
        // Its turn has stopped: the paused line stays the Agent's one line, and its last step stays out of team activity.
        const idle: AgentActivityProjection = { ...working, agents: [{ ...working.agents[0]!, status: "ready", liveStream: [] }, working.agents[1]!] };
        await act(async () => {
          root.render(cloneElement(chat([humanMessage], [], undefined, [eng1], { state: "ready", observedAt: "2026-10-14T09:00:05.000Z" },
            [], vi.fn(), undefined, { agentActivity: idle, onSelectAgent: vi.fn() }), {
            projectId: "project-1", commands: { promote: vi.fn(), b: bootstrap },
            liveActivity: { projectId: "project-1", enabled: true, visible: true, onEnabledChange: vi.fn() },
          }));
        });
        await flush();
        expect(container.querySelector(".chat-progress--held #manager-communication-status")?.textContent).toBe("Maya is paused");
        expect(container.querySelector('[data-activity-id="agent-step"]')).toBeNull();
        expect(container.querySelector('[data-activity-id="edit-1"]')?.textContent).toContain("Eng1Using edit");
        await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='Resume Maya']")!.click());
        await flush();
        expect(JSON.parse(String(inits.findLast((init) => init?.method === "POST")?.body))).toMatchObject({ action: "resume", expectedVersion: 1 });
        // Resumed, with the message still waiting for the Agent to start: nothing to stop yet, so no control.
        expect(container.querySelector(".chat-progress--held")).toBeNull();
        expect(container.querySelector("#manager-communication-status")).toBeNull();
        expect(container.querySelector(".chat-progress__spinner, .chat-progress__hold, .chat-progress__resume")).toBeNull();
        // While the Agent is busy with no step yet, Pause ends its status line instead.
        await act(async () => {
          root.render(cloneElement(chat([humanMessage], [], undefined, [eng1], { state: "responding", observedAt: "2026-10-14T09:00:00.000Z" },
            [], vi.fn(), undefined, { agentActivity: { ...working, agents: [{ ...working.agents[0]!, liveStream: [] }, working.agents[1]!] },
              onSelectAgent: vi.fn() }), {
            projectId: "project-1", commands: { promote: vi.fn(), b: bootstrap },
            liveActivity: { projectId: "project-1", enabled: true, visible: true, onEnabledChange: vi.fn() },
          }));
        });
        await flush();
        expect(container.querySelector(".chat-progress")).toBeNull();
        const status = container.querySelector("#manager-communication-status")!;
        expect(status.textContent).toBe("Maya is preparing a responsePause");
        expect(status.querySelector(".chat-progress__hold-controls > button[aria-label='Pause Maya']")).not.toBeNull();
        const controls = `http://127.0.0.1:49152/projects/project-1/agents/${manager.id}/execution-control`;
        expect(urls).toContain(controls);
        expect(urls.every((url) => url === controls || url === permissionList)).toBe(true);
        expect(inits.filter((_, index) => urls[index] === permissionList).every((init) => (init?.method ?? "GET") === "GET")).toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-408: ending the Agent's progress line never replays earlier tool outcomes", async () => {
        const observedAt = "2026-10-14T09:00:00.000Z";
        const old: TeamActivityEntry = { activityId: "old", agentId: manager.id, agentName: manager.name,
          kind: "tool", label: "Artifact read failed", status: "failed", occurredAt: "2026-10-14T08:00:00.000Z" };
        const retry: TeamActivityEntry = { ...old, activityId: "retry", label: "Reading a project artifact", status: "working", occurredAt: observedAt };
        const render = async (entries: readonly TeamActivityEntry[], responding: boolean) => {
          const agentActivity: AgentActivityProjection = {
            asOfPosition: "runtime:41", rosterCount: 1, activeAgentCount: responding ? 1 : 0,
            agents: [{ agent: manager, responsibility: "manager", status: responding ? "responding" : "ready",
              activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false,
              liveStream: responding ? [{ streamId: retry.activityId, committedAt: observedAt, kind: "toolActivity",
                body: retry.label, source: "runtime", status: "working" }] : [] }],
            teamActivity: { projectId: "project-1", truncated: false, entries },
          };
          await act(async () => {
            root.render(cloneElement(chat([humanMessage], []), {
              managerCommunication: { state: responding ? "responding" : "ready", observedAt }, agentActivity,
              liveActivity: { projectId: "project-1", enabled: true, visible: true, onEnabledChange: vi.fn() },
            }));
            await vi.dynamicImportSettled();
          });
        };
        await render([old], false);
        expect(container.querySelector("[data-activity-id]")).toBeNull();
        await render([old, retry], true);
        expect(container.querySelector(".chat-progress__step")?.textContent).toBe(retry.label);
        expect(container.querySelector("[data-activity-id]")).toBeNull();
        // The service delivers the retry's outcome in the first idle snapshot. It is still new.
        await render([old, { ...retry, status: "succeeded", label: "Read a project artifact" }], false);
        expect(container.querySelector(".team-activity-status__label")?.textContent).toBe("Read a project artifact");
        expect(container.textContent).not.toContain(old.label);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows observed work once in the normal manager status lane", async () => {
        await act(async () => {
          root.render(chat([humanMessage], [streaming], undefined, [], { state: "responding", observedAt: "2026-07-30T20:00:00.000Z" }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        const label = "Maya is running a test command";
        const status = container.querySelector<HTMLElement>("#manager-communication-status");
        expect(status?.textContent).toContain(label);
        expect(container.querySelector('[aria-label="Maya observed activity"]')).toBeNull();
        expect(
          [...container.querySelectorAll<HTMLElement>('[aria-live="polite"]')]
            .filter((region) => region.textContent?.includes(label)),
        ).toHaveLength(1);

        await act(async () => {
          root.render(chat([humanMessage, managerMessage], [streaming], undefined, [], { state: "ready", observedAt: "2026-07-30T20:00:01.000Z" }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).not.toContain(label);
        expect(container.querySelector("#manager-communication-status")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1 aligns transient status with the responsive Project Chat content column", () => {
        const workspace = cssRule(workspaceAppearanceStyles, ".factory-workspace");
        expect(workspace).toContain("--factory-chat-content-max-width: 776px");
        expect(workspace).toContain("--factory-chat-content-inline-gutter: 24px");

        const sharedStatus = cssRule(
          workspaceAppearanceStyles,
          ".factory-workspace .factory-chat > :is(.team-activity-status, .factory-chat__communication-status, .chat-progress)",
        );
        const sharedWidth = "width: min(var(--factory-chat-content-max-width), calc(100% - var(--factory-chat-content-inline-gutter) - var(--factory-chat-content-inline-gutter)))";
        expect(sharedStatus).toContain(sharedWidth);
        expect(sharedStatus).toContain("margin-inline: auto");
        expect(cssRule(workspaceAppearanceStyles, ".factory-workspace .factory-chat__composer"))
          .toContain(sharedWidth);
        expect(cssRule(workspaceAppearanceStyles, ".factory-workspace .factory-chat__timeline > li"))
          .toContain("max-width: var(--factory-chat-content-max-width)");
        // P10COMPOSER-01: the folder is a chip in the message box's toolbar, beside the modes.
        expect(cssRule(projectFolderSelectorStyles, ".factory-chat__tools .project-folder-selector")).toContain("display: contents");
        expect(cssRule(workspaceAppearanceStyles, ".factory-workspace .factory-chat__composer .factory-chat__tools"))
          .toContain("grid-row: 4");
        expect(cssRule(workspaceAppearanceStyles, ".factory-workspace .factory-chat__composer")).not.toContain("min-height");
        expect(orchestraStyles).toMatch(/\.factory-chat__composer \.agent-mention-composer textarea\s*\{[^}]*field-sizing:\s*content/u);
        expect(cssRule(orchestraStyles, ".factory-chat__composer textarea")).toContain("max-height: 160px");

        const row = cssRule(orchestraStyles, ".team-activity-status__item");
        expect(row).toContain("display: flex");
        expect(row).toContain("align-items: center");
        const indicator = cssRule(orchestraStyles, ".team-activity-status__indicator");
        expect(indicator).toContain("flex: 0 0 16px");
        const label = cssRule(orchestraStyles, ".team-activity-status__label");
        expect(label).toContain("min-width: 0");
        expect(label).toContain("overflow-wrap: anywhere");
        expect(workspaceAppearanceStyles).toMatch(
          /@media \(max-width: 600px\)[\s\S]*?--factory-chat-content-inline-gutter:\s*16px/u,
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10CHATSCROLL-01/UI-120: wide content scrolls in its own box, never the conversation sideways", () => {
        // A long code line set the timeline's grid column to the full content width, so once the vertical
        // scrollbar narrowed the timeline the whole conversation scrolled sideways.
        for (const selector of [".factory-chat__timeline", ".agent-work-narrative__stream"]) {
          const stream = cssRule(orchestraStyles, selector);
          expect(stream).toContain("display: grid");
          expect(stream).toContain("grid-template-columns: minmax(0, 1fr)");
        }
        // Code and tables keep scrolling inside their own box, and long words wrap.
        expect(cssRule(orchestraStyles, ".conversation-markdown__code-block pre")).toContain("overflow: auto");
        const table = cssRule(orchestraStyles, ".conversation-markdown table");
        expect(table).toContain("max-width: 100%");
        expect(table).toContain("overflow-x: auto");
        expect(/^\.conversation-markdown\s*\{([^}]*)\}/mu.exec(orchestraStyles)?.[1]).toContain("overflow-wrap: anywhere");
        // Cells keep whole words, so a wide table scrolls in its box rather than showing "Cre w".
        expect(cssRule(orchestraStyles, ".conversation-markdown td")).toContain("overflow-wrap: break-word");
        expect(cssRule(orchestraStyles, ".conversation-markdown__unbroken")).toContain("white-space: nowrap");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows the preparing response state once without a floating capsule", async () => {
        await act(async () => {
          root.render(chat([humanMessage], [], undefined, [], {
            state: "responding",
            observedAt: "2026-08-20T17:00:00.000Z",
          }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        const label = "Maya is preparing a response";
        const status = container.querySelector<HTMLElement>("#manager-communication-status");
        expect(status?.textContent).toBe(label);
        // ADR-348: the same place and spinner as the progress line, above the message box.
        expect(status?.parentElement?.classList.contains("factory-chat")).toBe(true);
        expect(status?.closest(".factory-chat__timeline")).toBeNull();
        expect(status?.querySelector(".chat-progress__spinner")).not.toBeNull();
        expect(status?.querySelector(".factory-chat__communication-dots")).toBeNull();
        expect(container.querySelector(".observed-activity-capsule")).toBeNull();
        expect(
          [...container.querySelectorAll<HTMLElement>('[aria-live="polite"]')]
            .filter((region) => region.textContent === label),
        ).toHaveLength(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows a durable waiting state before a provisional runtime event exists", async () => {
        await act(async () => {
          root.render(chat([humanMessage], []));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).toContain("Waiting for Maya");
        expect(container.querySelector(".chat-progress__spinner")).toBeNull();
        expect(container.textContent).not.toContain("preparing a response");
        expect(container.querySelector(".factory-chat__timeline button[aria-expanded]")).toBeNull();
        expect(container.querySelector(".chat-mode-commands")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("replaces stale waiting with the durable Manager response failure", async () => {
        await act(async () => {
          root.render(chat([humanMessage, managerResponseFailure], []));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).toContain(
          "Maya could not complete this response. Send a follow-up to retry.",
        );
        expect(container.textContent).toContain(
          "MANAGER_TURN_CONSULTANT_RESPONSES_INVALID",
        );
        expect(container.textContent).not.toContain("Waiting for Maya");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps interrupted activity in the unified manager status without exposing raw provider text", async () => {
        await act(async () => {
          root.render(chat([humanMessage], [{ ...streaming, status: "interrupted" }], undefined, [], { state: "responding", observedAt: "2026-07-30T20:00:00.000Z" }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        const label = "Maya's activity was interrupted";
        const status = container.querySelector<HTMLElement>("#manager-communication-status");
        expect(status?.textContent).toBe(label);
        expect(status?.classList.contains("factory-chat__communication-status--failed")).toBe(true);
        expect(container.querySelector(".observed-activity-capsule")).toBeNull();
        expect(
          [...container.querySelectorAll<HTMLElement>('[aria-live="polite"]')]
            .filter((region) => region.textContent === label),
        ).toHaveLength(1);
        expect(container.textContent).not.toContain("raw provider text");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("anchors to the latest human message until the manager replies", () => {
        expect(
          latestUnansweredHumanMessageId([managerMessage, humanMessage], manager, []),
        ).toBe(humanMessage.eventId);
        expect(
          latestUnansweredHumanMessageId([humanMessage, managerMessage], manager, []),
        ).toBeUndefined();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  // "NFR-UX-001/UI-120/121/157 conversation geometry"
  {
    await assertUICase("UI-120/UI-171: in the chat floating over the canvas a long conversation scrolls inside it and keeps the message box in view", () => {
        // The floating chat stacks its bar, with the Chat and Activity switch, above the chosen view in one clipped column.
        const dock = cssRule(orchestraStyles, ".factory-workspace--plan .factory-workspace__stage > .factory-workspace__content");
        // One shot must share the dock's canvas row. An implicit progress row can collapse the chat to a few pixels.
        const progressCanvas = cssRule(overviewStyles, ".factory-workspace--plan .factory-workspace__stage > .journey-overview");
        const canvasRow = dock.match(/grid-row:\s*\d+;/u)?.[0];
        expect(canvasRow).toBeDefined();
        expect(progressCanvas).toContain(canvasRow);
        const progressChat = cssRule(overviewStyles, ".factory-workspace--plan .journey-overview ~ .canvas-chat .factory-chat");
        expect(progressChat).toMatch(/overflow-y:\s*auto/u);
        expect(progressChat).toMatch(/container:\s*progress-chat\s*\/\s*size/u);
        expect(cssRule(overviewStyles, ".factory-workspace--plan .journey-overview ~ .canvas-chat .factory-chat__composer textarea"))
          .toMatch(/max-height:\s*clamp\([^;]*cqh/u);
        expect(dock).toMatch(/flex-direction:\s*column/u);
        expect(dock).toMatch(/overflow:\s*hidden/u);
        // ADR-406: it floats over the canvas, placed by how far it sits across and down the canvas's free space.
        expect(dock).toMatch(/position:\s*absolute/u);
        expect(dock).toMatch(/left:\s*calc\(var\(--chat-gap\) \+ \(100% - var\(--chat-width\) - 2 \* var\(--chat-gap\)\) \* var\(--chat-x, 1\)\)/u);
        expect(dock).toMatch(/top:\s*calc\(var\(--chat-gap\) \+ \(100% - var\(--chat-height\) - 2 \* var\(--chat-gap\)\) \* var\(--chat-y, 1\)\)/u);
        expect(cssRule(orchestraStyles, ".factory-workspace--plan .factory-workspace__stage > .factory-workspace__content[data-minimized]"))
          .toMatch(/display:\s*none/u);
        expect(cssRule(orchestraStyles, ".factory-workspace--plan .factory-workspace__stage > .canvas-chat__bubble"))
          .toMatch(/var\(--chat-bubble\)/u);
        // The canvas no longer keeps a strip clear for it.
        expect(orchestraStyles).not.toMatch(/data-dock/u);
        // A view in that column grew to its whole conversation and pushed the message box out of the dock.
        // Each view now shrinks to the space under the bar, and the bar keeps its own height.
        expect(cssRule(orchestraStyles, ".factory-workspace--plan .factory-workspace__stage > .factory-workspace__content > :not(.canvas-chat__bar)"))
          .toMatch(/min-height:\s*0/u);
        // ADR-406: the window is shorter than the canvas. A phase review there pushed the message box out of view, so the
        // conversation gives up its height first, down to a slice, and what waits on the human scrolls inside its card.
        const floatingTimeline = cssRule(orchestraStyles, ".factory-workspace--plan .canvas-chat .factory-chat__timeline");
        expect(floatingTimeline).toMatch(/flex-basis:\s*0/u);
        expect(floatingTimeline).toMatch(/min-height:\s*min\(96px, 20%\)/u);
        const floatingFlyout = cssRule(orchestraStyles, ".factory-workspace--plan .canvas-chat .action-flyout");
        expect(floatingFlyout).toMatch(/flex-direction:\s*column/u);
        expect(floatingFlyout).toMatch(/min-height:\s*0/u);
        expect(cssRule(orchestraStyles, ".factory-workspace--plan .canvas-chat .action-flyout__body")).toMatch(/min-height:\s*0/u);
        expect(cssRule(orchestraStyles, ".factory-workspace--plan .canvas-chat .action-flyout--welcome")).toMatch(/overflow-y:\s*auto/u);
        // So the conversation's own timeline is what scrolls.
        const timeline = cssRule(orchestraStyles, ".factory-chat__timeline");
        expect(timeline).toMatch(/min-height:\s*0/u);
        expect(timeline).toMatch(/overflow:\s*auto/u);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10-06/UI-120 exposes an accessible bounded-history control", async () => {
        let finish: (loaded: boolean) => void = () => undefined;
        const loadEarlier = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));

        act(() => root.render(
          <FactoryWorkspaceChat
            channelTitle="Project Chat"
            selectedAgent={manager}
            manager={manager}
            consultants={[]}
            canSend
            visibleEntries={[humanMessage]}
            teamConversations={[]}
            visibleProvisional={[]}
            showProvisional={false}
            draft=""
            sending={false}
            commands={{ promote: vi.fn() }}
            onShowProvisional={vi.fn()}
            onDraftChange={vi.fn()}
            onSubmit={vi.fn()}
            onSelectManager={vi.fn()}
            onOpenOutput={vi.fn()}
            onLoadEarlier={loadEarlier}
          />,
        ));

        const button = [...container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent === "Load earlier messages",
        );
        expect(button).toBeDefined();
        await act(async () => button?.click());
        expect(loadEarlier).toHaveBeenCalledOnce();
        // While the page loads, the control says so, with a real ellipsis (the label was once garbled).
        expect(button?.textContent).toBe("Loading earlier messages\u2026");
        expect(button?.disabled).toBe(true);
        await act(async () => finish(true));
        expect(button?.textContent).toBe("Load earlier messages");
        expect(button?.disabled).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows the project name in a Codex-style header without mode tabs", () => {

        act(() =>
          root.render(
            <FactoryWorkspaceChat
              channelTitle="Project Chat"
              projectName="Project Alpha"
              selectedAgent={manager}
              manager={manager}
              consultants={[]}
              canSend
              visibleEntries={[]}
              teamConversations={[]}
              visibleProvisional={[]}
              showProvisional={false}
              draft=""
              sending={false}
              commands={{ promote: vi.fn() }}
              onShowProvisional={vi.fn()}
              onDraftChange={vi.fn()}
              onSubmit={vi.fn()}
              onSelectManager={vi.fn()}
              onOpenOutput={vi.fn()}
            />,
          ),
        );

        expect(
          container.querySelector(".factory-chat__project-identity > strong")?.textContent,
        ).toBe("Project Alpha");
        const identity = container.querySelector(".factory-chat__project-identity");
        expect(identity?.querySelector(".factory-chat__view-menu")).not.toBeNull();
        expect(
          container.querySelector(".factory-chat__project-header")?.lastElementChild,
        ).toBe(identity);
        expect(container.querySelector(".factory-chat__activity-controls")).toBeNull();
        expect(
          container.querySelector<HTMLDetailsElement>(".factory-chat__view-menu")?.open,
        ).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-105/UI-159 exposes labeled Preview navigation without a readiness prerequisite", async () => {
        await import("../ProjectPreviewLaunch.js");
        const onOpenPreview = vi.fn();
        await act(async () => {
          root.render(
            <FactoryWorkspaceChat
              channelTitle="Project Chat"
              projectName="Completed app"
              selectedAgent={manager}
              manager={manager}
              consultants={[]}
              canSend
              visibleEntries={[]}
              teamConversations={[]}
              visibleProvisional={[]}
              showProvisional={false}
              draft=""
              sending={false}
              previewLaunch={{
                onOpen: onOpenPreview,
              }}
              commands={{ promote: vi.fn() }}
              onShowProvisional={vi.fn()}
              onDraftChange={vi.fn()}
              onSubmit={vi.fn()}
              onSelectManager={vi.fn()}
              onOpenOutput={vi.fn()}
            />,
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        const openPreview = container.querySelector<HTMLButtonElement>(
          "button[aria-label='Open Preview']",
        );
        expect(openPreview).not.toBeNull();
        expect(openPreview?.classList.contains("factory-chat__preview-launch")).toBe(true);
        // ADR-409: an icon, with its description on hover and focus.
        expect([openPreview?.textContent, openPreview?.dataset.tip]).toEqual(["", "Open Preview: run what the team built"]);
        expect(
          openPreview?.parentElement?.classList.contains("factory-chat__project-identity"),
        ).toBe(true);
        expect(
          openPreview?.nextElementSibling?.classList.contains("factory-chat__view-menu"),
        ).toBe(true);

        act(() => openPreview?.click());
        expect(onOpenPreview).toHaveBeenCalledTimes(1);

        act(() => root.render(chat([], [])));
        expect(container.querySelector("button[aria-label='Open Preview']")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("presents the human turn as a distinct right-aligned bubble", () => {

        act(() => root.render(chat([humanMessage, managerMessage], [])));

        const human = container.querySelector(".factory-message--human");
        expect(human).not.toBeNull();
        expect(
          human?.closest(".factory-chat__timeline-item--human"),
        ).not.toBeNull();
        expect(
          [...container.querySelectorAll(".factory-message")].find(
            (message) => message.textContent?.includes("The team is making progress."),
          )?.classList.contains("factory-message--human"),
        ).toBe(false);
        expect(container.querySelectorAll('[aria-label="Copy full text"]')).toHaveLength(2);
        act(() => root.render(chat([{ ...humanMessage, body: "@Eng1 please continue",
          mentions: [{ agentId: eng1.id, label: eng1.name, start: 0, end: 5 }] }, managerMessage], [])));
        expect(container.querySelectorAll('[aria-label="Copy full text"]')).toHaveLength(2);
        expect(container.querySelector('.factory-message__mentioned-body [aria-label="Copy full text"]')).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("distinguishes Maya's presentation hook from human messages", () => {

        act(() =>
          root.render(chat([humanMessage, managerMessage], [])),
        );

        const messages = [...container.querySelectorAll(".factory-message")];
        const maya = messages.find((message) =>
          message.textContent?.includes("The team is making progress."),
        );
        const human = messages.find((message) =>
          message.textContent?.includes("Can you show me the latest progress?"),
        );
        expect(maya?.classList.contains("factory-message--manager")).toBe(true);
        expect(human?.classList.contains("factory-message--human")).toBe(true);
        expect(human?.classList.contains("factory-message--manager")).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("groups consecutive team turns into Teams-style bubbles without repeating identity", () => {

        act(() =>
          root.render(
            chat(
              [
                managerMessage,
                managerFollowup,
                humanMessage,
                {
                  ...managerFollowup,
                  eventId: "event-manager-3",
                  messageId: "message-manager-3",
                  committedAt: "2026-07-30T20:00:03.000Z",
                },
              ],
              [],
            ),
          ),
        );

        const teamMessages = container.querySelectorAll(".factory-message--team");
        expect(teamMessages).toHaveLength(3);
        expect(
          teamMessages[0]?.classList.contains("factory-message--continuation"),
        ).toBe(false);
        expect(teamMessages[0]?.querySelector(".factory-agent-face")).not.toBeNull();
        expect(
          teamMessages[1]?.classList.contains("factory-message--continuation"),
        ).toBe(true);
        expect(teamMessages[1]?.querySelector(".factory-agent-face")).toBeNull();
        expect(
          teamMessages[1]?.querySelector(".factory-message__avatar-spacer"),
        ).not.toBeNull();
        expect(
          teamMessages[1]?.querySelector("header")?.classList.contains("sr-only"),
        ).toBe(true);
        expect(
          teamMessages[2]?.classList.contains("factory-message--continuation"),
        ).toBe(false);
        expect(teamMessages[2]?.querySelector(".factory-agent-face")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the durable delivery summary beside its exact submission message", async () => {
        await import("../DeliveredFilesCard.js");
        const openPreview = vi.fn();
        const laterFollowup: MessageEntry = {
          ...humanMessage,
          eventId: "event-user-followup",
          messageId: "message-user-followup",
          committedAt: "2026-07-30T20:00:02.000Z",
          body: "Can you also adjust the board colors?",
        };
        const view = chat([deliveredMessage, laterFollowup], [], deliverySummary());
        await act(async () => {
          root.render(<FactoryWorkspaceChat {...view.props} onOpenOutput={openPreview} draft="Keep this draft." />);
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        const card = container.querySelector(".delivered-files-card");
        const completionItem = [...container.querySelectorAll("li")].find(
          (item) =>
            item.textContent?.includes(
              "Done — the team completed and independently reviewed your request.",
            ),
        );
        expect(card).not.toBeNull();
        expect(completionItem?.contains(card)).toBe(false);
        expect(card?.closest(".factory-chat__timeline-item--delivery")).not.toBeNull();
        expect(card?.getAttribute("aria-label")).toContain("Build the web app");
        expect(card?.textContent).toContain("Preview");
        expect(card?.querySelector('button[aria-label="Open Preview"]')).not.toBeNull();
        expect(openPreview).not.toHaveBeenCalled();

        act(() => card?.querySelector<HTMLButtonElement>('button[aria-label="Open Preview"]')?.click());
        expect(openPreview).toHaveBeenCalledOnce();
        expect(container.querySelector("textarea")?.value).toBe("Keep this draft.");
        expect(view.props.commands.promote).not.toHaveBeenCalled();
        expect(completionItem?.textContent).not.toContain(".npm-cache");
        const followupItem = [...container.querySelectorAll("li")].find(
          (item) => item.textContent?.includes("Can you also adjust the board colors?"),
        );
        expect(
          completionItem?.compareDocumentPosition(card!)! &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).not.toBe(0);
        expect(
          card?.compareDocumentPosition(followupItem!)! &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).not.toBe(0);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not pin a delivery summary when its source message is outside the chat slice", async () => {
        await import("../DeliveredFilesCard.js");
        await act(async () => {
          root.render(
            chat(
              [humanMessage],
              [],
              { ...deliverySummary(), sourceMessageId: "message-not-visible" },
            ),
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(container.querySelector(".delivered-files-card")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  // "UI-163 chat attachments"
  {
    const attachment = {
        attachmentId: "attachment:one",
        versionId: "attachment:one:v1",
        safeName: "requirements.md",
        detectedMediaType: "text/plain",
        byteLength: 1_250,
        contentDigest: `sha256:${"a".repeat(64)}`,
      } as const;

    await assertUICase("opens the native file chooser from the plus button", () => {
        const click = vi.spyOn(HTMLInputElement.prototype, "click");

        act(() => root.render(chat([], [])));

        act(() =>
          container.querySelector<HTMLButtonElement>(
            'button[aria-label="Attach files"]',
          )?.click()
        );

        expect(click).toHaveBeenCalledOnce();
        expect(
          container.querySelector("#manager-message-attachment-hint")?.textContent,
        ).toContain("Paste or drop");
        click.mockRestore();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("uses a multiline composer where Enter sends and Shift+Enter remains available", () => {
        const submit = vi.fn();

        act(() =>
          root.render(
            <FactoryWorkspaceChat
              channelTitle="Project Chat"
              selectedAgent={manager}
              manager={manager}
              consultants={[]}
              canSend
              visibleEntries={[]}
              teamConversations={[]}
              visibleProvisional={[]}
              showProvisional={false}
              draft="A useful project request"
              sending={false}
              commands={{ promote: vi.fn() }}
              onShowProvisional={vi.fn()}
              onDraftChange={vi.fn()}
              onSubmit={submit}
              onSelectManager={vi.fn()}
              onOpenOutput={vi.fn()}
            />,
          ),
        );

        const composer = container.querySelector<HTMLTextAreaElement>(
          "textarea#manager-message",
        )!;
        const newline = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Enter",
          shiftKey: true,
        });

        act(() => composer.dispatchEvent(newline));
        expect(newline.defaultPrevented).toBe(false);
        expect(submit).not.toHaveBeenCalled();

        const send = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Enter",
        });

        act(() => composer.dispatchEvent(send));
        expect(send.defaultPrevented).toBe(true);
        expect(submit).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("uploads a file pasted from the clipboard without changing text paste", () => {
        const selectFiles = vi.fn();

        act(() => root.render(attachmentComposer(selectFiles)));
        const input = container.querySelector<HTMLInputElement>("#manager-message")!;
        const file = new File(["requirements"], "requirements.md", {
          type: "text/markdown",
        });
        const filePaste = transferEvent("paste", "clipboardData", {
          files: [file],
          items: [],
          types: ["Files"],
        });

        input.focus();

        act(() => input.dispatchEvent(filePaste));

        expect(filePaste.defaultPrevented).toBe(true);
        expect(selectFiles).toHaveBeenCalledWith([file]);
        expect(document.activeElement).toBe(input);

        const textPaste = transferEvent("paste", "clipboardData", {
          files: [],
          items: [],
          types: ["text/plain"],
        });

        act(() => input.dispatchEvent(textPaste));

        expect(textPaste.defaultPrevented).toBe(false);
        expect(selectFiles).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(input);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("gives an unnamed pasted screenshot a safe image filename", () => {
        const selectFiles = vi.fn();

        act(() => root.render(attachmentComposer(selectFiles)));
        const screenshot = new File(["png-bytes"], "", { type: "image/png" });
        const paste = transferEvent("paste", "clipboardData", {
          files: [],
          items: [{ kind: "file", getAsFile: () => screenshot }],
          types: ["Files"],
        });

        act(() =>
          container.querySelector<HTMLInputElement>("#manager-message")?.dispatchEvent(paste)
        );

        const selected = selectFiles.mock.calls[0]?.[0] as readonly File[];
        expect(selected).toHaveLength(1);
        expect(selected[0]?.name).toBe("pasted-image-1.png");
        expect(selected[0]?.type).toBe("image/png");
        expect(selected[0]?.size).toBe(screenshot.size);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows a drop target and uploads dropped files through the same callback", () => {
        const selectFiles = vi.fn();

        act(() => root.render(attachmentComposer(selectFiles)));
        const composer = container.querySelector<HTMLFormElement>(
          ".factory-chat__composer",
        )!;
        const file = new File(["diagram"], "diagram.png", { type: "image/png" });
        const transfer = {
          files: [file],
          items: [],
          types: ["Files"],
          dropEffect: "none",
        };

        act(() =>
          composer.dispatchEvent(transferEvent("dragenter", "dataTransfer", transfer))
        );
        expect(container.textContent).toContain("Drop files to attach");

        const drop = transferEvent("drop", "dataTransfer", transfer);

        act(() => composer.dispatchEvent(drop));

        expect(drop.defaultPrevented).toBe(true);
        expect(selectFiles).toHaveBeenCalledWith([file]);
        expect(container.textContent).not.toContain("Drop files to attach");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows admitted files before send and allows removal", () => {
        const remove = vi.fn();

        act(() =>
          root.render(
            <FactoryWorkspaceChat
              channelTitle="Project Chat"
              selectedAgent={manager}
              manager={manager}
              consultants={[]}
              canSend
              visibleEntries={[]}
              teamConversations={[]}
              visibleProvisional={[]}
              showProvisional={false}
              draft=""
              sending={false}
              pendingAttachments={[attachment]}
              commands={{ promote: vi.fn() }}
              onShowProvisional={vi.fn()}
              onDraftChange={vi.fn()}
              onRemoveAttachment={remove}
              onSubmit={vi.fn()}
              onSelectManager={vi.fn()}
              onOpenOutput={vi.fn()}
            />,
          ),
        );

        expect(container.textContent).toContain("requirements.md");
        expect(container.textContent).toContain("Text · 2 KB");
        expect(
          container.querySelector(
            '.factory-chat__pending-attachments .chat-attachment-preview--text',
          ),
        ).not.toBeNull();
        expect(
          container.querySelector('button[aria-label="Send"]')?.hasAttribute("disabled"),
        ).toBe(false);

        act(() =>
          container.querySelector<HTMLButtonElement>(
            'button[aria-label="Remove requirements.md"]',
          )?.click()
        );
        expect(remove).toHaveBeenCalledWith("attachment:one");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders committed attachment metadata on the causal message", () => {

        act(() =>
          root.render(chat([{ ...humanMessage, attachments: [attachment] }], [])),
        );

        const message = container.querySelector(".factory-message--human");
        expect(message?.textContent).toContain("requirements.md");
        expect(message?.textContent).toContain("Text · 2 KB");
        expect(
          message?.querySelector(
            '.factory-message__attachments .chat-attachment-preview--text',
          ),
        ).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders admitted image bytes as a bounded inline preview", async () => {
        const image = {
          ...attachment,
          attachmentId: "attachment:image",
          versionId: "attachment:image:v1",
          safeName: "wireframe.png",
          detectedMediaType: "image/png",
          byteLength: 8_192,
        };
        const loadPreview = vi.fn(async () => new Blob(["png"], {
          type: "image/png",
        }));
        const createObjectUrl = vi.spyOn(URL, "createObjectURL")
          .mockReturnValue("blob:orchestra-image-preview");
        await act(async () => {
          root.render(
            <FactoryWorkspaceChat
              channelTitle="Project Chat"
              selectedAgent={manager}
              manager={manager}
              consultants={[]}
              canSend
              visibleEntries={[{ ...humanMessage, attachments: [image] }]}
              teamConversations={[]}
              visibleProvisional={[]}
              showProvisional={false}
              draft=""
              sending={false}
              commands={{ promote: vi.fn(), loadAttachmentPreview: loadPreview }}
              onShowProvisional={vi.fn()}
              onDraftChange={vi.fn()}
              onSubmit={vi.fn()}
              onSelectManager={vi.fn()}
              onOpenOutput={vi.fn()}
            />,
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        const preview = container.querySelector(
          ".factory-message__attachments .chat-attachment-preview--image",
        );
        expect(preview?.textContent).toContain("wireframe.png");
        expect(preview?.textContent).toContain("Image · 8 KB");
        expect(preview?.classList).toContain("is-preview-ready");
        expect(preview?.querySelector("img")?.getAttribute("src"))
          .toBe("blob:orchestra-image-preview");
        expect(loadPreview).toHaveBeenCalledWith(image, expect.any(AbortSignal));
        expect(createObjectUrl).toHaveBeenCalledOnce();
        expect(preview?.querySelector("object, iframe")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/157/163: folding a long report preserves identity, attachments and command boundaries", async () => {
        const promote = vi.fn();
        const submit = vi.fn();
        const report = {
          ...managerMessage,
          body: "Candidate result submitted: PASS.\n\n" + "Verification details. ".repeat(80) + "Original report tail.",
          attachments: [attachment],
        };
        const view = chat([report, humanMessage], []);

        act(() => root.render(cloneElement(view, { commands: { promote }, onSubmit: submit })));
        await vi.dynamicImportSettled();
        await act(async () => {});
        const message = container.querySelector(".factory-message--team")!;
        const header = message.querySelector("header")!;
        const files = message.querySelector(".factory-message__attachments")!;
        const disclosure = message.querySelector<HTMLButtonElement>(".expandable-text__toggle")!;
        expect(header.textContent).toContain("Maya");
        expect(header.querySelector("time")?.dateTime).toBe(report.committedAt);
        expect(files.textContent).toContain("requirements.md");
        expect(files.closest(".expandable-text__body")).toBeNull();
        expect(message.textContent).not.toContain("Original report tail.");
        expect(container.querySelector(".factory-message--human .expandable-text__toggle")).toBeNull();

        act(() => disclosure.click());
        expect(message.textContent).toContain("Original report tail.");

        act(() => disclosure.click());
        expect(message.querySelector("header")).toBe(header);
        expect(message.querySelector(".factory-message__attachments")).toBe(files);
        expect(promote).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-121/131/157: Task report Markdown never manufactures accepted status or changes its original message", async () => {
        const promote = vi.fn();
        const submit = vi.fn();
        const report = Object.freeze({ ...managerMessage, body: [
          "Candidate result submitted: @manager", "---", "",
          "### Task closed", "", "- [x] Everything passed (author claim only).", "",
          "**Task:** ` TASK-17 `", "", "**Task ID:** ` task:fixture:17 `",
        ].join("\n") });
        const original = structuredClone(report);

        act(() => root.render(cloneElement(chat([report], []), { commands: { promote }, onSubmit: submit })));
        await vi.dynamicImportSettled();
        await act(async () => {});
        const message = container.querySelector(".factory-message--team")!;
        expect(message.querySelector("h3")?.textContent).toBe("Candidate result submitted: @manager");
        expect(message.querySelector("h4")?.textContent).toBe("Task closed");
        expect(message.textContent).toContain("task:fixture:17");
        expect(message.querySelector("[role=checkbox]")?.getAttribute("aria-readonly")).toBe("true");
        expect(message.querySelector("[role=status], input, select")).toBeNull();
        expect(container.querySelector(".delivered-files-card")).toBeNull();
        expect(promote).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        expect(report).toEqual(original);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-282: the default conversation keeps the human and the Agent, and leaves subagent traffic to the dashboard", () => {
        const subagent = (patch: Partial<MessageEntry>): MessageEntry => ({ ...managerMessage, eventId: `event-${Math.random()}`,
          author: { ...managerMessage.author, displayName: "Eng1 · sub-1a2b",
            attribution: { ...(managerMessage.author as { attribution: object }).attribution, logicalAgentId: "agent-eng1.sub-1a2b3c4d5e6f" } } as MessageEntry["author"],
          ...patch });
        const keep = (entry: MessageEntry) => isOutcomeConversationEntry(entry, manager, [eng1, eng2]);
        expect(keep(humanMessage)).toBe(true);
        expect(keep(managerMessage)).toBe(true);
        expect(keep({ ...managerMessage, addressedAgentIds: ["agent-eng1.sub-1a2b3c4d5e6f"] })).toBe(false);
        const report = { kind: "submission" as const, workItemId: "task:1", summary: "Done." };
        expect(keep(subagent({ taskUpdate: report }))).toBe(false);
        expect(keep(subagent({ taskUpdate: { ...report, kind: "question", audience: "human" } }))).toBe(true);
        expect(keep(subagent({ body: "Working on it." }))).toBe(false);
        // ADR-296: a hidden report present in the outcome conversation is there only for its cards.
        const result = subagent({ messageId: "message-subagent-result", taskUpdate: report });
        const cardOnly = (channel: Parameters<typeof outcomeCardOnlyMessageIds>[0], all = false) =>
          [...outcomeCardOnlyMessageIds(channel, [humanMessage, managerMessage, result], manager, [eng1, eng2], all)];
        expect(cardOnly({ kind: "command" })).toEqual([result.messageId]);
        expect(cardOnly({ kind: "agent", agentId: manager.id })).toEqual([result.messageId]);
        expect(cardOnly({ kind: "command" }, true)).toEqual([]);
        expect(cardOnly({ kind: "pair", consultantId: eng1.id })).toEqual([]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/121/122/157: typed reports show the Task title and summary with original identifiers behind a local disclosure", async () => {
        const promote = vi.fn();
        const submit = vi.fn();
        const onOpenLink = vi.fn();
        const summary = "Implemented `total(values)` and its tests.\n\n### Verification\n\n- All 7 tests passed.\n- Empty, fractional and invalid inputs are covered.";
        const report: MessageEntry = Object.freeze<MessageEntry>({
          ...managerMessage,
          body: "Candidate result submitted: @manager Original legacy report.\n\nTask: TASK-AAAAAAAA\nTask ID: task:aaaaaaaa-0000-4000-8000-000000000001",
          taskUpdate: {
            kind: "submission",
            workItemId: "task:aaaaaaaa-0000-4000-8000-000000000001",
            workItemTitle: "Implement the totals utility",
            repositoryDelivery: "uncommitted",
            summary,
          },
          attachments: [attachment],
        });
        const original = structuredClone(report);

        act(() => root.render(cloneElement(chat([report, humanMessage], []), {
          commands: { promote }, onSubmit: submit, onOpenLink,
        })));
        await act(async () => { await vi.dynamicImportSettled(); });
        const message = container.querySelector(".factory-message--team")!;
        const header = message.querySelector("header")!;
        expect(header.textContent).toContain("Maya");
        expect(header.querySelector("time")?.dateTime).toBe(report.committedAt);
        expect(message.querySelector(".task-update__title")?.textContent).toBe("Implement the totals utility");
        expect(message.querySelector(".task-update__notice")?.textContent).toBe("Result submitted to Agent");
        expect(message.textContent).toContain("Edits left uncommitted.");
        expect(message.textContent).toContain("not ready to merge");
        expect(message.querySelector(".task-update .conversation-markdown h4")?.textContent).toBe("Verification");
        expect(message.querySelectorAll(".task-update .conversation-markdown li")).toHaveLength(2);
        expect(message.querySelector(".task-update .conversation-markdown code")?.textContent).toBe("total(values)");
        expect(message.textContent).not.toContain("TASK-AAAAAAAA");
        expect(message.textContent).not.toContain("task:98ac7793");
        expect(message.textContent).not.toContain("Original legacy report");
        expect(message.querySelector(".factory-message__attachments")?.textContent).toContain("requirements.md");
        const details = message.querySelector<HTMLDetailsElement>(".task-update__details")!;
        expect(details.open).toBe(false);
        expect(details.querySelector("summary")?.textContent).toBe("Technical details");

        act(() => {
          details.open = true;
          details.dispatchEvent(new Event("toggle"));
        });
        await act(async () => {});
        expect(message.textContent).toContain(report.taskUpdate!.workItemId);
        expect(message.textContent).toContain("Original legacy report");
        expect(message.textContent).toContain("TASK-AAAAAAAA");

        act(() => {
          details.open = false;
          details.dispatchEvent(new Event("toggle"));
        });
        expect(message.textContent).not.toContain(report.taskUpdate!.workItemId);
        expect(message.querySelector("header")).toBe(header);
        expect(message.querySelector("[role=status], input, select")).toBeNull();
        expect(container.querySelector(".delivered-files-card")).toBeNull();
        expect(promote).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        expect(onOpenLink).not.toHaveBeenCalled();
        expect(report).toEqual(original);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157: a historical report collision retains the committed title rather than its raw footer", async () => {
        const body = "### Changes\n\nReview update pushed.\n\n**Task:** TASK-BBBBBBBB\n**Task ID:** task:bbbbbbbb-0000-4000-8000-000000000002";
        const report: MessageEntry = { ...managerMessage, body, taskUpdate: {
          kind: "submission", audience: "human", workItemId: "task:bbbbbbbb-0000-4000-8000-000000000002",
          workItemTitle: "Push compact review update and confirm remote", summary: "Review update pushed.",
        } };
        const projection = { committed: [report], teamConversations: [{ conversationId: "thread", workItemId: report.taskUpdate!.workItemId,
          workItemRoute: "/task", threadRoute: "/thread", participantIds: [manager.id], messages: [{ ...report, taskUpdate: undefined }] }] };
        const entries = entriesForWorkspaceChannel({ kind: "command" }, projection as unknown as Parameters<typeof entriesForWorkspaceChannel>[1], manager, []);
        expect(entries.some((entry) => entry.kind === "message" && entry.eventId === report.eventId && entry.body === body)).toBe(true);
        act(() => root.render(chat(entries, [])));
        await act(async () => { await vi.dynamicImportSettled(); });
        const message = container.querySelector(".factory-message--team")!;
        expect(message.querySelector(".task-update__title")?.textContent).toBe("Push compact review update and confirm remote");
        expect(message.textContent).toContain("Review update pushed.");
        expect(message.textContent).not.toContain("TASK-BBBBBBBB");
        expect(message.textContent).not.toContain(report.taskUpdate!.workItemId);
        const details = message.querySelector<HTMLDetailsElement>(".task-update__details")!;
        act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
        await act(async () => {});
        expect(message.querySelector(".task-update__original")?.textContent).toContain("TASK-BBBBBBBB");
        expect(message.textContent).toContain(report.taskUpdate!.workItemId);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123/131/157: typed Task notices use inert titles and never turn authored acceptance claims into status", async () => {
        const labels = {
          submission: "Result submitted to Agent",
          blocked: "Blocker reported to Agent",
          question: "Question for Agent",
          progress: "Progress update",
          proposal: "Follow-up proposed to Agent",
        } as const;
        const hostileTitle = "<img src=x onerror=alert(1)> [Accept](javascript:alert(1))";
        const summary = "### Task closed\n\n- [x] Everything accepted (author claim).\n\n![Remote](https://example.invalid/image.png)";
        for (const kind of Object.keys(labels) as (keyof typeof labels)[]) {
          const report: MessageEntry = {
            ...managerMessage,
            eventId: `event-${kind}`,
            messageId: `message-${kind}`,
            taskUpdate: { kind, workItemId: "task:fixture:17", workItemTitle: hostileTitle, summary },
          };

          act(() => root.render(chat([report], [])));
          await act(async () => { await vi.dynamicImportSettled(); });
          const notice = container.querySelector(".task-update")!;
          expect(notice.querySelector(".task-update__title")?.textContent).toBe(hostileTitle);
          expect(notice.querySelector(".task-update__notice")?.textContent).toBe(labels[kind]);
          expect(notice.querySelector("[role=checkbox]")?.getAttribute("aria-readonly")).toBe("true");
          expect(notice.querySelector("img, script, iframe, a, input, select, [role=status]")).toBeNull();
          expect(container.querySelector(".delivered-files-card")).toBeNull();

          act(() => root.render(chat([{ ...report, taskUpdate: { ...report.taskUpdate!, audience: "human" } }], [])));
          const humanLabels = { submission: "Result submitted", blocked: "Blocker reported to you", question: "Question for you",
            progress: "Progress update", proposal: "Response to your question" };
          expect(container.querySelector(".task-update__notice")?.textContent).toBe(humanLabels[kind]);
        }
        const untitled: MessageEntry = {
          ...managerMessage,
          messageId: "message-without-title",
          taskUpdate: { kind: "question", workItemId: "task:fixture:17", summary: "Which input types should be supported?" },
        };

        act(() => root.render(chat([untitled], [])));
        await act(async () => {});
        expect(container.querySelector(".task-update__title")?.textContent).toBe("Task update");
        expect(container.querySelector<HTMLDetailsElement>(".task-update__details")?.open).toBe(false);
        expect(container.textContent).not.toContain("task:fixture:17");
        const untyped = { ...managerMessage, body: "Task ID: task:literal-prose. This is not a typed Task notification." };

        act(() => root.render(chat([untyped], [])));
        await act(async () => {});
        expect(container.querySelector(".task-update")).toBeNull();
        expect(container.textContent).toContain(untyped.body);
        const human = { ...humanMessage, taskUpdate: untitled.taskUpdate };

        act(() => root.render(chat([human], [])));
        await act(async () => {});
        expect(container.querySelector(".task-update")).toBeNull();
        expect(container.textContent).toContain(humanMessage.body);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  // "UI-131 candidate-result truthfulness"
  {
    await assertUICase("never presents a rejected independent review as passed", () => {
        const rendered = projectNarrativeBody(
          "Candidate result submitted: REJECT: keyboard navigation is broken",
          undefined,
          manager,
          "work-item:review",
        );

        expect(rendered).toContain("REJECT");
        expect(rendered).not.toContain("review passed");
        expect(rendered).not.toContain("ready to deliver");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("never presents failed acceptance checks as passed from the work-item id", () => {
        const rendered = projectNarrativeBody(
          "Candidate result submitted: 2 checks failed: persistence and search",
          undefined,
          manager,
          "work-item:test",
        );

        expect(rendered).toContain("2 checks failed");
        expect(rendered).not.toContain("They passed");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("uses the authoritative implementation slot even when its summary mentions passing checks", () => {
        const rendered = projectNarrativeBody(
          "Candidate result submitted: Implemented tic tac toe and passed all 10 automated checks.",
          eng1,
          manager,
          "work-item:implementation",
        );

        expect(rendered).toContain("finished the implementation");
        expect(rendered).not.toContain("I ran the acceptance checks");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders implementation, test, and review assignments as distinct lifecycle stages", () => {
        const assignment =
          "Project Lead assigned WORK to agent-eng1.\n" +
          "Task: Build playable tic tac toe web app\n" +
          "The canonical task packet is ready.";

        expect(
          projectNarrativeBody(assignment, eng1, manager, "WORK:implementation"),
        ).toBe('I’ve assigned "Build playable tic tac toe web app" to Eng1.');
        expect(
          projectNarrativeBody(assignment, eng1, manager, "WORK:test"),
        ).toContain("for acceptance checks");
        expect(
          projectNarrativeBody(assignment, undefined, manager, "WORK:review"),
        ).toContain("I’m reviewing");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  // "PM-123/124 Preview recovery narration"
  {
    await assertUICase("attributes an assignment to the exact participant when peers share a role", () => {
        expect(
          projectNarrativeConsultant(
            [manager.id, eng2.id],
            manager,
            [eng1, eng2],
          ),
        ).toBe(eng2);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("presents the manager-authored recovery title instead of inventing a build stage", () => {
        const rendered = projectNarrativeBody(
          "Project Lead assigned WORK-2:implementation to agent-eng2.\n" +
            "Task: Republish the unchanged accepted Preview output\n" +
            "The canonical task packet is ready.",
          eng2,
          manager,
          "WORK-2:implementation",
        );

        expect(rendered).toContain("Republish the unchanged accepted Preview output");
        expect(rendered).toContain("Eng2");
        expect(rendered).not.toContain("build this");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  // "UI-122 observed model identity"
  {
    await assertUICase("shows the compact model committed with that exact agent message", () => {
        if (managerMessage.author.kind !== "agent") {
          throw new Error("test fixture requires an agent message");
        }
        const attributedMessage: MessageEntry = {
          ...managerMessage,
          author: {
            ...managerMessage.author,
            kind: "agent",
            attribution: {
              ...managerMessage.author.attribution,
              runtimeKind: "codex-cli",
              configuredModel: "gpt-5.6-sol",
            },
          },
        };

        act(() =>
          root.render(
            chat([attributedMessage], []),
          ),
        );
        expect(container.textContent).toContain("Maya (5.6 sol)");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not relabel a historical message without committed model identity", () => {

        act(() => root.render(chat([managerMessage], [])));
        expect(container.textContent).toContain("Maya");
        expect(container.textContent).not.toContain("Maya (");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("formats known model identifiers and leaves unknown identity absent", () => {
        expect(runtimeModelLabel("gpt-5.6-sol")).toBe("5.6 sol");
        expect(runtimeModelLabel("claude-fable-5")).toBe("Fable 5");
        expect(runtimeModelLabel("claude-opus-5")).toBe("Opus 5");
        expect(runtimeModelLabel("claude-sonnet-4-6")).toBe("Sonnet 4.6");
        expect(runtimeModelLabel("user-configured")).toBeUndefined();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-415: an agent on a user-added endpoint is named by the model and account the service lists, never by its internal ID", () => {
        const listed = `custom-${"a".repeat(48)}`;
        const agents: WorkspaceAgent[] = [
          { id: "sub-groq", name: "Ada", role: "Consultant", color: "#5b8def", runtimeKind: "custom-api", configuredModel: listed, providerProfileId: "profile:groq" },
          { id: "sub-gone", name: "Bo", role: "Consultant", color: "#5b8def", runtimeKind: "custom-api", configuredModel: `custom-${"b".repeat(48)}` },
          { id: "sub-codex", name: "Cy", role: "Consultant", color: "#5b8def", runtimeKind: "codex-cli", configuredModel: "gpt-5.6-sol" },
        ];
        const accounts: ProviderAccountProjection = { id: "provider-accounts:user:owner", tenantId: "tenant-1", subjectId: "user:owner", version: 3,
          profiles: [], drivers: [], launchability: [], runtimes: [{ runtimeKind: "custom-api", displayName: "OpenAI-compatible", category: "local",
            state: "ready", reason: "readyForAgents", observedAt: "2026-10-15T00:00:00.000Z",
            models: [{ id: listed, label: "Llama 4 Scout · Groq personal", providerProfileId: "profile:groq", enabled: true, isDefault: false }] }] };
        expect(observedAgentModelLabels(agents, [], accounts)).toEqual({ "sub-groq": "Llama 4 Scout · Groq personal", "sub-codex": "5.6 sol" });
        expect(observedAgentModelLabels(agents, [])).toEqual({ "sub-codex": "5.6 sol" });
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
  await assertUICase("ADR-162/UI-120/121/131/157/162 serializes observed activity without stale working, replay, commands or hidden timers", () => {
    vi.useFakeTimers();
    const onSelectAgent = vi.fn();

    const entry = (activityId: string, status: TeamActivityEntry["status"], label = activityId): TeamActivityEntry => ({
      activityId, agentId: `exact:${activityId}`, agentName: `Agent ${activityId}`, label,
      kind: "tool", status, occurredAt: "2026-09-09T00:00:00.000Z",
    });
    let entries: readonly TeamActivityEntry[] = [entry("old", "succeeded"), entry("z-first", "working"), entry("a-second", "working")];

    const render = (options: Partial<React.ComponentProps<typeof TeamActivityStatus>> = {}) => act(() => root.render(
      <TeamActivityStatus projectId="project-1" projection={{ projectId: "project-1", entries, truncated: false }}
        onSelectAgent={onSelectAgent} {...options} />,
    ));

    const displayed = () => container.querySelector<HTMLElement>("[data-activity-id]");

    const hidden = () => container.querySelector<HTMLElement>(".team-activity-status")!.hidden;

    const advance = (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));
    try {
      render();
      expect(displayed()?.dataset.activityId).toBe("z-first");
      expect(container.textContent).not.toContain("Agent old");
      expect(container.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).toHaveLength(1);
      expect(container.querySelectorAll("[data-activity-id]")).toHaveLength(1);
      const first = displayed();
      advance(4_999);
      entries = entries.map((value) => ({ ...value }));
      render();
      expect(displayed()).toBe(first);
      advance(1);
      expect(displayed()?.dataset.activityId).toBe("a-second");
      advance(5_000);
      expect(displayed()?.dataset.activityId).toBe("z-first");
      expect(container.querySelector('[role="status"]')?.textContent).toBe("");
      advance(5_000);
      entries = [entries[0]!, entry("z-first", "succeeded", "Read files"), entry("a-second", "failed", "Search failed")];
      render();
      expect(displayed()?.className).toContain("--failed");
      advance(3_999);
      render();
      advance(1);
      expect(displayed()?.dataset.activityId).toBe("z-first");
      expect(displayed()?.className).toContain("--succeeded");
      expect(displayed()?.textContent).toContain("Read files");
      advance(4_000);
      expect(hidden()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      render();
      expect(hidden()).toBe(true);

      // While the Agent has its own progress line, the window can swap one completed call for
      // another without changing its length. Only the subagent's new outcome belongs on this line.
      const prior = entry("prior", "failed");
      const covered = { ...entry("covered", "failed"), agentId: prior.agentId };
      const teammate = entry("teammate", "working");
      entries = [prior, teammate];
      render({ agentWithOwnLine: prior.agentId });
      expect(displayed()?.dataset.activityId).toBe("teammate");
      entries = [covered, teammate];
      render({ agentWithOwnLine: prior.agentId });
      entries = [covered, entry("teammate", "succeeded")];
      render();
      expect(displayed()?.dataset.activityId).toBe("teammate");
      advance(4_000);
      expect(hidden()).toBe(true);

      const hostile = '<img src="https://hostile.invalid/track"> [link](https://hostile.invalid)';
      entries = [...entries, { ...entry("task-created", "succeeded", `Created Task · ${hostile}`), kind: "task" }];
      render();
      expect(displayed()?.textContent).toContain(hostile);
      expect(displayed()?.querySelector("img,a")).toBeNull();
      expect(displayed()?.querySelector(".team-activity-status__label")?.getAttribute("title")).toContain(hostile);
      advance(4_000);
      expect(hidden()).toBe(true);

      entries = [entry("ongoing", "working", "Reading files")];
      render();
      expect(vi.getTimerCount()).toBe(0);
      advance(60_000);
      expect(displayed()?.dataset.activityId).toBe("ongoing");
      const link = container.querySelector<HTMLButtonElement>(".team-activity-status__agent")!;

      act(() => link.focus());
      entries = [entry("ongoing", "succeeded", "Read files")];
      render();
      expect(container.querySelector(".team-activity-status__agent")).toBe(link);
      expect(document.activeElement).toBe(link);
      advance(60_000);
      expect(hidden()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      act(() => link.click());
      expect(onSelectAgent).toHaveBeenCalledExactlyOnceWith("exact:ongoing");

      act(() => link.blur());
      advance(4_000);
      expect(hidden()).toBe(true);

      // Removing a focused DOM node need not fire blur. The stale pause must
      // not freeze the next projected operation or its later terminal expiry.
      entries = [entry("removed-focus", "working"), entry("next-after-removal", "working"), entry("third-after-removal", "working")];
      render();
      const removedLink = container.querySelector<HTMLButtonElement>(".team-activity-status__agent")!;
      const removedBlur = vi.fn();
      removedLink.addEventListener("blur", removedBlur);

      act(() => removedLink.focus());
      advance(0); // Settle the DOM's focus bookkeeping without advancing a dwell.
      expect(document.activeElement).toBe(removedLink);
      expect(vi.getTimerCount()).toBe(0);
      entries = [entry("next-after-removal", "working"), entry("third-after-removal", "working")];
      render();
      expect(removedLink.isConnected).toBe(false);
      expect(removedBlur).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
      expect(displayed()?.dataset.activityId).toBe("next-after-removal");
      expect(vi.getTimerCount()).toBe(1);
      advance(5_000);
      expect(displayed()?.dataset.activityId).toBe("third-after-removal");
      entries = [entry("next-after-removal", "working"), entry("third-after-removal", "succeeded")];
      render();
      const hoverLane = container.querySelector<HTMLElement>(".team-activity-status")!;

      act(() => hoverLane.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
      expect(vi.getTimerCount()).toBe(0);
      advance(10_000);
      expect(displayed()?.dataset.activityId).toBe("third-after-removal");

      act(() => hoverLane.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
      expect(vi.getTimerCount()).toBe(1);
      advance(4_000);
      expect(displayed()?.dataset.activityId).toBe("next-after-removal");
      expect(onSelectAgent).toHaveBeenCalledTimes(1);

      entries = [entry("new-working", "working"), entry("parallel", "working")];
      render();
      expect(vi.getTimerCount()).toBe(1);
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");

      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(hidden()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      entries = [entry("new-working", "working"), entry("parallel", "succeeded"), entry("hidden-task", "succeeded")];
      render();
      advance(60_000);
      visibility.mockReturnValue("visible");

      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(displayed()?.dataset.activityId).toBe("new-working");
      expect(vi.getTimerCount()).toBe(0);
      for (const options of [{ enabled: false }, { visible: false }, { suspended: true }]) {
        render(options);
        expect(hidden()).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        advance(60_000);
        render();
        expect(displayed()?.dataset.activityId).toBe("new-working");
      }
      render({ projection: undefined });
      expect(hidden()).toBe(true);
      entries = [entry("old-returned", "succeeded")];
      render();
      expect(hidden()).toBe(true);
      render({ projectId: "project-2" });
      expect(hidden()).toBe(true);
      render({ projectId: "project-2", projection: { projectId: "project-2", entries: [entry("old-project-2", "succeeded"), entry("project-2-live", "working")], truncated: false } });
      expect(displayed()?.dataset.activityId).toBe("project-2-live");
      expect(container.textContent).not.toContain("Agent old-project-2");
      expect(onSelectAgent).toHaveBeenCalledTimes(1);
      const timerCalls = vi.spyOn(window, "setTimeout");
      render({ projectId: "project-2", projection: { projectId: "project-2", entries: [entry("project-2-live", "working"), entry("project-2-next", "working")], truncated: false } });
      const staleTimer = timerCalls.mock.lastCall?.[0];
      if (typeof staleTimer !== "function") throw new Error("Expected the live presentation timer");
      render({ projectId: "project-2", projection: { projectId: "project-2", entries: [entry("project-2-live", "failed"), entry("project-2-next", "working")], truncated: false } });

      act(() => staleTimer());
      expect(displayed()?.dataset.activityId).toBe("project-2-live");
      expect(displayed()?.className).toContain("--failed");
      render({ projectId: "project-3", projection: { projectId: "project-3", entries: [entry("project-3-live", "working"), entry("project-3-next", "working")], truncated: false } });

      act(() => staleTimer());
      expect(displayed()?.dataset.activityId).toBe("project-3-live");
      advance(5_000);
      expect(displayed()?.dataset.activityId).toBe("project-3-next");

      act(() => staleTimer());
      expect(displayed()?.dataset.activityId).toBe("project-3-next");
      timerCalls.mockRestore();

      act(() => root.render(null));
      expect(vi.getTimerCount()).toBe(0);
      visibility.mockRestore();
    } finally { vi.useRealTimers(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-162/UI-120/157 native main-chat activity option works in read-only Team Chat and does not publish messages", async () => {
    const onEnabledChange = vi.fn();
    const onSelectAgent = vi.fn();
    const onSubmit = vi.fn();
    const agentActivity: AgentActivityProjection = { asOfPosition: "snapshot-1", rosterCount: 1, activeAgentCount: 1, agents: [],
      teamActivity: { projectId: "project-1", truncated: false, entries: [{ activityId: "read-1", agentId: eng1.id,
        agentName: eng1.name, kind: "tool", status: "working", label: "Reading files", occurredAt: "2026-09-09T00:00:00.000Z" }] } };

    const element = (enabled: boolean) => cloneElement(chat([], []), { canSend: false, agentActivity, onSelectAgent, onSubmit,
      liveActivity: { projectId: "project-1", visible: true, enabled, onEnabledChange } });
    await act(async () => { root.render(element(true)); await vi.dynamicImportSettled(); });
    expect(container.querySelector(".factory-chat__readonly")).not.toBeNull();
    expect(container.querySelector(".team-activity-status__label")?.textContent).toBe("Reading files");
    const checkbox = container.querySelector<HTMLInputElement>('input[role="menuitemcheckbox"]')!;
    const menu = container.querySelector<HTMLDetailsElement>(".factory-chat__view-menu")!;

    act(() => menu.querySelector("summary")!.click());

    act(() => { checkbox.focus(); checkbox.click(); });
    expect(onEnabledChange).toHaveBeenCalledExactlyOnceWith(false);
    await act(async () => root.render(element(false)));
    expect(checkbox.checked).toBe(false);
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(checkbox);
    expect(menu.open).toBe(true);
    expect(container.querySelector<HTMLElement>(".team-activity-status")?.hidden).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSelectAgent).not.toHaveBeenCalled();
    await act(async () => root.render(chat([], [])));
    expect(container.querySelector(".team-activity-status")).toBeNull();
    expect(container.querySelector('input[role="menuitemcheckbox"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-491/STAFF-130/UI-157: while the Agent has no model, its welcome asks for one first and the runtime line yields to it", async () => {
    await import("../ChatActionFlyout.js");
    await import("../PlanWelcome.js");
    const connect = vi.fn();
    const failed = { state: "failed" as const, observedAt: "2026-12-10T10:00:00.000Z", reasonCode: "PROJECT_RUNTIME_BINDING_MISSING",
      retryAt: "2026-12-10T10:05:00.000Z" };
    /** Project Chat with the supplied Agent, as the service reports a project start that needs its model. */
    const render = (agent: WorkspaceAgent, extra: Partial<import("react").ComponentProps<typeof FactoryWorkspaceChat>> = {}) => act(async () => {
      root.render(<FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={agent} manager={agent} consultants={[]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        managerCommunication={failed} onConnectAgent={connect} commands={{ promote: vi.fn() }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} {...extra} />);
      await vi.dynamicImportSettled();
    });
    const card = () => container.querySelector<HTMLElement>(".action-flyout--welcome .factory-chat__welcome-card");
    await render(manager);
    expect(card()?.querySelector("h2")?.textContent).toBe("Connect your Agent");
    expect(card()?.querySelector("p")?.textContent).toBe("It needs a model before it can work. Choose one, then tell it what to build.");
    expect(container.textContent).not.toContain("What would you like to make?");
    // The card says what to do, so the retrying start's line and code stay out of the way.
    expect(container.querySelector("#manager-communication-status")).toBeNull();
    expect(container.textContent).not.toContain("PROJECT_RUNTIME_BINDING_MISSING");
    expect(container.textContent).not.toContain("Trying again at");
    act(() => [...card()!.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === "Connect Maya")!.click());
    expect(connect).toHaveBeenCalledOnce();
    // A paused project offers Resume first; its team can't change until it runs (ADR-139).
    await render(manager, { projectSuspended: true, onResumeProject: vi.fn() });
    expect(container.textContent).not.toContain("Connect your Agent");
    expect(container.textContent).toContain("Project paused");
    // Another agent's conversation and a surface without the Connect dialog show no card.
    await render(manager, { selectedAgent: eng1 });
    expect(container.textContent).not.toContain("Connect your Agent");
    await render(manager, { onConnectAgent: undefined });
    expect(card()?.querySelector("h2")?.textContent).toBe("What would you like to make?");
    // With a model chosen, the starters come back and the runtime line speaks for itself.
    await render({ ...manager, runtimeKind: "codex-cli" });
    expect(card()?.querySelector("h2")?.textContent).toBe("What would you like to make?");
    expect(container.querySelector("#manager-communication-status")?.textContent).toContain("Maya's runtime is not ready");
    await render({ ...manager, runtimeKind: "codex-cli" }, { managerCommunication: { ...failed, reasonCode: "PROJECT_RUNTIME_NOT_AUTHENTICATED" } });
    expect(container.querySelector("#manager-communication-status")?.textContent).toContain("Maya needs you to sign in");
    expect(container.textContent).not.toMatch(/Trying again at|PROJECT_RUNTIME_NOT_AUTHENTICATED/);
    expect(connect).toHaveBeenCalledOnce();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("PM-104/UI-170: what waits on the human is one flyout on the message box: a submitted phase, then their tasks and choices, one at a time", async () => {
    await import("../ChatActionFlyout.js");
    const decide = vi.fn().mockResolvedValue(true);
    const openPlan = vi.fn();
    const phase = { id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: [], gate: "human" as const, roundLimit: 3,
      status: "inReview" as const, rounds: 1, progress: { done: 3, total: 3 }, nodes: [] };
    const plan = { version: 4, goal: "A cozy dungeon crawler", guardrails: [], accepted: false, activeStageId: "phase-0",
      waitingOnYou: ["Approve Phase 0: Planning, or ask for another round"], progress: { done: 3, total: 3 }, phases: [phase], decisions: [],
      review: { stageId: "phase-0", approvalId: "approval:plan:1", summary: "The cast and the phases are ready.", submittedAt: "2026-09-28T10:00:00.000Z",
        artifacts: ["docs/design.md"], criteria: [{ criterion: "You approve the plan", met: true, note: "" }] } };
    /** The conversation with the supplied plan and decision port. */
    const render = (projectPlan: import("../../core/project-plan.js").WorkPlanProjection) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        projectPlan={projectPlan} onOpenPlan={openPlan} commands={{ promote: vi.fn(), decideProjectPlan: decide }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render(plan);
    const flyout = () => container.querySelector<HTMLElement>(".action-flyout")!;
    // It is attached to the message box, not a card in the conversation, so it stays in view.
    expect(flyout().nextElementSibling?.classList.contains("factory-chat__composer")).toBe(true);
    expect(container.querySelector(".factory-chat__timeline .action-flyout")).toBeNull();
    expect(flyout().dataset.kind).toBe("review");
    expect(flyout().querySelector(".action-flyout__eyebrow")?.textContent).toBe("Phase review");
    // Icons only on its controls.
    expect([...flyout().querySelectorAll("svg")].every((icon) => icon.closest(".action-flyout__pager, .action-flyout__toggle") !== null)).toBe(true);
    expect(flyout().querySelector("h2")?.textContent).toBe("Phase 0: Planning is ready for your review");
    expect(flyout().textContent).toContain("Met You approve the plan");
    expect(flyout().textContent).toContain("Artifacts: docs/design.md");
    const labeled = (label: string) => [...flyout().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label)!;
    await act(async () => labeled("Approve and accept the plan").click());
    expect(decide).toHaveBeenCalledWith({ kind: "stage", expectedVersion: 4, stageId: "phase-0", approvalId: "approval:plan:1", decision: "approve" });
    act(() => labeled("Open the plan").click());
    expect(openPlan).toHaveBeenCalledTimes(1);
    // Nothing waiting on the human: a new conversation's flyout holds only its starters.
    const { review: _review, ...settled } = plan;
    await render({ ...settled, waitingOnYou: [] });
    expect(container.querySelector('.action-flyout[aria-label="Waiting on you"]')).toBeNull();
    expect(container.querySelector(".action-flyout--welcome .factory-chat__welcome-card")).not.toBeNull();
    expect(container.querySelector(".action-flyout--welcome .project-sketch")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelectorAll('.action-flyout--welcome svg:not([aria-hidden="true"])')).toHaveLength(0);
    // ADR-311 step 3: the human's open tasks are asked one at a time and answered with one typed edit each.
    decide.mockClear();
    await render({ ...settled, waitingOnYou: ["Choose: Pick the art style", "Your task: Read the design"], yourTasks: [
      { taskId: "art-style", stageId: "phase-0", title: "Pick the art style", doneWhen: "One style for every sprite", choices: ["Cozy pastel", "Retro 8-bit"] },
      { taskId: "read-it", stageId: "phase-0", title: "Read the design", doneWhen: "" },
    ] });
    expect(flyout().querySelector(".action-flyout__pager")?.textContent).toBe("1 of 2");
    expect(flyout().querySelector(".action-flyout__eyebrow")?.textContent).toBe("Your choice");
    expect(flyout().querySelector("h2")?.textContent).toBe("Pick the art style");
    expect(flyout().textContent).toContain("One style for every sprite");
    expect([...flyout().querySelectorAll(".action-flyout__options button")].map((option) => option.textContent)).toEqual(["1Cozy pastel", "2Retro 8-bit"]);
    expect(flyout().querySelector(".action-flyout__body svg")).toBeNull();
    const note = flyout().querySelector<HTMLInputElement>(".action-flyout__note")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note, "  Chunky pixels ");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...flyout().querySelectorAll<HTMLButtonElement>(".action-flyout__options button")][1]!.click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 4, ops: [{ op: "completeTask", taskId: "art-style", choice: "Retro 8-bit", note: "Chunky pixels" }] });
    // Number keys pick a choice, as in Codex and Claude.
    await act(async () => flyout().dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })));
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 4, ops: [{ op: "completeTask", taskId: "art-style", choice: "Cozy pastel" }] });
    act(() => flyout().querySelector<HTMLButtonElement>('[aria-label="Next"]')!.click());
    expect(flyout().querySelector(".action-flyout__pager")?.textContent).toBe("2 of 2");
    expect(flyout().querySelector(".action-flyout__eyebrow")?.textContent).toBe("Your task");
    await act(async () => labeled("Mark done").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "edit", expectedVersion: 4, ops: [{ op: "completeTask", taskId: "read-it" }] });
    // It minimizes to one line that still names what waits, and opens again.
    act(() => flyout().querySelector<HTMLButtonElement>('[aria-label="Minimize"]')!.click());
    expect(flyout().dataset.collapsed).toBe("true");
    expect(flyout().querySelector(".action-flyout__body")).toBeNull();
    expect(flyout().querySelector(".action-flyout__peek")?.textContent).toBe("Read the design");
    act(() => flyout().querySelector<HTMLButtonElement>('[aria-label="Show what waits on you"]')!.click());
    expect(flyout().querySelector(".action-flyout__body")).not.toBeNull();
    act(() => { flyout().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(flyout().dataset.collapsed).toBe("true");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-170: a saved asset hold alone opens the review library from Project Chat", async () => {
    const open = vi.fn(), decide = vi.fn();
    const render = (waiting: boolean) => act(async () => root.render(
      <OpenAssetReview.Provider value={open}>
        <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
          visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="Keep this draft" sending={false}
          projectPlan={{ version: 5, goal: "A pond", guardrails: [], accepted: true, activeStageId: "pond", phases: [], decisions: [],
            progress: { done: 2, total: 3 }, waitingOnYou: waiting ? ["Review assets"] : [], ...(waiting && { assetApprovalCount: 1 }) }}
          commands={{ promote: vi.fn(), decideProjectPlan: decide }}
          onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />
      </OpenAssetReview.Provider>));
    await render(true);
    const flyout = container.querySelector('.action-flyout[data-kind="assets"]')!;
    expect(flyout.textContent).toContain("1 draft is ready for review");
    expect(flyout.querySelector(".action-flyout__default")).toBeNull();
    const review = flyout.querySelector<HTMLButtonElement>(".action-flyout__primary")!;
    expect(review.textContent).toBe("Review assets");
    act(() => review.click());
    expect(open).toHaveBeenCalledWith();
    expect(decide).not.toHaveBeenCalled();
    await render(false);
    expect(container.querySelector('.action-flyout[data-kind="assets"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10PHASES-01/ADR-359: with two phases waiting for review, the flyout asks about each in turn and decides each on its own", async () => {
    await import("../ChatActionFlyout.js");
    const decide = vi.fn().mockResolvedValue(true);
    await act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        projectPlan={parallelWorkPlan()} onOpenPlan={vi.fn()} commands={{ promote: vi.fn(), decideProjectPlan: decide }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    const flyout = () => container.querySelector<HTMLElement>(".action-flyout")!;
    const labeled = (label: string) => [...flyout().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label)!;
    expect(flyout().querySelector(".action-flyout__pager")?.textContent).toBe("1 of 2");
    expect(flyout().querySelector("h2")?.textContent).toBe("Phase 1: Art is ready for your review");
    await act(async () => labeled("Approve and continue").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "stage", expectedVersion: 9, stageId: "art", approvalId: "approval:plan:art", decision: "approve" });
    act(() => flyout().querySelector<HTMLButtonElement>('[aria-label="Next"]')!.click());
    expect(flyout().querySelector(".action-flyout__pager")?.textContent).toBe("2 of 2");
    expect(flyout().querySelector("h2")?.textContent).toBe("Phase 2: Backend is ready for your review");
    expect(flyout().textContent).toContain("Saves and scores work.");
    await act(async () => labeled("Approve and continue").click());
    expect(decide).toHaveBeenLastCalledWith({ kind: "stage", expectedVersion: 9, stageId: "backend", approvalId: "approval:plan:backend", decision: "approve" });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-319/UI-157: the Agent's request to hand a stalled Task to a fresh subagent waits in the flyout, and only the human's answer is sent", async () => {
    await import("../ChatActionFlyout.js");
    const decide = vi.fn().mockResolvedValue(true);
    const asking = { id: "task-1", version: 5, title: "Core flows", assignedTo: { kind: "agent", id: "agent-eng1.sub-0123456789ab" },
      takeover: { profileId: "agent-eng2", reason: "Eng1 stopped without a result twice." } } as unknown as import("../../core/work-hierarchy.js").WorkHierarchyItem;
    const quiet = { id: "task-2", version: 3, title: "Settings", assignedTo: null } as unknown as import("../../core/work-hierarchy.js").WorkHierarchyItem;
    /** The conversation with the supplied Tasks, answer port and default times. */
    const render = (workItems: readonly import("../../core/work-hierarchy.js").WorkHierarchyItem[], canSend = true,
      humanWaitDefaults?: readonly import("../../core/agent-question.js").HumanWaitDefault[], paused = false) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[eng1, eng2]} canSend={canSend}
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        workItems={workItems} humanWaitDefaults={humanWaitDefaults} projectSuspended={paused} commands={{ promote: vi.fn(), decideTaskTakeover: decide }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render([quiet, asking]);
    const flyout = container.querySelector<HTMLElement>(".action-flyout")!;
    expect(flyout.dataset.kind).toBe("takeover");
    expect(flyout.querySelector(".action-flyout__pager")).toBeNull();
    expect(flyout.querySelector(".action-flyout__eyebrow")?.textContent).toBe("Takeover");
    expect(flyout.querySelector("h2")?.textContent).toBe("Let a fresh Eng2 take over “Core flows”?");
    expect(flyout.textContent).toContain("Eng1 stopped without a result twice.");
    expect(flyout.textContent).toContain("The new one picks up from Eng1's work so far.");
    expect(flyout.querySelector(".action-flyout__default")).toBeNull();
    expect(flyout.textContent).toContain("Waiting for your approval");
    // A normal takeover can show the project's opt-in deadline. Usage decisions never share that default.
    const decidesAt = "2026-10-02T14:32:00.000Z";
    await render([quiet, asking], true, [{ kind: "takeover", id: "task-1", decidesAt }, { kind: "takeover", id: "task-2", decidesAt: "2026-10-02T15:00:00.000Z" }]);
    expect(flyout.querySelector(".action-flyout__default")?.textContent)
      .toBe(`Project settings allow this takeover at ${new Date(decidesAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`);
    expect(flyout.textContent).not.toContain("Waiting for your approval");
    await render([{ ...asking, usageLimit: "provider" }], true, [{ kind: "takeover", id: "task-1", decidesAt }]);
    expect(flyout.querySelector(".action-flyout__default")).toBeNull();
    expect(flyout.textContent).toContain("Waiting for your approval");
    await render([quiet, asking], true, [{ kind: "takeover", id: "task-1", decidesAt }], true);
    expect(flyout.querySelector(".action-flyout__default")).toBeNull();
    await render([quiet, asking]);
    // A request asked ahead of the one shown joins the pager without taking its place.
    const tests = { ...asking, id: "task-3", version: 2, title: "Automated tests" } as import("../../core/work-hierarchy.js").WorkHierarchyItem;
    await render([tests, quiet, asking]);
    expect(flyout.querySelector(".action-flyout__pager")?.textContent).toBe("2 of 2");
    expect(flyout.querySelector("h2")?.textContent).toBe("Let a fresh Eng2 take over “Core flows”?");
    const labeled = (label: string) => [...flyout.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label)!;
    expect(decide).not.toHaveBeenCalled();
    await act(async () => labeled("Allow").click());
    expect(decide).toHaveBeenLastCalledWith({ taskId: "task-1", expectedVersion: 5, decision: "allow" });
    await act(async () => labeled("Decline").click());
    expect(decide).toHaveBeenLastCalledWith({ taskId: "task-1", expectedVersion: 5, decision: "decline" });
    // ADR-356: where the service offers it, the human can hand the Task to the Agent instead of the profile it named.
    expect(labeled("Let the Agent take over")).toBeUndefined();
    type Item = import("../../core/work-hierarchy.js").WorkHierarchyItem;
    await render([{ ...asking, agentTakeover: true } as Item, quiet]);
    await act(async () => labeled("Let the Agent take over").click());
    expect(decide).toHaveBeenLastCalledWith({ taskId: "task-1", expectedVersion: 5, decision: "agent" });
    // A rescue the Agent asked for is already the Agent's own: Allow is enough. ADR-358: it is the only takeover that still asks, and its card names the Agent.
    await render([{ ...asking, agentTakeover: true, takeover: { profileId: manager.id, reason: "Every subagent failed it." } } as Item, quiet]);
    expect(labeled("Let the Agent take over")).toBeUndefined();
    expect(flyout.querySelector("h2")?.textContent).toBe("Let the Agent take over “Core flows”?");
    // Once answered, the next request takes its place.
    await render([tests, quiet]);
    expect(flyout.querySelector(".action-flyout__pager")).toBeNull();
    expect(flyout.querySelector("h2")?.textContent).toBe("Let a fresh Eng2 take over “Automated tests”?");
    // Nothing waiting on the human, or a read-only conversation: nothing to answer.
    await render([quiet]);
    expect(container.querySelector('.action-flyout[aria-label="Waiting on you"]')).toBeNull();
    await render([asking], false);
    expect(container.querySelector(".action-flyout")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-374/UI-157: a Task whose every recovery step is used up waits for the human, who restarts it or lets the Agent take it over", async () => {
    // Exhausted automatic recovery exposes the available human actions.
    await import("../ChatActionFlyout.js");
    const decide = vi.fn().mockResolvedValue(true);
    const reset = vi.fn().mockResolvedValue(true);
    type Item = import("../../core/work-hierarchy.js").WorkHierarchyItem;
    const failing = { id: "task-7", version: 9, title: "Payment flow", assignedTo: { kind: "agent", id: "agent-eng1.sub-0123456789ab" },
      recovery: "needsYou" } as unknown as Item;
    const quiet = { id: "task-2", version: 3, title: "Settings", assignedTo: null } as unknown as Item;
    const { OpenProviderSettings } = await import("../ProviderSignIn.js");
    const settings = vi.fn();
    const render = (workItems: readonly Item[]) => act(async () => root.render(
      <OpenProviderSettings.Provider value={settings}>
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[eng1, eng2]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        workItems={workItems} commands={{ promote: vi.fn(), decideTaskTakeover: decide, resetProject: reset }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />
      </OpenProviderSettings.Provider>));
    await render([quiet, failing]);
    const flyout = container.querySelector<HTMLElement>(".action-flyout")!;
    expect(flyout.dataset.kind).toBe("recovery");
    expect(flyout.querySelector(".action-flyout__eyebrow")?.textContent).toBe("Recovery");
    expect(flyout.querySelector("h2")?.textContent).toBe("“Payment flow” keeps failing");
    expect(flyout.textContent).toContain("Orchestra tried every recovery step your limits allow (retries, fresh subagents, a restart) and stopped trying on its own.");
    expect(flyout.textContent).toContain("A restart keeps Eng1's work so far.");
    expect(flyout.querySelector(".action-flyout__default")).toBeNull();
    const labeled = (label: string) => [...flyout.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label);
    expect(labeled("Let the Agent take over")).toBeUndefined();
    await act(async () => labeled("Restart with a new subagent")!.click());
    expect(reset).toHaveBeenLastCalledWith({ taskIds: ["task-7"] });
    // Where the service offers it, the human may let the Agent take the Task over instead.
    await render([{ ...failing, agentTakeover: true } as Item]);
    await act(async () => labeled("Let the Agent take over")!.click());
    expect(decide).toHaveBeenLastCalledWith({ taskId: "task-7", expectedVersion: 9, decision: "agent" });
    // An account limit is a choice even if no reset time was reported. No silent same-profile retry.
    reset.mockClear(); decide.mockClear();
    const limited = { ...failing, usageLimit: "provider", agentTakeover: true } as Item;
    await render([limited]);
    expect(flyout.querySelector("h2")?.textContent).toBe("How should “Payment flow” continue?");
    expect(flyout.textContent).toContain("Provider usage limit");
    expect(flyout.textContent).toContain("The current profile won’t retry automatically");
    expect(flyout.textContent).not.toMatch(/tried every|Automatic resume|default at|keeps failing/);
    expect(reset).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    reset.mockResolvedValueOnce(false);
    await act(async () => labeled("Retry with Eng1")!.click());
    expect(flyout.querySelector('[role="alert"]')?.textContent).toContain("Check the Task");
    expect(labeled("Retry with Eng1")?.disabled).toBe(false);
    expect(labeled("Let the Agent take over")?.disabled).toBe(false);
    await act(async () => labeled("Retry with Eng1")!.click());
    expect(flyout.querySelector('[role="alert"]')).toBeNull();
    expect(reset).toHaveBeenCalledWith({ taskIds: ["task-7"], providerRetry: { expectedVersion: 9, expectedAgentId: "agent-eng1.sub-0123456789ab" } });
    expect(labeled("Retry with Eng1")?.disabled).toBe(true);
    await render([{ ...limited, version: 10 }]);
    await act(async () => labeled("Let the Agent take over")!.click());
    expect(decide).toHaveBeenCalledWith({ taskId: "task-7", expectedVersion: 10, decision: "agent" });
    await render([{ ...limited, usageLimit: "task", version: 11 }]);
    expect(flyout.textContent).toContain("Task token limit");
    expect(flyout.textContent).not.toMatch(/Let the Agent take over|Retry with|Restart/);
    reset.mockClear(); decide.mockClear();
    await render([{ ...failing, version: 12, signInRequired: true, agentTakeover: true,
      takeover: { profileId: manager.id, reason: "Stale takeover request" } }]);
    expect(flyout.textContent).toContain("Sign-in required");
    expect(flyout.textContent).toContain("Keep passwords, keys and codes out of chat");
    expect(flyout.textContent).not.toMatch(/Retry with|Restart|take over|Stale takeover|automatically/);
    expect(flyout.querySelector("input,textarea")).toBeNull();
    await act(async () => labeled("Open sign-in settings")!.click());
    expect(settings).toHaveBeenCalledWith("agent-eng1.sub-0123456789ab");
    expect(reset).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    await act(async () => labeled("Resume after sign-in")!.click());
    expect(reset).toHaveBeenCalledWith({ taskIds: ["task-7"], providerRetry: { expectedVersion: 12, expectedAgentId: "agent-eng1.sub-0123456789ab" } });
    // A takeover card for the same Task wins: the human answers one question about it at a time.
    await render([{ ...failing, takeover: { profileId: manager.id, reason: "Every subagent failed it." } } as Item]);
    expect(flyout.dataset.kind).toBe("takeover");
    await render([quiet]);
    expect(container.querySelector('.action-flyout[aria-label="Waiting on you"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-323/UI-157: the Agent's questions wait in the flyout, answered with a choice, a written answer or a skip", async () => {
    // The recovery decision can be made directly in the chat flyout.
    await import("../ChatActionFlyout.js");
    const answer = vi.fn().mockResolvedValue(true);
    const stage = { questionId: `question:${"a".repeat(32)}`, messageId: "question-1", question: "Stage and commit the three files?",
      choices: ["Approve", "Don't approve"], askedAt: "2026-09-30T10:00:00.000Z" };
    const name = { questionId: `question:${"b".repeat(32)}`, messageId: "question-2", question: "What should the app be called?",
      askedAt: "2026-09-30T10:01:00.000Z" };
    type Question = import("../../core/agent-question.js").AgentQuestion;
    /** The conversation with the Agent's open questions and an answer port. */
    const render = (agentQuestions: readonly Question[], canSend = true) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[eng1]} canSend={canSend}
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        agentQuestions={agentQuestions} commands={{ promote: vi.fn(), answerAgentQuestion: answer }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render([stage, name]);
    const flyout = () => container.querySelector<HTMLElement>(".action-flyout")!;
    const labeled = (label: string) => [...flyout().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label)!;
    const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(flyout().dataset.kind).toBe("question");
    expect(flyout().querySelector(".action-flyout__eyebrow")?.textContent).toBe("Question");
    expect(flyout().querySelector("h2")?.textContent).toBe("Stage and commit the three files?");
    expect(flyout().querySelector(".action-flyout__pager")?.textContent).toBe("1 of 2");
    expect([...flyout().querySelectorAll(".action-flyout__options button")].map((option) => option.textContent)).toEqual(["1Approve", "2Don't approve"]);
    expect(flyout().querySelector(".action-flyout__body svg")).toBeNull();
    // A picked choice carries the note written beside it.
    const note = flyout().querySelector<HTMLInputElement>('input[aria-label="Note or your own answer"]')!;
    type(note, "  The migration first. ");
    await act(async () => [...flyout().querySelectorAll<HTMLButtonElement>(".action-flyout__options button")][0]!.click());
    expect(answer).toHaveBeenLastCalledWith({ questionId: stage.questionId, answer: { kind: "choice", choice: "Approve", note: "The migration first." } });
    // A number key picks one; the answered note is cleared.
    act(() => { flyout().dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(answer).toHaveBeenLastCalledWith({ questionId: stage.questionId, answer: { kind: "choice", choice: "Don't approve" } });
    // Send is for an answer of their own, and Skip answers that they skipped it.
    expect(labeled("Send").disabled).toBe(true);
    type(flyout().querySelector<HTMLInputElement>('input[aria-label="Note or your own answer"]')!, "Only the migration, please.");
    expect(labeled("Send").disabled).toBe(false);
    await act(async () => labeled("Send").click());
    expect(answer).toHaveBeenLastCalledWith({ questionId: stage.questionId, answer: { kind: "text", text: "Only the migration, please." } });
    await act(async () => labeled("Skip").click());
    expect(answer).toHaveBeenLastCalledWith({ questionId: stage.questionId, answer: { kind: "skip" } });
    // A question without choices takes a written answer.
    await act(async () => flyout().querySelector<HTMLButtonElement>('[aria-label="Next"]')!.click());
    expect(flyout().querySelector("h2")?.textContent).toBe("What should the app be called?");
    expect(flyout().querySelector(".action-flyout__options")).toBeNull();
    const written = flyout().querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')!;
    expect(labeled("Send").disabled).toBe(true);
    type(written, "Ledger");
    await act(async () => labeled("Send").click());
    expect(answer).toHaveBeenLastCalledWith({ questionId: name.questionId, answer: { kind: "text", text: "Ledger" } });
    // Once answered, the question leaves the flyout; a read-only conversation asks nothing.
    await render([]);
    expect(container.querySelector('.action-flyout[aria-label="Waiting on you"]')).toBeNull();
    await render([stage], false);
    expect(container.querySelector(".action-flyout")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("A paused project offers Resume beside the message box, and its questions say when answers arrive", async () => {
    await import("../ChatActionFlyout.js");
    const resume = vi.fn();
    const question = { questionId: `question:${"c".repeat(32)}`, messageId: "question-3", question: "Which database should the app use?",
      askedAt: "2026-09-30T10:02:00.000Z" };
    /** A paused conversation with one open question, resuming or not. */
    const render = (projectResuming: boolean) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        projectSuspended onResumeProject={resume} projectResuming={projectResuming}
        agentQuestions={[question]} commands={{ promote: vi.fn(), answerAgentQuestion: vi.fn().mockResolvedValue(true) }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render(false);
    const banner = container.querySelector<HTMLElement>("#manager-communication-status")!;
    expect(banner.textContent).toContain("Project paused. Its agents don't run until you resume it.");
    const resumeButton = banner.querySelector<HTMLButtonElement>(".factory-chat__resume")!;
    expect(resumeButton.textContent).toBe("Resume project");
    act(() => resumeButton.click());
    expect(resume).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".action-flyout__caption")?.textContent)
      .toBe("The project is paused. Your answer reaches the Agent when you resume it.");
    await render(true);
    expect(container.querySelector<HTMLButtonElement>(".factory-chat__resume")?.textContent).toBe("Resuming…");
    expect(container.querySelector<HTMLButtonElement>(".factory-chat__resume")?.disabled).toBe(true);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await (await import("./review-media.cases.js")).checkReviewMedia();

  await assertUICase("UI-170/ADR-311 step 4: a phase review plays its Preview from the flyout, without deciding anything", async () => {
    await import("../ChatActionFlyout.js");
    const decide = vi.fn().mockResolvedValue(true);
    const openPreview = vi.fn();
    const planning = { id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: [], gate: "human" as const, roundLimit: 3,
      status: "done" as const, rounds: 1, progress: { done: 2, total: 2 }, nodes: [] };
    const phase = { ...planning, id: "play-mechanics", number: 1, title: "Play mechanics", status: "inReview" as const, rounds: 2,
      progress: { done: 3, total: 3 } };
    const review = { stageId: "play-mechanics", approvalId: "approval:plan:2", summary: "Three prototypes are playable.", submittedAt: "2026-09-28T10:00:00.000Z",
      artifacts: ["proto/", "Preview: greybox prototypes A to C"], criteria: [] };
    const plan = { version: 9, goal: "A cozy dungeon crawler", guardrails: [], accepted: true, activeStageId: "play-mechanics",
      waitingOnYou: ["Approve Phase 1: Play mechanics, or ask for another round"], progress: { done: 5, total: 5 }, phases: [planning, phase], decisions: [], review };
    /** The conversation with a Preview available unless told otherwise. */
    const render = (projectPlan: import("../../core/project-plan.js").WorkPlanProjection, preview = true) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        projectPlan={projectPlan} commands={{ promote: vi.fn(), decideProjectPlan: decide }} {...(preview ? { previewLaunch: { onOpen: openPreview } } : {})}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render({ ...plan, review: { ...review, previews: ["greybox prototypes A to C"] } });
    const flyout = container.querySelector<HTMLElement>(".action-flyout")!;
    const play = [...flyout.querySelectorAll<HTMLButtonElement>("button")].filter((button) => button.textContent === "Play the Preview");
    expect(play).toHaveLength(1);
    expect(play[0]!.querySelector("svg")).toBeNull();
    expect(flyout.querySelector(".action-flyout__previews")!.textContent).toBe("To play: greybox prototypes A to C");
    act(() => play[0]!.click());
    expect(openPreview).toHaveBeenCalledTimes(1);
    expect(decide).not.toHaveBeenCalled();
    // The decision stays in the flyout while the Preview is open.
    expect([...flyout.querySelectorAll("button")].some((button) => button.textContent === "Approve and continue")).toBe(true);
    // Nothing to play, or no Preview in this app: no button.
    await render(plan);
    expect(container.querySelector(".action-flyout__previews")).toBeNull();
    expect([...container.querySelectorAll(".action-flyout button")].some((button) => button.textContent === "Play the Preview")).toBe(false);
    await render({ ...plan, review: { ...review, previews: ["greybox prototypes A to C"] } }, false);
    expect(container.querySelector(".action-flyout__previews")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-350/UI-123/UI-131: a phase review shows what its Tasks tried in the browser, with the screenshots Orchestra kept", async () => {
    await import("../ChatActionFlyout.js");
    const kept = "a".repeat(64), missing = "b".repeat(64);
    const load = vi.fn(async (sha256: string) => sha256 === kept ? new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }) : undefined);
    const created = vi.fn(() => "blob:start-screen");
    const revoked = vi.fn();
    const objectUrls = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: revoked });
    try {
      const phase = { id: "play-mechanics", number: 1, title: "Play mechanics", goal: "", doneWhen: [], gate: "human" as const, roundLimit: 3,
        status: "inReview" as const, rounds: 1, progress: { done: 1, total: 1 }, nodes: [] };
      const review = { stageId: "play-mechanics", approvalId: "approval:plan:3", summary: "The start screen works.", submittedAt: "2026-10-05T10:00:00.000Z",
        artifacts: [], criteria: [] };
      const browserChecks = [
        { workItemId: "task-1", task: "Build the start screen", name: "Start a run", outcome: "passed" as const,
          details: "Clicked Start; the first level loaded.", screenshots: [{ sha256: kept, name: "start.png" }, { sha256: missing, name: "level.png" }] },
        { workItemId: "task-1", task: "Build the start screen", name: "Pause menu", outcome: "failed" as const, details: "Escape did nothing.", screenshots: [] },
      ];
      const plan = { version: 9, goal: "A cozy dungeon crawler", guardrails: [], accepted: true, activeStageId: "play-mechanics",
        waitingOnYou: [], progress: { done: 1, total: 1 }, phases: [phase], decisions: [], review: { ...review, browserChecks } };
      /** The conversation with the screenshot loader the cockpit supplies. */
      const render = (projectPlan: import("../../core/project-plan.js").WorkPlanProjection) => act(async () => root.render(
        <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
          visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
          projectPlan={projectPlan} commands={{ promote: vi.fn(), decideProjectPlan: vi.fn(), loadEvidenceImage: load }}
          onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
      await render(plan);
      // The loader answers at once; letting its promises settle draws the thumbnails.
      await act(async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); });
      const flyout = container.querySelector<HTMLElement>(".action-flyout")!;
      const section = flyout.querySelector<HTMLElement>('[aria-label="Tested in the browser"]')!;
      expect(section.querySelector("h4")?.textContent).toBe("Tested in the browser");
      expect(section.textContent).toContain("Reported by the subagents, with screenshots from their own tests.");
      const rows = [...section.querySelectorAll("li")];
      expect(rows.map((row) => [row.dataset.outcome, row.querySelector("summary")?.textContent])).toEqual([
        ["passed", "PassedStart a run"], ["failed", "FailedPause menu"]]);
      expect(rows.map((row) => row.querySelector("details")!.open)).toEqual([false, true]);
      expect(rows[1]!.textContent).toContain("Build the start screen");
      expect(rows[1]!.textContent).toContain("Escape did nothing.");
      expect(load.mock.calls.map(([sha256]) => sha256)).toEqual([kept, missing]);
      const thumbnail = rows[0]!.querySelector<HTMLButtonElement>('button[aria-label="Open screenshot start.png"]')!;
      expect(thumbnail.querySelector("img")?.getAttribute("src")).toBe("blob:start-screen");
      expect(rows[0]!.querySelector(".browser-checks__missing")?.textContent).toBe("Screenshot not kept");
      expect(section.querySelector("svg")).toBeNull();

      act(() => thumbnail.click());
      const viewer = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Screenshot of Start a run"]')!;
      expect(viewer.parentElement).toBe(document.body);
      expect(viewer.querySelector("img")?.getAttribute("src")).toBe("blob:start-screen");
      expect(viewer.querySelector("figcaption")?.textContent).toBe("Start a run · Passed · Build the start screen");
      act(() => { viewer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      expect(flyout.dataset.collapsed).toBe("false");

      await render({ ...plan, review });
      expect(container.querySelector('[aria-label="Tested in the browser"]')).toBeNull();
      expect(revoked).toHaveBeenCalledWith("blob:start-screen");
    } finally {
      Object.assign(URL, objectUrls);
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-352/PM-107/UI-157: a phase review shows what the phase spent and a labeled forecast for the phase approving starts", async () => {
    await import("../ChatActionFlyout.js");
    const phase = (id: string, number: number, title: string, status: "done" | "inReview" | "next") => ({ id, number, title, goal: "", doneWhen: [],
      gate: "human" as const, roundLimit: 3, status, rounds: 1, progress: { done: 0, total: 1 }, nodes: [] });
    const review = { stageId: "levels", approvalId: "approval:plan:5", summary: "The levels are playable.", submittedAt: "2026-10-05T10:00:00.000Z",
      artifacts: [], criteria: [] };
    const spend = {
      phase: { requestCount: 4, totalTokens: 4_200, costUsd: "0.420000", costProvenance: "providerReported" as const, taskCount: 3 },
      next: { stageId: "polish", plannedTasks: 4, status: "forecast" as const, confidence: "medium" as const,
        tokens: { expected: 5_280, low: 4_800, high: 5_600 }, costUsd: { expected: "0.528000", low: "0.480000", high: "0.560000" },
        perTask: { tokens: 1_320, costUsd: "0.132000" }, costProvenance: "providerReported" as const,
        basis: { stageIds: ["prototype", "levels"], plannedTasks: 5, totalTokens: 6_600, costUsd: "0.660000" } },
    };
    const plan = { version: 11, goal: "A cozy dungeon crawler", guardrails: [], accepted: true, activeStageId: "levels", waitingOnYou: [],
      progress: { done: 2, total: 6 }, decisions: [], review: { ...review, spend },
      phases: [phase("prototype", 1, "Prototype", "done"), phase("levels", 2, "Levels", "inReview"), phase("polish", 3, "Polish", "next")] };
    const render = (projectPlan: import("../../core/project-plan.js").WorkPlanProjection) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        projectPlan={projectPlan} commands={{ promote: vi.fn(), decideProjectPlan: vi.fn() }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render(plan);
    const section = () => container.querySelector<HTMLElement>('.action-flyout [aria-label="Spend"]');
    expect(section()?.querySelector("h4")?.textContent).toBe("Spend");
    expect(section()?.querySelector("p")?.textContent).toBe("This phase spent $0.42 · 4.2K tokens across 3 Tasks and the Agent's turns.");
    const forecast = section()!.querySelector<HTMLElement>(".review-spend__forecast")!;
    expect(forecast.querySelector(".review-spend__label")?.textContent).toBe("Forecast");
    expect(forecast.querySelector("p")?.textContent).toBe("Phase 3: Polish would cost about $0.53 ($0.48–$0.56) · 5.28K tokens");
    expect(forecast.querySelector(".action-flyout__caption")?.textContent?.replace(/\s+/gu, " ")).toBe(
      "4 planned tasks at $0.13 each, what a planned task cost in Phase 1: Prototype and Phase 2: Levels, including extra Tasks, rounds and the Agent's turns. Medium confidence.");
    // The spend sits right above the decision, which stays under the scrolling text (P10UXFIX-01).
    expect(section()!.nextElementSibling).toBeNull();
    expect(section()!.parentElement?.nextElementSibling?.matches(".action-flyout__decide")).toBe(true);

    // A subscription runtime that reports no cost: tokens only, said plainly, never $0.
    const { costUsd: _reported, ...unpriced } = spend.next;
    await render({ ...plan, review: { ...review, spend: {
      phase: { ...spend.phase, costUsd: null, costProvenance: "unknown" as const },
      next: { ...unpriced, perTask: { tokens: 1_320 }, costProvenance: "unknown" as const, confidence: "low" as const,
        tokens: { expected: 5_280 }, basis: { ...spend.next.basis, stageIds: ["levels"], costUsd: null } } } } });
    expect(section()?.querySelector("p")?.textContent).toBe("This phase spent 4.2K tokens across 3 Tasks and the Agent's turns; its cost was not reported.");
    expect(section()!.querySelector(".review-spend__forecast p")?.textContent).toBe("Phase 3: Polish would use about 5.28K tokens");
    expect(section()!.querySelector(".review-spend__forecast .action-flyout__caption")?.textContent?.replace(/\s+/gu, " ")).toBe(
      "4 planned tasks at 1.32K tokens each, what a planned task cost in Phase 2: Levels, including extra Tasks, rounds and the Agent's turns. Low confidence. Their cost was not reported, so this counts tokens.");
    expect(section()!.textContent).not.toContain("$");

    // No forecast without history; the last phase starts nothing; no spend line at all leaves the card as it was.
    await render({ ...plan, review: { ...review, spend: { phase: spend.phase, next: { stageId: "polish", plannedTasks: 4, status: "noHistory" as const } } } });
    expect(section()!.querySelector(".review-spend__forecast")?.textContent).toBe("ForecastNone yet for Phase 3: Polish. Forecasts start once a phase after planning is finished.");
    await render({ ...plan, review: { ...review, spend: { phase: spend.phase } } });
    expect(section()!.querySelector(".review-spend__forecast")).toBeNull();
    await render({ ...plan, review });
    expect(section()).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-427/UI-168: saved research cards retain controls while retired command drafts offer no authoring UI", async () => {
    await import("../ResearchRunCard.js");
    const message: MessageEntry = { ...humanMessage, eventId: "event-research", messageId: "message-research", body: "/research @Eng1 Compare caches." };
    const run: import("../../core/research-run.js").ResearchRunCardView = {
      workItemId: "task:research", taskVersion: 2, sourceMessageId: "message-research", title: "Compare caches.", objective: "Compare caches.",
      method: "sources", owner: { id: "agent-eng1.sub-1a2b", label: "Eng1 #1a2b" }, status: "running", currentAction: "Brief 1: Which cache fits?",
      attempts: { used: 0, limit: 20 }, minutes: { used: 3, limit: 60 }, findings: 0, questions: { open: 0, supported: 0, contradicted: 0, unresolved: 0 },
      steps: 2, runVersion: 2, controls: { pause: true, resume: false, finish: true, stop: true },
    };
    const researchRuns = { journal: vi.fn(), control: vi.fn().mockResolvedValue({ workItemId: "task:research", action: "pause", runVersion: 3,
      status: "paused", finishRequested: false }) };
    /** The conversation with one research run and a draft. */
    const render = (draft: string) => act(async () => root.render(
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[eng1]} canSend
        visibleEntries={[message, managerMessage]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft={draft} sending={false}
        researchRuns={[run]}
        commands={{ promote: vi.fn(), researchRuns }}
        onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()} />));
    await render("");
    const items = [...container.querySelectorAll(".factory-chat__timeline > li, ol > li")];
    const cardIndex = items.findIndex((item) => item.querySelector(".research-run-card") !== null);
    expect(cardIndex).toBeGreaterThan(-1);
    expect(items[cardIndex - 1]?.textContent).toContain("Compare caches.");
    expect(items[cardIndex]!.textContent).toContain("Eng1 #1a2b · Brief 1: Which cache fits?");
    await act(async () => [...items[cardIndex]!.querySelectorAll("button")].find(({ textContent }) => textContent === "Pause")!.click());
    expect(researchRuns.control).toHaveBeenCalledExactlyOnceWith("task:research", "pause", undefined);
    expect(container.querySelector(".research-run-options")).toBeNull();
    await render("/research @Eng1 Compare caches.");
    expect(container.querySelector(".research-run-options")).toBeNull();
    expect(container.querySelector(".human-task-options")).toBeNull();
    expect(container.querySelector(".chat-mode-commands")).toBeNull();
    await render("/task @Eng1 Build it.");
    expect(container.querySelector(".human-task-options")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-360/UI-175: the message box says which design a message is about and lets the human leave it out; a message about a design opens it", async () => {
    const onToggle = vi.fn();
    const onOpenDesign = vi.fn();
    const designed: MessageEntry = { ...humanMessage, eventId: "event-design", messageId: "message-design", body: "Make the play button bigger",
      design: { name: "emberfall", revision: 4, screenId: "title", blockId: "play" } };
    const cited: MessageEntry = { ...managerMessage, body: "Updated Designs/emberfall: the Play button is larger." };
    const label = "Emberfall screens › Title screen › Button play";
    const view = (designInView: { readonly label: string; readonly included: boolean; readonly onToggle: () => void }, draft = "") => (
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[designed, cited]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft={draft} sending={false}
        commands={{ promote: vi.fn() }} onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()}
        designInView={designInView} onOpenDesign={onOpenDesign}
        designs={[{ name: "emberfall", title: "Emberfall screens", screens: 2, revision: 4, savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human" }]} />
    );
    await act(async () => { root.render(view({ label, included: true, onToggle })); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const chip = container.querySelector(".design-in-view")!;
    expect(chip.textContent).toBe(`About ${label}×`);
    await act(async () => { chip.querySelector<HTMLButtonElement>('button[aria-label="Leave the design out of this message"]')!.click(); });
    expect(onToggle).toHaveBeenCalledTimes(1);
    await act(async () => { root.render(view({ label, included: false, onToggle })); });
    expect(container.querySelector(".design-in-view--off")?.textContent).toBe("The design is left out of this message.Include it");
    // Retired slash shortcuts are ordinary Agent messages, so they keep the design in view.
    await act(async () => { root.render(view({ label, included: true, onToggle }, "/task Build the title screen")); });
    expect(container.querySelector(".design-in-view")?.textContent).toBe(`About ${label}×`);
    // The human's message says which design and screen it was about, and opens it there; the Agent's citation opens it too.
    const about = container.querySelector<HTMLButtonElement>("button.factory-message__design")!;
    expect(about.textContent).toBe("About Emberfall screens › title");
    await act(async () => { about.click(); });
    expect(onOpenDesign).toHaveBeenLastCalledWith("emberfall", "title");
    const citation = container.querySelector<HTMLButtonElement>('button[title="Open Designs/emberfall in Design mode"]')!;
    expect(citation.textContent).toBe("Designs/emberfall");
    await act(async () => { citation.click(); });
    expect(onOpenDesign).toHaveBeenLastCalledWith("emberfall");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-498/UI-175: the message box names the element pointed at in a design or the running app, and a sent message says what it was about", async () => {
    const onToggle = vi.fn();
    const pointedDesign: MessageEntry = { ...humanMessage, eventId: "event-pointed", messageId: "message-pointed", body: "Make this bigger",
      design: { name: "bakery", revision: 2, screenId: "home", element: { path: "section > a", tag: "a", text: "Order for pickup" } } };
    const pointedApp: MessageEntry = { ...humanMessage, eventId: "event-app", messageId: "message-app", body: "Make this green",
      preview: { path: "/settings", element: { path: "main > form > button", tag: "button", text: "Save" } } };
    const view = (designInView: { readonly label: string; readonly included: boolean; readonly onToggle: () => void; readonly subject?: string }) => (
      <FactoryWorkspaceChat channelTitle="Project Chat" selectedAgent={manager} manager={manager} consultants={[]} canSend
        visibleEntries={[pointedDesign, pointedApp]} teamConversations={[]} visibleProvisional={[]} showProvisional={false} draft="" sending={false}
        commands={{ promote: vi.fn() }} onShowProvisional={vi.fn()} onDraftChange={vi.fn()} onSubmit={vi.fn()} onSelectManager={vi.fn()} onOpenOutput={vi.fn()}
        designInView={designInView}
        designs={[{ name: "bakery", title: "Crumb & Co.", screens: 2, revision: 2, savedAt: "2026-12-11T12:00:00.000Z", savedBy: "agent" }]} />
    );
    await act(async () => { root.render(view({ label: "Preview › /settings › Button “Save”", included: true, onToggle, subject: "the part of the app" })); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector(".design-in-view")?.textContent).toBe("About Preview › /settings › Button “Save”×");
    expect(container.querySelector('button[aria-label="Leave the part of the app out of this message"]')).not.toBeNull();
    await act(async () => { root.render(view({ label: "Preview › /settings › Button “Save”", included: false, onToggle, subject: "the part of the app" })); });
    expect(container.querySelector(".design-in-view--off")?.textContent).toBe("The part of the app you pointed at is left out of this message.Include it");
    expect([...container.querySelectorAll(".factory-message__design")].map(({ textContent }) => textContent)).toEqual([
      "About Designs/bakery › home › Link “Order for pickup”", "About the app › /settings › Button “Save”"]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}, 120_000);
