/**
 * ADR-315: project diagrams. A named flowchart, mind map, architecture or sequence diagram that
 * the Agent draws and Orchestra keeps with every revision, outside the repository. Each save
 * carries the whole bounded document, so a diagram's revision is its aggregate version and its
 * latest event is the diagram itself. These are pure transitions: callers persist, authorize
 * and name the actor. Orchestra validates and draws a diagram; it never writes one or starts
 * work from it.
 */
import type { CommittedDomainEvent, JsonObject } from "./platform-event.js";

export const PROJECT_DIAGRAM_EVENT_SCHEMA = "orchestra.project-diagram.transitioned.v1";
export const PROJECT_DIAGRAM_AGGREGATE_TYPE = "projectDiagram";

/** How big a diagram and a project's set of diagrams may grow. */
export const PROJECT_DIAGRAM_LIMITS = {
  diagrams: 50, nodes: 80, edges: 160, title: 80, summary: 280, label: 80, edgeLabel: 24, message: 48, group: 24, groups: 6,
  participants: 12, depth: 6, path: 240, line: 1_000_000,
} as const;

export const PROJECT_DIAGRAM_KINDS = ["flowchart", "mindmap", "architecture", "sequence"] as const;
export const PROJECT_DIAGRAM_SHAPES = ["start", "end", "step", "decision", "input", "note", "service", "client", "database", "queue", "external", "person"] as const;
export const PROJECT_DIAGRAM_TONES = ["neutral", "info", "positive", "warning", "danger"] as const;
export const PROJECT_DIAGRAM_EDGE_STYLES = ["solid", "dashed"] as const;

export type ProjectDiagramKind = typeof PROJECT_DIAGRAM_KINDS[number];
export type ProjectDiagramShape = typeof PROJECT_DIAGRAM_SHAPES[number];
export type ProjectDiagramTone = typeof PROJECT_DIAGRAM_TONES[number];
export type ProjectDiagramEdgeStyle = typeof PROJECT_DIAGRAM_EDGE_STYLES[number];

/**
 * The shapes each kind draws and its default, which is omitted. A flowchart has steps and may read or write a
 * database; an architecture has components and may branch at a decision; a sequence's participants are
 * components too; a mind map's ideas have no shape. Each shape draws its own outline.
 */
const KIND_SHAPES: Record<ProjectDiagramKind, { readonly shapes: readonly ProjectDiagramShape[]; readonly fallback?: ProjectDiagramShape }> = {
  flowchart: { shapes: ["start", "end", "step", "decision", "input", "database", "note"], fallback: "step" },
  mindmap: { shapes: [] },
  architecture: { shapes: ["service", "client", "database", "queue", "external", "person", "decision", "note"], fallback: "service" },
  sequence: { shapes: ["service", "client", "database", "queue", "external", "person"], fallback: "service" },
};

/** The shapes a kind of diagram draws, its default first. */
export const projectDiagramShapes = (kind: ProjectDiagramKind): readonly ProjectDiagramShape[] => {
  const { shapes, fallback } = KIND_SHAPES[kind];
  return fallback === undefined ? shapes : [fallback, ...shapes.filter((shape) => shape !== fallback)];
};

/** A project file and line that a node describes; the app opens it in Code mode. */
export interface ProjectDiagramCodeRef {
  readonly path: string;
  readonly line?: number;
}

/**
 * One box: a flowchart step, a mind map idea, an architecture component or a sequence
 * participant. A shape and a neutral tone are omitted when they are the kind's default. Only an
 * architecture's components take a `group`, such as Clients or Data, which gives them one color.
 */
export interface ProjectDiagramNode {
  readonly id: string;
  readonly label: string;
  readonly shape?: ProjectDiagramShape;
  readonly tone?: ProjectDiagramTone;
  readonly group?: string;
  readonly ref?: ProjectDiagramCodeRef;
}

