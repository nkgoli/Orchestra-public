/**
 * ADR-360/UI-175 Design mode: the project's designs in the bar's picker, the open design's screens
 * in the Puck canvas, and the conversation with the Agent floating over them, as in Plan mode (ADR-406). The
 * Agent designs with its own tools; the human edits here, and Save records the whole design as
 * the next revision. History opens an earlier revision to read. A newer revision the Agent saves
 * opens by itself unless the human has unsaved edits, which are never overwritten silently.
 * Step 2: the message box names the design, screen and block in view, and a message saves the
 * human's edits first, so the Agent works on what the human sees. Step 3: the human renames, moves
 * and deletes screens, and sets the design's title, summary and look. ADR-389: subagents save
 * designs too, a design may be drawn as a wireframe, and Click through follows the links between
 * screens as a person would, with a way back. Stage B: Image blocks show the project's own pictures,
 * and components (parts the screens share) open as tabs of their own; Make component turns the block
 * selected on a screen into one. ADR-390: a screen's top and bottom bars hold blocks too, and a component's
 * placements drop their settings for a block deleted from it. ADR-402: a design opens in Click through, drawn to read
 * across the canvas as the Agent made it; the editing tools appear only when the human turns Click through off. Device
 * previews the screen as Web, Desktop, Tablet or Phone without changing the design, and holds across its screens.
 * ADR-404: an HTML design shows in the isolated design view, never in this window; it follows its links there, the screen bar
 * follows it, and the human changes it by asking the Agent. ADR-405: Design mode is the flow's second step, so with no design
 * yet its request names the newest mind map's features. ADR-485: New design starts blank or from a template the service copies.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { designImages, projectDesignDocument, type DesignInView, type DesignThemeFilter, type ProjectDesignBlock, type ProjectDesignComponent, type ProjectDesignDocument,
  type ProjectDesignScreen, type ProjectDesignSummary, type ProjectDesignTemplateEntry, type ProjectDesignThemeEntry, type ProjectDesignsPort,
  type ProjectDesignView } from "../core/project-designs.js";
import type { DesignViewWebviewPort } from "../shell/ports.js";
import { DESIGN_BLOCKS, designProblems, designScreenParts, sameDesignBlocks, type DesignPreviewDevice } from "./design-catalog.js";
import type { DesignCanvasBlocks } from "./DesignCanvas.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { DESIGN_SCREEN_LIMITS, DesignScreenBar } from "./DesignScreenBar.js";
import { useDesignPictures } from "./use-design-pictures.js";
import { DesignLookPanel } from "./DesignLookPanel.js";
import { DesignHtmlView } from "./DesignHtmlView.js";
import { pointedElement, pointedElementLabel, type PointableElement } from "../core/pointing.js";
import { flowStarter } from "./flow-steps.js";
import "./design-workspace.css";

// Puck and the catalog's blocks load with the first screen drawn, outside the main bundle.
const DesignCanvas = lazy(() => import("./DesignCanvas.js"));
// ADR-484: Design mode's Themes loads when the human opens it.
const DesignThemesPanel = lazy(() => import("./DesignThemesPanel.js"));
// ADR-485: New design's templates load when the human starts a design.
const ArtifactReviewWorkspace = lazy(() => import("./ArtifactReviewWorkspace.js"));
const DesignTemplatePicker = lazy(() => import("./DesignTemplatePicker.js"));

export interface DesignWorkspaceProps {
  readonly cockpit: Pick<ProjectCockpitProjection, "loadedProjectId" | "workHierarchy">;
  readonly commands: Pick<Partial<ProjectCockpitCommands>, "b" | "uploadAttachment" | "sendMessage">;
  readonly canNotify?: boolean;
  /** The design port; the app builds the loopback client on first use, and tests pass a fake. */
  readonly designs?: ProjectDesignsPort;
  /** Leaves Design mode, which has no workspace bar. */
  readonly onClose?: () => void;
  /** The floating chat, minimized or not, shared with Plan mode (ADR-406); a request opens it. */
  readonly dock: { readonly hidden: boolean; readonly onHiddenChange: (hidden: boolean) => void };
  /** ADR-360 step 2: tells the message box which design, screen and block are in view, so a message names them for the Agent. */
  readonly onDesignInView?: (design: DesignInView | undefined) => void;
  /** ADR-360 step 2: a design to open on a screen, such as one a message cites; `visit` changes with each request. */
  readonly focus?: { readonly name: string; readonly screenId?: string; readonly visit: number } | undefined;
  /** ADR-360 step 2: writes a request to the Agent into the message box. */
  readonly onAskAgent?: (request: string) => void;
  /** ADR-404: the desktop shell's isolated design view for HTML designs; without it they show as pictures. */
  readonly designView?: DesignViewWebviewPort;
  /** ADR-404: true while a shell dialog or menu is open, which the native design view must not paint over. */
  readonly obscured?: boolean;
}

/** Empty revisions have no preview to request. Keep the other screens navigable as they arrive. */
function DesignProgress({ screen, ready, total, latest, onSelect }: {
  readonly screen: ProjectDesignScreen;
  readonly ready: readonly ProjectDesignScreen[];
  readonly total: number;
  readonly latest: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const first = ready[0];
  return (
    <div className="design-progress" data-live={latest}>
      <div className="design-progress__body">
        <svg viewBox="0 0 120 90" width="120" height="90" fill="none" stroke="currentColor" strokeWidth="2.5"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="17" y="13" width="86" height="64" rx="8" fill="var(--o-surface)" />
          <path d="M17 28h86M26 21h1m5 0h1m5 0h1" />
          <circle className="design-progress__sun" cx="80" cy="41" r="5" />
          <path className="design-progress__line" pathLength="100" d="M26 65l23-26 20 24m-7-9 7-6 22 17" />
        </svg>
        <div role="status" aria-atomic="true">
          <h2>{latest ? "Design in progress" : "Empty screen in this revision"}</h2>
          <p>{screen.title} · {ready.length} of {total} {total === 1 ? "screen" : "screens"} ready</p>
          {latest && <p>This screen will appear here as soon as it’s ready.</p>}
        </div>
        {first && <button type="button" onClick={() => onSelect(first.id)}>View {first.title}</button>}
      </div>
    </div>
  );
}

/** Design mode for the loaded project; another project starts afresh. */
export default function DesignWorkspace(props: DesignWorkspaceProps & {
  readonly review?: Pick<ReturnType<typeof import("./CanvasModePanes.js").useDesignConversation>, "review" | "reviewing" | "closeReview">;
}) {
  return <ProjectDesignWorkspace key={props.cockpit.loadedProjectId} {...props} />;
}

/** The design open in the canvas: its view, and whether it is the latest revision or an earlier one to read. */
interface Opened {
  readonly view: ProjectDesignView;
  readonly latest: boolean;
  /** Keep this revision's availability while a newer design is loading. */
  readonly pendingAtOpen: readonly string[];
}

/** A design's name from its title: lowercase words joined by dashes, unique among the project's designs. ADR-389 stage B: a component's id too. */
export function designName(title: string, taken: readonly string[], fallback = "design"): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 32).replace(/-+$/u, "") || fallback;
  const name = /^[a-z0-9]/u.test(base) ? base : `d-${base}`;
  if (!taken.includes(name)) return name;
  for (let index = 2; ; index += 1) if (!taken.includes(`${name}-${index}`)) return `${name}-${index}`;
}

