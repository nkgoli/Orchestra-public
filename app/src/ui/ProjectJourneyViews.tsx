/**
 * ADR-492: the guided journey's step screens, the bar above the canvas and the launch card. The screens show where the journey
 * stands and act only on the human's click; the working states show the Agent's own progress line, never an invented one. Loaded
 * with the first journey screen.
 */
import { lazy, Suspense, useContext, useId, useRef, useState } from "react";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { createHumanChatDraft, useHumanChatDraft, type HumanChatDraftSource } from "./human-chat-draft.js";
import { deviceSkills } from "./verification-skills.js";
import { useChatAttachments } from "./use-chat-attachments.js";
import { useAttachmentInput } from "./use-attachment-input.js";
import { PendingAttachments } from "./ChatAttachmentPreview.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { OpenAssetReview } from "./CanvasModePanes.js";
import type { ProjectDesignTemplateEntry, ProjectDesignTemplatesView } from "../core/project-designs.js";
import { pendingDesignProgress, type WorkFlow } from "./flow-steps.js";
import { JOURNEY_MOODS, type JourneyFeel, type JourneyLook, type JourneyMark, type JourneyMood } from "./project-journey.js";
import { inferJourneyKind, isScreenProject, journeyProfile, type JourneyKind, type JourneyMode } from "./journey-profiles.js";
import { SelectionSheet } from "./SelectionSheet.js";
import { journeyActivity, type ActivityInput } from "./journey-activity.js";
import { JourneyDialogue, useJourneyMotion } from "./JourneyMotion.js";
import { JourneyAnswer } from "./JourneyAnswer.js";
import { managerIssueWords } from "./JourneyManagerIssue.js";
import "./project-journey.css";

const DesignTemplatePicker = lazy(() => import("./DesignTemplatePicker.js"));

export interface JourneyPathStep { readonly label: string; readonly mark: JourneyMark }

const MARK_WORDS: Readonly<Record<JourneyMark, string>> = { done: "done", skipped: "skipped", current: "in hand", ahead: "ahead" };

/** The Agent as a sentence's subject: its own name, or "The Agent" while it keeps the default name. */
function subject(agentName: string): string {
  return agentName === "Agent" ? "The Agent" : agentName;
}

/** The journey's steps in a row: done, skipped, the one in hand, and those ahead. */
export function JourneyPath({ steps, projectKind }: {
  readonly steps: readonly JourneyPathStep[];
  readonly projectKind?: JourneyKind | undefined;
}) {
  const labels = projectKind === undefined ? undefined : journeyProfile(projectKind).stages;
  return <ol className="journey-path" aria-label="Your project's steps">
    {steps.map((step, index) => <li key={step.label} data-mark={step.mark} aria-current={step.mark === "current" ? "step" : undefined}>
      <span className="journey-path__dot" aria-hidden="true" />
      <span className="journey-path__label">{labels?.[index] ?? step.label}</span>
      <span className="sr-only">, {MARK_WORDS[step.mark]}</span>
    </li>)}
  </ol>;
}

/** A chip can start an empty brief, but never overwrites what the person wrote. */
const KINDS: readonly { readonly kind: JourneyKind; readonly label: string; readonly words: string }[] = [
  { kind: "app", label: "An app", words: "An app that helps " },
  { kind: "website", label: "A website", words: "A website for " },
  { kind: "game", label: "A game", words: "A game where " },
  { kind: "video", label: "A video", words: "A video about " },
  { kind: "model", label: "A 3D model", words: "A 3D model of " },
  { kind: "research", label: "Research", words: "Research into " },
];

