/** Project progress on the live cockpit. The Manager owns execution, and Chat owns decisions. */
import { useState } from "react";
import type { ProjectJourneyInput } from "./use-project-journey.js";
import { journeyProfile, type JourneyKind, type JourneyMode } from "./journey-profiles.js";
import { FactoryIcon, type FactoryIconName } from "./FactoryWorkspaceShared.js";
import { AgentStatusAvatar } from "./AgentStatusAvatar.js";
import { taskExecutionGroup, taskStatus } from "./task-execution.js";
import { chatFlyoutActions } from "./ChatActionFlyout.js";
import "./journey-overview.css";

interface OverviewProps {
  readonly input: ProjectJourneyInput;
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
  readonly icon: FactoryIconName;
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
function milestones({ projection: { workHierarchy: work } }: ProjectJourneyInput, kind: JourneyKind | undefined, mode: JourneyMode | undefined): Stage[] {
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
  const status = code?.state === "done" ? "Done" : code?.state === "inReview" ? "In review"
    : phase ? "Phase " + phase.position + " of " + phase.of : code?.state === "building" ? "In progress" : "Not started";
  return [
    {
      view: "map", icon: "mindmap", label: mapLabel, current: flow?.current === "mindmap",
      available: mapped, status: mapped ? "Saved" : "Not started", detail: map?.title,
      reference: map && "Diagrams/" + map.name,
      revision: work?.diagrams?.find(d => d.kind === "mindmap" && d.name === map?.name)?.revision,
    },
    {
      view: "design", icon: "palette", label: designLabel, current: flow?.current === "design",
      available: designed, status: designed ? "Saved" : "Not started", detail: design?.title,
      reference: design && "Designs/" + design.name,
      revision: work?.designs?.find(d => d.name === design?.name)?.revision,
    },
    {
      view: "plan", icon: "file", label: planLabel, current: flow?.current === "plan",
      available: !!plan && plan.state !== "notStarted",
      status: plan?.state === "accepted" ? "Approved" : plan?.state === "draft" ? "Draft"
        : plan?.state === "inReview" ? "In review" : "Not started",
      revision: work?.plan?.version, detail: plan?.phases ? plan.phases + (plan.phases === 1 ? " phase" : " phases") : undefined,
    },
    {
      view: "work", icon: "activity", label: buildLabel, current: flow?.current === "code",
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

/** Match the first request Chat will show, including only its own service-issued deadline. */
function decision(input: ProjectJourneyInput) {
  const { workHierarchy: work, agentQuestions, humanWaitDefaults } = input.projection;
  const [first] = chatFlyoutActions(work?.plan, work?.items, agentQuestions);
  if (!first) return undefined;
  const { title, detail, id, ending } = (() => {
    switch (first.kind) {
      case "review": return { title: "Review this phase", detail: first.review.summary, id: first.review.approvalId, ending: "Auto-approval at " };
      case "proposal": return { title: "Review the plan change", detail: first.proposal.summary, id: first.proposal.proposalId, ending: "Auto-acceptance at " };
      case "question": return { title: "A question for you", detail: first.question.question, id: first.question.questionId, ending: "Continues without an answer at " };
      case "task": return { title: "Your Task", detail: first.task.title, id: first.task.taskId, ending: "Continues without it at " };
      case "takeover": return { title: "Review a takeover", detail: first.item.title, id: first.item.id, ending: "Auto-approval at " };
      case "recovery": return { title: "Choose how to continue", detail: first.item.title };
    }
  })();
  const deadline = input.paused || input.unavailable || !id ? undefined
    : humanWaitDefaults?.find(d => d.kind === first.kind && d.id === id)?.decidesAt;
  return { title, detail, deadline: deadline && ending + new Date(deadline).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) };
}

/** Bind a draft to one project even when the workspace switches without remounting. */
export function JourneyOverview(props: OverviewProps) {
  return <Progress key={props.input.projectId} {...props} />;
}

function Progress({ input, mode, projectKind, progress, busy, switching, error, onMode, onOpen, onFeedback, onPause }: OverviewProps) {
  const { projection, paused, unavailable, resuming, onConnect, onResume } = input;
  const work = projection.workHierarchy;
  const stages = milestones(input, projectKind, mode);
  const focus = stages.find(stage => stage.current) ?? stages[0]!;
  const project = projection.projects?.find(entry => entry.id === input.projectId)?.name;
  const tasks = (projection.agentActivity?.agents ?? []).flatMap(entry =>
    entry.tasks.map(task => ({ entry, task, state: taskExecutionGroup(task) })));
  const running = tasks.filter(row => row.state === "running");
  const queued = tasks.filter(row => row.state === "queued");
  const active = running[0]?.task;
  const pending = decision(input);
  const waiting = !!pending || tasks.some(row => row.state === "waitingOnYou") || work?.flow?.plan.state === "inReview"
    || work?.flow?.code.state === "inReview" || !!work?.plan?.waitingOnYou?.length;
  const stopped = paused || unavailable || resuming;
  const working = !stopped && !waiting && (active !== undefined || busy);
  const blocked = tasks.find(row => row.state === "blocked");
  const starting = tasks.find(row => row.state === "starting" || row.state === "recovering");
  const pausedText = unavailable ? "Reconnecting" : resuming ? "Resuming" : paused ? "Project paused" : undefined;
  const summary = pausedText ?? (pending?.title || (waiting ? "Your input is needed" : undefined))
    ?? (active?.title || (busy ? progress || "Manager is working" : undefined))
    ?? (starting ? taskStatus(starting.task) : queued.length ? "Waiting to start" : blocked ? "Work is blocked"
      : work?.flow?.code.state === "done" ? "Plan complete"
      : focus.status === "Saved" ? focus.label + " saved" : "Project overview");
  const detail = unavailable ? "Showing the last saved update while Orchestra reconnects."
    : resuming ? "Waiting for the project to resume." : paused ? "You can still review saved work."
    : pending?.detail || (waiting ? "Open Chat to see the request." : undefined)
      || active?.currentActivity?.label || (active ? running[0]?.entry.agent.name : undefined)
      || (busy ? input.manager?.name : undefined) || starting?.task.title || queued[0]?.task.title || blocked?.task.title || work?.plan?.goal;
  const [draft, setDraft] = useState("");
  const [target, setTarget] = useState<Stage>();
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState<Stage>();
  const disconnected = input.manager?.runtimeKind === undefined;
  const locked = stopped || switching || sending || !input.communicable || disconnected;
  const selected = target ?? focus;
  const changed = (stage: Stage) => stages.some(s => s.view === stage.view && context(s) !== context(stage));

  async function send() {
    if (locked || !draft.trim()) return;
    // Preserve exactly what the user was looking at when they wrote feedback.
    const text = "Feedback on " + context(selected) + "\n\n" + draft.trim();
    setSending(true);
    setFailed(false);
    try {
      if (!await onFeedback(text)) { setFailed(true); return; }
      setSent(selected);
      setDraft("");
      setTarget(undefined);
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  }

  return <section className="journey-overview" aria-label="Project progress">
    <div className="journey-overview__body">
      <header>
        <div className="journey-overview__project"><FactoryIcon name="folder" />
          <strong>{project ?? "Project progress"}</strong>
          {mode && projectKind && <span>{journeyProfile(projectKind).label}</span>}
        </div>
        <div role="group" aria-label="Project mode" className="journey-overview__mode">
          {(["oneShot", "guided"] as const).map(choice => <button type="button" key={choice} aria-pressed={mode === choice}
            disabled={locked} onClick={() => { if (mode !== choice) onMode(choice); }}
            title={choice === "oneShot" ? "Let the Manager run the project and ask for required decisions" : "Review each stage before continuing"}>
            {choice === "oneShot" ? "One shot" : "Guided"}
          </button>)}
        </div>
      </header>
      {switching && <p role="status">Sending your mode change to the Manager…</p>}
      {error && <p role="alert">{error}</p>}
      <div className="journey-overview__hero">
        <div className="journey-overview__activity" data-working={working} data-waiting={waiting && !stopped}>
          <span aria-hidden="true" className="journey-overview__pulse" key={active?.currentActivity?.occurredAt ?? progress}>
            <i /><i /><i /><i /><i />
          </span>
          {stopped ? "Last update" : waiting ? "Needs your attention" : working ? "In progress"
            : queued.length ? "Queued" : "Current status"}
        </div>
        <div role="status" aria-atomic="true">
          <h1>{summary}</h1>
          {detail && <p>{detail}</p>}
          {pending?.deadline && <p>{pending.deadline}</p>}
        </div>
        <div className="journey-overview__actions">
          {disconnected && !stopped && onConnect
            ? <button type="button" className="journey-overview__primary" onClick={onConnect}>Connect {input.manager?.name ?? "Manager"}</button>
            : paused && onResume && !unavailable ? <button type="button" className="journey-overview__primary" disabled={resuming} onClick={onResume}>Resume</button>
            : null}
          <button type="button" className={!stopped && !disconnected ? "journey-overview__primary" : undefined} onClick={() => onOpen("chat")}>
            <FactoryIcon name="messages" />{waiting && !stopped ? "Review in Chat" : "Watch me work"}
          </button>
          {onPause && !stopped && <button type="button" onClick={onPause}>Pause</button>}
        </div>
      </div>
      <div className="journey-overview__heading">
        <h2>Project stages</h2>
        {input.commands.b && <button type="button" onClick={() => onOpen("assets")}><FactoryIcon name="image" />Artifacts</button>}
      </div>
      <ol className="journey-overview__stages">
        {stages.map(stage => <li key={stage.view}>
          <button type="button" disabled={!stage.available && mode !== "guided"} aria-current={stage.current ? "step" : undefined}
            onClick={() => onOpen(stage.view)}>
            <span><FactoryIcon name={stage.icon} size={19} />{(stage.available || mode === "guided") && <FactoryIcon name="arrowRight" />}</span>
            <strong>{stage.label}</strong>
            <span>{stage.current && stage.status === "Not started" && stage.view !== "work"
              ? "No draft yet" : stage.status}{stage.revision !== undefined && " · v" + stage.revision}</span>
            {stage.detail && <small title={stage.detail}>{stage.detail}</small>}
          </button>
        </li>)}
      </ol>
      <div className="journey-overview__heading">
        <h2>Feedback</h2>
        {!target && <button type="button" onClick={() => { setTarget(focus); setSent(undefined); }}>
          <FactoryIcon name="pencil" />Give feedback
        </button>}
      </div>
      {target && <form className="journey-overview__feedback" onSubmit={event => { event.preventDefault(); void send(); }}>
        <label>About
          <select disabled={sending} value={target.view} onChange={e => setTarget(stages.find(s => s.view === e.target.value))}>
            {stages.map(stage => <option key={stage.view} value={stage.view}>{stageName(stage.view === target.view ? target : stage)}</option>)}
          </select>
        </label>
        {changed(target) && <p role="status">This stage changed while you were writing. Your feedback still refers to the original version.</p>}
        <textarea aria-label="Feedback for the Manager" autoFocus readOnly={sending} rows={3} value={draft}
          placeholder="What should the Manager change or keep?" onChange={e => setDraft(e.target.value)} />
        {failed && <p role="alert">Delivery unconfirmed. Check Chat before sending again.</p>}
        {locked && !sending && <p role="status">Sending will be available when the Manager is connected and the project is running.</p>}
        <div className="journey-overview__actions">
          <button type="submit" className="journey-overview__primary" disabled={locked || !draft.trim()}>
            <FactoryIcon name="send" />{sending ? "Sending…" : "Send feedback"}
          </button>
          <button type="button" disabled={sending} onClick={() => { setTarget(undefined); setDraft(""); setFailed(false); }}>Cancel</button>
        </div>
      </form>}
      {!target && (sent ? <p role="status">Feedback sent to the Manager for {stageName(sent)}. {changed(sent) && "The stage has changed. Review the latest version above."}</p>
        : <p>Send notes on any stage while work continues.</p>)}
      {tasks.length > 0 && <>
        <div className="journey-overview__heading">
          <h2>{stopped ? "Last known Tasks" : "Team activity"}</h2>
          <button type="button" onClick={() => onOpen("work")}>View work <FactoryIcon name="arrowRight" /></button>
        </div>
        <ul className="journey-overview__team">
          {[...running, ...tasks.filter(row => row.state !== "running")].slice(0, 4).map(({ entry, task }) =>
            <li key={entry.agent.id + task.id}>
              <AgentStatusAvatar agent={entry.agent} status={entry.status} unavailable={stopped} />
              <strong>{entry.agent.name}</strong><span>{task.title}</span><small>{taskStatus(task)}</small>
            </li>)}
        </ul>
      </>}
    </div>
  </section>;
}
