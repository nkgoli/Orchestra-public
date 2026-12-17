/**
 * ADR-492: the guided journey from idea to build. Where each step stands comes from the service's flow projection (ADR-405); this
 * file only places the guide on it and words the human's requests. The journey's own place (on or off, the steps skipped, the step
 * last asked for) is a per-project presentation cache in local storage (UI-106): losing it only hides the guide. Nothing here
 * sends a word or decides for the human. ADR-494: the Look step asks for the look's feel, the other screens are designed side by
 * side, and pictures come in a step of their own.
 */
import { useSyncExternalStore } from "react";
import { isJourneyKind, type JourneyMode, type JourneyKind } from "./journey-profiles.js";
import { pendingDesignProgress, type WorkFlow } from "./flow-steps.js";

/** Steps the human can skip. */
export type JourneySkip = "mindmap" | "design" | "screens" | "tree";
/**
 * A step the human asked the Agent for, with how much of its work existed when they asked: the mind maps, or the designs'
 * revisions added up (a template brings several screens at once, so screens alone cannot tell). It settles once that work has
 * changed and the Agent's turn has ended.
 */
export interface JourneyRequest {
  readonly step: "mindmap" | "home" | "screens" | "pictures" | "tree";
  readonly before: number;
  readonly settled?: true;
}

export interface JourneyRecord {
  /** Presentation only. The service retains the human's workflow choice with their message. */
  readonly mode?: JourneyMode;
  readonly projectKind?: JourneyKind;
  /** active: the guide shows; left: the human left it; done: the build started from it. */
  readonly status: "active" | "left" | "done";
  readonly skipped: readonly JourneySkip[];
  readonly requested?: JourneyRequest;
  /** The other screens were designed after the Home screen. */
  readonly screensDone?: true;
  /** The pictures were asked for once the screens were ready. */
  readonly picturesDone?: true;
  /** Open the journey's step the next time the project opens, once. */
  readonly land?: true;
}

/** Where the journey stands: a step screen, the Agent making a step's work, or a step's work ready. */
export type JourneyStage =
  | "idea" | "mapping"
  | "look" | "designingHome" | "home" | "designingScreens" | "addingPictures"
  | "tree" | "growing" | "review"
  | "running";

/** The view each stage belongs to. */
export function journeyView(stage: JourneyStage): "map" | "design" | "plan" | "chat" {
  return stage === "idea" || stage === "mapping" ? "map"
    : stage === "look" || stage === "designingHome" || stage === "home" || stage === "designingScreens" || stage === "addingPictures" ? "design"
      : stage === "running" ? "chat" : "plan";
}

/** The first step without work that the human has not skipped, and whether the Agent is still making the step they asked for. */
export function journeyStage(flow: WorkFlow, record: Pick<JourneyRecord, "skipped" | "requested" | "screensDone">): JourneyStage {
  if (flow.code.state !== "notStarted" || flow.plan.state === "accepted") return "running";
  if (flow.plan.state === "inReview") return "review";
  if (flow.plan.state === "draft") return "growing";
  const skipped = new Set(record.skipped);
  const asked = record.requested;
  if (!skipped.has("mindmap")) {
    if (flow.mindmap.mindMaps === 0) return asked?.step === "mindmap" ? "mapping" : "idea";
    if (asked?.step === "mindmap" && asked.settled !== true) return "mapping";
  }
  // ADR-494: pictures asked for once there are screens are in the making until their request settles, even for a design made by hand.
  if (asked?.step === "pictures" && asked.settled !== true && flow.design.designs > 0) return "addingPictures";
  if (!skipped.has("design")) {
    if (flow.design.designs === 0) return asked?.step === "home" ? "designingHome" : "look";
    if (flow.design.readyScreens === 0) return "designingHome";
    if (!skipped.has("screens") && pendingDesignProgress(flow.design)) return "designingScreens";
    if (asked?.step === "home") return asked.settled === true ? "home" : "designingHome";
    if (asked?.step === "screens" && asked.settled !== true) return "designingScreens";
    // A design made without the guide: one screen asks about the rest, more go on to the feature tree.
    if (asked?.step !== "screens" && !skipped.has("screens") && record.screensDone !== true && flow.design.screens <= 1) return "home";
  }
  return asked?.step === "tree" ? "growing" : "tree";
}

/** The work a request waits for: the mind maps, or the designs' revisions added up. */
export function journeyMark(step: JourneyRequest["step"], flow: WorkFlow, designs: readonly { readonly revision: number }[]): number {
  return step === "mindmap" ? flow.mindmap.mindMaps : step === "tree" ? 0 : designs.reduce((total, { revision }) => total + revision, 0);
}

/** Whether the step the human asked for is made: its work changed (the tree: a plan exists) and no agent is working on it. */
export function journeyRequestMade(request: JourneyRequest, flow: WorkFlow, mark: number, busy: boolean): boolean {
  if (request.step === "tree") return flow.plan.state !== "notStarted";
  return !busy && mark > request.before;
}