export interface JourneyScreenProps {
  readonly brief?: { readonly draft: HumanChatDraftSource; readonly files: Pick<ProjectCockpitCommands, "uploadAttachment" | "loadAttachmentPreview"> };
  readonly activity: ActivityInput;
  readonly projectKind?: JourneyKind | undefined;
  readonly onKindChange?: ((kind: JourneyKind) => void) | undefined;
  readonly kind: "idea" | "look" | "tree";
  /** The Agent is making this step's work. */
  readonly working: boolean;
  readonly steps: readonly JourneyPathStep[];
  readonly agentName: string;
  /** The Agent's own current step while it works. */
  readonly progress?: string | undefined;
  /** The human's words for this step, shown while the Agent works on them. */
  readonly sent?: string | undefined;
  /** The Agent has a model. */
  readonly connected: boolean;
  /** Something stops a request now: the project is paused, the Agent is starting, or Orchestra is unreachable. */
  readonly waiting?: { readonly kind: "paused" | "starting" | "unavailable"; readonly resuming?: boolean; readonly onResume?: (() => void) | undefined };
  /** What the earlier steps made, which the screen names. */
  readonly flow: WorkFlow;
  /** The first screen of a folder that already has code also offers Map this code (ADR-355). */
  readonly onMapCode?: (() => Promise<boolean>) | undefined;
  /** The templates and their pictures for the Look screen (ADR-485). */
  readonly templates?: { readonly load: (signal: AbortSignal) => Promise<ProjectDesignTemplatesView>;
    readonly picture?: (template: string, signal: AbortSignal, screen?: string) => Promise<Blob> } | undefined;
  readonly onConnect?: (() => void) | undefined;
  /** Sends this step's request; resolves whether it was sent. */
  readonly onAct: (input: { readonly projectKind?: JourneyKind; readonly mode?: JourneyMode;
    readonly description?: string; readonly look?: JourneyLook; readonly feel?: JourneyFeel }) => Promise<boolean>;
  readonly onSkip: () => void;
  readonly onOpenChat: () => void;
  readonly onLeave: () => void;
  /** Shows the step's own view instead, to make the design or the plan by hand. */
  readonly onSelf?: (() => void) | undefined;
}

/** A step without work: what it makes, its action and Skip; while the Agent makes it, that work in progress. */
export function JourneyScreen(props: JourneyScreenProps) {
  const { kind, working, steps } = props;
  return <section className="journey-screen" aria-labelledby="journey-title" data-kind={kind} data-working={working}>
    <div className="journey-screen__card">
      {(kind !== "idea" || working) && <JourneyPath steps={steps} projectKind={props.projectKind} />}
      {working ? <JourneyWorking {...props} /> : kind === "idea" ? <IdeaStep {...props} />
        : kind === "tree" ? <TreeStep {...props} />
        : props.projectKind !== undefined && !isScreenProject(props.projectKind)
          ? <ConceptStep key={props.projectKind} {...props} projectKind={props.projectKind} /> : <LookStep {...props} />}
    </div>
  </section>;
}

const STEP_NUMBERS = { idea: "Step 1 · Mind map", look: "Step 2 · Design", tree: "Step 3 · Feature tree" } as const;

/** The line under a step's actions: why its action waits, or why it was not sent. */
function Waiting({ waiting, agentName, failed }: { readonly waiting: JourneyScreenProps["waiting"]; readonly agentName: string; readonly failed: boolean }) {
  if (failed) return <p className="journey-screen__note" role="alert">That wasn’t sent. Try again.</p>;
  if (waiting?.kind === "paused") return <p className="journey-screen__note" role="status">This project is paused. Resume it to go on.
    {waiting.onResume !== undefined && <button type="button" className="journey-screen__inline" disabled={waiting.resuming === true}
      onClick={waiting.onResume}>{waiting.resuming === true ? "Resuming…" : "Resume project"}</button>}</p>;
  if (waiting?.kind === "starting") return <p className="journey-screen__note" role="status">{subject(agentName)} is starting. You can write meanwhile.</p>;
  if (waiting?.kind === "unavailable") return <p className="journey-screen__note" role="status">Orchestra is reconnecting. You can write meanwhile.</p>;
  return null;
}

/** Sends once at a time and keeps whether the last send failed. */
function useSend(onAct: JourneyScreenProps["onAct"]) {
  const pending = useRef(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const send = async (input: Parameters<JourneyScreenProps["onAct"]>[0]): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    setSending(true);
    setFailed(false);
    try {
      const sent = await onAct(input);
      setFailed(!sent);
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setSending(false);
    }
  };
  return { sending, failed, send };
}

function Leave({ onLeave }: { readonly onLeave: () => void }) {
  return <button type="button" className="journey-screen__leave" onClick={onLeave}>Leave the guide</button>;
}

