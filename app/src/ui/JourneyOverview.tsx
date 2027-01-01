/** Project progress and inline replies to the same pending requests as Chat. The Manager owns execution. */
import { useContext, useState, useSyncExternalStore } from "react";
import { ReviewCacheContext } from "./code-review-context.js";
import type { ProjectJourneyInput } from "./use-project-journey.js";
import { journeyProfile, type JourneyKind, type JourneyMode } from "./journey-profiles.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { AgentStatusAvatar } from "./AgentStatusAvatar.js";
import { providerReset, TaskTime, taskLine, taskStatus } from "./task-execution.js";
import { pendingDesignProgress } from "./flow-steps.js";
import { journeyActivity } from "./journey-activity.js";
import { JourneyDialogue, useJourneyMotion } from "./JourneyMotion.js";
import { JourneyAnswer } from "./JourneyAnswer.js";
import { managerSignInHint, ProviderSignInButton } from "./ProviderSignIn.js";
import { UsageLimitActions } from "./ChatActionFlyout.js";
import { JourneyPhases } from "./JourneyPhases.js";
import { JourneyJoke } from "./JourneyJoke.js";
import { FinishedResult, PhaseReviewResults, useFinishedResult } from "./PhaseReviewResults.js";
import { managerIssueWords, RetryManager } from "./JourneyManagerIssue.js";
import { JourneyModeSwitch } from "./JourneyModeSwitch.js";
import "./journey-overview.css";

interface OverviewProps {
  readonly input: ProjectJourneyInput;
  readonly feedbackScope?: object;
  readonly mode: JourneyMode | undefined;
  readonly projectKind: JourneyKind | undefined;
  readonly progress: string | undefined;
  readonly busy: boolean;
  readonly switching: boolean;
  readonly error: string | undefined;
  readonly onMode: (mode: JourneyMode) => void;
  readonly onOpen: (view: "map" | "design" | "plan" | "chat" | "work" | "assets") => void;
  readonly onFeedback: (text: string) => Promise<boolean>;
  readonly onPause?: (() => void) | undefined;
}

interface Stage {
  readonly view: "map" | "design" | "plan" | "work";
  readonly label: string;
  readonly status: string;
  readonly reference?: string | undefined;
  readonly detail?: string | undefined;
  readonly revision?: number | undefined;
  readonly current: boolean;
  readonly available: boolean;
}

// Only four milestones have independent state. An extra set of screens or a shot list
// belongs to the same Design, and a saved artifact alone does not imply approval.
function milestones({ projection: { workHierarchy: work } }: ProjectJourneyInput, kind: JourneyKind | undefined,
  mode: JourneyMode | undefined, continuing: boolean): Stage[] {
  const [mapLabel, designLabel, , planLabel, buildLabel] = mode && kind ? journeyProfile(kind).stages
    : ["Mind map", "Design", "", "Plan", "Build"] as const;
  const flow = work?.flow;
  const map = flow?.mindmap.latest;
  const design = flow?.design.latest;
  const plan = flow?.plan;
  const code = flow?.code;
  const phase = code?.phase;
  const mapped = !!flow?.mindmap.mindMaps;
  const designed = !!flow?.design.designs;
  const progress = flow && pendingDesignProgress(flow.design);
  const reviewStatus = continuing ? "Continuing" : "In review";
  const status = code?.state === "done" ? "Done" : code?.state === "inReview" ? reviewStatus
    : phase ? "Phase " + phase.position + " of " + phase.of : code?.state === "building" ? "In progress" : "Not started";
  return [
    {
      view: "map", label: mapLabel, current: flow?.current === "mindmap",
      available: mapped, status: mapped ? "Saved" : "Not started", detail: map?.title,
      reference: map && "Diagrams/" + map.name,
      revision: work?.diagrams?.find(d => d.kind === "mindmap" && d.name === map?.name)?.revision,
    },
    {
      view: "design", label: designLabel, current: flow?.current === "design",
      available: designed, status: progress ? "In progress" : designed ? "Saved" : "Not started", detail: progress ?? design?.title,
      reference: design && "Designs/" + design.name,
      revision: work?.designs?.find(d => d.name === design?.name)?.revision,
    },
    {
      view: "plan", label: planLabel, current: flow?.current === "plan",
      available: !!plan && plan.state !== "notStarted",
      status: plan?.state === "accepted" ? "Approved" : plan?.state === "draft" ? "Draft"
        : plan?.state === "inReview" ? reviewStatus : "Not started",
      revision: work?.plan?.version, detail: plan?.phases ? plan.phases + (plan.phases === 1 ? " phase" : " phases") : undefined,
    },
    {
      view: "work", label: buildLabel, current: flow?.current === "code",
      available: true, status, detail: phase?.title,
    },
  ];
}