/**
 * One connector, or in a sequence one message, in order from top to bottom. Every kind but a
 * mind map may label it ("Yes", "tool calls"), dash it (a reply, or a flow that does not wait)
 * and color it with a tone. A sequence's messages may repeat between the same two participants
 * and go from a participant to itself.
 */
export interface ProjectDiagramEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly style?: ProjectDiagramEdgeStyle;
  readonly tone?: ProjectDiagramTone;
}

/** The whole drawing: its kind, title, optional summary, nodes and edges. A mind map's first node is its topic. */
export interface ProjectDiagramDocument {
  readonly kind: ProjectDiagramKind;
  readonly title: string;
  readonly summary?: string;
  readonly nodes: readonly ProjectDiagramNode[];
  readonly edges: readonly ProjectDiagramEdge[];
}

/** The human or the Agent that saved or removed a diagram. */
export interface ProjectDiagramActor {
  readonly kind: "human" | "agent";
  readonly id: string;
}

/** A diagram at one revision; `document` is absent once it is removed. */
export interface ProjectDiagramState {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly name: string;
  readonly version: number;
  readonly document?: ProjectDiagramDocument;
  readonly savedAt: string;
  readonly savedBy: ProjectDiagramActor;
  readonly createdAt: string;
}

export type ProjectDiagramAction = "saved" | "removed";

/** One committed change: the action and the diagram's full next state. */
export interface ProjectDiagramTransition {
  readonly type: typeof PROJECT_DIAGRAM_EVENT_SCHEMA;
  readonly action: ProjectDiagramAction;
  readonly previousVersion: number;
  readonly state: ProjectDiagramState;
}

/** A refused diagram or command, with a stable code that names the problem. */
export class ProjectDiagramError extends Error {
  override readonly name = "ProjectDiagramError";