/** A fresh project always starts in Guided until the person explicitly chooses One shot. */
function ModeChooser({ value, disabled, onChange }: {
  readonly value: JourneyMode;
  readonly disabled: boolean;
  readonly onChange: (mode: JourneyMode) => void;
}) {
  const name = useId();
  return <fieldset className="journey-modes" disabled={disabled}>
    <legend className="sr-only">How should Orchestra work?</legend>
    <label>
      <input type="radio" name={name} checked={value === "guided"} onChange={() => onChange("guided")}
        aria-label="Guided" aria-describedby={name + "-guided"} />
      <span><strong>Guided</strong><span id={name + "-guided"}>Review each stage and choose when to continue.</span></span>
    </label>
    <label>
      <input type="radio" name={name} checked={value === "oneShot"} onChange={() => onChange("oneShot")}
        aria-label="One shot" aria-describedby={name + "-oneShot"} />
      <span><strong>One shot</strong><span id={name + "-oneShot"}>Go from brief to private preview automatically.</span></span>
    </label>
  </fieldset>;
}

/** Infer the project path from the draft locally. Only a human choice pins the type. */
function IdeaStep({ agentName, connected, waiting, onConnect, onAct, onSkip, onLeave, onMapCode, steps,
  projectKind, onKindChange, activity, brief }: JourneyScreenProps) {
  const [localDraft] = useState(() => brief?.draft ?? createHumanChatDraft());
  const draft = brief?.draft ?? localDraft;
  const { draft: text } = useHumanChatDraft(draft, "");
  const { attachmentsPerMessage, attachmentMaxBytes } = activity.projection;
  const upload = brief?.files.uploadAttachment;
  const files = useChatAttachments(draft, upload, attachmentsPerMessage, attachmentMaxBytes);
  const [skills] = useState(deviceSkills);
  const [choice, setChoice] = useState<JourneyKind>();
  const [mode, setMode] = useState<JourneyMode>("guided");
  const [mapping, setMapping] = useState<"idle" | "sending" | "failed">("idle");
  const box = useRef<HTMLTextAreaElement>(null);
  const hint = useId();
  const { sending, failed, send } = useSend(onAct);
  const kind = choice ?? projectKind ?? inferJourneyKind(text);
  const busy = sending || mapping === "sending" || draft.getDelivery().sending;
  const blocked = busy || waiting !== undefined || !connected || files.uploading;
  const canAttach = !!upload && !busy && !files.uploading && waiting?.kind !== "unavailable" && waiting?.kind !== "paused";
  const { events, fileInput, draggingFiles, chooseFiles } = useAttachmentInput(canAttach, files.uploadFiles, box);
  const hasText = !!text.trim() && !KINDS.some(entry => entry.words.trim() === text.trim());
  const canStart = !blocked && !files.invalid && (hasText || files.pending.length > 0);
  const attachHint = useId();
  const start = (entry: (typeof KINDS)[number]): void => {
    setChoice(entry.kind);
    onKindChange?.(entry.kind);
    if (text.trim() === "" || KINDS.some((item) => item.words === text)) draft.change(entry.words);
    box.current?.focus();
  };
  const submit = (): void => {
    if (!canStart) return;
    const description = hasText ? text : `Use the attached files as the brief for this ${journeyProfile(kind).label.toLowerCase()} project.`;
    void send({ description, projectKind: kind, mode });
  };
  return <>
    <JourneyPath steps={steps} projectKind={kind} />
    <h1 id="journey-title">What are we building?</h1>
    <p className="journey-screen__lead">Tell {agentName === "Agent" ? "the Agent" : agentName} what you want to make and who it’s for.</p>
    <div className="journey-screen__kinds" role="group" aria-label="Project type">
      {KINDS.map((entry) => <button key={entry.kind} type="button" disabled={busy}
        aria-pressed={kind === entry.kind} onClick={() => start(entry)}>{entry.label}</button>)}
    </div>
    <div className="journey-screen__box" data-dragging={draggingFiles && canAttach} {...events}>
      <textarea ref={box} rows={3} value={text} aria-label="Describe your project" aria-describedby={upload ? hint + " " + attachHint : hint} autoFocus
        readOnly={busy} placeholder="Describe your idea, what matters most, and any constraints…"
        onChange={(event) => draft.change(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }} />
      {upload && <>
        <input {...fileInput} aria-label="Choose project files" />
        <div className="factory-chat__context">
          <PendingAttachments pending={files.pending} uploading={files.uploading} failure={files.failure}
            loadPreview={brief?.files.loadAttachmentPreview} onRemove={busy ? undefined : files.remove} />
        </div>
        <div className="journey-screen__files">
          <button type="button" disabled={!canAttach} onClick={chooseFiles}>
            <FactoryIcon name="plus" size={17} />Add files
          </button>
          <span id={attachHint}>{draggingFiles && canAttach ? "Drop files to attach"
            : files.pending.length > 0 && !hasText ? "The attached files will be your project brief."
              : "Paste or drop documents and images here."}</span>
        </div>
      </>}
    </div>
    {skills.length > 0 && <details className="journey-screen__skills">
      <summary>Reuse verification instructions ({skills.length})</summary>
      {skills.map(skill => <div key={skill.id}><strong>{skill.name}</strong>
        <p>{skill.instructions}</p>
        <button type="button" className="journey-screen__secondary" disabled={busy || !hasText || text.includes(skill.instructions)}
          onClick={() => { draft.change(text.trimEnd() + "\n\n" + skill.instructions); box.current?.focus(); }}>
          {text.includes(skill.instructions) ? "In brief" : hasText ? "Add to brief" : "Describe your project first"}</button>
      </div>)}
    </details>}
    <ModeChooser value={mode} disabled={busy} onChange={setMode} />
    <p id={hint} className="journey-screen__hint" aria-live="polite">
      {mode === "oneShot" ? "Give feedback anytime. Only blockers and required approvals need your attention." : "Start with a mind map, then refine the idea together."}
      <span>Ctrl+Enter to send</span>
    </p>
    <div className="journey-screen__actions">
      {connected
        ? <button type="button" className="journey-screen__primary" disabled={!canStart} aria-keyshortcuts="Control+Enter Meta+Enter" onClick={submit}>
          {sending ? "Sending…" : mode === "oneShot" ? "Start one shot" : "Create the mind map"}</button>
        : <button type="button" className="journey-screen__primary" onClick={onConnect} disabled={onConnect === undefined}>Connect {agentName}</button>}
      {mode === "guided" && <button type="button" className="journey-screen__secondary" disabled={busy || files.uploading} onClick={() => {
        if (choice === undefined && projectKind === undefined && text.trim() !== "") onKindChange?.(kind);
        onSkip();
      }}>Skip the mind map</button>}
    </div>
    {!connected && <p className="journey-screen__note" role="status">{subject(agentName)} needs a model first. Your words stay here while you choose one.</p>}
    <Waiting waiting={connected ? waiting : undefined} agentName={agentName} failed={failed} />
    {mode === "guided" && onMapCode !== undefined && <aside className="journey-screen__aside" aria-label="This folder already has code">
      <p><strong>This folder already has code.</strong> {subject(agentName)} can map the architecture and key flows, then draft a plan.</p>
      <button type="button" disabled={blocked} onClick={() => {
        setMapping("sending");
        void onMapCode().catch(() => false).then((recorded) => setMapping(recorded ? "idle" : "failed"));
      }}>{mapping === "sending" ? "Starting the map…" : "Map this code"}</button>
      {mapping === "failed" && <p role="alert">The map could not be started. Try again.</p>}
    </aside>}
    <Leave onLeave={onLeave} />
  </>;
}