/** What a step screen shows on the view in hand: a step with no work, while the journey is on. */
export function journeyScreen(view: string, flow: WorkFlow, stage: JourneyStage): "idea" | "look" | "tree" | undefined {
  if (view === "map" && flow.mindmap.mindMaps === 0) return "idea";
  if (view === "design" && flow.design.designs === 0) return "look";
  if (view === "plan" && flow.plan.state === "notStarted" && stage !== "running") return "tree";
  return undefined;
}

/** The journey's path, as a person reads it: what is done, skipped, in hand or still ahead. */
export type JourneyMark = "done" | "skipped" | "current" | "ahead";
export function journeyPath(flow: WorkFlow, record: Pick<JourneyRecord, "skipped">, stage: JourneyStage):
  readonly { readonly label: string; readonly mark: JourneyMark }[] {
  const skipped = new Set(record.skipped);
  const mark = (done: boolean, skip: boolean, current: boolean): JourneyMark => done ? "done" : current ? "current" : skip ? "skipped" : "ahead";
  return [
    { label: "Mind map", mark: mark(flow.mindmap.mindMaps > 0, skipped.has("mindmap"), stage === "idea" || stage === "mapping") },
    { label: "Look", mark: mark(flow.design.designs > 0 && flow.design.readyScreens !== 0, skipped.has("design"), stage === "look" || stage === "designingHome") },
    { label: "Screens", mark: mark(flow.design.screens > 1 && !pendingDesignProgress(flow.design), skipped.has("design") || skipped.has("screens"),
      stage === "home" || stage === "designingScreens") },
    { label: "Feature tree", mark: mark(flow.plan.state === "inReview" || flow.plan.state === "accepted", skipped.has("tree"),
      stage === "tree" || stage === "growing" || stage === "review") },
    { label: "Build", mark: mark(flow.code.state === "done", false, stage === "running") },
  ];
}

/** The end of every step's request: the Agent does that step alone, and the human picks the next (ADR-492). */
export const ONE_STEP = "Do only this step, then stop: I'll choose the next one.";

/** The words that ask for the mind map, after the human's description. */
export function mindMapWords(description: string): string {
  return `${description.trim()}\n\nMind map this project: its people, its features and its constraints. ${ONE_STEP}`;
}

/** Where the design starts: a ready-made template (ADR-485) or a brand-new look. */
export type JourneyLook =
  | { readonly kind: "template"; readonly id: string; readonly name: string }
  | { readonly kind: "fresh" };

/** Feels the Look step offers: moods of the theme catalog (ADR-484), whose themes the Agent browses by mood. */
export const JOURNEY_MOODS = ["minimal", "calm", "bold", "playful", "elegant", "cozy", "techy", "professional"] as const;
export type JourneyMood = typeof JOURNEY_MOODS[number];
/** The feel the human gave the look; neither part leaves it to the Agent. */
export interface JourneyFeel {
  readonly mood?: JourneyMood | undefined;
  readonly mode?: "light" | "dark" | undefined;
}

/** The theme in words: the Agent picks it, to the feel the human gave, so the step never stops to ask (ADR-494). */
function themeWords(feel: JourneyFeel | undefined): string {
  const kind = [feel?.mood, feel?.mode].filter((word) => word !== undefined).join(", ");
  return kind === "" ? "Pick its theme yourself." : `Pick its theme yourself: a ${kind} one.`;
}

const featuresOf = (flow: WorkFlow): string => flow.mindmap.latest === undefined ? "" : ` for the features in Diagrams/${flow.mindmap.latest.name}`;
const about = (text: string | undefined): string => text === undefined || text.trim() === "" ? "" : `${text.trim()}\n\n`;

/** The words that ask for the Home screen alone, from the starting point and the feel the human chose. */
export function homeScreenWords(look: JourneyLook, flow: WorkFlow, description?: string, feel?: JourneyFeel): string {
  const features = featuresOf(flow);
  const ask = look.kind === "template" ? `Design the Home screen first, starting from the ${look.name} template (${look.id})${features}.`
    : `Design the Home screen first, as a new design with a look of its own${features}.`;
  return `${about(description)}${ask} ${themeWords(feel)} ${ONE_STEP}`;
}

const designOf = (flow: WorkFlow): string => flow.design.latest === undefined ? "the design" : `Designs/${flow.design.latest.name}`;

/** The words that ask for the rest of the screens, in the Home screen's look, side by side; pictures wait for their own step. */
export function otherScreensWords(flow: WorkFlow): string {
  return `Design the other screens of ${designOf(flow)} in the Home screen's look${featuresOf(flow)}, side by side: one design Task per screen. `
    + `Leave pictures as slots for later. ${ONE_STEP}`;
}

/** The words that ask for the pictures the screens left as slots. */
export function picturesWords(flow: WorkFlow): string {
  return `Fill the picture slots in ${designOf(flow)} with pictures made for this project: one design Task per screen that has them. ${ONE_STEP}`;
}

