/**
 * ADR-492: the guided journey's step screens, the bar above the canvas and the launch card. The screens show where the journey
 * stands and act only on the human's click; the working states show the Agent's own progress line, never an invented one. Loaded
 * with the first journey screen.
 */
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import type { ProjectDesignTemplateEntry, ProjectDesignTemplatesView } from "../core/project-designs.js";
import type { WorkFlow } from "./flow-steps.js";
import { JOURNEY_MOODS, type JourneyFeel, type JourneyLook, type JourneyMark, type JourneyMood } from "./project-journey.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./project-journey.css";

const DesignTemplatePicker = lazy(() => import("./DesignTemplatePicker.js"));

export interface JourneyPathStep { readonly label: string; readonly mark: JourneyMark }

const MARK_WORDS: Readonly<Record<JourneyMark, string>> = { done: "done", skipped: "skipped", current: "in hand", ahead: "ahead" };

/** The Agent as a sentence's subject: its own name, or "The Agent" while it keeps the default name. */
function subject(agentName: string): string {
  return agentName === "Agent" ? "The Agent" : agentName;
}

/** The journey's steps in a row: done, skipped, the one in hand, and those ahead. */
export function JourneyPath({ steps }: { readonly steps: readonly JourneyPathStep[] }) {
  return <ol className="journey-path" aria-label="Your project's steps">
    {steps.map((step) => <li key={step.label} data-mark={step.mark} aria-current={step.mark === "current" ? "step" : undefined}>
      <span className="journey-path__dot" aria-hidden="true" />
      <span className="journey-path__label">{step.label}</span>
      <span className="sr-only">, {MARK_WORDS[step.mark]}</span>
    </li>)}
  </ol>;
}

/** Kinds of project the first screen can start a description from; each leaves the start of a sentence to finish. */
const KINDS: readonly { readonly label: string; readonly words: string }[] = [
  { label: "A game", words: "A game where " }, { label: "An app", words: "An app that helps " },
  { label: "A website", words: "A website for " }, { label: "A tool", words: "A tool that " },
  { label: "Research", words: "Research into " },
];

/** Ideas the empty description box cycles through, as examples only. */
const EXAMPLES: readonly string[] = [
  "A cozy farming game where each season brings new crops and visitors…",
  "An app that helps dog walkers plan routes and share updates with owners…",
  "A website for a neighbourhood bakery with ordering and pickup times…",
  "A tool that turns meeting notes into tasks for the team…",
];

/** Whether the person asked for less motion; examples then stay still. */
function prefersStill(): boolean {
  try { return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true; } catch { return false; }
}

export interface JourneyScreenProps {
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
  readonly onAct: (input: { readonly description?: string; readonly look?: JourneyLook; readonly feel?: JourneyFeel }) => Promise<boolean>;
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
      <JourneyPath steps={steps} />
      {working ? <JourneyWorking {...props} /> : kind === "idea" ? <IdeaStep {...props} /> : kind === "look" ? <LookStep {...props} /> : <TreeStep {...props} />}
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
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const send = async (input: Parameters<JourneyScreenProps["onAct"]>[0]): Promise<void> => {
    if (sending) return;
    setSending(true);
    setFailed(false);
    const sent = await onAct(input).catch(() => false);
    setSending(false);
    setFailed(!sent);
  };
  return { sending, failed, send };
}

function Leave({ onLeave }: { readonly onLeave: () => void }) {
  return <button type="button" className="journey-screen__leave" onClick={onLeave}>Leave the guide</button>;
}

