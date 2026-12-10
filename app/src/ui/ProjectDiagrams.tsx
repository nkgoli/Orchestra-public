/**
 * ADR-315/UI-172: Plan mode's Architecture, Flowchart and Sequence tabs, and the flow's Mind map step
 * (ADR-405). They draw the diagrams the Agent drew with its diagram tools, which Orchestra keeps with
 * every revision and the menu bar's Artifacts menu lists (ADR-407). The human picks one, zooms,
 * opens a node's file in Code mode, opens an earlier revision from its revision tabs, or removes one
 * after confirming; to change a diagram, the human asks the Agent in the conversation (UI-157).
 */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import type { ProjectDiagramCodeRef, ProjectDiagramKind, ProjectDiagramRevision, ProjectDiagramSummary, ProjectDiagramView, ProjectDiagramsPort } from "../core/project-diagrams.js";
import { DIAGRAM_BAR, DIAGRAM_CAP, DIAGRAM_HEAD, FLOWCHART_SLANT, layoutDiagram, type DiagramBox, type DiagramConnector } from "./diagram-layout.js";
import { ArchitectureGlyph, CodeGlyph, FlowchartGlyph, MindmapGlyph, PartGlyph, SequenceGlyph, TrashGlyph } from "./plan-glyphs.js";

const KINDS: Record<ProjectDiagramKind, { readonly one: string; readonly many: string; readonly example: string; readonly glyph: () => ReactElement }> = {
  flowchart: { one: "flowchart", many: "Flowcharts", example: "“Draw a flowchart of how a bug report is filed.”", glyph: FlowchartGlyph },
  mindmap: { one: "mind map", many: "Mind maps", example: "“Make a mind map of ideas for the next release.”", glyph: MindmapGlyph },
  architecture: { one: "architecture diagram", many: "Architecture diagrams",
    example: "“Draw this app’s architecture: its clients, services and data stores.”", glyph: ArchitectureGlyph },
  sequence: { one: "sequence diagram", many: "Sequence diagrams", example: "“Show the sequence of calls when a user signs in.”", glyph: SequenceGlyph },
};

/** The line colors an arrowhead comes in. */
const TONES = ["neutral", "info", "positive", "warning", "danger"] as const;

/** What a refused removal means to the human; only the diagram's own codes are shown. */
function removalFailure(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "DIAGRAM_REVISION_CONFLICT") return "The Agent changed it since you opened it. Look at the new revision before removing it.";
  if (code === "DIAGRAM_NOT_FOUND") return "It was already removed.";
  return "Orchestra couldn’t remove it. Try again.";
}