/** The words that ask for the plan as a feature tree, from whatever the earlier steps made. */
export function featureTreeWords(flow: WorkFlow, description?: string): string {
  const sources = [flow.mindmap.latest === undefined ? undefined : `Diagrams/${flow.mindmap.latest.name}`,
    flow.design.latest === undefined ? undefined : `the screens in Designs/${flow.design.latest.name}`]
    .filter((source): source is string => source !== undefined);
  const from = sources.length === 0 ? "" : ` from ${sources.join(" and ")}`;
  return `${about(description)}Plan the build as a feature tree: phases for its features, each with the tasks that build it${from}. `
    + "Submit Phase 0 for my approval, then stop: I'll start the build.";
}

// The record lives in local storage, read and written through one small store so every view agrees.
const STORAGE_KEY = "orchestra.projectJourney.v1";
/** The newest journeys kept; older ones drop off. */
const KEPT = 40;
const listeners = new Set<() => void>();
let cache: { readonly raw: string | null; readonly records: Readonly<Record<string, JourneyRecord>> } | undefined;

function storage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

const SKIPS: readonly JourneySkip[] = ["mindmap", "design", "screens", "tree"];
const ASKED: readonly JourneyRequest["step"][] = ["mindmap", "home", "screens", "pictures", "tree"];

/** A stored record, or nothing when it does not read as one. */
function parseRecord(value: unknown): JourneyRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as Record<string, unknown>;
  const status = entry["status"];
  if (status !== "active" && status !== "left" && status !== "done") return undefined;
  const skipped = Array.isArray(entry["skipped"]) ? SKIPS.filter((skip) => (entry["skipped"] as unknown[]).includes(skip)) : [];
  const asked = entry["requested"] as Record<string, unknown> | undefined;
  const requested = typeof asked === "object" && asked !== null && ASKED.includes(asked["step"] as JourneyRequest["step"])
    && typeof asked["before"] === "number" && Number.isInteger(asked["before"]) && asked["before"] >= 0
    ? { step: asked["step"] as JourneyRequest["step"], before: asked["before"], ...(asked["settled"] === true ? { settled: true as const } : {}) }
    : undefined;
  const mode = entry["mode"];
  const projectKind = entry["projectKind"];
  return { status, skipped, ...(mode === "guided" || mode === "oneShot" ? { mode } : {}),
    ...(isJourneyKind(projectKind) ? { projectKind } : {}), ...(requested === undefined ? {} : { requested }),
    ...(entry["screensDone"] === true ? { screensDone: true as const } : {}), ...(entry["picturesDone"] === true ? { picturesDone: true as const } : {}),
    ...(entry["land"] === true ? { land: true as const } : {}) };
}

function readAll(): Readonly<Record<string, JourneyRecord>> {
  let raw: string | null = null;
  try { raw = storage()?.getItem(STORAGE_KEY) ?? null; } catch { raw = null; }
  if (cache !== undefined && cache.raw === raw) return cache.records;
  const records: Record<string, JourneyRecord> = {};
  try {
    const parsed: unknown = raw === null ? {} : JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const [projectId, value] of Object.entries(parsed as Record<string, unknown>)) {
        const record = parseRecord(value);
        if (record !== undefined) records[projectId] = record;
      }
    }
  } catch { /* An unreadable cache shows no guide. */ }
  cache = { raw, records };
  return records;
}

/** The project's journey, if it has one on this device. */
export function readJourney(projectId: string): JourneyRecord | undefined {
  return readAll()[projectId];
}

/** Replaces or clears the project's journey, keeping the newest few. */
export function writeJourney(projectId: string, record: JourneyRecord | undefined): void {
  const { [projectId]: _previous, ...others } = readAll();
  const entries = Object.entries(others).slice(-(KEPT - 1));
  const next = Object.fromEntries(record === undefined ? entries : [...entries, [projectId, record]]);
  // Private browsing or a full device can prevent persistence. Keep the active choice for this
  // session so a successful send cannot return the user to the same unsubmitted form.
  const previousRaw = cache?.raw ?? null;
  cache = { raw: previousRaw, records: next };
  try {
    const store = storage();
    if (store) {
      const raw = JSON.stringify(next);
      store.setItem(STORAGE_KEY, raw);
      cache = { raw, records: next };
    }
  } catch { /* The service retains the user's choice on their saved project message. */ }
  for (const listener of listeners) listener();
}

/** Starts the project's journey, opening its step when the project opens if `land` is set. */
export function beginJourney(projectId: string, options: { readonly land?: boolean } = {}): void {
  writeJourney(projectId, { status: "active", skipped: [], ...(options.land === true ? { land: true } : {}) });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The project's journey, kept current as it changes. */
export function useJourneyRecord(projectId: string): JourneyRecord | undefined {
  return useSyncExternalStore(subscribe, () => readAll()[projectId], () => undefined);
}