const MOOD_WORDS: Readonly<Record<JourneyMood, string>> = {
  minimal: "Minimal", calm: "Calm", bold: "Bold", playful: "Playful", elegant: "Elegant", cozy: "Cozy", techy: "Techy", professional: "Professional",
};

/**
 * ADR-494: the look's feel, asked here so the Agent picks the theme without stopping to ask. Leaving both at their first choice leaves
 * the theme to the Agent; the human can switch it later in Design mode's Themes.
 */
function FeelChooser({ agentName, feel, onChange }: { readonly agentName: string; readonly feel: JourneyFeel; readonly onChange: (feel: JourneyFeel) => void }) {
  const name = useId();
  const own = `${agentName}’s pick`;
  const modes = [[undefined, "Either"], ["light", "Light"], ["dark", "Dark"]] as const;
  return <div className="journey-screen__feel">
    <fieldset>
      <legend>Feel</legend>
      <div className="journey-screen__chips">
        {[undefined, ...JOURNEY_MOODS].map((mood) => <label key={mood ?? "own"} className="journey-screen__chip">
          <input type="radio" name={`${name}-mood`} checked={feel.mood === mood} onChange={() => onChange({ ...feel, mood })} />
          <span>{mood === undefined ? own : MOOD_WORDS[mood]}</span>
        </label>)}
      </div>
    </fieldset>
    <fieldset>
      <legend>Light or dark</legend>
      <div className="journey-screen__chips">
        {modes.map(([mode, label]) => <label key={label} className="journey-screen__chip">
          <input type="radio" name={`${name}-mode`} checked={feel.mode === mode} onChange={() => onChange({ ...feel, mode })} />
          <span>{label}</span>
        </label>)}
      </div>
    </fieldset>
  </div>;
}