/** A service instant as the reader's date and time; the source text when it does not parse. */
function formatSaved(value: string): string {
  const instant = new Date(value);
  return Number.isNaN(instant.valueOf()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(instant);
}

/** One tab: its diagrams to pick from, the one open, and the confirmation that removes it. */
export default function ProjectDiagrams({ kind, diagrams, projectId, client, selected, tabs, onSelect, onOpenCode, onClose, closeLabel = "Close the plan", starter }: {
  readonly kind: ProjectDiagramKind;
  /** The project's diagrams, newest first, as the service lists them. */
  readonly diagrams: readonly ProjectDiagramSummary[];
  readonly projectId: string;
  readonly client: ProjectDiagramsPort | undefined;
  /** The diagram last opened on this tab; the newest otherwise. */
  readonly selected?: string;
  /** Plan mode's tabs, drawn at the start of this tab's row. */
  readonly tabs: ReactElement;
  readonly onSelect: (name: string) => void;
  /** Opens a node's file in Code mode; absent where the project's files cannot be read. */
  readonly onOpenCode?: (ref: ProjectDiagramCodeRef) => Promise<void>;
  /** Leaves Plan mode, which has no workspace bar. */
  readonly onClose?: () => void;
  /** The close button's words: Plan mode's by default, the Mind map step's there (ADR-405). */
  readonly closeLabel?: string;
  /** ADR-405: with none of its kind yet, the request for one, which a button leaves in the message box. */
  readonly starter?: { readonly label: string; readonly words: string; readonly onAsk: (words: string) => void };
}) {
  const ofKind = diagrams.filter((diagram) => diagram.kind === kind);
  const summary = ofKind.find(({ name }) => name === selected) ?? ofKind[0];
  const [loaded, setLoaded] = useState<{ readonly name: string; readonly revision: number; readonly shown?: number; readonly view?: ProjectDiagramView }>();
  // The earlier revision opened from the revision tabs.
  const [earlier, setEarlier] = useState<{ readonly name: string; readonly revision: number }>();
  const [retry, setRetry] = useState(0);
  const [removing, setRemoving] = useState<{ readonly name: string; readonly title: string; readonly revision: number; readonly key: string }>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string>();
  const name = summary?.name;
  const revision = summary?.revision;
  const shown = earlier?.name === name && earlier?.revision !== revision ? earlier?.revision : undefined;
  useEffect(() => {
    if (name === undefined || revision === undefined || client === undefined) return;
    const abort = new AbortController();
    void client.read(projectId, name, abort.signal, shown).then(
      (view) => { if (!abort.signal.aborted) setLoaded({ name, revision, ...(shown === undefined ? {} : { shown }), view }); },
      () => { if (!abort.signal.aborted) setLoaded({ name, revision, ...(shown === undefined ? {} : { shown }) }); });
    return () => abort.abort();
  }, [client, projectId, name, revision, shown, retry]);
  // A newer revision replaces the drawing once it is read, so the Agent's change never blanks the canvas.
  const view = loaded?.name === name ? loaded?.view : undefined;
  const failed = loaded !== undefined && loaded.name === name && loaded.revision === revision && loaded.shown === shown && loaded.view === undefined;
  /** Opens one of the diagram's saved revisions; the latest shows the diagram as it is now. */
  const openRevision = (next: number): void => setEarlier(name === undefined || next === revision ? undefined : { name, revision: next });
  const EmptyGlyph = KINDS[kind].glyph;

  /** Removes the diagram at the revision shown; the list drops it once the service has. */
  const remove = async (): Promise<void> => {
    if (removing === undefined || client === undefined) return;
    setPending(true);
    setNotice(undefined);
    try {
      await client.remove(projectId, removing.name, removing.revision, removing.key);
      setRemoving(undefined);
    } catch (error: unknown) {
      setNotice(removalFailure(error));
    } finally {
      setPending(false);
    }
  };
  const openCode = onOpenCode === undefined ? undefined : (ref: ProjectDiagramCodeRef): void => {
    setNotice(undefined);
    void onOpenCode(ref).catch(() => setNotice(`Couldn’t open ${ref.path} in Code mode.`));
  };

  return (
    <section className="project-diagrams" aria-label={KINDS[kind].many}>
      <div className="planning-board__toolbar">
        {tabs}
        {ofKind.length > 1 && summary !== undefined && (
          <select className="project-diagrams__picker" aria-label={`Open a ${KINDS[kind].one}`} value={summary.name}
            onChange={(event) => onSelect(event.target.value)}>
            {ofKind.map((diagram) => <option key={diagram.name} value={diagram.name}>{diagram.title}</option>)}
          </select>
        )}
        {summary !== undefined && client !== undefined && shown === undefined && (
          <button type="button" className="project-diagrams__remove" aria-label={`Remove ${summary.title}`} title="Remove this diagram"
            onClick={() => { setNotice(undefined); setRemoving({ name: summary.name, title: summary.title, revision: summary.revision, key: crypto.randomUUID() }); }}>
            <TrashGlyph />
          </button>
        )}
        {onClose !== undefined && <button type="button" className="planning-board__close" aria-label={closeLabel} title={closeLabel} onClick={onClose}>×</button>}
      </div>

      {removing !== undefined && (
        <div className="planning-board__confirm" role="alertdialog" aria-label={`Remove ${removing.title}`}>
          <p>Remove “{removing.title}”? Diagrams/{removing.name} leaves {kind === "mindmap" ? "the Mind map step" : "Plan mode"} and the Artifacts menu, for you and the Agent. The Agent can draw it again.</p>
          <button type="button" disabled={pending} onClick={() => void remove()}>Remove</button>
          <button type="button" disabled={pending} onClick={() => { setRemoving(undefined); setNotice(undefined); }}>Cancel</button>
        </div>
      )}
      {notice !== undefined && <p className="project-diagrams__notice" role="alert">{notice}</p>}

      {summary === undefined ? (
        <div className="project-diagrams__empty">
          <EmptyGlyph />
          <h2>No {KINDS[kind].many.toLowerCase()} yet</h2>
          <p>Ask the Agent in the conversation, for example: {starter === undefined ? KINDS[kind].example : `“${starter.words}”`} It keeps each one in the Artifacts menu, for you and the Agent to refer to.</p>
          {starter !== undefined && <button type="button" className="project-diagrams__ask" onClick={() => starter.onAsk(starter.words)}>{starter.label}</button>}
        </div>
      ) : failed ? (
        <p className="workspace-tabs__state" role="alert">
          Couldn’t open {summary.title}. <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button>
        </p>
      ) : view === undefined ? (
        <p className="workspace-tabs__state" role="status">Opening {summary.title}…</p>
      ) : <DiagramCanvas view={view} {...(openCode === undefined ? {} : { onOpenCode: openCode })}
        {...(revision === undefined ? {} : { latest: revision })} onRevision={openRevision} />}
    </section>
  );
}

/** A connector's words for screen readers: who it joins, its label, and a dashed line's meaning. */
function connection(labels: ReadonlyMap<string, string>, view: ProjectDiagramView, edge: ProjectDiagramView["edges"][number]): string {
  const dashed = edge.style !== "dashed" ? "" : view.kind === "sequence" ? ", a reply" : ", without waiting";
  const words = edge.label === undefined ? "" : view.kind === "sequence" ? `: ${edge.label}` : ` (${edge.label})`;
  const joins = edge.from === edge.to ? `${labels.get(edge.from)} to itself` : `${labels.get(edge.from)} to ${labels.get(edge.to)}`;
  return `${joins}${words}${dashed}`;
}

/** How many of the newest revisions show as tabs; the rest are listed after them. */
const REVISION_TABS = 5;

/**
 * The diagram's saved revisions as tabs, the latest first; older ones beyond the tabs are listed after them.
 * Each names who saved it and when.
 */
function RevisionTabs({ history, shown, latest, onRevision }: {
  readonly history: readonly ProjectDiagramRevision[];
  readonly shown: number;
  readonly latest?: number;
  readonly onRevision: (revision: number) => void;
}) {
  const newest = latest ?? history[0]!.revision;
  const tabs = history.slice(0, REVISION_TABS);
  const rest = history.slice(REVISION_TABS);
  const describe = (entry: ProjectDiagramRevision): string =>
    `Revision ${entry.revision}${entry.revision === newest ? ", the latest" : ""}: “${entry.title}”, saved by ${entry.savedBy === "agent" ? "the Agent" : "you"}, ${formatSaved(entry.savedAt)}`;
  return (
    <div className="diagram-canvas__revisions" role="group" aria-label="Revisions">
      {tabs.map((entry) => (
        <button key={entry.revision} type="button" aria-pressed={entry.revision === shown} aria-label={describe(entry)} title={describe(entry)}
          onClick={() => onRevision(entry.revision)}>
          {entry.revision === newest ? "Latest" : `Rev ${entry.revision}`}
        </button>
      ))}
      {rest.length > 0 && (
        <select aria-label="Earlier revisions" value={rest.some(({ revision }) => revision === shown) ? String(shown) : ""}
          onChange={(event) => { if (event.target.value !== "") onRevision(Number(event.target.value)); }}>
          <option value="" disabled>Earlier…</option>
          {rest.map((entry) => <option key={entry.revision} value={entry.revision}>{`Rev ${entry.revision}`}</option>)}
        </select>
      )}
    </div>
  );
}

/** The drawing, zoomable and fitted to the panel's width by default, with its title, revision and revision tabs in the corner. */
function DiagramCanvas({ view, latest, onOpenCode, onRevision }: {
  readonly view: ProjectDiagramView;
  /** The diagram's latest revision; the one drawn is earlier when it differs. */
  readonly latest?: number;
  readonly onOpenCode?: (ref: ProjectDiagramCodeRef) => void;
  readonly onRevision?: (revision: number) => void;
}) {
  const earlier = latest !== undefined && view.revision !== latest;
  const layout = useMemo(() => layoutDiagram(view), [view]);
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<number | undefined>();
  const [available, setAvailable] = useState(0);
  const arrow = `diagram-arrow-${useId().replace(/[^A-Za-z0-9_-]/gu, "")}`;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const update = () => setAvailable(element.clientWidth);
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);
  // Fit to the width, never below a size that stays readable; a bigger diagram scrolls.
  const fitted = available > 0 ? Math.min(1, Math.max(0.6, (available - 4) / layout.width)) : 1;
  const scale = zoom ?? fitted;
  // Every kind but a mind map points its connectors; a note's link to what it explains has no arrowhead.
  const arrows = view.kind !== "mindmap";
  const marker = (connector: DiagramConnector): string | undefined => !arrows || connector.note === true ? undefined : `url(#${arrow}-${connector.tone ?? "neutral"})`;
  const labels = new Map(view.nodes.map((node) => [node.id, node.label]));
  const Connections = view.kind === "sequence" ? "ol" : "ul";
  return (
    <div className="planning-flow diagram-canvas" data-kind={view.kind} data-earlier={earlier ? "true" : undefined}>
      <div className="planning-flow__toolbar" role="group" aria-label="Zoom">
        <button type="button" aria-label="Zoom out" disabled={scale <= 0.4} onClick={() => setZoom(Math.max(0.4, Math.round((scale - 0.1) * 10) / 10))}>−</button>
        <span className="planning-flow__zoom" aria-live="polite">{Math.round(scale * 100)}%</span>
        <button type="button" aria-label="Zoom in" disabled={scale >= 1.5} onClick={() => setZoom(Math.min(1.5, Math.round((scale + 0.1) * 10) / 10))}>+</button>
        <button type="button" aria-pressed={zoom === undefined} onClick={() => setZoom(undefined)}>Fit</button>
      </div>
      <div ref={scroller} className="planning-flow__scroll diagram-canvas__scroll">
        <header className="diagram-canvas__header" title={view.summary}>
          <h2>{view.title}</h2>
          <p className="diagram-canvas__meta">
            <span className="diagram-canvas__cite">Diagrams/{view.name}</span>
            <span>Revision {view.revision}</span>
            <span>{view.savedBy === "agent" ? "Agent" : "You"}, {formatSaved(view.savedAt)}</span>
            {earlier && <span className="diagram-canvas__earlier">An earlier revision</span>}
          </p>
          {view.history !== undefined && view.history.length > 1 && onRevision !== undefined && (
            <RevisionTabs history={view.history} shown={view.revision} {...(latest === undefined ? {} : { latest })} onRevision={onRevision} />
          )}
          {view.summary !== undefined && <p className="sr-only">{view.summary}</p>}
          {layout.groups !== undefined && layout.groups.length > 0 && (
            <ul className="diagram-canvas__legend" aria-label="Groups">
              {layout.groups.map((group) => <li key={group.name} style={{ "--branch": `var(--o-branch-${group.branch})` } as CSSProperties}>{group.name}</li>)}
            </ul>
          )}
        </header>
        <div className="planning-flow__size" style={{ width: layout.width * scale, height: layout.height * scale }}>
          <div className="diagram-canvas__stage" role="group" aria-label={view.title}
            style={{ width: layout.width, height: layout.height, transform: `scale(${scale})`, transformOrigin: "0 0" }}>
            <svg className="diagram-canvas__svg" width={layout.width} height={layout.height} aria-hidden="true">
              {arrows && (
                <defs>
                  {TONES.map((tone) => (
                    <marker key={tone} id={`${arrow}-${tone}`} data-tone={tone} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                      <path d="M0,1 L9,5 L0,9 z" />
                    </marker>
                  ))}
                </defs>
              )}
              {layout.lifelines?.map((line) => <line key={line.key} className="diagram-lifeline" x1={line.x} y1={line.top} x2={line.x} y2={line.bottom} />)}
              {layout.connectors.map((connector) => (
                <path key={connector.key} className="diagram-edge" d={connector.path} data-loop={connector.loop === true ? "true" : undefined}
                  data-depth={connector.depth} data-style={connector.dashed === true ? "dashed" : undefined} data-tone={connector.tone}
                  data-note={connector.note === true ? "true" : undefined} markerEnd={marker(connector)}
                  style={connector.branch === undefined ? undefined : { stroke: `var(--o-branch-${connector.branch})` }} />
              ))}
              {view.kind !== "mindmap" && layout.boxes.map((box) => <DiagramShape key={box.id} box={box} kind={view.kind} />)}
              {layout.bars?.map((bar) => <rect key={bar.key} className="diagram-bar" x={bar.x - 3} y={bar.y} width={6} height={bar.h} rx={1.5}
                style={{ "--branch": `var(--o-branch-${bar.branch})` } as CSSProperties} />)}
            </svg>
            {layout.boxes.map((box) => <DiagramNode key={box.id} box={box} kind={view.kind} {...(onOpenCode === undefined ? {} : { onOpenCode })} />)}
            {layout.connectors.map((connector) => connector.label === undefined ? null : (
              <span key={connector.key} className="diagram-edge__label" data-tone={connector.tone} aria-hidden="true"
                style={{ left: connector.labelX, top: connector.labelY }}>{connector.label}</span>
            ))}
          </div>
        </div>
        {/* The drawing's connections, or a sequence's messages in order, as words for screen readers. */}
        <Connections className="sr-only" aria-label={view.kind === "sequence" ? "Messages" : view.kind === "mindmap" ? "Branches" : "Connections"}>
          {view.edges.map((edge, index) => <li key={`${index}:${edge.from}->${edge.to}`}>{connection(labels, view, edge)}</li>)}
        </Connections>
      </div>
    </div>
  );
}