/** A new design: one screen with its title as a heading, on the default look. */
export function newDesignDocument(title: string): ProjectDesignDocument {
  return {
    title,
    tokens: { colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b", accent: "#f59e0b", danger: "#dc2626" },
      font: "sans", radius: 8, spacing: 8 },
    screens: [{ id: "home", title: "Home", content: [{ type: "Stack", props: { id: "page", padding: 6, content: [{ type: "Heading", props: { id: "title", text: title } }] } }] }],
  };
}

/** The block of a screen with this id, at any depth. */
function findBlock(blocks: readonly ProjectDesignBlock[], id: string): ProjectDesignBlock | undefined {
  for (const block of blocks) {
    if (block.props.id === id) return block;
    const inner = findBlock((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? [], id);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/** ADR-390: a screen with each of its parts changed: its bars, left out when empty, and its content. */
function withParts(screen: ProjectDesignScreen, change: (blocks: readonly ProjectDesignBlock[]) => readonly ProjectDesignBlock[]): ProjectDesignScreen {
  const { top, bottom, ...rest } = screen;
  return withBars({ ...rest, content: [...change(screen.content)] }, [...change(top ?? [])], [...change(bottom ?? [])]);
}

/** ADR-390: a screen with these bars; an empty bar is left out, as the service stores it. */
function withBars(screen: ProjectDesignScreen, top: readonly ProjectDesignBlock[], bottom: readonly ProjectDesignBlock[]): ProjectDesignScreen {
  const { top: _top, bottom: _bottom, ...rest } = screen;
  return { ...rest, ...(top.length === 0 ? {} : { top }), ...(bottom.length === 0 ? {} : { bottom }) } as ProjectDesignScreen;
}

/** ADR-390: the blocks with every placement of a component keeping settings only for the blocks it still has. */
function keepSettings(blocks: readonly ProjectDesignBlock[], componentId: string, kept: ReadonlySet<string>): readonly ProjectDesignBlock[] {
  let changed = false;
  const next = blocks.map((block) => {
    const props = block.props as { readonly use?: unknown; readonly set?: Readonly<Record<string, unknown>>; readonly content?: readonly ProjectDesignBlock[] };
    if (block.type === "Component" && props.use === componentId && props.set !== undefined && Object.keys(props.set).some((id) => !kept.has(id))) {
      changed = true;
      const set = Object.fromEntries(Object.entries(props.set).filter(([id]) => kept.has(id)));
      const { set: _set, ...rest } = block.props as Record<string, unknown>;
      return { ...block, props: Object.keys(set).length === 0 ? rest : { ...rest, set } } as ProjectDesignBlock;
    }
    if (props.content === undefined) return block;
    const content = keepSettings(props.content, componentId, kept);
    if (content === props.content) return block;
    changed = true;
    return { ...block, props: { ...block.props, content } } as ProjectDesignBlock;
  });
  return changed ? next : blocks;
}

/** ADR-390: the ids of a component's blocks, at any depth. */
function blockIds(blocks: readonly ProjectDesignBlock[]): Set<string> {
  const ids = new Set<string>();
  const visit = (items: readonly ProjectDesignBlock[]): void => {
    for (const block of items) { ids.add(block.props.id); visit((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? []); }
  };
  visit(blocks);
  return ids;
}

/** ADR-389 stage B: the blocks with the block of this id put in its place, at any depth. */
function replaceBlock(blocks: readonly ProjectDesignBlock[], id: string, replacement: ProjectDesignBlock): ProjectDesignBlock[] {
  return blocks.map((block) => {
    if (block.props.id === id) return replacement;
    const content = (block.props as { readonly content?: readonly ProjectDesignBlock[] }).content;
    return content === undefined ? block : { ...block, props: { ...block.props, content: replaceBlock(content, id, replacement) } } as ProjectDesignBlock;
  });
}

/** ADR-389 stage B: how many Component blocks place each component, on every screen; ADR-390: in its bars too. */
function componentUses(screens: readonly ProjectDesignScreen[]): ReadonlyMap<string, number> {
  const uses = new Map<string, number>();
  const visit = (blocks: readonly ProjectDesignBlock[]): void => {
    for (const block of blocks) {
      const props = block.props as { readonly use?: unknown; readonly content?: readonly ProjectDesignBlock[] };
      if (block.type === "Component" && typeof props.use === "string") uses.set(props.use, (uses.get(props.use) ?? 0) + 1);
      visit(props.content ?? []);
    }
  };
  for (const screen of screens) for (const blocks of designScreenParts(screen)) visit(blocks);
  return uses;
}

/** ADR-389 stage B: whether a block is, or holds, a Component block, which a component may not. */
function holdsComponent(block: ProjectDesignBlock): boolean {
  return block.type === "Component" || ((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? []).some(holdsComponent);
}

/** ADR-389 stage B: the words a block shows first, which name a component made from it. */
function blockWords(block: ProjectDesignBlock): string | undefined {
  const props = block.props as Record<string, unknown>;
  const words = [props["title"], props["text"], props["label"], props["name"]].find((value): value is string => typeof value === "string" && value.trim() !== "");
  return words?.replace(/\s+/gu, " ").trim().slice(0, 80);
}

/** Who saved a revision, as the bar and history name them; a subagent's id shows on hover. */
function savedByWords(savedBy: ProjectDesignSummary["savedBy"]): string {
  return savedBy === "agent" ? "the Agent" : savedBy === "subagent" ? "a subagent" : "you";
}

/** Who saved a revision, to start a sentence. */
function savedBySentence(savedBy: ProjectDesignSummary["savedBy"]): string {
  const words = savedByWords(savedBy);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What a refusal means for the human, in words. */
function refusal(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "DESIGN_REVISION_CONFLICT": return "A newer revision was saved while you edited. Reload to see it; your unsaved edits will be lost.";
    case "DESIGN_LIMIT_REACHED": return "A project holds at most 50 designs. Remove one you no longer need first.";
    case "DESIGN_TOO_LARGE": return "This design is too big to save. Move some screens into another design.";
    case "DESIGN_NOT_FOUND": return "This design was removed.";
    case "DESIGN_TEMPLATE_UNKNOWN": return "That template is no longer offered. Pick another, or start blank.";
    default: return /^DESIGN_[A-Z_]+$/u.test(code) ? `The design was refused (${code}). Check the blocks you changed and try again.` : "Couldn’t reach Orchestra. Try again.";
  }
}

/** The designs, the open one's screens and the canvas, under the floating chat. */
function ProjectDesignWorkspace({ cockpit, commands, designs, onClose, dock, onDesignInView, focus, onAskAgent, designView,
  canNotify, review, obscured = false }: Parameters<typeof DesignWorkspace>[0]) {
  const projectId = cockpit.loadedProjectId;
  // Designs removed on this visit, by the revision their removal made, stay out of the list until the cockpit drops them.
  const [removed, setRemoved] = useState<ReadonlyMap<string, number>>(new Map());
  const summaries: readonly ProjectDesignSummary[] = (cockpit.workHierarchy?.designs ?? []).filter(({ name, revision }) => revision >= (removed.get(name) ?? 0));
  // ADR-405: with no design yet, the request names the newest mind map's features; without a projected flow, the main screens.
  const flow = cockpit.workHierarchy?.flow;
  const starter = (flow === undefined ? undefined : flowStarter(flow, "design"))
    ?? { label: "Ask the Agent to design the screens", words: "Design the main screens of this app." };
  // The design client and its shape check load with the first design read.
  const client = useMemo((): ProjectDesignsPort | undefined => {
    if (designs !== undefined) return designs;
    const bootstrap = commands.b;
    if (bootstrap === undefined) return undefined;
    let loaded: Promise<ProjectDesignsPort> | undefined;
    const load = () => loaded ??= import("../client/project-designs.js").then(({ ProjectDesignClient }) => new ProjectDesignClient(bootstrap));
    return {
      read: async (...args) => (await load()).read(...args),
      save: async (...args) => (await load()).save(...args),
      remove: async (...args) => (await load()).remove(...args),
      image: async (...args) => (await load()).image!(...args),
      images: async (...args) => (await load()).images!(...args),
      viewLink: async (...args) => (await load()).viewLink!(...args),
      screenImage: async (...args) => (await load()).screenImage!(...args),
      // ADR-498: an HTML screen's elements to point at.
      screenElements: async (...args) => (await load()).screenElements!(...args),
      // ADR-484: Design mode's Themes.
      themes: async (...args) => (await load()).themes!(...args),
      applyTheme: async (...args) => (await load()).applyTheme!(...args),
      // ADR-485: New design's templates.
      templates: async (...args) => (await load()).templates!(...args),
      templateImage: async (...args) => (await load()).templateImage!(...args),
      createFromTemplate: async (...args) => (await load()).createFromTemplate!(...args),
    };
  }, [designs, commands.b]);
  // ADR-389 stage B: the pictures the open design shows and the Picture field offers, read through the service.
  const readPicture = useMemo(() => client?.image === undefined ? undefined
    : (image: string, signal: AbortSignal) => client.image!(projectId, image, signal), [client, projectId]);
  const listPictures = useMemo(() => client?.images === undefined ? undefined
    : (signal: AbortSignal) => client.images!(projectId, signal), [client, projectId]);
  const [opened, setOpened] = useState<Opened>();
  const [loading, setLoading] = useState<string>();
  const [failure, setFailure] = useState<{ readonly name: string; readonly text: string }>();
  // The human's unsaved edits to the latest revision: the whole design, so screens and devices change too.
  const [draft, setDraft] = useState<ProjectDesignDocument>();
  const [screenId, setScreenId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ readonly tone: "status" | "alert"; readonly text: string }>();
  const [creating, setCreating] = useState<string>();
  // ADR-485: the template New design starts from; none starts blank.
  const [template, setTemplate] = useState<ProjectDesignTemplateEntry>();
  const [removing, setRemoving] = useState<{ readonly key: string }>();
  // A design or revision the human asked to open while edits were unsaved, waiting for them to leave the edits.
  const [leaving, setLeaving] = useState<{ readonly name: string; readonly revision?: number }>();
  // Remounts the canvas for another screen, revision or reload, so Puck starts from the shown blocks.
  const [canvasVisit, setCanvasVisit] = useState(0);
  // The block selected in the canvas, which a message to the Agent names.
  const [selectedBlock, setSelectedBlock] = useState<string>();
  // The screen a cited design opens on, once it is read.
  const wantedScreen = useRef<string | undefined>(undefined);
  // ADR-360 step 3: the panel that sets the design's title, summary and look.
  const [lookOpen, setLookOpen] = useState(false);
  const closeLook = useCallback(() => setLookOpen(false), []);
  // ADR-484: the panel of themes the Agent suggested and the catalog, and the theme being applied while it is.
  const [themesOpen, setThemesOpen] = useState(false);
  const closeThemes = useCallback(() => setThemesOpen(false), []);
  const [applyingTheme, setApplyingTheme] = useState<string>();
  const openedName = opened?.view.name;
  useEffect(() => { setLookOpen(false); setThemesOpen(false); }, [openedName]);
  const readThemes = useMemo(() => client?.themes === undefined || openedName === undefined ? undefined
    : (filter: DesignThemeFilter, signal: AbortSignal) => client.themes!(projectId, openedName, filter, signal), [client, projectId, openedName]);
  // ADR-485: the templates and their pictures, read through the service when New design opens.
  const readTemplates = useMemo(() => client?.templates === undefined || client.createFromTemplate === undefined ? undefined
    : (signal: AbortSignal) => client.templates!(projectId, signal), [client, projectId]);
  const templatePicture = useMemo(() => client?.templateImage === undefined ? undefined
    : (id: string, signal: AbortSignal, screen?: string) => client.templateImage!(projectId, id, signal, screen), [client, projectId]);
  // ADR-404: the open HTML design's live view links and its screens as pictures, read through the service.
  const viewLink = useMemo(() => client?.viewLink === undefined || openedName === undefined ? undefined
    : (request: { readonly revision: number; readonly screen: string }, signal: AbortSignal) => client.viewLink!(projectId, openedName, request, signal),
  [client, projectId, openedName]);
  const screenImage = useMemo(() => client?.screenImage === undefined || openedName === undefined ? undefined
    : (request: { readonly revision: number; readonly screen: string }, signal: AbortSignal) => client.screenImage!(projectId, openedName, request, signal),
  [client, projectId, openedName]);
  // ADR-498: an HTML screen's elements to point at, placed on its picture; the element pointed at names the next message.
  const screenElements = useMemo(() => client?.screenElements === undefined || openedName === undefined ? undefined
    : (request: { readonly revision: number; readonly screen: string }, signal: AbortSignal) => client.screenElements!(projectId, openedName, request, signal),
  [client, projectId, openedName]);
  const [pointing, setPointing] = useState(false);
  const [pointed, setPointed] = useState<{ readonly key: string; readonly element: PointableElement }>();
  // ADR-389: Click through follows links between screens, read only, and the screens it came from lead back.
  // ADR-402: every design opens in it, so the canvas shows what the Agent made; turning it off brings the editing tools.
  const [clickThrough, setClickThrough] = useState(true);
  const [trail, setTrail] = useState<readonly string[]>([]);
  // ADR-402: the device the human previews the design's screens on, until another design opens; it changes nothing saved.
  const [previewDevice, setPreviewDevice] = useState<DesignPreviewDevice>();
  useEffect(() => { setClickThrough(true); setTrail([]); setPreviewDevice(undefined); setPointing(false); setPointed(undefined); }, [openedName]);
  // ADR-389 stage B: a component open in the canvas instead of a screen.
  const [componentId, setComponentId] = useState<string>();
  const reading = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => reading.current?.abort(), []);

  /** Opens a design at its latest revision, or an earlier one to read, dropping unsaved edits; resolves whether it opened. */
  const open = async (name: string, revision?: number): Promise<boolean> => {
    if (client === undefined) return false;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setLoading(name);
    setFailure(undefined);
    try {
      const view = await client.read(projectId, name, controller.signal, revision);
      if (controller.signal.aborted) return false;
      const wanted = wantedScreen.current;
      wantedScreen.current = undefined;
      const listed = revision === undefined ? summaries.find(item => item.name === name && item.revision === view.revision) : undefined;
      setOpened({ view, latest: revision === undefined, pendingAtOpen: listed?.pendingScreens ?? view.pendingScreens ?? [] });
      setDraft(undefined);
      setScreenId((current) => view.screens.some(({ id }) => id === (wanted ?? current)) ? wanted ?? current : view.screens[0]?.id);
      // A component stays open when the design it belongs to opens again, as after a save; a cited screen opens instead.
      setComponentId((current) => wanted === undefined && view.name === opened?.view.name && view.components?.some(({ id }) => id === current) === true ? current : undefined);
      setCanvasVisit((visit) => visit + 1);
      return true;
    } catch (error) {
      if (!controller.signal.aborted) setFailure({ name, text: error instanceof Error && error.message === "DESIGN_NOT_FOUND" ? "This design was removed." : "Couldn’t open this design." });
      return false;
    } finally {
      if (reading.current === controller) setLoading(undefined);
    }
  };

  /** Opens another design or revision, asking first when that would leave unsaved edits. */
  const requestOpen = (name: string, revision?: number): void => {
    if (draft === undefined) void open(name, revision);
    else setLeaving({ name, ...(revision === undefined ? {} : { revision }) });
  };

  // Design mode opens on the newest design. A newer revision opens by itself unless the human has unsaved edits.
  const newest = summaries[0]?.name;
  const current = opened === undefined ? undefined : summaries.find(({ name }) => name === opened.view.name);
  const newer = opened?.latest === true && current !== undefined && current.revision > opened.view.revision;
  useEffect(() => {
    if (opened === undefined && loading === undefined && failure === undefined && newest !== undefined) void open(newest);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newest, opened === undefined]);
  useEffect(() => {
    if (!newer || draft !== undefined || loading !== undefined) return;
    // ADR-360 step 2: the human sees that the Agent's change has arrived.
    const { revision, savedBy } = current!;
    void open(opened!.view.name).then((reopened) => {
      if (reopened) setNotice({ tone: "status", text: savedBy === "human" ? `Revision ${revision} was saved.` : `${savedBySentence(savedBy)} saved revision ${revision}.` });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newer, opened?.view.revision, draft === undefined]);
  // ADR-360 step 2: a design a message cites opens here, on its screen.
  useEffect(() => {
    if (focus === undefined) return;
    if (opened?.latest === true && opened.view.name === focus.name) {
      if (focus.screenId !== undefined && focus.screenId !== screenId) { setScreenId(focus.screenId); setCanvasVisit((visit) => visit + 1); }
      return;
    }
    wantedScreen.current = focus.screenId;
    requestOpen(focus.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.visit]);

  const document = draft ?? (opened === undefined ? undefined : projectDesignDocument(opened.view));
  // ADR-404: an HTML design shows in the isolated design view and is changed by asking the Agent; it has no canvas tools.
  const html = document?.format === "html";
  const screen = document?.screens.find(({ id }) => id === screenId) ?? document?.screens[0];
  // Delivery can change which pictures are available without changing the design revision.
  const listed = opened?.latest && current?.revision === opened.view.revision ? current : undefined;
  const pending = draft !== undefined ? [] : listed === undefined ? opened?.pendingAtOpen ?? []
    : listed.pendingScreens ?? opened?.view.pendingScreens ?? [];
  const waiting = (html || clickThrough) && componentId === undefined && screen !== undefined && pending.includes(screen.id);
  const component = componentId === undefined ? undefined : document?.components?.find(({ id }) => id === componentId);
  // ADR-402: the device the screen is shown on: the one the human chose for this design, else the screen's own.
  const device: DesignPreviewDevice = previewDevice ?? screen?.device ?? "desktop";
  const editable = opened?.latest === true && client !== undefined;
  const pictures = useDesignPictures(readPicture, document === undefined ? [] : designImages(document), editable ? listPictures : undefined);
  const uses = useMemo(() => componentUses(document?.screens ?? []), [document?.screens]);
  /** Applies an edit to the latest revision's design, as an unsaved draft. */
  const edit = (change: (document: ProjectDesignDocument) => ProjectDesignDocument): void => {
    if (!editable || document === undefined) return;
    setDraft(change(document));
    setNotice(undefined);
  };
  const editScreen = (id: string, change: (screen: ProjectDesignScreen) => ProjectDesignScreen): void =>
    edit((value) => ({ ...value, screens: value.screens.map((item) => item.id === id ? change(item) : item) }));
  const editComponent = (id: string, change: (component: ProjectDesignComponent) => ProjectDesignComponent): void =>
    edit((value) => ({ ...value, components: (value.components ?? []).map((item) => item.id === id ? change(item) : item) }));

  /** Saves the human's design as the next revision, then reads it back with its history; resolves with the saved design or why it was not saved. */
  const save = async (): Promise<ProjectDesignView | string> => {
    if (!editable || opened === undefined || draft === undefined) return "There is nothing to save.";
    if (saving) return "The design is still being saved.";
    const problems = designProblems(draft);
    if (problems.length > 0) {
      const text = problems.slice(0, 3).join(" ");
      setNotice({ tone: "alert", text });
      return text;
    }
    setSaving(true);
    try {
      const saved = await client!.save(projectId, opened.view.name, opened.view.revision, draft, `design-save:${crypto.randomUUID()}`);
      setNotice({ tone: "status", text: `Saved revision ${saved.revision}.` });
      setDraft(undefined);
      await open(saved.name);
      return saved;
    } catch (error) {
      const text = refusal(error);
      setNotice({ tone: "alert", text });
      return text;
    } finally {
      setSaving(false);
    }
  };

  // ADR-360 step 2: the message box names the design in view; a message saves the human's edits first, so the Agent reads what they see.
  // While a component is open, it names the design and the screen last shown, without a block; ADR-402: a block is chosen only while editing.
  const blockInView = clickThrough || component !== undefined || screen === undefined || selectedBlock === undefined ? undefined
    : designScreenParts(screen).map((blocks) => findBlock(blocks, selectedBlock)).find((block) => block !== undefined);
  // ADR-498: the element pointed at on this screen of this revision, if any; another screen or revision lets it go.
  const pointedHere = pointed !== undefined && opened !== undefined && screen !== undefined
    && pointed.key === `${opened.view.name}@${opened.view.revision}#${screen.id}` ? pointed.element : undefined;
  const prepare = useRef<DesignInView["prepare"]>(async () => ({ refused: "Open a design first." }));
  prepare.current = async () => {
    if (!editable || opened === undefined || screen === undefined) return { refused: "Open the latest revision of a design to talk about it." };
    const block = blockInView === undefined ? pointedHere === undefined ? {} : { element: pointedElement(pointedHere) } : { blockId: blockInView.props.id };
    if (draft === undefined) return { focus: { name: opened.view.name, revision: opened.view.revision, screenId: screen.id, ...block } };
    const saved = await save();
    return typeof saved === "string" ? { refused: `Your design edits were not saved, so the Agent can't see them yet. ${saved}` }
      : { focus: { name: saved.name, revision: saved.revision, screenId: screen.id, ...block } };
  };
  const inViewKey = editable && opened !== undefined && screen !== undefined
    ? `${opened.view.name}:${screen.id}${pointedHere === undefined ? "" : `:${pointedHere.path}`}` : undefined;
  const inViewLabel = inViewKey === undefined ? undefined : `${document!.title} › ${screen!.title}${blockInView !== undefined
    ? ` › ${DESIGN_BLOCKS[blockInView.type].label} ${blockInView.props.id}` : pointedHere !== undefined ? ` › ${pointedElementLabel(pointedHere)}` : ""}`;
  useEffect(() => {
    onDesignInView?.(inViewKey === undefined || inViewLabel === undefined ? undefined : { key: inViewKey, label: inViewLabel, prepare: () => prepare.current() });
  }, [inViewKey, inViewLabel, onDesignInView]);
  useEffect(() => () => onDesignInView?.(undefined), [onDesignInView]);

  /** Starts a new design from a title, blank or from the template picked, saved at once so the Agent sees it too. */
  const create = async (title: string): Promise<void> => {
    const trimmed = title.trim();
    if (client === undefined || trimmed === "" || saving) return;
    setSaving(true);
    try {
      const name = designName(trimmed, summaries.map(({ name: taken }) => taken));
      const saved = template !== undefined && client.createFromTemplate !== undefined
        ? await client.createFromTemplate(projectId, name, template.id, trimmed.slice(0, 80), `design-template:${crypto.randomUUID()}`)
        : await client.save(projectId, name, 0, newDesignDocument(trimmed.slice(0, 80)), `design-create:${crypto.randomUUID()}`);
      setCreating(undefined);
      setTemplate(undefined);
      setNotice({ tone: "status", text: `Started Designs/${saved.name}.` });
      await open(saved.name);
    } catch (error) {
      setNotice({ tone: "alert", text: refusal(error) });
    } finally {
      setSaving(false);
    }
  };

  /** Removes the open design at the revision shown, after the human confirms. */
  const remove = async (): Promise<void> => {
    if (!editable || opened === undefined || removing === undefined || saving) return;
    setSaving(true);
    try {
      const revision = await client!.remove(projectId, opened.view.name, opened.view.revision, removing.key);
      setRemoved((names) => new Map(names).set(opened.view.name, revision));
      setRemoving(undefined);
      setNotice({ tone: "status", text: `Removed Designs/${opened.view.name}.` });
      setOpened(undefined);
      setDraft(undefined);
    } catch (error) {
      setNotice({ tone: "alert", text: refusal(error) });
    } finally {
      setSaving(false);
    }
  };

  /** ADR-484: applies a catalog theme to the saved design as its next revision, then reads it back with its history. */
  const applyTheme = async (theme: ProjectDesignThemeEntry): Promise<void> => {
    if (!editable || opened === undefined || draft !== undefined || client?.applyTheme === undefined || applyingTheme !== undefined || saving) return;
    setApplyingTheme(theme.id);
    try {
      const saved = await client.applyTheme(projectId, opened.view.name, opened.view.revision, theme.id, `design-theme:${crypto.randomUUID()}`);
      setNotice({ tone: "status", text: `Applied ${theme.name} as revision ${saved.revision}. Adjust it under Look.` });
      await open(saved.name);
    } catch (error) {
      setNotice({ tone: "alert", text: refusal(error) });
    } finally {
      setApplyingTheme(undefined);
    }
  };

  const addScreen = (): void => edit((value) => {
    const taken = value.screens.map(({ id }) => id);
    let index = value.screens.length + 1;
    while (taken.includes(`screen-${index}`)) index += 1;
    const id = `screen-${index}`;
    setScreenId(id);
    setCanvasVisit((visit) => visit + 1);
    return { ...value, screens: [...value.screens, { id, title: `Screen ${index}`, content: [] }] };
  });
  /** Moves a screen one place left or right; its id stays, so Tasks that cite it keep finding it. */
  const moveScreen = (id: string, offset: -1 | 1): void => edit((value) => {
    const index = value.screens.findIndex((item) => item.id === id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= value.screens.length) return value;
    const screens = [...value.screens];
    [screens[index], screens[target]] = [screens[target]!, screens[index]!];
    return { ...value, screens };
  });
  /** Deletes a screen, keeping at least one; the screen before it is shown in its place. */
  const deleteScreen = (id: string): void => {
    if (document === undefined || document.screens.length <= 1) return;
    const index = document.screens.findIndex((item) => item.id === id);
    if (screen?.id === id) {
      setScreenId(document.screens.filter((item) => item.id !== id)[Math.max(0, index - 1)]!.id);
      setCanvasVisit((visit) => visit + 1);
    }
    edit((value) => ({ ...value, screens: value.screens.filter((item) => item.id !== id) }));
  };

  /** ADR-389: shows another screen; Click through keeps the way back, and choosing a screen yourself starts a new trail. */
  const showScreen = (id: string, followed = false): void => {
    setTrail((ids) => followed && screen !== undefined ? [...ids, screen.id].slice(-50) : followed ? ids : []);
    setScreenId(id);
    setComponentId(undefined);
    setCanvasVisit((visit) => visit + 1);
  };
  /** ADR-389 stage B: opens a component in the canvas; Click through is for screens. */
  const showComponent = (id: string): void => {
    setComponentId(id);
    setClickThrough(false);
    setTrail([]);
    setNotice(undefined);
    setCanvasVisit((visit) => visit + 1);
  };
  /** ADR-389 stage B: deletes a component no screen places; the screen last shown opens in its place. */
  const deleteComponent = (id: string): void => {
    if ((uses.get(id) ?? 0) > 0) return;
    if (componentId === id) { setComponentId(undefined); setCanvasVisit((visit) => visit + 1); }
    edit(({ components, ...value }) => {
      const rest = (components ?? []).filter((item) => item.id !== id);
      return rest.length === 0 ? value : { ...value, components: rest };
    });
  };
  /** ADR-389 stage B: turns the block selected on the screen into a component, placed where the block was. */
  const makeComponent = (): void => {
    if (!editable || document === undefined || screen === undefined || blockInView === undefined) return;
    if (holdsComponent(blockInView)) {
      setNotice({ tone: "alert", text: "A component can’t hold Component blocks. Choose a block without them." });
      return;
    }
    const words = blockWords(blockInView);
    const title = words ?? DESIGN_BLOCKS[blockInView.type].label;
    const id = designName(words ?? blockInView.type, (document.components ?? []).map((item) => item.id), "component");
    const made: ProjectDesignComponent = { id, title, content: [blockInView] };
    const placed = { type: "Component", props: { id: blockInView.props.id, use: id } } as ProjectDesignBlock;
    edit((value) => ({ ...value, components: [...(value.components ?? []), made],
      screens: value.screens.map((item) => item.id === screen.id ? withParts(item, (blocks) => replaceBlock(blocks, blockInView.props.id, placed)) : item) }));
    setSelectedBlock(undefined);
    setCanvasVisit((visit) => visit + 1);
    setNotice({ tone: "status", text: `Made the component “${title}”. Place it on other screens from Blocks › Components; edit it in its own tab.` });
  };
  /** ADR-389: follows a link to the screen it names, or says the screen is not designed yet. */
  const follow = useCallback((id: string): void => {
    if (document?.screens.some((item) => item.id === id) !== true) {
      setNotice({ tone: "status", text: `This goes to the screen ${id}, which is not designed yet.` });
      return;
    }
    setNotice(undefined);
    showScreen(id, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document, screen?.id]);
  /** ADR-404: the screen the human reached by a link in the isolated design view becomes the screen shown, with the way back. */
  const followed = (id: string | undefined): void => {
    const target = id ?? document?.screens[0]?.id;
    if (target === undefined || target === screen?.id || document?.screens.some((item) => item.id === target) !== true) return;
    setNotice(undefined);
    showScreen(target, true);
  };
  const back = (): void => {
    const previous = trail.at(-1);
    if (previous === undefined) return;
    setTrail((ids) => ids.slice(0, -1));
    setScreenId(previous);
    setCanvasVisit((visit) => visit + 1);
    setNotice(undefined);
  };

  // Keep any unsaved screen in memory while the human inspects submitted assets.
  if (review?.reviewing && commands.b) return <Suspense fallback={<p role="status">Opening assets…</p>}>
    <ArtifactReviewWorkspace key={projectId} projectId={projectId} bootstrap={commands.b} initial={review.reviewing} work={cockpit.workHierarchy}
      dock={dock} onBack={review.closeReview} onClose={onClose} canNotify={canNotify === true} commands={commands} />
  </Suspense>;
  const assetButton = commands.b && review && <button type="button" className="design-workspace__new"
    onClick={() => review.review()}>Assets</button>;
  const close = onClose === undefined ? undefined
    : <button type="button" className="planning-board__close" aria-label="Close Design mode" title="Close Design mode" onClick={onClose}>×</button>;
  const by = savedByWords;
  // The bar leads with the design picker, as Plan mode's diagrams do, so the canvas keeps the width.
  const shown = opened?.view.name ?? loading ?? failure?.name;
  const picker = summaries.length === 0 && opened === undefined ? <h2>Design</h2> : (
    <select className="project-diagrams__picker design-workspace__picker" aria-label="Open a design" value={shown ?? ""}
      title={shown === undefined ? undefined : `Designs/${shown}`} onChange={(event) => requestOpen(event.target.value)}>
      {shown === undefined && <option value="" disabled>Choose a design</option>}
      {opened !== undefined && !summaries.some(({ name }) => name === opened.view.name) && <option value={opened.view.name}>{opened.view.title}</option>}
      {summaries.map((summary) => <option key={summary.name} value={summary.name}>{summary.title}</option>)}
    </select>
  );
  const newDesign = client !== undefined && creating === undefined
    && <button type="button" className="design-workspace__new" onClick={() => { setCreating(""); setTemplate(undefined); setThemesOpen(false); setNotice(undefined); }}>New design</button>;
  const createForm = creating !== undefined && (
    <form className="design-workspace__create" aria-label="New design" onSubmit={(event) => { event.preventDefault(); void create(creating); }}>
      <div className="design-workspace__create-row">
        <label>Title<input value={creating} maxLength={80} autoFocus onChange={(event) => setCreating(event.target.value)} /></label>
        <button type="submit" disabled={saving || creating.trim() === ""}>Start</button>
        <button type="button" onClick={() => { setCreating(undefined); setTemplate(undefined); }}>Cancel</button>
      </div>
      {readTemplates !== undefined && (
        <Suspense fallback={null}>
          {/* A template picked while the title is empty, or still the name the last pick gave it, names the design after it; a title the
              human typed stays. */}
          <DesignTemplatePicker load={readTemplates} {...(templatePicture === undefined ? {} : { picture: templatePicture })} value={template?.id}
            onChange={(picked) => {
              if (creating.trim() === "" || creating === template?.name) setCreating(picked?.name ?? "");
              setTemplate(picked);
            }} />
        </Suspense>
      )}
    </form>
  );

  return (
    <section className="plan-workspace design-workspace" aria-label="Design">
      {/* NFR-UX-001: Design mode's level-one heading, as each workspace has one; the picker shows the same name. */}
      <h1 className="sr-only">{document?.title ?? "Designs"}</h1>
      {summaries.length === 0 && opened === undefined ? (<>
        <div className="plan-workspace__bar design-workspace__bar">{picker}{assetButton}{newDesign}{close}</div>
        {createForm}
        <div className="plan-workspace__start design-workspace__empty">
          <h2>No designs yet</h2>
          <p className="planning-review__caption">Ask the Agent in the conversation, for example: “{starter.words}” Or start one with New design.</p>
          {onAskAgent !== undefined && <button type="button" className="design-workspace__ask" onClick={() => {
            // The request waits in the message box, so the chat shows.
            if (dock.hidden) dock.onHiddenChange(false);
            onAskAgent(starter.words);
          }}>{starter.label}</button>}
        </div>
      </>) : opened === undefined || document === undefined || screen === undefined ? (<>
        <div className="plan-workspace__bar design-workspace__bar">{picker}{assetButton}{newDesign}{close}</div>
        {createForm}
        {failure !== undefined
          ? <p className="workspace-tabs__state" role="alert">{failure.text} <button type="button" onClick={() => void open(failure.name)}>Retry</button></p>
          : loading !== undefined && <p className="workspace-tabs__state" role="status">Opening the design…</p>}
      </>) : (<>
        <div className="plan-workspace__bar design-workspace__bar">
          {picker}
          {assetButton}
          <span className="design-workspace__meta" title={opened.view.savedByAgent}>Revision {opened.view.revision}, saved by {by(opened.view.savedBy)}</span>
          {!waiting && pending.length > 0 && <span className="design-workspace__meta">
            {document.screens.length - pending.length} of {document.screens.length} {document.screens.length === 1 ? "screen" : "screens"} ready
          </span>}
          {/* ADR-402: the tools for changing a design appear while editing; Save also stays while edits are unsaved. ADR-404: an HTML
              design is never edited here, so starting another design stays at hand. */}
          {(html || !clickThrough) && newDesign}
          <span className="design-workspace__spacer" />
          {(opened.view.history?.length ?? 0) > 1 && (
            <label className="design-workspace__history">History
              <select value={opened.latest ? "latest" : String(opened.view.revision)}
                onChange={(event) => requestOpen(opened.view.name, event.target.value === "latest" ? undefined : Number(event.target.value))}>
                <option value="latest">Latest</option>
                {opened.view.history!.slice(1).map((entry) => (
                  <option key={entry.revision} value={entry.revision}>Revision {entry.revision}, by {by(entry.savedBy)}</option>
                ))}
              </select>
            </label>
          )}
          {/* ADR-484: themes apply to the saved design, in Click through too, and to an HTML design's token variables. */}
          {editable && readThemes !== undefined && client?.applyTheme !== undefined && (
            <span className="design-workspace__themes">
              <button type="button" aria-haspopup="dialog" aria-expanded={themesOpen} title="Pick a look from the themes the Agent suggested or the catalog"
                onClick={() => { setThemesOpen((open) => !open); setLookOpen(false); }}>Themes</button>
              {themesOpen && (
                <Suspense fallback={null}>
                  <DesignThemesPanel load={readThemes} revision={opened.view.revision} unsaved={draft !== undefined} wireframe={document.wireframe === true}
                    applying={applyingTheme} onApply={(theme) => void applyTheme(theme)} onClose={closeThemes} />
                </Suspense>
              )}
            </span>
          )}
          {editable && !clickThrough && !html && (
            <span className="design-workspace__look">
              <button type="button" aria-haspopup="dialog" aria-expanded={lookOpen} title="Title, summary, colors, font, corners and spacing"
                onClick={() => { setLookOpen((open) => !open); setThemesOpen(false); }}>Look</button>
              {lookOpen && <DesignLookPanel design={document} onChange={edit} onClose={closeLook} />}
            </span>
          )}
          {editable && (!clickThrough || draft !== undefined) && <button type="button" className="design-workspace__save" disabled={draft === undefined || saving} onClick={() => void save()}>
            {saving ? "Saving…" : draft === undefined ? "Saved" : "Save"}</button>}
          {editable && <button type="button" className="design-workspace__remove" disabled={saving}
            onClick={() => { setRemoving({ key: `design-remove:${crypto.randomUUID()}` }); setNotice(undefined); }}>Remove</button>}
          {close}
        </div>
        {createForm}
        {/* ADR-402: while Click through is on, the bar only moves between screens; screens and components change while editing. */}
        <DesignScreenBar screens={document.screens} pendingScreens={pending} activeId={screen.id} editable={editable && !clickThrough}
          onSelect={(id) => showScreen(id)} onAdd={addScreen}
          onRename={(id, title) => editScreen(id, (item) => ({ ...item, title }))} onMove={moveScreen} onDelete={deleteScreen}
          components={clickThrough ? undefined : document.components} activeComponentId={component?.id} componentUses={uses} onSelectComponent={showComponent}
          onRenameComponent={(id, title) => editComponent(id, (item) => ({ ...item, title }))} onDeleteComponent={deleteComponent}>
          <span className="design-workspace__screen-tools">
            {document.wireframe === true && (
              <span className="design-workspace__wireframe" title="Drawn as a wireframe: greys and outlines. Ask the Agent for the full look.">Wireframe</span>
            )}
            {editable && !clickThrough && component === undefined && blockInView !== undefined && blockInView.type !== "Component"
              && (document.components?.length ?? 0) < DESIGN_SCREEN_LIMITS.components && (
              <button type="button" className="design-workspace__make-component" title="Make the selected block a component that other screens can place"
                onClick={makeComponent}>Make component</button>
            )}
            {component === undefined && <>
              {clickThrough && trail.length > 0 && <button type="button" className="design-workspace__back" onClick={back}>Back</button>}
              {/* ADR-404: an HTML design always follows its links in the isolated view; ask the Agent to change it. */}
              {/* ADR-498: point at an element of an HTML screen, then say what to change; the message names it for the Agent. */}
              {html && !waiting && editable && screenElements !== undefined && screenImage !== undefined && (
                <button type="button" className="design-workspace__point" aria-pressed={pointing}
                  title={pointing ? "Back to the live design; the element you pointed at stays named in the message box"
                    : "Point at a part of this screen, then say what to change in the message box"}
                  onClick={() => setPointing((on) => !on)}>Point</button>
              )}
              {html ? <span className="design-workspace__html" title="Written in HTML and CSS and shown in an isolated view. Ask the Agent to change it.">HTML</span> : (
                <button type="button" className="design-workspace__follow" aria-pressed={clickThrough}
                  title={clickThrough ? "Links go to the screens they name. Turn this off to edit the screen yourself." : "Follow the links between screens, as a person would"}
                  onClick={() => { setClickThrough((on) => !on); setLookOpen(false); setSelectedBlock(undefined); setTrail([]); setNotice(undefined); setCanvasVisit((visit) => visit + 1); }}>Click through</button>
              )}
              {/* ADR-402: a preview choice, kept across the design's screens; the design keeps the device each screen names. */}
              <label className="design-workspace__device" title="Preview the screens on another device; the design stays as it is">Device
                <select value={device} onChange={(event) => setPreviewDevice(event.target.value as DesignPreviewDevice)}>
                  <option value="web">Web</option><option value="desktop">Desktop</option><option value="tablet">Tablet</option><option value="phone">Phone</option>
                </select>
              </label>
            </>}
          </span>
        </DesignScreenBar>
        {!opened.latest && (
          <p className="design-workspace__banner" role="status">
            Revision {opened.view.revision}, saved by {by(opened.view.savedBy)}, to read.{" "}
            <button type="button" onClick={() => void open(opened.view.name)}>Back to the latest</button>
          </p>
        )}
        {newer && draft !== undefined && (
          <p className="design-workspace__banner" role="alert">
            {savedBySentence(current!.savedBy)} saved revision {current!.revision}. <button type="button" onClick={() => void open(opened.view.name)}>Reload</button> to see it; your unsaved edits will be lost.
          </p>
        )}
        {component !== undefined && (
          <p className="design-workspace__banner" role="status">
            The component “{component.title}”: {(uses.get(component.id) ?? 0) === 0 ? "no screen places it yet." : "every screen that places it changes with it."}
          </p>
        )}
        {leaving !== undefined && (
          <div className="planning-board__confirm" role="alertdialog" aria-label="Leave unsaved edits">
            <p>Leave your unsaved edits to “{document.title}”?</p>
            <button type="button" onClick={() => { const target = leaving; setLeaving(undefined); void open(target.name, target.revision); }}>Leave them</button>
            <button type="button" onClick={() => { wantedScreen.current = undefined; setLeaving(undefined); }}>Keep editing</button>
          </div>
        )}
        {removing !== undefined && (
          <div className="planning-board__confirm" role="alertdialog" aria-label={`Remove ${document.title}`}>
            <p>Remove “{document.title}”? Designs/{opened.view.name} leaves Design mode for you and the Agent. Its earlier revisions stay on record.</p>
            <button type="button" disabled={saving} onClick={() => void remove()}>Remove</button>
            <button type="button" disabled={saving} onClick={() => setRemoving(undefined)}>Cancel</button>
          </div>
        )}
        {notice !== undefined && <p className={`design-workspace__notice design-workspace__notice--${notice.tone}`} role={notice.tone}>{notice.text}</p>}
        {/* The isolated view paints over this window, so it hides while Themes or New design is open above it (ADR-484, ADR-485). */}
        {waiting ? (
          <DesignProgress screen={screen} ready={document.screens.filter(item => !pending.includes(item.id))}
            total={document.screens.length} latest={opened.latest} onSelect={showScreen} />
        ) : html ? (
          <DesignHtmlView projectId={projectId} name={opened.view.name} revision={opened.view.revision} screen={screen} device={device}
            {...(viewLink === undefined ? {} : { link: viewLink })} {...(screenImage === undefined ? {} : { image: screenImage })}
            {...(designView === undefined ? {} : { webview: designView })} obscured={obscured || themesOpen || creating !== undefined} dockHidden={dock.hidden}
            onFollow={followed}
            {...(screenElements === undefined || !editable ? {} : { elements: screenElements, pointing, pointed: pointedHere?.path,
              onPoint: (element: PointableElement | undefined) => setPointed(element === undefined ? undefined
                : { key: `${opened.view.name}@${opened.view.revision}#${screen.id}`, element }),
              onPointDone: () => setPointing(false) })} />
        ) : <Suspense fallback={<p className="workspace-tabs__state" role="status">Opening the canvas…</p>}>
          {component !== undefined ? (
            <DesignCanvas key={`${opened.view.name}:${opened.view.revision}:${opened.latest}:component:${component.id}:${canvasVisit}`}
              screen={{ id: component.id, title: component.title, content: component.content }} tokens={document.tokens} wireframe={document.wireframe === true}
              screens={document.screens} components={document.components} part="component" pictures={pictures} device={device} fit readOnly={!editable} onSelect={setSelectedBlock}
              onChange={({ content }: DesignCanvasBlocks) => {
                if (sameDesignBlocks(content, component.content)) return;
                // ADR-390: a block deleted from the component takes its settings with it, wherever the component is placed.
                const kept = blockIds(content);
                edit((value) => ({ ...value, components: (value.components ?? []).map((item) => item.id === component.id ? { ...item, content } : item),
                  screens: value.screens.map((item) => withParts(item, (blocks) => keepSettings(blocks, component.id, kept))) }));
              }} />
          ) : (
            <DesignCanvas key={`${opened.view.name}:${opened.view.revision}:${opened.latest}:${screen.id}:${canvasVisit}`} screen={screen} tokens={document.tokens}
              wireframe={document.wireframe === true} screens={document.screens} components={document.components} pictures={pictures} device={device} fit
              onNavigate={clickThrough ? follow : undefined} readOnly={!editable || clickThrough} onSelect={setSelectedBlock} onChange={({ top, content, bottom }: DesignCanvasBlocks) => {
                // Puck reports its first draw too; only a change to the blocks is an edit. ADR-390: the bars count as the content does.
                if (sameDesignBlocks(content, screen.content) && sameDesignBlocks(top, screen.top ?? []) && sameDesignBlocks(bottom, screen.bottom ?? [])) return;
                editScreen(screen.id, (item) => withBars({ ...item, content }, top, bottom));
              }} />
          )}
        </Suspense>}
      </>)}
      {notice !== undefined && opened === undefined && <p className={`design-workspace__notice design-workspace__notice--${notice.tone}`} role={notice.tone}>{notice.text}</p>}
    </section>
  );
}