  /** Carries a stable reason code, such as DIAGRAM_EDGE_NODE_UNKNOWN. */
  constructor(readonly code: string) {
    super(code);
  }
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const TEXT = /^[^\s\u0000-\u001f\u007f](?:[^\u0000-\u001f\u007f]*[^\s\u0000-\u001f\u007f])?$/u;
// A project-relative path: forward slashes, no empty, dot or dot-dot segment, no drive or scheme.
const PATH_SEGMENT = /^(?!\.{1,2}$)[^/\\:*?"<>|\u0000-\u001f\u007f]+$/u;

/** A diagram's name, cited as `Diagrams/<name>`: lowercase letters, digits and dashes. */
export function parseProjectDiagramName(value: unknown): string {
  if (typeof value !== "string" || !NAME.test(value)) throw new ProjectDiagramError("DIAGRAM_NAME_INVALID");
  return value;
}

/** The aggregate that holds one project's diagram of that name. */
export function projectDiagramAggregateId(projectId: string, name: string): string {
  return `project-diagram:${projectId}:${name}`;
}

/** Validates one diagram and returns it in canonical form: trimmed text, and defaults omitted. */
export function parseProjectDiagramDocument(value: unknown): ProjectDiagramDocument {
  const input = record(value, "DIAGRAM_INVALID");
  only(input, ["kind", "title", "summary", "nodes", "edges"]);
  const kind = input["kind"];
  if (!PROJECT_DIAGRAM_KINDS.includes(kind as ProjectDiagramKind)) throw new ProjectDiagramError("DIAGRAM_KIND_INVALID");
  const mindmap = kind === "mindmap";
  const sequence = kind === "sequence";
  const { shapes, fallback } = KIND_SHAPES[kind as ProjectDiagramKind];
  const title = text(input["title"], PROJECT_DIAGRAM_LIMITS.title, "DIAGRAM_TITLE_INVALID");
  const summary = input["summary"] === undefined ? undefined : text(input["summary"], PROJECT_DIAGRAM_LIMITS.summary, "DIAGRAM_SUMMARY_INVALID");
  const nodesValue = input["nodes"];
  if (!Array.isArray(nodesValue) || nodesValue.length === 0) throw new ProjectDiagramError("DIAGRAM_NODES_INVALID");
  if (nodesValue.length > PROJECT_DIAGRAM_LIMITS.nodes) throw new ProjectDiagramError("DIAGRAM_NODE_LIMIT");
  // A sequence's participants stand side by side, so only a dozen fit.
  if (sequence && nodesValue.length > PROJECT_DIAGRAM_LIMITS.participants) throw new ProjectDiagramError("DIAGRAM_PARTICIPANT_LIMIT");
  const ids = new Set<string>();
  const groups = new Set<string>();
  const nodes = nodesValue.map((value): ProjectDiagramNode => {
    const node = record(value, "DIAGRAM_NODE_INVALID");
    only(node, ["id", "label", "shape", "tone", "group", "ref"]);
    const id = node["id"];
    if (typeof id !== "string" || !NAME.test(id)) throw new ProjectDiagramError("DIAGRAM_NODE_ID_INVALID");
    if (ids.has(id)) throw new ProjectDiagramError("DIAGRAM_NODE_DUPLICATE");
    ids.add(id);
    const label = text(node["label"], PROJECT_DIAGRAM_LIMITS.label, "DIAGRAM_LABEL_INVALID");
    const shape = node["shape"];
    // Each kind draws its own shapes; a mind map is ideas around a topic and has none.
    if (shape !== undefined && !shapes.includes(shape as ProjectDiagramShape)) throw new ProjectDiagramError("DIAGRAM_SHAPE_INVALID");
    const tone = node["tone"];
    if (tone !== undefined && !PROJECT_DIAGRAM_TONES.includes(tone as ProjectDiagramTone)) throw new ProjectDiagramError("DIAGRAM_TONE_INVALID");
    // Only an architecture colors its components by group, and six colors are all there are.
    const group = node["group"] === undefined ? undefined : text(node["group"], PROJECT_DIAGRAM_LIMITS.group, "DIAGRAM_GROUP_INVALID");
    if (group !== undefined && kind !== "architecture") throw new ProjectDiagramError("DIAGRAM_GROUP_INVALID");
    if (group !== undefined) groups.add(group);
    if (groups.size > PROJECT_DIAGRAM_LIMITS.groups) throw new ProjectDiagramError("DIAGRAM_GROUP_LIMIT");
    const ref = node["ref"] === undefined ? undefined : codeRef(node["ref"]);
    return { id, label, ...(shape === undefined || shape === fallback ? {} : { shape: shape as ProjectDiagramShape }),
      ...(tone === undefined || tone === "neutral" ? {} : { tone: tone as ProjectDiagramTone }),
      ...(group === undefined ? {} : { group }), ...(ref === undefined ? {} : { ref }) };
  });
  const edgesValue = input["edges"] ?? [];
  if (!Array.isArray(edgesValue)) throw new ProjectDiagramError("DIAGRAM_EDGES_INVALID");
  if (edgesValue.length > PROJECT_DIAGRAM_LIMITS.edges) throw new ProjectDiagramError("DIAGRAM_EDGE_LIMIT");
  const pairs = new Set<string>();
  const edges = edgesValue.map((value): ProjectDiagramEdge => {
    const edge = record(value, "DIAGRAM_EDGE_INVALID");
    only(edge, ["from", "to", "label", "style", "tone"]);
    const from = edge["from"], to = edge["to"];
    if (typeof from !== "string" || typeof to !== "string" || !ids.has(from) || !ids.has(to)) throw new ProjectDiagramError("DIAGRAM_EDGE_NODE_UNKNOWN");
    // A sequence's messages are events in time: a participant may message itself, and the same two may talk again.
    if (from === to && !sequence) throw new ProjectDiagramError("DIAGRAM_EDGE_SELF");
    const pair = `${from}\u0000${to}`;
    if (pairs.has(pair) && !sequence) throw new ProjectDiagramError("DIAGRAM_EDGE_DUPLICATE");
    pairs.add(pair);
    // A mind map's branches carry no words, dashes or colors of their own.
    if (mindmap && (edge["label"] !== undefined || edge["style"] !== undefined || edge["tone"] !== undefined)) {
      throw new ProjectDiagramError(edge["label"] !== undefined ? "DIAGRAM_EDGE_LABEL_INVALID" : edge["style"] !== undefined ? "DIAGRAM_EDGE_STYLE_INVALID" : "DIAGRAM_EDGE_TONE_INVALID");
    }
    const label = edge["label"] === undefined ? undefined
      : text(edge["label"], sequence ? PROJECT_DIAGRAM_LIMITS.message : PROJECT_DIAGRAM_LIMITS.edgeLabel, "DIAGRAM_EDGE_LABEL_INVALID");
    const style = edge["style"];
    if (style !== undefined && !PROJECT_DIAGRAM_EDGE_STYLES.includes(style as ProjectDiagramEdgeStyle)) throw new ProjectDiagramError("DIAGRAM_EDGE_STYLE_INVALID");
    const tone = edge["tone"];
    if (tone !== undefined && !PROJECT_DIAGRAM_TONES.includes(tone as ProjectDiagramTone)) throw new ProjectDiagramError("DIAGRAM_EDGE_TONE_INVALID");
    return { from, to, ...(label === undefined ? {} : { label }), ...(style === undefined || style === "solid" ? {} : { style: style as ProjectDiagramEdgeStyle }),
      ...(tone === undefined || tone === "neutral" ? {} : { tone: tone as ProjectDiagramTone }) };
  });
  if (mindmap) assertMindMapTree(nodes, edges);
  return { kind: kind as ProjectDiagramKind, title, ...(summary === undefined ? {} : { summary }), nodes, edges };
}

/** Creates a diagram, re-creates a removed one, or replaces it as its next revision. */
export function saveProjectDiagram(current: ProjectDiagramState | undefined, input: {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly name: string;
  readonly document: ProjectDiagramDocument;
  readonly actor: ProjectDiagramActor;
  readonly at: string;
}): ProjectDiagramTransition {
  const previousVersion = current?.version ?? 0;
  return { type: PROJECT_DIAGRAM_EVENT_SCHEMA, action: "saved", previousVersion, state: {
    aggregateId: input.aggregateId, tenantId: input.tenantId, projectId: input.projectId, name: input.name, version: previousVersion + 1,
    document: input.document, savedAt: input.at, savedBy: { kind: input.actor.kind, id: input.actor.id },
    // A diagram removed and drawn again starts anew.
    createdAt: current?.document === undefined ? input.at : current.createdAt,
  } };
}

/** Removes a diagram; its earlier revisions stay in the record. */
export function removeProjectDiagram(current: ProjectDiagramState | undefined, input: { readonly actor: ProjectDiagramActor; readonly at: string }): ProjectDiagramTransition {
  if (current?.document === undefined) throw new ProjectDiagramError("DIAGRAM_NOT_FOUND");
  const { document: _removed, ...rest } = current;
  return { type: PROJECT_DIAGRAM_EVENT_SCHEMA, action: "removed", previousVersion: current.version,
    state: { ...rest, version: current.version + 1, savedAt: input.at, savedBy: { kind: input.actor.kind, id: input.actor.id } } };
}

/** Rebuilds a diagram from its events, each of which carries the full state. */
export function replayProjectDiagram(events: readonly Pick<CommittedDomainEvent, "schema" | "payload">[]): ProjectDiagramState {
  if (events.length === 0) throw new ProjectDiagramError("DIAGRAM_NOT_FOUND");
  let state: ProjectDiagramState | undefined;
  for (const event of events) {
    const payload = event.payload as { readonly action?: unknown; readonly state?: ProjectDiagramState };
    if (event.schema !== PROJECT_DIAGRAM_EVENT_SCHEMA || (payload.action !== "saved" && payload.action !== "removed") || payload.state === undefined) {
      throw new ProjectDiagramError("DIAGRAM_EVENT_INVALID");
    }
    if (state !== undefined && payload.state.version !== state.version + 1) throw new ProjectDiagramError("DIAGRAM_EVENT_INVALID");
    state = payload.state;
  }
  return state!;
}

/** The event payload of one transition. */
export function projectDiagramPayload(value: ProjectDiagramTransition): JsonObject {
  return { action: value.action, state: JSON.parse(JSON.stringify(value.state)) as JsonObject };
}

/** A project's current diagrams from the newest event of each, newest first; removed ones are gone. */
export function latestProjectDiagrams(events: readonly CommittedDomainEvent[], projectId: string): readonly ProjectDiagramState[] {
  const latest = new Map<string, ProjectDiagramState>();
  for (const event of events) {
    if (event.aggregate.type !== PROJECT_DIAGRAM_AGGREGATE_TYPE || event.schema !== PROJECT_DIAGRAM_EVENT_SCHEMA) continue;
    const state = (event.payload as { readonly state?: ProjectDiagramState }).state;
    if (state?.projectId !== projectId) continue;
    const known = latest.get(state.aggregateId);
    if (known === undefined || state.version > known.version) latest.set(state.aggregateId, state);
  }
  return [...latest.values()].filter(({ document }) => document !== undefined)
    .sort((left, right) => right.savedAt.localeCompare(left.savedAt) || left.name.localeCompare(right.name));
}

/** A mind map is one tree: the first node is its topic, every other node has one parent, and it is at most six levels deep. */
function assertMindMapTree(nodes: readonly ProjectDiagramNode[], edges: readonly ProjectDiagramEdge[]): void {
  const parent = new Map<string, string>();
  for (const { from, to } of edges) {
    if (to === nodes[0]!.id || parent.has(to)) throw new ProjectDiagramError("DIAGRAM_MINDMAP_NOT_A_TREE");
    parent.set(to, from);
  }
  for (const node of nodes.slice(1)) {
    // Walk up to the topic; a node that never reaches it is detached or in a cycle.
    let depth = 0;
    for (let at: string | undefined = node.id; at !== nodes[0]!.id; at = parent.get(at)) {
      if (at === undefined || depth > nodes.length) throw new ProjectDiagramError("DIAGRAM_MINDMAP_NOT_A_TREE");
      depth += 1;
    }
    if (depth > PROJECT_DIAGRAM_LIMITS.depth) throw new ProjectDiagramError("DIAGRAM_MINDMAP_TOO_DEEP");
  }
}

/** A code pointer: a project-relative path and an optional line. */
function codeRef(value: unknown): ProjectDiagramCodeRef {
  const input = record(value, "DIAGRAM_REF_INVALID");
  only(input, ["path", "line"], "DIAGRAM_REF_INVALID");
  const path = input["path"];
  if (typeof path !== "string" || path.length === 0 || path.length > PROJECT_DIAGRAM_LIMITS.path ||
      !path.split("/").every((segment) => PATH_SEGMENT.test(segment))) throw new ProjectDiagramError("DIAGRAM_REF_INVALID");
  const line = input["line"];
  if (line !== undefined && (!Number.isSafeInteger(line) || (line as number) < 1 || (line as number) > PROJECT_DIAGRAM_LIMITS.line)) {
    throw new ProjectDiagramError("DIAGRAM_REF_INVALID");
  }
  return { path, ...(line === undefined ? {} : { line: line as number }) };
}

/** Bounded one-line text, trimmed. */
function text(value: unknown, max: number, code: string): string {
  if (typeof value !== "string") throw new ProjectDiagramError(code);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max || !TEXT.test(trimmed)) throw new ProjectDiagramError(code);
  return trimmed;
}

/** A plain object. */
function record(value: unknown, code: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ProjectDiagramError(code);
  return value as Record<string, unknown>;
}

/** Refuses fields the document does not define. */
function only(value: Record<string, unknown>, keys: readonly string[], code = "DIAGRAM_FIELD_UNKNOWN"): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new ProjectDiagramError(code);
}