/**
 * A node's outline, by what it is: a pill to start or end, a diamond to decide, a slanted box for input, a
 * folded note, a cylinder for a database, a pipe for a queue, a window for a client, a figure for a person, a
 * dashed card for what lies outside, and a card for a step or a service.
 */
function DiagramShape({ box, kind }: { readonly box: DiagramBox; readonly kind: ProjectDiagramKind }) {
  const { x, y, w, h } = box;
  const shape = box.node.shape ?? (kind === "flowchart" ? "step" : "service");
  const common = { className: "diagram-shape", "data-kind": kind, "data-shape": shape, "data-tone": box.node.tone ?? "neutral",
    ...(box.branch === undefined ? {} : { style: { "--branch": `var(--o-branch-${box.branch})` } as CSSProperties }) };
  const cap = DIAGRAM_CAP;
  switch (shape) {
    case "decision":
      return <polygon {...common} points={`${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`} />;
    case "input":
      return <polygon {...common} points={`${x + FLOWCHART_SLANT},${y} ${x + w},${y} ${x + w - FLOWCHART_SLANT},${y + h} ${x},${y + h}`} />;
    case "note":
      return <path {...common} d={`M${x},${y} H${x + w - 12} L${x + w},${y + 12} V${y + h} H${x} Z`} />;
    case "database":
      // Standing on end: the cylinder, and the near rim of its top.
      return (
        <g {...common}>
          <path d={`M${x},${y + cap} A${w / 2},${cap} 0 0 1 ${x + w},${y + cap} V${y + h - cap} A${w / 2},${cap} 0 0 1 ${x},${y + h - cap} Z`} />
          <path className="diagram-shape__rim" d={`M${x},${y + cap} A${w / 2},${cap} 0 0 0 ${x + w},${y + cap}`} />
        </g>
      );
    case "queue":
      // A pipe on its side: its outline, and the rim of its near end.
      return (
        <g {...common}>
          <path d={`M${x + cap},${y} H${x + w - cap} A${cap},${h / 2} 0 0 1 ${x + w - cap},${y + h} H${x + cap} A${cap},${h / 2} 0 0 1 ${x + cap},${y} Z`} />
          <path className="diagram-shape__rim" d={`M${x + w - cap},${y} A${cap},${h / 2} 0 0 0 ${x + w - cap},${y + h}`} />
        </g>
      );
    case "client":
      // A window: its title bar and three dots.
      return (
        <g {...common}>
          <rect x={x} y={y} width={w} height={h} rx={9} />
          <path className="diagram-shape__rim" d={`M${x},${y + DIAGRAM_BAR} H${x + w}`} />
          {[10, 17, 24].map((across) => <circle key={across} className="diagram-shape__dot" cx={x + across} cy={y + DIAGRAM_BAR / 2} r={2} />)}
        </g>
      );
    case "person":
      // A figure: a head over its body.
      return (
        <g {...common}>
          <rect x={x} y={y + DIAGRAM_HEAD} width={w} height={h - DIAGRAM_HEAD} rx={12} />
          <circle cx={x + w / 2} cy={y + 10} r={10} />
        </g>
      );
    default:
      return <rect {...common} x={x} y={y} width={w} height={h} rx={shape === "start" || shape === "end" ? h / 2 : kind === "flowchart" ? 10 : 12} />;
  }
}