type ConceptKind = Exclude<JourneyKind, "app" | "website">;

const concepts = {
  game: {
    title: "Set the art direction", action: "Design the game scene", prompt: "What should it feel like?",
    lead: "sketches a playable moment, including the player, the goal and the controls. Review the scene before working out the assets.",
    cue: "Visual style", options: ["Pixel art", "Hand drawn", "Low poly", "Realistic"],
    placeholder: "A moonlit forest with oversized mushrooms and paths made of fireflies…",
  },
  video: {
    title: "Shape the storyboard", action: "Create the storyboard", prompt: "What’s the story?",
    lead: "lays out the key frames and timing so you can review the story before planning each shot.",
    cue: "Format", options: ["Explainer", "Tutorial", "Product demo", "Short film"],
    placeholder: "A 45-second portrait clip with captions and a soft piano score…",
  },
  model: {
    title: "Sketch the 3D concept", action: "Create the concept sheet", prompt: "What should the model look like?",
    lead: "shows proportions and scale from several angles. Review the shape before choosing materials and lighting.",
    cue: "Intended use", options: ["Game asset", "Product render", "Interactive viewer", "3D print"],
    placeholder: "A small ceramic lamp with a fluted base and a removable shade…",
  },
  research: {
    title: "Define the research question", action: "Outline the research", prompt: "What should this answer?",
    lead: "outlines the question, the audience and what belongs in the report. Review the scope before choosing sources.",
    cue: "Output", options: ["Comparison", "Literature review", "Decision brief", "Analysis"],
    placeholder: "Compare the costs and benefits of two transit routes using the last five years of data…",
  },
} as const;

/** These projects use concept-specific questions and never mount the screen template picker. */
function ConceptStep({ agentName, connected, waiting, flow, onAct, onSkip, onLeave, projectKind }:
  JourneyScreenProps & { readonly projectKind: ConceptKind }) {
  const words = concepts[projectKind];
  const [choice, setChoice] = useState("");
  const [about, setAbout] = useState("");
  const { sending, failed, send } = useSend(onAct);
  const blocked = waiting !== undefined || !connected || sending;
  const noMap = flow.mindmap.latest === undefined;
  const description = [choice ? `${words.cue} — ${choice}` : "", about.trim()].filter(Boolean).join("\n");
  return <>
    <p className="journey-screen__eyebrow">{journeyProfile(projectKind).label} · Design</p>
    <h1 id="journey-title">{words.title}</h1>
    <p className="journey-screen__lead">{subject(agentName)} {words.lead}</p>
    <div className="journey-screen__kinds" role="group" aria-label={words.cue}>
      {words.options.map((option) => <button type="button" key={option} aria-pressed={option === choice}
        disabled={sending} onClick={() => setChoice(choice === option ? "" : option)}>{option}</button>)}
    </div>
    <label className="journey-screen__field"><strong>{words.prompt} {!noMap && <span>(optional)</span>}</strong>
      <textarea rows={3} value={about} placeholder={words.placeholder} required={noMap} readOnly={sending}
        onChange={(event) => setAbout(event.target.value)} />
    </label>
    <div className="journey-screen__actions">
      <button type="button" className="journey-screen__primary" disabled={blocked || (noMap && !about.trim())}
        onClick={() => void send({ projectKind, ...(description ? { description } : {}) })}>{sending ? "Sending…" : words.action}</button>
      <button type="button" className="journey-screen__secondary" disabled={sending} onClick={onSkip}>Skip design</button>
    </div>
    <Waiting waiting={waiting} agentName={agentName} failed={failed} />
    {!connected && <p className="journey-screen__note" role="status">Choose a model for {agentName} in Team setup.</p>}
    <Leave onLeave={onLeave} />
  </>;
}