function context(stage: Stage): string {
  return [stage.label, stage.reference ?? stage.detail, stage.revision === undefined ? undefined : "revision " + stage.revision].filter(Boolean).join(" · ");
}

function stageName(stage: Stage): string {
  return [stage.label, stage.revision === undefined ? undefined : "v" + stage.revision, stage.detail].filter(Boolean).join(" · ");
}

interface FeedbackState {
  readonly target?: Stage | undefined;
  readonly draft: string;
  readonly sending?: boolean;
  readonly failed?: boolean;
  readonly sent?: Stage;
}

/** A late acknowledgement also updates the form if the user left for Chat and came back. */
function createFeedbackDraft() {
  let state: FeedbackState = { draft: "" };
  const listeners = new Set<() => void>();
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(next: FeedbackState) {
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

// The cockpit drops its per-project cache on access loss. Notes are never stored in browser storage.
const feedbackDrafts = new WeakMap<object, ReturnType<typeof createFeedbackDraft>>();

/** Bind a draft to one project even when the workspace switches without remounting. */
export function JourneyOverview(props: OverviewProps) {
  const key = JSON.stringify([props.input.projectId, props.input.projection.scope?.authorizationGeneration]);
  return <Progress key={key} {...props} />;
}

function Progress({ input, feedbackScope, mode, projectKind, progress, busy, switching, error, onMode, onOpen, onFeedback, onPause }: OverviewProps) {
  const { projection, paused, unavailable, resuming, onConnect, onResume } = input;
  const work = projection.workHierarchy;
  const { tasks, running, queued, pending, managerSignIn, managerIssue, waiting, continuing, automaticStages, stopped, working, motion, responding, providerWait } = journeyActivity(input);
  const stages = milestones(input, projectKind, mode, continuing);
  const focus = stages.find(stage => stage.current) ?? stages[0]!;
  const project = projection.projects?.find(entry => entry.id === input.projectId)?.name;
  const active = running[0]?.task;
  const { picture, picker } = useJourneyMotion(input.projectId, projectKind, motion, working || (waiting && !stopped), work?.flow);
  const animate = !!picture && working;
  const blocked = tasks.find(row => row.state === "blocked");
  const starting = tasks.find(row => row.state === "starting" || row.state === "recovering");
  const limited = starting ? undefined : providerWait;
  const pausedText = unavailable ? "Reconnecting" : resuming ? "Resuming" : paused ? "Project paused" : undefined;
  const review = mode === "oneShot" ? pending?.review : undefined;
  const unmet = review?.criteria.filter(check => !check.met).length;
  // Concurrent reviews can refer to a different phase than the current milestone.
  const phase = review && work?.plan?.phases.find(item => item.id === review.stageId);
  const requestTitle = unmet
    ? `${phase ? "Phase " + phase.number : "This phase"} has ${unmet} unmet ${unmet === 1 ? "check" : "checks"}`
    : pending?.title;
  const managerName = input.manager?.name ?? "Manager";
  const issue = managerIssue && managerIssueWords(managerName, managerIssue);
  const done = work?.flow?.code.state === "done";
  const delivered = useFinishedResult(work?.plan, input.openDesign);
  const finished = done ? delivered : undefined;
  const idle = !working && !waiting && !issue && !queued.length && !limited && !starting && !blocked && !busy;
  const summary = pausedText ?? (managerSignIn ? "Sign-in required" : undefined) ?? (managerIssue?.retryAt && working ? undefined : issue?.title) ?? (requestTitle || (waiting ? "Your input is needed" : undefined))
    ?? (continuing ? "Continuing automatically" : undefined)
    ?? (limited && taskStatus(limited))
    ?? (active?.title || (responding ? progress || "Manager is working" : busy ? "Getting ready" : undefined))
    ?? (starting ? taskStatus(starting.task) : queued.length ? "Waiting to start" : blocked ? "Work is blocked"
      : finished ? "Your " + (mode && projectKind ? projectKind === "model" ? "3D model" : journeyProfile(projectKind).label.toLowerCase() : "project") + " is ready"
      : done ? "Plan complete"
      : focus.status === "Saved" ? focus.label + " saved" : "Project overview");
  const speaker = working ? running[0]?.entry.agent.name ?? input.manager?.name ?? "Manager" : undefined;
  const detail = unavailable ? "Showing the last saved update while Orchestra reconnects."
    : resuming ? "Waiting for the project to resume." : paused ? "You can still review saved work."
    : continuing ? "You can give feedback on any stage while work continues."
    : managerSignIn ? managerSignInHint(input.manager)
    : issue && !(managerIssue?.retryAt && working) ? issue.detail
    : finished && idle ? "Every planned phase is complete. Open the result, then give feedback or ask for what comes next."
    : limited ? taskLine(limited)
    : pending?.detail || (waiting ? "Open Chat to see the request." : undefined)
      || (working ? active?.currentActivity?.label : (busy ? input.manager?.name : undefined)
        || starting?.task.title || queued[0]?.task.title || blocked?.task.title || work?.plan?.goal);
  const scope = useContext(ReviewCacheContext) ?? feedbackScope;
  const [note] = useState(() => {
    const existing = scope && feedbackDrafts.get(scope);
    if (existing) return existing;
    const draft = createFeedbackDraft();
    if (scope) feedbackDrafts.set(scope, draft);
    return draft;
  });
  const sending = useSyncExternalStore(note.subscribe, () => !!note.snapshot().sending);
  const disconnected = input.manager?.runtimeKind === undefined;
  const locked = stopped || switching || sending || !input.communicable || disconnected;

  const target = useSyncExternalStore(note.subscribe, () => note.snapshot().target);
  const inline = mode === "oneShot";
  const giveFeedback = !target && <button type="button" onClick={() => note.update({ target: focus, draft: "" })}>
    <FactoryIcon name="pencil" />Give feedback
  </button>;
  const feedback = <ProgressFeedback key="feedback" note={note} stages={stages} locked={locked}
    onFeedback={onFeedback} inline={inline} />;

  return <section className="journey-overview" aria-label="Project progress">
    <div className="journey-overview__body">
      <header>
        <div className="journey-overview__project"><FactoryIcon name="folder" />
          <strong>{project ?? "Project progress"}</strong>
          {mode && projectKind && <span>{journeyProfile(projectKind).label}</span>}
        </div>
        <JourneyModeSwitch mode={mode} locked={locked} onMode={onMode} />
      </header>
      {switching && <p role="status">Sending your mode change to the Manager…</p>}
      {error && <p role="alert">{error}</p>}
      <div className="journey-overview__hero">
        <div className="journey-overview__strip">
          <div className="journey-overview__activity" data-working={working} data-waiting={waiting && !stopped}>
            <span aria-hidden="true" className="journey-overview__pulse" data-motion={animate}><i /><i /><i /><i /><i /></span>
            {stopped ? "Last update" : waiting ? "Needs your attention" : motion === "tools" ? "Using tools"
              : working ? "In progress" : limited || issue ? "Waiting" : queued.length ? "Queued" : done && idle ? "Finished" : "Current status"}
          </div>
          {limited && <TaskTime task={limited} className="journey-overview__reset" />}
          <JourneyJoke active={working && !error && !disconnected} animate={animate} />
          {picker}
        </div>
        <JourneyDialogue picture={picture} speaker={speaker}>
          <h1>{summary}</h1>
          {detail && (!pending?.reply || stopped) && <p>{detail}</p>}
          {!pending?.reply && pending?.deadline && <p>{pending.deadline}</p>}
        </JourneyDialogue>
        {pending?.reply && <JourneyAnswer key={pending.reply.key} request={pending.reply} deadline={pending.deadline}
          paused={paused} disabled={unavailable || resuming} onOpenChat={() => onOpen("chat")} />}
        {pending?.review && <PhaseReviewResults key={pending.review.approvalId} plan={work?.plan} review={pending.review}
          game={projectKind === "game"} onOpenDesign={input.openDesign} overview />}
        {finished && <FinishedResult result={finished} game={projectKind === "game"} />}
        <div className="journey-overview__actions">
          {disconnected && !stopped && onConnect
            ? <button type="button" className="journey-overview__primary" onClick={onConnect}>Connect {input.manager?.name ?? "Manager"}</button>
            : paused && onResume && !unavailable ? <button type="button" className="journey-overview__primary" disabled={resuming} onClick={onResume}>Resume</button>
            : null}
          {pending?.assets && !stopped && <button type="button" className="journey-overview__primary" onClick={() => onOpen("assets")}>
            <FactoryIcon name="image" />Review assets
          </button>}
          {managerSignIn && !stopped && <ProviderSignInButton />}
          {managerIssue && !stopped && input.commands.b && <RetryManager bootstrap={input.commands.b}
            projectId={input.projectId} name={managerName} reasonCode={managerIssue.reasonCode} />}
          {pending?.usage && !stopped && <UsageLimitActions key={pending.usage.id + ":" + pending.usage.version}
            item={pending.usage} disabled={switching} owner={tasks.find(row => row.task.id === pending.usage?.id)?.entry.agent.name}
            onOpenTask={input.onOpenTask} onReset={input.commands.resetProject} onTakeoverDecision={input.commands.decideTaskTakeover} />}
          {!pending?.reply && <button type="button" className={!stopped && !disconnected && !pending?.review && !pending?.assets && !pending?.usage && !managerSignIn && !issue && !finished ? "journey-overview__primary" : undefined} onClick={() => onOpen("chat")}>
            <FactoryIcon name="messages" />{pending?.assets || pending?.usage || managerSignIn || issue || (done && idle) ? "Open Chat" : pending?.review && !stopped ? "Feedback and approval" : waiting && !stopped ? "Review in Chat" : "Watch me work"}
          </button>}
          {inline && giveFeedback}
          {onPause && !stopped && <button type="button" onClick={onPause}>Pause</button>}
        </div>
      </div>
      {inline && feedback}
      <div className="journey-overview__heading">
        <h2>Project stages</h2>
        {input.commands.b && <button type="button" onClick={() => onOpen("assets")}><FactoryIcon name="image" />Artifacts</button>}
      </div>
      <ol className="journey-overview__stages" data-kind={mode && projectKind} data-motion={animate}>
        {stages.map((stage, index) => <li key={stage.view} data-stage={stage.view}>
          <button type="button" disabled={!stage.available && mode !== "guided"} aria-current={stage.current ? "step" : undefined}
            onClick={() => onOpen(stage.view)}>
            <span aria-hidden="true" className="journey-stage__scene" data-number={"0" + (index + 1)}>
              <span className="journey-stage__item" />
            </span>
            <strong>{stage.label}{(stage.available || mode === "guided") && <FactoryIcon name="arrowRight" />}</strong>
            <span className="journey-stage__status">{stage.current && stage.status === "Not started" && stage.view !== "work"
              ? "No draft yet" : stage.status}{stage.revision !== undefined && " · v" + stage.revision}</span>
            {stage.detail && <small title={stage.detail}>{stage.detail}</small>}
          </button>
        </li>)}
      </ol>
      {work?.plan && <JourneyPhases input={input} plan={work.plan} automaticStages={automaticStages} animate={animate} />}
      {!inline && <div className="journey-overview__heading"><h2>Feedback</h2>{giveFeedback}</div>}
      {!inline && feedback}
      {tasks.length > 0 && <>
        <div className="journey-overview__heading">
          <h2>{stopped ? "Last known Tasks" : "Team activity"}</h2>
          <button type="button" onClick={() => onOpen("work")}>View work <FactoryIcon name="arrowRight" /></button>
        </div>
        <ul className="journey-overview__team">
          {[...running, ...tasks.filter(row => row.state !== "running")].slice(0, 4).map(({ entry, task }) =>
            <li key={entry.agent.id + task.id}>
              <AgentStatusAvatar agent={entry.agent} status={entry.status} unavailable={stopped} />
              <strong>{entry.agent.name}</strong><span>{task.title}</span>
              <small>{taskStatus(task)}{!stopped && providerReset(task) && task.providerResetAt !== limited?.providerResetAt &&
                <> · <TaskTime task={task} className="journey-overview__reset" /></>}</small>
            </li>)}
        </ul>
      </>}
    </div>
  </section>;
}

/** Editing a note must not reproject every Task and active scene on each keystroke. */
function ProgressFeedback({ note, stages, locked, onFeedback, inline }: {
  readonly note: ReturnType<typeof createFeedbackDraft>;
  readonly inline: boolean;
  readonly stages: readonly Stage[];
  readonly locked: boolean;
  readonly onFeedback: OverviewProps["onFeedback"];
}) {
  const state = useSyncExternalStore(note.subscribe, note.snapshot);
  const { draft, target, sending, sent, failed } = state;
  const changed = (stage: Stage) => stages.some(s => s.view === stage.view && context(s) !== context(stage));

  async function send() {
    if (locked || note.snapshot().sending || !target || !draft.trim()) return;
    // Preserve exactly what the user was looking at when they wrote feedback.
    const text = "Feedback on " + context(target) + "\n\n" + draft.trim();
    note.update({ target, draft, sending: true });
    try {
      if (await onFeedback(text)) {
        note.update({ sent: target, draft: "" });
        return;
      }
    } catch { /* An uncertain delivery keeps the original text and revision available. */ }
    note.update({ target, draft, failed: true });
  }

  return <>
    {inline && target && <div className="journey-overview__heading"><h2>Feedback</h2></div>}
    {target && <form className="journey-overview__feedback" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label>About
        <select disabled={sending} value={target.view} onChange={e => note.update({ draft, target: stages.find(s => s.view === e.target.value) })}>
          {stages.map(stage => <option key={stage.view} value={stage.view}>{stageName(stage.view === target.view ? target : stage)}</option>)}
        </select>
      </label>
      {changed(target) && <p role="status">This stage changed while you were writing. Your feedback still refers to the original version.</p>}
      <textarea aria-label="Feedback for the Manager" autoFocus readOnly={sending} rows={3} value={draft}
        placeholder="What should the Manager change or keep?" onChange={e => note.update({ ...state, draft: e.target.value })} />
      {failed && <p role="alert">Delivery unconfirmed. Check Chat before sending again.</p>}
      {locked && !sending && <p role="status">Sending will be available when the Manager is connected and the project is running.</p>}
      <div className="journey-overview__actions">
        <button type="submit" className="journey-overview__primary" disabled={locked || !draft.trim()}>
          <FactoryIcon name="send" />{sending ? "Sending…" : "Send feedback"}
        </button>
        <button type="button" disabled={sending} onClick={() => note.update({ draft: "" })}>Cancel</button>
      </div>
    </form>}
    {!target && (sent ? <p role="status">Feedback sent to the Manager for {stageName(sent)}. {changed(sent) && "The stage has changed. Review the latest version in Project stages."}</p>
      : !inline && <p>Send notes on any stage while work continues.</p>)}
  </>;
}