/** Step 1: the idea, which the Agent maps. */
function IdeaStep({ agentName, connected, waiting, onConnect, onAct, onSkip, onLeave, onMapCode }: JourneyScreenProps) {
  const [text, setText] = useState("");
  const [example, setExample] = useState(0);
  const [mapping, setMapping] = useState<"idle" | "sending" | "failed">("idle");
  const box = useRef<HTMLTextAreaElement>(null);
  const hint = useId();
  const { sending, failed, send } = useSend(onAct);
  // The empty box shows one example at a time; under reduced motion it keeps the first.
  useEffect(() => {
    if (text !== "" || prefersStill()) return;
    const timer = window.setInterval(() => setExample((index) => (index + 1) % EXAMPLES.length), 3600);
    return () => window.clearInterval(timer);
  }, [text]);
  const blocked = waiting !== undefined;
  const start = (words: string): void => {
    if (text.trim() === "" || KINDS.some((entry) => entry.words === text)) setText(words);
    box.current?.focus();
  };
  return <>
    <p className="journey-screen__eyebrow">{STEP_NUMBERS.idea}</p>
    <h1 id="journey-title">What are we building?</h1>
    <p className="journey-screen__lead">Describe it in a sentence or two. {subject(agentName)} maps its people, features and constraints, and you
      shape it from there.</p>
    <div className="journey-screen__kinds" role="group" aria-label="Start from a kind of project">
      {KINDS.map((entry) => <button key={entry.label} type="button" onClick={() => start(entry.words)}>{entry.label}</button>)}
    </div>
    <div className="journey-screen__box">
      <textarea ref={box} rows={4} value={text} aria-label="Describe your project" aria-describedby={hint} autoFocus
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && connected && !blocked && text.trim() !== "") {
            event.preventDefault();
            void send({ description: text });
          }
        }} />
      {text === "" && <span key={example} className="journey-screen__example" aria-hidden="true">{EXAMPLES[example]}</span>}
    </div>
    <p id={hint} className="journey-screen__hint">You review each step before the next one. Ctrl+Enter sends.</p>
    <div className="journey-screen__actions">
      {connected
        ? <button type="button" className="journey-screen__primary" disabled={sending || blocked || text.trim() === ""}
          onClick={() => void send({ description: text })}>{sending ? "Sending…" : "Create the mind map"}</button>
        : <button type="button" className="journey-screen__primary" onClick={onConnect} disabled={onConnect === undefined}>Connect {agentName}</button>}
      <button type="button" className="journey-screen__secondary" onClick={onSkip}>Skip the mind map</button>
    </div>
    {!connected && <p className="journey-screen__note" role="status">{subject(agentName)} needs a model first. Your words stay here while you choose one.</p>}
    <Waiting waiting={connected ? waiting : undefined} agentName={agentName} failed={failed} />
    {onMapCode !== undefined && <aside className="journey-screen__aside" aria-label="This folder already has code">
      <p><strong>This folder already has code.</strong> {subject(agentName)} can map it first: its architecture, its key flows and a first plan.</p>
      <button type="button" disabled={!connected || blocked || mapping === "sending"} onClick={() => {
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

/** Step 2: a ready-made design or a brand-new look and its feel, then the Home screen first. */
function LookStep({ agentName, connected, waiting, flow, templates, onAct, onSkip, onLeave, onSelf }: JourneyScreenProps) {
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
      Home screen first, so you see the look before the rest.</p>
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
        {sending ? "Sending…" : template === undefined ? "Design the Home screen" : `Design the Home screen from ${template.name}`}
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
function TreeStep({ agentName, connected, waiting, flow, onAct, onSkip, onLeave, onSelf }: JourneyScreenProps) {
  const [about, setAbout] = useState("");
  const { sending, failed, send } = useSend(onAct);
  const blocked = waiting !== undefined || !connected;
  const map = flow.mindmap.latest !== undefined, screens = flow.design.latest !== undefined;
  const sources = map && screens ? "your mind map and screens" : map ? "your mind map" : screens ? "your screens" : "your idea";
  const needsAbout = !map && !screens;
  return <>
    <p className="journey-screen__eyebrow">{STEP_NUMBERS.tree}</p>
    <h1 id="journey-title">Grow the feature tree</h1>
    <p className="journey-screen__lead">{subject(agentName)} turns {sources} into phases, each with the tasks that build it. You approve the
      tree before anything is built.</p>
    <TreePicture />
    {needsAbout && <label className="journey-screen__field">What should it do?
      <textarea rows={3} value={about} onChange={(event) => setAbout(event.target.value)} />
    </label>}
    <div className="journey-screen__actions">
      <button type="button" className="journey-screen__primary" disabled={sending || blocked || (needsAbout && about.trim() === "")}
        onClick={() => void send(needsAbout ? { description: about } : {})}>{sending ? "Sending…" : "Create the feature tree"}</button>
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
function JourneyWorking({ kind, agentName, progress, sent, onOpenChat, onSkip }: JourneyScreenProps) {
  const words = WORKING[kind];
  const quote = sent === undefined ? undefined : sent.length > 280 ? `${sent.slice(0, 279)}…` : sent;
  return <>
    <p className="journey-screen__eyebrow">{STEP_NUMBERS[kind]}</p>
    <h1 id="journey-title">{words.title}</h1>
    {quote !== undefined && <blockquote className="journey-screen__quote">{quote}</blockquote>}
    {kind === "idea" ? <MapPicture /> : kind === "look" ? <ScreenPicture /> : <TreePicture growing />}
    <p className="journey-screen__progress" role="status" aria-live="polite">
      <span className="journey-screen__spinner" aria-hidden="true" />
      <span><strong>{agentName}</strong> · {progress ?? "Getting started"}</span>
    </p>
    <div className="journey-screen__actions">
      <button type="button" className="journey-screen__secondary" onClick={onOpenChat}>Open the chat</button>
      {words.skip !== undefined && <button type="button" className="journey-screen__secondary" onClick={onSkip}>{words.skip}</button>}
    </div>
  </>;
}

/**
 * A travelling dot for the waiting pictures: it rides one branch from its start to its end and fades at both ends, again and again.
 * SVG animation keeps it inside the drawing; the stylesheet hides it under reduced motion.
 */
function Spark({ path, begin, dur = 2.6 }: { readonly path: string; readonly begin: number; readonly dur?: number }) {
  const timing = { dur: `${dur}s`, begin: `${begin}s`, repeatCount: "indefinite" } as const;
  return <circle className="journey-picture__spark" r={2.6} opacity={0}>
    <animateMotion {...timing} path={path} calcMode="spline" keyTimes="0;1" keyPoints="0;1" keySplines="0.45 0 0.25 1" />
    <animate {...timing} attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.82;1" />
  </circle>;
}

/**
 * A mind map taking shape while the Agent works: a pulse leaves the centre, ideas travel out along the branches, each branch
 * writes its note and sprouts a twig, again and again. Decorative; still under reduced motion.
 */
function MapPicture() {
  const branches = [[-120, -54], [-136, 22], [-82, 76], [96, -66], [134, 6], [92, 72]] as const;
  return <svg className="journey-picture journey-picture--map" viewBox="-196 -112 392 224" aria-hidden="true" focusable="false">
    <rect className="journey-picture__halo" x={-44} y={-16} width={88} height={32} rx={16} />
    <rect className="journey-picture__halo journey-picture__halo--late" x={-44} y={-16} width={88} height={32} rx={16} />
    {branches.map(([x, y], index) => {
      const path = `M0 0 C ${x * 0.5} 0, ${x * 0.5} ${y}, ${x} ${y}`;
      const left = x < 0, nodeX = left ? x - 46 : x, middle = nodeX + 23, up = y < 0 || (y < 10 && index % 2 === 0);
      const twigStart = up ? y - 11 : y + 11, twigEnd = [middle + (left ? -16 : 16), twigStart + (up ? -14 : 14)] as const;
      return <g key={index} style={{ ["--i" as string]: index }}>
        <path className="journey-picture__line" pathLength={100} d={path} />
        <path className="journey-picture__twig" pathLength={100}
          d={`M${middle} ${twigStart} Q ${middle + (left ? -6 : 6)} ${twigStart + (up ? -10 : 10)} ${twigEnd[0]} ${twigEnd[1]}`} />
        <circle className="journey-picture__bud" cx={twigEnd[0]} cy={twigEnd[1]} r={3} />
        <rect className="journey-picture__node" x={nodeX} y={y - 11} width={46} height={22} rx={11} />
        <rect className="journey-picture__ink" x={nodeX + 9} y={y - 2} width={28} height={4} rx={2} />
        <Spark path={path} begin={1.4 + index * 0.43} />
      </g>;
    })}
    <rect className="journey-picture__centre" x={-44} y={-16} width={88} height={32} rx={16} />
    <rect className="journey-picture__glint" x={-26} y={-2} width={52} height={4} rx={2} />
  </svg>;
}

/**
 * A Home screen assembling itself while the Agent designs: the bar, the hero, the cards and the words arrive in turn, a cursor
 * places them, the hero tries each swatch's look, then the screen rebuilds. Decorative; still under reduced motion.
 */
function ScreenPicture() {
  const block = (index: number, kind: string) =>
    <span className={`journey-picture__block journey-picture__${kind}`} style={{ ["--i" as string]: index }} />;
  return <div className="journey-picture journey-picture--screen" aria-hidden="true">
    <span className="journey-picture__chrome">
      <span className="journey-picture__dots"><i /><i /><i /></span>
      <span className="journey-picture__swatches"><i /><i /><i /><i /></span>
    </span>
    {block(0, "bar")}
    <span className="journey-picture__block journey-picture__hero" style={{ ["--i" as string]: 1 }}><i /></span>
    <span className="journey-picture__row">{block(2, "card")}{block(3, "card")}{block(4, "card")}</span>
    {block(5, "text")}
    {block(6, "text journey-picture__text--short")}
    <span className="journey-picture__cursor" />
  </div>;
}

/**
 * A tree of phases and their tasks. While it grows, work flows down each branch, each phase lights in turn and each task fills as
 * it is planned, again and again. Decorative; still under reduced motion.
 */
function TreePicture({ growing = false }: { readonly growing?: boolean }) {
  const phases = [-110, 0, 110];
  return <svg className={`journey-picture journey-picture--tree${growing ? " journey-picture--growing" : ""}`} viewBox="-170 -20 340 150"
    aria-hidden="true" focusable="false">
    <rect className="journey-picture__centre" x={-40} y={-12} width={80} height={26} rx={13} />
    {phases.map((x, index) => {
      const branch = `M0 14 C 0 34, ${x} 30, ${x} 52`;
      return <g key={x} style={{ ["--i" as string]: index }}>
        <path className="journey-picture__line" pathLength={100} d={branch} />
        <rect className="journey-picture__node" x={x - 34} y={52} width={68} height={22} rx={11} />
        {[0, 1].map((task) => <g key={task} style={{ ["--i" as string]: index + task + 1, ["--t" as string]: index * 2 + task }}>
          <path className="journey-picture__line" pathLength={100} d={`M${x} 74 L ${x} ${94 + task * 22}`} />
          <rect className="journey-picture__leaf" x={x - 24} y={88 + task * 22} width={48} height={12} rx={6} />
          {growing && <rect className="journey-picture__plan" x={x - 24} y={88 + task * 22} width={48} height={12} rx={6} />}
        </g>)}
        {growing && <Spark path={`${branch} L ${x} 116`} begin={1.6 + index * 0.55} dur={2.4} />}
      </g>;
    })}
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
export function JourneyLaunch({ flow, skipped, agentName, onClose }: {
  readonly flow: WorkFlow;
  readonly skipped: ReadonlySet<string>;
  readonly agentName: string;
  readonly onClose: () => void;
}) {
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  const rows = [
    ["Mind map", flow.mindmap.mindMaps > 0 ? plural(flow.mindmap.mindMaps, "mind map", "mind maps") : skipped.has("mindmap") ? "Skipped" : "None"],
    ["Design", flow.design.designs > 0 ? plural(flow.design.screens, "screen", "screens") : skipped.has("design") ? "Skipped" : "None"],
    ["Feature tree", flow.plan.phases > 0 ? plural(flow.plan.phases, "phase", "phases") : "Approved"],
  ] as const;
  return <SelectionSheet className="journey-launch" title="Your project is running" closeLabel="Close" onClose={onClose}
    description={`${subject(agentName)} is starting the build. Each phase comes back to you for review.`}>
    <div className="journey-launch__burst" aria-hidden="true">
      {Array.from({ length: 14 }, (_, index) => <span key={index} style={{ ["--a" as string]: `${index * (360 / 14)}deg`, ["--i" as string]: index % 4 }} />)}
    </div>
    <dl className="journey-launch__summary">
      {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
    <button type="button" className="journey-screen__primary journey-launch__watch" data-sheet-autofocus="" onClick={onClose}>Watch it build</button>
  </SelectionSheet>;
}