/**
 * A node's words: over its outline, or as a mind map's branch. An architecture's component and a
 * sequence's participant also carry a badge in their color that shows what each is. A node that
 * points to a project file opens it in Code mode.
 */
function DiagramNode({ box, kind, onOpenCode }: { readonly box: DiagramBox; readonly kind: ProjectDiagramKind; readonly onOpenCode?: (ref: ProjectDiagramCodeRef) => void }) {
  const part = kind === "architecture" || kind === "sequence";
  const shape = kind === "flowchart" ? box.node.shape ?? "step" : part ? box.node.shape ?? "service" : undefined;
  const style = { left: box.x, top: box.y, width: box.w, height: box.h,
    ...(box.branch === undefined ? {} : { "--branch": `var(--o-branch-${box.branch})` }) } as CSSProperties;
  const attributes = { className: "diagram-node", style, "data-kind": kind, "data-shape": shape,
    "data-tone": box.node.tone, "data-depth": box.depth, "data-side": box.side };
  const glyph = part && shape !== "note" && shape !== "decision"
    ? <span className="diagram-node__badge"><PartGlyph shape={shape as Parameters<typeof PartGlyph>[0]["shape"]} /></span> : null;
  const text = <span className="diagram-node__text">{box.lines.map((line, index) => <span key={index} className="diagram-node__line">{line}</span>)}</span>;
  const ref = box.node.ref;
  const where = ref === undefined ? undefined : `${ref.path}${ref.line === undefined ? "" : `, line ${ref.line}`}`;
  if (ref !== undefined && onOpenCode !== undefined) {
    return (
      <button type="button" {...attributes} data-ref="true" title={`${box.node.label}\nOpen ${where} in Code mode`}
        aria-label={`${box.node.label}. Open ${where} in Code mode`} onClick={() => onOpenCode(ref)}>
        {glyph}{text}<CodeGlyph />
      </button>
    );
  }
  return <div {...attributes} title={where === undefined ? box.node.label : `${box.node.label}\n${where}`}>{glyph}{text}</div>;
}
