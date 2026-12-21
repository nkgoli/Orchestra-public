/**
 * ADR-492: the guided journey in the workspace. It places the guide on the service's flow projection, opens a new project on its
 * step, sends a step's words only on the human's click, records skips and the step asked for in the journey's presentation cache,
 * and approves Phase 0 only when the human chooses Start building. Its screens load on demand; the workspace renders what this
 * returns. ADR-494: a step settles only once no agent works on it, since the Agent hands the screens and their pictures to
 * subagents side by side.
 */
import { lazy, Suspense, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { planAttention } from "../core/project-plan.js";
import type { ProjectDesignsPort } from "../core/project-designs.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { createHumanChatDraft } from "./human-chat-draft.js";
import { managerSteerTarget } from "./factory-chat-projection.js";
import { journeyProfile, isScreenProject, type JourneyKind, type JourneyMode } from "./journey-profiles.js";
import { changeModeWords, oneShotWords, conceptWords, projectPlanWords } from "./journey-requests.js";
import type { WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { agentProgressStep, currentManagerExecution } from "./AgentProgressLine.js";
import type { useWorkspaceSidebar } from "./use-workspace-sidebar.js";
import type { JourneyBarProps, JourneyScreenProps } from "./ProjectJourneyViews.js";
import {
  featureTreeWords, homeScreenWords, journeyMark, journeyPath, journeyRequestMade, journeyScreen, journeyStage, journeyView, mindMapWords,
  otherScreensWords, picturesWords, readJourney, useJourneyRecord, writeJourney,
  type JourneyRecord, type JourneyRequest, type JourneySkip, type JourneyStage,
} from "./project-journey.js";

const JourneyOverview = lazy(async () => ({ default: (await import("./JourneyOverview.js")).JourneyOverview }));
const JourneyScreen = lazy(async () => ({ default: (await import("./ProjectJourneyViews.js")).JourneyScreen }));
const JourneyBar = lazy(async () => ({ default: (await import("./ProjectJourneyViews.js")).JourneyBar }));
const JourneyLaunch = lazy(async () => ({ default: (await import("./ProjectJourneyViews.js")).JourneyLaunch }));

type JourneyView = "map" | "design" | "plan" | "chat";

export interface ProjectJourneyInput {
  readonly projectId: string;
  readonly projection: Pick<ProjectCockpitProjection, "workHierarchy" | "codeOrigin" | "agentActivity" | "managerCommunication">
    & Partial<Pick<ProjectCockpitProjection, "scope" | "projects" | "agentQuestions" | "humanWaitDefaults" | "journeyMode" | "journeyKind" | "attachmentsPerMessage" | "attachmentMaxBytes">>;
  readonly onOpenWork?: (() => void) | undefined;
  readonly onOpenTask?: ((item: import("../core/work-hierarchy.js").WorkHierarchyItem) => void) | undefined;
  readonly onOpenAssets?: ((phaseId?: string) => void) | undefined;
  readonly onProjectChat?: (() => void) | undefined;
  /** Check for drafts, other conversations or decisions before leaving Project Chat automatically. */
  readonly canReturnToProgress?: () => boolean;
  readonly manager: WorkspaceAgent | undefined;
  /** The view on show: chat, code, map, plan or design. */
  readonly view: string;
  readonly go: (view: JourneyView) => void;
  /** Opens a design in Design mode. */
  readonly openDesign: (name: string) => void;
  /** Explicit review navigation temporarily takes precedence over the guided screen and its automatic landing. */
  readonly reviewingAsset?: boolean;
  /** Shows the conversation floating over the step. */
  readonly openChat: () => void;
  /** Minimizes the floating conversation, so a step screen has the canvas when the journey opens it. */
  readonly closeChat?: (() => void) | undefined;
  readonly commands: Pick<ProjectCockpitCommands, "sendMessage" | "uploadAttachment" | "loadAttachmentPreview"> & Pick<Partial<ProjectCockpitCommands>, "decideProjectPlan" | "answerAgentQuestion" | "decideTaskTakeover" | "resetProject" | "b">;
  /** The design port's templates; tests pass a fake, the app reads them through the service. */
  readonly designs?: Pick<ProjectDesignsPort, "templates" | "templateImage"> | undefined;
  /** The Agent can take a message now. */
  readonly communicable: boolean;
  readonly paused: boolean;
  readonly resuming: boolean;
  /** Orchestra's connection is down, so commands wait. */
  readonly unavailable: boolean;
  readonly onResume?: (() => void) | undefined;
  readonly onConnect?: (() => void) | undefined;
}

/** What the workspace shows for the journey. */
export interface ProjectJourney {
  readonly openProgress?: () => void;
  readonly showMap?: () => void;
  /** The guide is on, so Project Chat's own starters stay away. */
  readonly active: boolean;
  /** A step screen that takes the step view's place. */
  readonly screen?: ReactNode;
  /** The bar above the canvas. */
  readonly bar?: ReactNode;
  /** The card that marks the build's start. */
  readonly launch?: ReactNode;
  /** Starts the journey again from Project Chat's welcome, while the project has no work yet. */
  readonly start?: (() => void) | undefined;
}

/** The journey in the workspace: its views come from the sidebar, its chat from the floating dock, Connect from Team setup. */
export function useWorkspaceJourney({ sidebar, designTalk, onResumeProject, connect, ...rest }: Omit<ProjectJourneyInput, "view" | "go" | "openDesign" |
  "openChat" | "closeChat" | "onResume" | "onConnect"> & {
  readonly sidebar: ReturnType<typeof useWorkspaceSidebar>;
  readonly designTalk: { readonly open: (name: string) => void; readonly reviewing?: object | undefined };
  readonly onResumeProject?: ((projectId?: string) => void) | undefined;
  readonly connect: (agentId: string) => void;
}): ProjectJourney {
  const { manager } = rest;
  return useProjectJourney({ ...rest, reviewingAsset: sidebar.designActive && !!designTalk.reviewing,
    view: sidebar.views.view, go: sidebar.views.onViewChange, openDesign: designTalk.open,
    openChat: () => { if (sidebar.canvasMode) sidebar.plan.dock.onHiddenChange(false); else sidebar.showChat(); },
    closeChat: () => sidebar.plan.dock.onHiddenChange(true),
    onResume: onResumeProject === undefined ? undefined : () => onResumeProject(),
    onConnect: manager === undefined ? undefined : () => connect(manager.id) });
}

/** What each stage leads to, for the bar shown away from its view. */
const NEXT_WORDS: Readonly<Record<JourneyStage, string>> = {
  idea: "describe your project", mapping: "your mind map is in the making", look: "give it a look",
  designingHome: "your Home screen is in the making", home: "your Home screen is ready", designingScreens: "the other screens are in the making",
  addingPictures: "the pictures are in the making",
  tree: "grow the feature tree", growing: "your feature tree is growing", review: "start the build", running: "the build",
};

const ACTIVE = new Set(["responding", "working", "checking", "recovering"]);
/** A subagent with work in hand, waiting for its turn included; one that needs attention is not working on the step. */
const SUBAGENT_ACTIVE = new Set(["starting", "assigned", "responding", "working", "checking", "recovering"]);

/** The project's journey, with its step screen, bar and launch card. */
export function useProjectJourney(input: ProjectJourneyInput): ProjectJourney {
  const { projectId, projection, manager, view, go, commands } = input;
  const record = useJourneyRecord(projectId);
  // The first brief has its own draft. Switching views must never send files waiting in Project Chat.
  const briefDraft = useMemo(createHumanChatDraft, [projectId, projection.scope?.authorizationGeneration]);
  // Chat unmounts the progress canvas. Keep a memory-only scope while this project grant is active.
  const feedbackScope = useMemo(() => ({}), [projectId, projection.scope?.authorizationGeneration]);
  const flow = projection.workHierarchy?.flow;
  const summaries = projection.workHierarchy?.designs ?? [];
  const plan = projection.workHierarchy?.plan;
  const stage = flow === undefined || record === undefined ? undefined : journeyStage(flow, record);
  const active = record?.status === "active" && flow !== undefined && stage !== undefined;
  const agentName = manager?.name ?? "Agent";
  // The bar's sentences start with the Agent: its own name, or "The Agent" while it keeps the default name.
  const agentSubject = agentName === "Agent" ? "The Agent" : agentName;
  const managerEntry = projection.agentActivity?.agents.find((entry) =>
    entry.responsibility === "manager" && (manager === undefined || entry.agent.id === manager.id));
  const communication = projection.managerCommunication;
  const execution = currentManagerExecution(managerEntry, communication);
  // The Agent's turn or Task is under way; a step it was asked for settles only once it ends.
  const busy = communication?.state === "responding" || (managerEntry !== undefined && ACTIVE.has(managerEntry.status));
  // ADR-494: the Agent hands screens and pictures to subagents, so a step it asked for settles once they are done too.
  const subagentsBusy = projection.agentActivity?.agents.some((entry) => entry.responsibility === "consultant" && SUBAGENT_ACTIVE.has(entry.status)) === true;
  const teamBusy = busy || subagentsBusy;
  const progress = busy ? agentProgressStep(execution, "Working on it") : subagentsBusy ? "Subagents are on it" : undefined;
  const [overview, setOverview] = useState<string>();
  const [switching, setSwitching] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const pending = useRef(new Set<string>());
  const currentView = useRef({ projectId, view });
  useEffect(() => {
    currentView.current = { projectId, view };
    if (view !== "map" || overview !== projectId || input.reviewingAsset) setOverview(undefined);
  }, [projectId, view, input.reviewingAsset, overview]);
  const [sent, setSent] = useState<{ readonly projectId: string; readonly step: JourneyRequest["step"]; readonly words: string }>();
  // A view where the human chose to work by hand on this visit; the step screen stays away until they leave it.
  const [byHand, setByHand] = useState<string>();
  const [launch, setLaunch] = useState<string>();
  const [building, setBuilding] = useState<"idle" | "sending" | "failed">("idle");
  useEffect(() => { setByHand((current) => current === view ? current : undefined); }, [view]);

  /** Changes the stored journey as it stands now, so two quick changes never undo each other. */
  const update = (change: (current: JourneyRecord) => JourneyRecord): void => {
    const current = readJourney(projectId);
    if (current !== undefined) writeJourney(projectId, change(current));
  };

  // A saved choice can outlive the small, device-local guide cache. Restore it without sending
  // a new brief or re-opening the canvas on every refresh. Preserve an explicit exit from the guide.
  useEffect(() => {
    const saved = projection.journeyMode;
    if (!saved) return;
    const local = readJourney(projectId);
    const selected = projection.journeyKind ?? local?.projectKind;
    if (local?.mode === saved && local.projectKind === selected) return;
    const sameChoice = local?.mode === saved;
    writeJourney(projectId, {
      ...(sameChoice ? local : { status: "active" as const, skipped: local?.skipped ?? [] }),
      mode: saved, ...(selected === undefined ? {} : { projectKind: selected }),
    });
  }, [projectId, projection.journeyMode, projection.journeyKind]);

  // A step asked for settles when its work changed and the Agent's turn ended; the Home screen then waits for the human's choice.
  const asked = record?.requested;
  const mark = flow === undefined || asked === undefined ? 0 : journeyMark(asked.step, flow, summaries);
  useEffect(() => {
    if (record?.status !== "active" || flow === undefined || asked === undefined || asked.settled === true) return;
    if (!journeyRequestMade(asked, flow, mark, teamBusy)) return;
    update((current) => {
      if (current.requested?.step !== asked.step) return current;
      const { requested: _made, ...rest } = current;
      return asked.step === "home" ? { ...current, requested: { ...asked, settled: true } }
        : asked.step === "screens" ? { ...rest, screensDone: true } : asked.step === "pictures" ? { ...rest, picturesDone: true } : rest;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record, flow, mark, teamBusy, projectId]);

  // The Home screen opens in Design mode when its design arrives.
  const designCount = flow?.design.designs ?? 0;
  const seenDesigns = useRef({ projectId, count: designCount });
  useEffect(() => {
    const seen = seenDesigns.current;
    seenDesigns.current = { projectId, count: designCount };
    if (input.reviewingAsset || seen.projectId !== projectId || seen.count !== 0 || designCount === 0) return;
    if (record?.status === "active" && record.requested?.step === "home" && flow?.design.latest !== undefined) input.openDesign(flow.design.latest.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [designCount, projectId]);

  // A journey begun at creation or import opens its step once, as soon as the project's flow is read.
  useEffect(() => {
    if (input.reviewingAsset || projection.journeyMode || record?.status !== "active" || record.land !== true || flow === undefined || stage === undefined) return;
    // Only the automatic first landing changes. A guide opened by hand keeps its place.
    if (projection.codeOrigin === "existingFolder" && stage === "idea" && !record.requested && !record.skipped.length) {
      writeJourney(projectId, undefined);
      go("chat");
      return;
    }
    update(({ land: _land, ...rest }) => rest);
    const target = journeyView(stage);
    go(target);
    if (target !== "chat") input.closeChat?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record, flow, stage, projectId]);

  const templates = useMemo(() => {
    const port = input.designs ?? (commands.b === undefined ? undefined : lazyTemplates(commands.b));
    if (port?.templates === undefined) return undefined;
    return {
      load: (signal: AbortSignal) => port.templates!(projectId, signal),
      ...(port.templateImage === undefined ? {} : {
        picture: (template: string, signal: AbortSignal, screen?: string) => port.templateImage!(projectId, template, signal, screen),
      }),
    };
  }, [input.designs, commands.b, projectId]);

  const mode = record?.mode;
  const openProgress = (): void => {
    setByHand(undefined);
    setOverview(projectId);
    go("map");
    input.closeChat?.();
  };
  // Review opens full Chat. Return once the service shows a new phase or revision.
  // A refreshed review or a visit to Watch me work during an active phase does not qualify.
  const checkpoint = useRef<string | undefined>(undefined);
  const oneShotChat = view === "chat" && mode === "oneShot" && projection.journeyMode !== "guided" && !input.reviewingAsset;
  // A routine transition must not pull the user out of Watch me work.
  const attention = planAttention(plan, projection.humanWaitDefaults);
  const atCheckpoint = flow?.code.state === "done" ||
    (!attention.continuing && (flow?.plan.state === "inReview" || flow?.code.state === "inReview"));
  const underway = flow?.code.state === "building" || flow?.plan.state === "draft";
  const decisionPending = !!(attention.waiting || plan?.proposal || plan?.yourTasks?.length || projection.agentQuestions?.length);
  const stopped = input.unavailable || input.paused || input.resuming;
  const returnToProgress = useEffectEvent(() => {
    if (input.canReturnToProgress?.() !== false) openProgress();
  });
  useEffect(() => {
    if (!oneShotChat || checkpoint.current !== projectId) checkpoint.current = undefined;
    if (!oneShotChat || stopped) return;
    if (atCheckpoint) checkpoint.current = projectId;
    else if (underway && !decisionPending && checkpoint.current === projectId) {
      // Consume the transition even when a draft or another conversation keeps Chat open.
      checkpoint.current = undefined;
      returnToProgress();
    }
  }, [projectId, oneShotChat, stopped, atCheckpoint, underway, decisionPending]);

  if (flow === undefined) return { active: false };
  const kind = record?.projectKind ?? "app";
  const profile = journeyProfile(kind);
  // Progress uses the canvas, leaving the real conversation and pending decisions mounted.
  const open = (target: JourneyView | "work" | "assets"): void => {
    setOverview(undefined);
    setByHand(undefined);
    if (target === "work" && input.onOpenWork) return input.onOpenWork();
    if (target === "assets" && input.onOpenAssets) return input.onOpenAssets();
    if (target === "design" && flow.design.latest) return input.openDesign(flow.design.latest.name);
    if (target === "chat" || target === "work" || target === "assets") {
      input.onProjectChat?.();
      go("chat");
    } else {
      go(target);
      input.closeChat?.();
    }
  };
  /** Reuse the ordinary human chat route and its live steering fence. Never interrupt an assignment. */
  const send = async (words: string, choice?: JourneyMode, selected = record?.projectKind, attachmentIds: readonly string[] = []): Promise<boolean> => {
    if (pending.current.has(projectId) || input.unavailable || input.paused) return false;
    pending.current.add(projectId);
    try {
      const target = managerSteerTarget(projection, manager?.id);
      if (target === undefined && choice === undefined) {
        return await (attachmentIds.length ? commands.sendMessage(words, attachmentIds) : commands.sendMessage(words));
      }
      return await commands.sendMessage(words, attachmentIds, {
        ...(choice === undefined ? {} : { journeyMode: choice, ...(selected ? { journeyKind: selected } : {}) }),
        ...(target === undefined ? {} : { agentInput: { mode: "steer", agentId: target.agentId,
          agentAttemptId: target.agentAttemptId, expectedVersion: target.version } }),
      });
    } catch {
      return false;
    } finally {
      pending.current.delete(projectId);
    }
  };

  const switchMode = async (next: JourneyMode): Promise<void> => {
    if (next === mode || pending.current.has(projectId)) return;
    setSwitching(projectId);
    setFailure(undefined);
    const saved = await send(changeModeWords(next), next);
    setSwitching((project) => project === projectId ? undefined : project);
    if (!saved) { setFailure(projectId); return; }
    const stored: JourneyRecord = readJourney(projectId) ?? { status: "active", skipped: [] };
    const { requested: _previous, ...previous } = stored;
    writeJourney(projectId, { ...previous, mode: next, status: "active",
      ...(next === "guided" && !flow.mindmap.mindMaps && !flow.design.designs && flow.plan.state === "notStarted" &&
        !previous.skipped.includes("mindmap") ? { requested: { step: "mindmap", before: 0 } } : {}) });
  };
  const fresh = flow.mindmap.mindMaps === 0 && flow.design.designs === 0 && flow.plan.state === "notStarted";
  const showing = view === "map" && overview === projectId && !input.reviewingAsset;
  const access = !fresh || mode !== undefined || teamBusy || !!projection.workHierarchy?.items.length ? { openProgress } : {};
  if (showing) return {
    active: true,
    openProgress,
    showMap: () => open("map"),
    screen: <Suspense fallback={<div role="status">Opening project progress…</div>}>
      <JourneyOverview input={input} feedbackScope={feedbackScope} mode={mode} projectKind={record?.projectKind} busy={busy} progress={busy ? progress : undefined}
        switching={switching === projectId} onMode={(next) => void switchMode(next)} onOpen={open} onFeedback={(text) => send(text)}
        error={failure === projectId ? "Couldn’t save the change. Your previous mode is still selected. Try again." : undefined} />
    </Suspense>,
  };
  if (input.reviewingAsset) return { active: false, ...access };
  const start = record?.status !== "active" && fresh ? (): void => {
    if (record === undefined) writeJourney(projectId, { status: "active", skipped: [] });
    else update((current) => ({ ...current, status: "active" }));
    go("map");
  } : undefined;
  if (!active || stage === undefined || record === undefined) {
    return { active: false, ...access, ...(start === undefined ? {} : { start }), ...(launch === projectId ? { launch: launchCard() } : {}) };
  }

  /** Sends a step's words as the human's message and records the step as asked for. */
  const ask = async (step: JourneyRequest["step"], words: string, selected?: JourneyKind, attachmentIds?: readonly string[]): Promise<boolean> => {
    const before = journeyMark(step, flow, summaries);
    const choice = mode === undefined && (selected !== undefined || step === "tree") ? "guided" : undefined;
    const delivered = await send(words, choice, selected, attachmentIds);
    if (!delivered) return false;
    setSent({ projectId, step, words });
    update((current) => ({ ...current, ...(selected === undefined ? {} : { projectKind: selected }),
      ...(choice === undefined ? {} : { mode: choice }), requested: { step, before } }));
    return true;
  };
  /** Start only after the brief and its admitted files have been accepted together. */
  const startOneShot = async (description: string, selected: JourneyKind, attachmentIds: readonly string[]): Promise<boolean> => {
    if (!description.trim() || !await send(oneShotWords(description, selected), "oneShot", selected, attachmentIds)) return false;
    update(({ requested: _previous, ...rest }) => ({ ...rest, mode: "oneShot", projectKind: selected }));
    if (currentView.current.projectId === projectId && currentView.current.view === view) openProgress();
    return true;
  };
  /** Skips a step, dropping a request for it, and shows the next. */
  const skip = (step: JourneySkip, next: JourneyView): void => {
    const asks: Readonly<Record<JourneySkip, JourneyRequest["step"]>> = { mindmap: "mindmap", design: "home", screens: "screens", tree: "tree" };
    update((current) => {
      const { requested, ...rest } = current;
      return { ...rest, skipped: [...new Set([...current.skipped, step])],
        ...(requested === undefined || requested.step === asks[step] ? {} : { requested }) };
    });
    go(next);
  };
  const leave = (): void => {
    update((current) => ({ ...current, status: "left" }));
    go("chat");
  };
  const startBuilding = async (): Promise<void> => {
    const review = plan?.review;
    if (plan === undefined || review === undefined || commands.decideProjectPlan === undefined || building === "sending") return;
    setBuilding("sending");
    const approved = await commands.decideProjectPlan({ kind: "stage", expectedVersion: plan.version, stageId: review.stageId,
      approvalId: review.approvalId, decision: "approve" }).catch(() => false);
    setBuilding(approved ? "idle" : "failed");
    if (!approved) return;
    update((current) => ({ ...current, status: "done" }));
    setLaunch(projectId);
  };
  const mapCode = projection.codeOrigin === "existingFolder" && commands.decideProjectPlan !== undefined && flow.plan.state === "notStarted"
    ? async (): Promise<boolean> => {
      const { MAP_CODE_EDIT } = await import("./PlanWelcome.js");
      const recorded = await commands.decideProjectPlan!({ kind: "edit", expectedVersion: plan?.version ?? 0, ops: MAP_CODE_EDIT });
      if (!recorded) return false;
      update((current) => ({ ...current, skipped: [...new Set([...current.skipped, "mindmap" as const, "design" as const])],
        requested: { step: "tree", before: 0 } }));
      go("plan");
      return true;
    } : undefined;

  const failed = communication?.state === "failed";
  const waiting: JourneyScreenProps["waiting"] = input.paused ? { kind: "paused", resuming: input.resuming, onResume: input.onResume }
    : input.unavailable ? { kind: "unavailable" }
      : manager?.runtimeKind !== undefined && !input.communicable && !failed ? { kind: "starting" } : undefined;
  const steps = journeyPath(flow, record, stage);
  const screenKind = mode === "oneShot" || byHand === view ? undefined : journeyScreen(view, flow, stage);

  let screen: ReactNode;
  if (screenKind !== undefined) {
    const working = screenKind === "idea" ? stage === "mapping" : screenKind === "look" ? stage === "designingHome" : stage === "growing";
    const words = sent?.projectId === projectId ? sent.words : undefined;
    const props: JourneyScreenProps = {
      kind: screenKind, working, steps, activity: input, projectKind: record.projectKind,
      brief: { draft: briefDraft, files: commands },
      onKindChange: (projectKind) => update((entry) => ({ ...entry, projectKind })), agentName, progress, flow, connected: manager?.runtimeKind !== undefined, waiting,
      sent: words, onOpenChat: input.openChat, onLeave: leave, onConnect: input.onConnect, templates,
      onAct: async ({ description, look, feel, mode: choice, projectKind = kind }) => {
        if (screenKind === "idea") {
          const { attachments, uploading, sending } = briefDraft.getDelivery();
          if (uploading || sending) return false;
          const ids = attachments.map(file => file.attachmentId);
          briefDraft.patchDelivery({ sending: true });
          try {
            const sent = choice === "oneShot" ? await startOneShot(description ?? "", projectKind, ids)
              : await ask("mindmap", mindMapWords(description ?? ""), projectKind, ids);
            if (sent) briefDraft.reset();
            return sent;
          } finally {
            if (briefDraft.getDelivery().sending) briefDraft.patchDelivery({ sending: false });
          }
        }
        if (screenKind === "look") return ask("home", isScreenProject(projectKind)
          ? homeScreenWords(look ?? { kind: "fresh" }, flow, description, feel) : conceptWords(projectKind, flow, false, description),
          record.projectKind);
        return ask("tree", kind === "app" ? featureTreeWords(flow, description) : projectPlanWords(kind, flow, description));
      },
      onSkip: screenKind === "idea" ? () => skip("mindmap", "design") : screenKind === "look" ? () => skip("design", "plan")
        : () => { skip("tree", "chat"); update((current) => ({ ...current, status: "left" })); },
      ...(screenKind === "idea" ? { onMapCode: mapCode } : { onSelf: () => setByHand(view) }),
    };
    screen = <Suspense fallback={<div className="journey-screen" />}><JourneyScreen key={projectId} {...props} /></Suspense>;
  }

  const bar = screen === undefined && mode !== "oneShot" ? barFor() : undefined;
  return {
    active: true, ...access,
    ...(screen === undefined ? {} : { screen }),
    ...(bar === undefined ? {} : { bar: <Suspense fallback={null}><JourneyBar {...bar} /></Suspense> }),
    ...(launch === projectId ? { launch: launchCard() } : {}),
  };

  function launchCard(): ReactNode {
    if (flow === undefined) return null;
    return <Suspense fallback={null}><JourneyLaunch flow={flow} projectKind={record?.projectKind} skipped={new Set(record?.skipped ?? [])} agentName={agentName}
      onClose={() => { setLaunch(undefined); go("chat"); }} /></Suspense>;
  }

  /** The bar for the stage on the view in hand: the Agent at work, the step ready, or the way back to the journey. */
  function barFor(): JourneyBarProps | undefined {
    if (stage === undefined || flow === undefined) return undefined;
    const openChat = { label: "Open the chat", onClick: input.openChat };
    const working = (title: string): JourneyBarProps => ({ tone: "working", title, detail: progress === undefined ? undefined : `· ${progress}`, actions: [openChat] });
    const [, concept, details, planName] = profile.stages;
    const next = kind === "app" ? NEXT_WORDS[stage] : stage === "look" || stage === "designingHome" ? concept
      : stage === "home" || stage === "designingScreens" ? details : stage === "tree" || stage === "growing" ? planName : NEXT_WORDS[stage];
    const elsewhere: JourneyBarProps = { tone: "ready", title: "Guided start.", detail: `Next: ${next}.`,
      actions: [{ label: "Continue", primary: true, onClick: () => go(journeyView(stage)) }, { label: "Leave the guide", onClick: leave }] };
    if (kind !== "app") {
      const moveOn = { label: "Continue to plan", onClick: () => skip("screens", "plan") };
      const title = planName + " ready.";
      switch (stage) {
        case "look": return view === "map" ? { tone: "ready", title: "Your mind map is ready.", detail: "Next: " + concept.toLowerCase() + ".",
          actions: [{ label: "Choose " + concept.toLowerCase(), primary: true, onClick: () => go("design") },
            { label: "Skip design", onClick: () => skip("design", "plan") }] } : view === "design" ? undefined : elsewhere;
        case "designingHome": return view === "design" ? working(agentSubject + " is preparing the " + concept.toLowerCase() + ".") : elsewhere;
        case "home": return view === "design" ? { tone: "ready", title: concept + " ready.", detail: "Review it or add more detail.",
          actions: [{ label: "Add " + details.toLowerCase(), primary: true, onClick: () => void ask("screens", conceptWords(kind, flow!, true)) },
            openChat, moveOn] } : elsewhere;
        case "designingScreens": return view === "design" ? working(agentSubject + " is preparing the " + details.toLowerCase() + ".") : elsewhere;
        case "tree": return view === "design" || view === "map" ? { tone: "ready", title: "Next: " + planName.toLowerCase() + ".",
          actions: [{ label: "Create plan", primary: true, onClick: () => go("plan") }, openChat] } : view === "plan" ? undefined : elsewhere;
        case "growing": return view === "plan" ? working(agentSubject + " is preparing the " + planName.toLowerCase() + ".") : elsewhere;
        case "review": return view === "plan" ? { tone: "ready", title,
          detail: building === "failed" ? "The approval wasn’t recorded. Try again." : "Review the plan before starting.",
          actions: [{ label: building === "sending" ? "Starting…" : "Approve and start", primary: true,
            disabled: building === "sending" || input.paused || input.unavailable || !plan?.review || !commands.decideProjectPlan,
            onClick: () => void startBuilding() }, { label: "Ask for changes", onClick: input.openChat }] }
          : { tone: "ready", title, actions: [{ label: "Review plan", primary: true, onClick: () => go("plan") }] };
      }
    }
    switch (stage) {
      case "idea": return view === "map" ? undefined : elsewhere;
      case "mapping": return view === "map" ? working(`${agentSubject} is mapping your idea.`) : elsewhere;
      case "look": return view === "map" ? { tone: "ready", title: "Your mind map is ready.", detail: "Next, give it a look: the Home screen comes first.",
        actions: [{ label: "Design the screens", primary: true, onClick: () => go("design") }, { label: "Skip design", onClick: () => skip("design", "plan") }] }
        : view === "design" ? undefined : elsewhere;
      case "designingHome": return view === "design" ? working(`${agentSubject} is designing your Home screen.`) : elsewhere;
      case "home": return view === "design" ? { tone: "ready", title: "Your Home screen is ready.", detail: "Design the rest in its look, or move on.",
        actions: [{ label: "Design the other screens", primary: true, onClick: () => void ask("screens", otherScreensWords(flow!)) },
          { label: "Skip for now", onClick: () => skip("screens", "plan") }] } : elsewhere;
      case "designingScreens": return view === "design" ? { ...working(`${agentSubject} is designing the other screens side by side.`),
        actions: [openChat, { label: "Go on to the feature tree", onClick: () => skip("screens", "plan") }] } : elsewhere;
      case "addingPictures": return view === "design" ? { ...working(`${agentSubject} is adding the pictures.`),
        actions: [openChat, { label: "Go on to the feature tree", onClick: () => {
          update((current) => {
            const { requested, ...rest } = current;
            return requested?.step === "pictures" ? { ...rest, picturesDone: true } : current;
          });
          go("plan");
        } }] } : elsewhere;
      case "tree": return view === "design" || view === "map" ? { tone: "ready", title: view === "design" ? "Your screens are ready." : "Next, the feature tree.",
        detail: view === "design" && record?.picturesDone !== true ? "Add their pictures, or grow the feature tree: phases, each with the tasks that build it."
          : "Grow the feature tree: phases, each with the tasks that build it.",
        actions: [{ label: "Grow the feature tree", primary: true, onClick: () => go("plan") },
          ...(view === "design" && record?.picturesDone !== true ? [{ label: "Add the pictures", onClick: () => void ask("pictures", picturesWords(flow!)) }] : [])] }
        : view === "plan" ? undefined : elsewhere;
      case "growing": return view === "plan" ? working(`${agentSubject} is growing your feature tree.`) : elsewhere;
      case "review": return view === "plan" ? { tone: "ready", title: "Your feature tree is ready.",
        detail: building === "failed" ? "The approval wasn’t recorded. Try again."
          : `${flow.plan.phases === 1 ? "1 phase" : `${flow.plan.phases} phases`}. Look it over, then start the build.`,
        actions: [{ label: building === "sending" ? "Starting…" : "Start building", primary: true, disabled: building === "sending" || input.paused,
          onClick: () => void startBuilding() }, { label: "Ask for changes", onClick: input.openChat }] }
        : { tone: "ready", title: "Your feature tree is ready.", detail: "Look it over, then start the build.",
          actions: [{ label: "Review it", primary: true, onClick: () => go("plan") }, { label: "Leave the guide", onClick: leave }] };
      case "running": return undefined;
    }
  }
}

/** The templates and their pictures through the service, loading its design client on first use. */
function lazyTemplates(bootstrap: NonNullable<ProjectCockpitCommands["b"]>): Pick<ProjectDesignsPort, "templates" | "templateImage"> {
  let loaded: Promise<ProjectDesignsPort> | undefined;
  const load = () => loaded ??= import("../client/project-designs.js").then(({ ProjectDesignClient }) => new ProjectDesignClient(bootstrap));
  return {
    templates: async (projectId, signal) => (await load()).templates!(projectId, signal),
    templateImage: async (projectId, template, signal, screen) => (await load()).templateImage!(projectId, template, signal, screen),
  };
}