/** Step 2: a ready-made design or a brand-new look and its feel, then the Home screen first. */
function LookStep({ agentName, connected, waiting, flow, templates, projectKind, onAct, onSkip, onLeave, onSelf }: JourneyScreenProps) {
  const home = projectKind === "website" ? "home page" : "Home screen";
  const [template, setTemplate] = useState<ProjectDesignTemplateEntry>();
  const [feel, setFeel] = useState<JourneyFeel>({});
  const [about, setAbout] = useState("");
  const { sending, failed, send } = useSend(onAct);
  const blocked = waiting !== undefined || !connected;
  const look: JourneyLook = template === undefined ? { kind: "fresh" } : { kind: "template", id: template.id, name: template.name };
  const noMap = flow.mindmap.latest === undefined;
  return <>
    <p className="journey-screen__eyebrow">{STEP_NUMBERS.look}</p>
    <h1 id="journey-title">Give it a look</h1>
    <p className="journey-screen__lead">Start from a ready-made design or a brand-new look, and give it a feel. {subject(agentName)} designs the
      {home} first, so you see the look before the rest.</p>
    {noMap && <label className="journey-screen__field">What is it? <span>(optional)</span>
      <textarea rows={2} value={about} onChange={(event) => setAbout(event.target.value)} />
    </label>}
    {templates !== undefined && <div className="journey-screen__templates">
      <Suspense fallback={<p className="journey-screen__note" role="status">Reading the designs…</p>}>
        <DesignTemplatePicker load={templates.load} {...(templates.picture === undefined ? {} : { picture: templates.picture })}
          value={template?.id} onChange={setTemplate}
          blank={{ title: "Brand new", summary: `${subject(agentName)} creates a look of its own for your idea.` }} />
      </Suspense>
    </div>}
    <FeelChooser agentName={agentName} feel={feel} onChange={setFeel} />
    <div className="journey-screen__actions">
      <button type="button" className="journey-screen__primary" disabled={sending || blocked}
        onClick={() => void send({ look, feel, ...(noMap && about.trim() !== "" ? { description: about } : {}) })}>
        {sending ? "Sending…" : `Design the ${home}${template === undefined ? "" : ` from ${template.name}`}`}
      </button>
      <button type="button" className="journey-screen__secondary" onClick={onSkip}>Skip design</button>
    </div>
    <Waiting waiting={waiting} agentName={agentName} failed={failed} />
    {!connected && <p className="journey-screen__note" role="status">{subject(agentName)} needs a model first: choose one in Team setup.</p>}
    <p className="journey-screen__links">
      {onSelf !== undefined && <button type="button" className="journey-screen__inline" onClick={onSelf}>Make a design yourself</button>}
      <Leave onLeave={onLeave} />
    </p>
  </>;
}

/** Step 3: the plan as a feature tree, from whatever the earlier steps made. */
function TreeStep({ agentName, connected, waiting, flow, projectKind = "app", onAct, onSkip, onLeave, onSelf }: JourneyScreenProps) {
  const [about, setAbout] = useState("");
  const { sending, failed, send } = useSend(onAct);
  const blocked = waiting !== undefined || !connected;
  const map = flow.mindmap.latest !== undefined, screens = flow.design.latest !== undefined;
  const stages = journeyProfile(projectKind).stages;
  const design = isScreenProject(projectKind) ? stages[2].toLowerCase() : stages[1].toLowerCase();
  const sources = map && screens ? `your mind map and ${design}` : map ? "your mind map" : screens ? `your ${design}` : "your idea";
  const needsAbout = !map && !screens;
  const plan = stages[3].toLowerCase();
  return <>
    <p className="journey-screen__eyebrow">Step 3 · {stages[3]}</p>
    <h1 id="journey-title">{projectKind === "app" ? "Grow the feature tree" : `Shape the ${plan}`}</h1>
    <p className="journey-screen__lead">{subject(agentName)} turns {sources} into phases and Tasks.
      You review the plan before work begins.</p>
    <TreePicture />
    {needsAbout && <label className="journey-screen__field">What should the project deliver?
      <textarea rows={3} value={about} onChange={(event) => setAbout(event.target.value)} />
    </label>}
    <div className="journey-screen__actions">
      <button type="button" className="journey-screen__primary" disabled={sending || blocked || (needsAbout && about.trim() === "")}
        onClick={() => void send(needsAbout ? { description: about } : {})}>{sending ? "Sending…" : `Create the ${plan}`}</button>
      <button type="button" className="journey-screen__secondary" onClick={onSkip}>Skip, I’ll plan in the chat</button>
    </div>
    <Waiting waiting={waiting} agentName={agentName} failed={failed} />
    {!connected && <p className="journey-screen__note" role="status">{subject(agentName)} needs a model first: choose one in Team setup.</p>}
    <p className="journey-screen__links">
      {onSelf !== undefined && <button type="button" className="journey-screen__inline" onClick={onSelf}>Start the plan yourself</button>}
      <Leave onLeave={onLeave} />
    </p>
  </>;
}

const WORKING = {
  idea: { title: "Mapping your idea", skip: "Skip the mind map" },
  look: { title: "Designing your Home screen", skip: "Skip design" },
  tree: { title: "Growing your feature tree", skip: undefined },
} as const;

/** The step being made: the human's words, a drawing of the work taking shape and the Agent's own progress line. */
function JourneyWorking({ kind, flow, activity, projectKind = "app", agentName, progress, sent, onOpenChat, onSkip }: JourneyScreenProps) {
  const { working, motion, stopped, waiting, pending, running, managerIssue } = journeyActivity(activity);
  const openAssets = useContext(OpenAssetReview);
  const { picture, picker } = useJourneyMotion(activity.projectId, projectKind, motion, working || (waiting && !stopped), flow);
  // Keep a subagent's name paired with its own work, even while the Manager is also busy.
  const owner = running[0];
  const step = owner ? owner.task.currentActivity?.label ?? owner.task.title : progress;
  const status = activity.unavailable ? "Reconnecting" : activity.resuming ? "Resuming" : activity.paused ? "Project paused"
    : waiting ? pending?.title ?? (managerIssue ? managerIssueWords(agentName, managerIssue).title : "Your input is needed") : working
      ? step ?? "Working on it" : "Waiting to start";
  const words = WORKING[kind];
  const stages = journeyProfile(projectKind).stages;
  const title = kind === "look" && projectKind !== "app" ? `Creating your ${stages[1].toLowerCase()}`
    : kind === "tree" && projectKind !== "app" ? `Preparing your ${stages[3].toLowerCase()}` : words.title;
  const quote = sent === undefined ? undefined : sent.length > 280 ? `${sent.slice(0, 279)}…` : sent;
  return <>
    <p className="journey-screen__eyebrow">{kind === "tree" ? `Step 3 · ${stages[3]}` : STEP_NUMBERS[kind]}</p>
    <h1 id="journey-title">{title}</h1>
    {quote !== undefined && <blockquote className="journey-screen__quote">{quote}</blockquote>}
    <JourneyDialogue guided picture={picture} speaker={working ? owner?.entry.agent.name ?? agentName : undefined}>
      {status}
      {pending?.assets && !stopped && <p>{pending.detail}</p>}
    </JourneyDialogue>
    {pending?.reply && <JourneyAnswer key={pending.reply.key} request={pending.reply} deadline={pending.deadline}
      paused={activity.paused} disabled={activity.unavailable || activity.resuming} />}
    <div className="journey-screen__actions">
      {picker}
      {pending?.assets && !stopped && openAssets && <button type="button" className="journey-screen__primary" onClick={() => openAssets()}>Review assets</button>}
      <button type="button" className="journey-screen__secondary" onClick={onOpenChat}>Open the chat</button>
      {words.skip !== undefined && <button type="button" className="journey-screen__secondary" onClick={onSkip}>{words.skip}</button>}
    </div>
  </>;
}

/** A static plan illustration before the user asks for a feature tree. */
function TreePicture() {
  return <svg className="journey-picture journey-picture--tree" viewBox="-170 -20 340 150" aria-hidden="true" focusable="false">
    <rect className="journey-picture__centre" x={-40} y={-12} width={80} height={26} rx={13} />
    {[-110, 0, 110].map(x => <g key={x}>
      <path className="journey-picture__line" d={`M0 14 C 0 34, ${x} 30, ${x} 52`} />
      <rect className="journey-picture__node" x={x - 34} y={52} width={68} height={22} rx={11} />
      {[0, 1].map(task => <g key={task}>
        <path className="journey-picture__line" d={`M${x} 74 L ${x} ${94 + task * 22}`} />
        <rect className="journey-picture__leaf" x={x - 24} y={88 + task * 22} width={48} height={12} rx={6} />
      </g>)}
    </g>)}
  </svg>;
}

export interface JourneyBarProps {
  readonly tone: "working" | "ready";
  readonly title: string;
  readonly detail?: string | undefined;
  readonly actions: readonly { readonly label: string; readonly onClick: () => void; readonly primary?: boolean; readonly disabled?: boolean }[];
}

/** Above the canvas: the step the Agent is making, or the step ready and what comes next. */
export function JourneyBar({ tone, title, detail, actions }: JourneyBarProps) {
  return <section className="journey-bar" data-tone={tone} aria-label="Guided start">
    <p className="journey-bar__text" role="status" aria-live="polite">
      {tone === "working" ? <span className="journey-screen__spinner" aria-hidden="true" /> : <span className="journey-bar__check" aria-hidden="true" />}
      <span><strong>{title}</strong>{detail !== undefined && <> {detail}</>}</span>
    </p>
    {actions.length > 0 && <div className="journey-bar__actions">
      {actions.map((action) => <button key={action.label} type="button" className={action.primary === true ? "journey-screen__primary" : "journey-screen__secondary"}
        disabled={action.disabled} onClick={action.onClick}>{action.label}</button>)}
    </div>}
  </section>;
}

/** The build has started: what the journey made, and the way to watch it. */
export function JourneyLaunch({ flow, skipped, agentName, projectKind = "app", onClose }: {
  readonly projectKind?: JourneyKind | undefined;
  readonly flow: WorkFlow;
  readonly skipped: ReadonlySet<string>;
  readonly agentName: string;
  readonly onClose: () => void;
}) {
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  const stages = journeyProfile(projectKind).stages;
  const designCount = projectKind === "app" ? plural(flow.design.screens, "screen", "screens")
    : projectKind === "website" ? plural(flow.design.screens, "page", "pages") : plural(flow.design.designs, "design", "designs");
  const rows = [
    ["Mind map", flow.mindmap.mindMaps > 0 ? plural(flow.mindmap.mindMaps, "mind map", "mind maps") : skipped.has("mindmap") ? "Skipped" : "None"],
    [isScreenProject(projectKind) ? "Design" : stages[1], flow.design.designs > 0 ? pendingDesignProgress(flow.design) ?? designCount : skipped.has("design") ? "Skipped" : "None"],
    [stages[3], flow.plan.phases > 0 ? plural(flow.plan.phases, "phase", "phases") : "Approved"],
  ] as const;
  return <SelectionSheet className="journey-launch" title="Your project is running" closeLabel="Close" onClose={onClose}
    description={`${subject(agentName)} is starting work. Each phase comes back to you for review.`}>
    <div className="journey-launch__burst" aria-hidden="true">
      {Array.from({ length: 14 }, (_, index) => <span key={index} style={{ ["--a" as string]: `${index * (360 / 14)}deg`, ["--i" as string]: index % 4 }} />)}
    </div>
    <dl className="journey-launch__summary">
      {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
    <button type="button" className="journey-screen__primary journey-launch__watch" data-sheet-autofocus="" onClick={onClose}>{projectKind === "app" ? "Watch it build" : "Watch the work"}</button>
  </SelectionSheet>;
}
