/**
 * ADR-315/UI-172: lays out a project diagram for drawing. A flowchart runs top to bottom in
 * layers: a decision branches to the side, a long connector keeps its own lane, and a step that
 * goes back to an earlier one is drawn up the right-hand side. An architecture runs the same
 * layers left to right: clients and people first, stores and outside systems last, and each
 * box's connectors in a lane of their own between two columns; each component takes its shape's
 * outline, and a decision is a diamond. A mind map spreads from its topic
 * to both sides, each first-level branch in its own color. A sequence stands its participants
 * side by side and draws its messages down their lifelines in order. Pure and deterministic: the
 * same diagram always draws the same way, and nothing here changes what the Agent drew.
 */
import type { ProjectDiagramView, ProjectDiagramViewEdge, ProjectDiagramViewNode } from "../core/project-diagrams.js";

/** One node's box, in canvas pixels, and its label broken into the lines drawn. */
export interface DiagramBox {
  readonly id: string;
  readonly node: ProjectDiagramViewNode;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly lines: readonly string[];
  /** Mind map: the distance from the topic (0). */
  readonly depth?: number;
  /** Mind map: the first-level branch it grows from; architecture: its group's color; sequence: its participant's (1 to 6). */
  readonly branch?: number;
  readonly side?: "left" | "right";
}

/** A connector's color, when the Agent gave it one. */
export type DiagramTone = Exclude<ProjectDiagramViewEdge["tone"], "neutral" | undefined>;

/** One connector as an SVG path, with where its label sits. */
export interface DiagramConnector {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly path: string;
  readonly label?: string;
  readonly labelX?: number;
  readonly labelY?: number;
  /** A flowchart connector back to an earlier step. */
  readonly loop?: boolean;
  /** Mind map: the branch color and how deep the connector reaches. */
  readonly branch?: number;
  readonly depth?: number;
  /** Drawn dashed: a sequence's reply, or a flow that does not wait. */
  readonly dashed?: boolean;
  readonly tone?: DiagramTone;
  /** A note's link to what it explains: dotted, without an arrowhead. */
  readonly note?: boolean;
}

/** A sequence participant's lifeline. */
export interface DiagramLifeline {
  readonly key: string;
  readonly x: number;
  readonly top: number;
  readonly bottom: number;
}

/** Where a sequence's message leaves or reaches a lifeline, in that participant's color. */
export interface DiagramBar {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly h: number;
  readonly branch: number;
}

export interface DiagramLayout {
  readonly width: number;
  readonly height: number;
  readonly boxes: readonly DiagramBox[];
  readonly connectors: readonly DiagramConnector[];
  /** Sequence: each participant's lifeline and the bars where its messages leave and arrive. */
  readonly lifelines?: readonly DiagramLifeline[];
  readonly bars?: readonly DiagramBar[];
  /** Architecture: its groups in the order they first appear, each with its color. */
  readonly groups?: readonly { readonly name: string; readonly branch: number }[];
}

/** First-level branches and architecture groups take these colors in turn, as the plan's phases do. */
export const DIAGRAM_BRANCHES = 6;

type Point = readonly [number, number];

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const NARROW = new Set([..."iljtfr.,;:'!|()[] "]);
const WIDE = new Set([..."mwMW@%"]);

/** An estimate of a label's width in pixels, slightly generous so drawn text stays inside its box. */
export function textWidth(text: string, size: number, weight = 1): number {
  let em = 0;
  for (const character of text) {
    em += NARROW.has(character) ? 0.3 : WIDE.has(character) ? 0.86 : character >= "A" && character <= "Z" ? 0.68 : 0.55;
  }
  return em * size * weight;
}

/** Break a label into at most `maxLines` lines of `maxWidth`; what does not fit ends in an ellipsis. */
export function wrapLabel(label: string, maxWidth: number, maxLines: number, size: number, weight = 1): string[] {
  const fit = (text: string): string => {
    if (textWidth(text, size, weight) <= maxWidth) return text;
    let cut = text;
    while (cut.length > 1 && textWidth(`${cut}…`, size, weight) > maxWidth) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}…`;
  };
  const lines: string[] = [];
  let line = "";
  for (const word of label.split(/\s+/u).filter((part) => part !== "")) {
    const next = line === "" ? word : `${line} ${word}`;
    if (line !== "" && textWidth(next, size, weight) > maxWidth) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line !== "") lines.push(line);
  if (lines.length === 0) return [""];
  if (lines.length > maxLines) return [...lines.slice(0, maxLines - 1).map(fit), fit(lines.slice(maxLines - 1).join(" "))];
  return lines.map(fit);
}

/** A polyline without repeated points or middle points on a straight run. */
function simplify(input: readonly Point[]): Point[] {
  const points: Point[] = [];
  for (const point of input) {
    const last = points.at(-1);
    if (last !== undefined && Math.abs(last[0] - point[0]) < 0.5 && Math.abs(last[1] - point[1]) < 0.5) continue;
    const before = points.at(-2);
    if (before !== undefined && last !== undefined &&
      ((Math.abs(before[0] - last[0]) < 0.5 && Math.abs(last[0] - point[0]) < 0.5) ||
       (Math.abs(before[1] - last[1]) < 0.5 && Math.abs(last[1] - point[1]) < 0.5))) points.pop();
    points.push(point);
  }
  return points;
}

/** Draw a polyline with rounded corners, as a flowchart's elbow connectors run. */
function roundedPath(points: readonly Point[]): string {
  const round = (value: number) => Math.round(value * 10) / 10;
  const at = ([x, y]: Point) => `${round(x)},${round(y)}`;
  let path = `M${at(points[0]!)}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const [previous, corner, next] = [points[index - 1]!, points[index]!, points[index + 1]!];
    const radius = Math.min(10, Math.hypot(corner[0] - previous[0], corner[1] - previous[1]) / 2,
      Math.hypot(next[0] - corner[0], next[1] - corner[1]) / 2);
    const toward = (from: Point, to: Point): Point => {
      const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
      return [from[0] + (to[0] - from[0]) / length * radius, from[1] + (to[1] - from[1]) / length * radius];
    };
    path += ` L${at(toward(corner, previous))} Q${at(corner)} ${at(toward(corner, next))}`;
  }
  return points.length > 1 ? `${path} L${at(points.at(-1)!)}` : path;
}

/** The point halfway along a polyline, where a connector's label sits when nothing better applies. */
function midpoint(points: readonly Point[]): Point {
  const lengths = points.slice(1).map((point, index) => Math.hypot(point[0] - points[index]![0], point[1] - points[index]![1]));
  let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
  for (const [index, length] of lengths.entries()) {
    if (remaining <= length && length > 0) {
      const [from, to] = [points[index]!, points[index + 1]!];
      return [from[0] + (to[0] - from[0]) * remaining / length, from[1] + (to[1] - from[1]) * remaining / length];
    }
    remaining -= length;
  }
  return points[0]!;
}

/** A straight run of a connector. */
interface Run {
  readonly from: Point;
  readonly to: Point;
  readonly length: number;
}

/** Whether a run is horizontal. */
const level = (run: Run): boolean => Math.abs(run.from[1] - run.to[1]) < 0.5;

/** Whether two runs lie on one line and overlap there, so a label on one would sit on both. */
function overlapping(a: Run, b: Run): boolean {
  if (level(a) !== level(b)) return false;
  const [along, across] = level(a) ? [0, 1] as const : [1, 0] as const;
  if (Math.abs(a.from[across] - b.from[across]) > 1) return false;
  const low = Math.max(Math.min(a.from[along], a.to[along]), Math.min(b.from[along], b.to[along]));
  const high = Math.min(Math.max(a.from[along], a.to[along]), Math.max(b.from[along], b.to[along]));
  return high - low > 4;
}

/**
 * Puts each connector's label on the longest run it has to itself, clear of the boxes and of the
 * labels placed before it; failing that, on its longest run.
 */
function placeLabels(labels: readonly (string | undefined)[], routes: readonly (readonly Point[])[], boxes: readonly DiagramBox[]): (Point | undefined)[] {
  const runs = routes.map((points) => points.slice(1).map((to, index): Run => {
    const from = points[index]!;
    return { from, to, length: Math.hypot(to[0] - from[0], to[1] - from[1]) };
  }));
  const taken = boxes.map((box) => ({ left: box.x, top: box.y, right: box.x + box.w, bottom: box.y + box.h }));
  return labels.map((label, index) => {
    if (label === undefined) return undefined;
    const [w, h] = [labelWidth(label), 18];
    const middle = (run: Run): Point => [(run.from[0] + run.to[0]) / 2, (run.from[1] + run.to[1]) / 2];
    const clear = ([x, y]: Point): boolean => !taken.some((area) => x - w / 2 < area.right && area.left < x + w / 2 && y - h / 2 < area.bottom && area.top < y + h / 2);
    const candidates = runs[index]!.map((run) => ({ run, alone: !runs.some((others, other) => other !== index && others.some((one) => overlapping(run, one))) }))
      .sort((a, b) => Number(b.alone) - Number(a.alone) || b.run.length - a.run.length);
    const chosen = candidates.find(({ run }) => run.length >= (level(run) ? w : h) + 12 && clear(middle(run))) ?? candidates[0]!;
    const spot = middle(chosen.run);
    taken.push({ left: spot[0] - w / 2, top: spot[1] - h / 2, right: spot[0] + w / 2, bottom: spot[1] + h / 2 });
    return spot;
  });
}

/** How strongly a main line pulls its steps into one column, against 1 for any other connector. */
const MAIN_LINE = 12;

/** How far an input's parallelogram leans. */
export const FLOWCHART_SLANT = 14;

/**
 * Each shape draws its own outline, which takes room beyond its words: a database's and a queue's round caps,
 * a client's title bar and a person's head.
 */
export const DIAGRAM_CAP = 8;
export const DIAGRAM_BAR = 14;
export const DIAGRAM_HEAD = 14;

/** The room a shape's outline takes beyond a card around the same words. */
function outlineRoom(shape: ProjectDiagramViewNode["shape"]): { readonly w: number; readonly h: number } {
  switch (shape) {
    case "database": return { w: 0, h: DIAGRAM_CAP * 2 };
    case "queue": return { w: DIAGRAM_CAP * 3, h: 0 };
    case "client": return { w: 0, h: DIAGRAM_BAR };
    case "person": return { w: 0, h: DIAGRAM_HEAD };
    default: return { w: 0, h: 0 };
  }
}

/** How a layered diagram is spaced: along its flow between layers, and across it between boxes, waypoints and loops. */
interface LayeredSpace {
  readonly pad: number;
  readonly rankGap: number;
  readonly gap: number;
  readonly laneGap: number;
  readonly dummyGap: number;
  readonly loopGap: number;
  readonly loopLane: number;
}

const FLOW = { pad: 32, rankGap: 58, gap: 44, laneGap: 20, dummyGap: 14, loopGap: 30, loopLane: 18, line: 18, size: 13, slant: FLOWCHART_SLANT } as const;
const SYSTEM = { pad: 32, rankGap: 84, gap: 22, laneGap: 16, dummyGap: 10, loopGap: 26, loopLane: 14, line: 17, size: 13, wrap: 128 } as const;

/** A card's room around its words: its padding, its badge and the gap after it. */
const CARD_CHROME = 58;
/** A card's words are bold, so they measure wider. */
const CARD_WEIGHT = 1.12;

/** A connector label's pill width. */
const labelWidth = (label: string): number => textWidth(label, 11, 1.05) + 16;

/** A decision's diamond, wide enough for its words in its middle. */
function diamondBox(label: string, size: number, line: number, weight: number): { readonly w: number; readonly h: number; readonly lines: string[] } {
  const lines = wrapLabel(label, 124, 3, size, weight);
  const text = Math.max(...lines.map((entry) => textWidth(entry, size, weight)));
  const h = clamp(lines.length * line * 1.7 + 30, 72, 140);
  return { w: clamp((text + 22) / (1 - (lines.length * line) / h), 132, 264), h, lines };
}

/** A flowchart node's size by shape; a decision is a diamond wide enough for its words, and a database's caps take room. */
function flowchartBox(node: ProjectDiagramViewNode): { readonly w: number; readonly h: number; readonly lines: string[] } {
  const shape = node.shape ?? "step";
  if (shape === "decision") return diamondBox(node.label, FLOW.size, FLOW.line, 1.04);
  const terminal = shape === "start" || shape === "end";
  const lines = wrapLabel(node.label, 180, 3, FLOW.size, terminal ? 1.04 : 1);
  const text = Math.max(...lines.map((line) => textWidth(line, FLOW.size, terminal ? 1.04 : 1)));
  const padding = shape === "input" ? 34 : terminal ? 24 : 18;
  return { w: clamp(text + padding * 2, terminal ? 112 : 128, 240), h: lines.length * FLOW.line + 22 + outlineRoom(shape).h, lines };
}

/**
 * An architecture component's size: its badge and words on one or two lines, with room for its
 * outline; a note wraps further, and a decision is a diamond.
 */
function componentBox(node: ProjectDiagramViewNode): { readonly w: number; readonly h: number; readonly lines: string[] } {
  if (node.shape === "note") {
    const lines = wrapLabel(node.label, 150, 4, 12);
    return { w: clamp(Math.max(...lines.map((line) => textWidth(line, 12))) + 30, 120, 184), h: lines.length * 16 + 22, lines };
  }
  if (node.shape === "decision") return diamondBox(node.label, SYSTEM.size, SYSTEM.line, CARD_WEIGHT);
  const lines = wrapLabel(node.label, SYSTEM.wrap, 2, SYSTEM.size, CARD_WEIGHT);
  const text = Math.max(...lines.map((line) => textWidth(line, SYSTEM.size, CARD_WEIGHT)));
  const room = outlineRoom(node.shape ?? "service");
  return { w: clamp(text + CARD_CHROME, 112, 212) + room.w, h: Math.max(40, lines.length * SYSTEM.line + 20) + room.h, lines };
}

/** A node in the layered drawing: a box, or a waypoint that carries a long connector through a layer. */
interface Layered {
  readonly key: string;
  readonly node?: ProjectDiagramViewNode;
  /** Across the flow. */
  readonly w: number;
  /** Along the flow. */
  readonly h: number;
  /** A decision's room beside a passing connector for its answers' labels. */
  readonly room: number;
  readonly lines: readonly string[];
  rank: number;
  order: number;
  x: number;
  readonly ups: { readonly item: Layered; readonly weight: number }[];
  readonly downs: { readonly item: Layered; readonly weight: number }[];
}

/**
 * Places one layer's items as close to where their neighbors want them as their widths allow:
 * the weighted least-squares placement under the ordering, solved exactly by pooling adjacent
 * violators.
 */
function placeLayer(items: readonly Layered[], desired: readonly number[], weights: readonly number[], space: LayeredSpace): void {
  const offsets: number[] = [0];
  for (let index = 1; index < items.length; index += 1) {
    const [left, right] = [items[index - 1]!, items[index]!];
    const gap = left.node !== undefined && right.node !== undefined ? space.gap
      : left.node === undefined && right.node === undefined ? space.dummyGap : space.laneGap + left.room + right.room;
    offsets.push(offsets[index - 1]! + (left.w + right.w) / 2 + gap);
  }
  const blocks: { value: number; weight: number; count: number }[] = [];
  for (const [index, target] of desired.entries()) {
    blocks.push({ value: target - offsets[index]!, weight: weights[index]!, count: 1 });
    while (blocks.length > 1 && blocks.at(-2)!.value > blocks.at(-1)!.value) {
      const last = blocks.pop()!;
      const previous = blocks.at(-1)!;
      previous.value = (previous.value * previous.weight + last.value * last.weight) / (previous.weight + last.weight);
      previous.weight += last.weight;
      previous.count += last.count;
    }
  }
  let index = 0;
  for (const block of blocks) {
    for (let step = 0; step < block.count; step += 1, index += 1) items[index]!.x = block.value + offsets[index]!;
  }
}

/** Count connector crossings between neighboring layers, to keep the ordering with the fewest. */
function crossings(layers: readonly (readonly Layered[])[]): number {
  let total = 0;
  for (const layer of layers) {
    const segments = layer.flatMap((item) => item.downs.map(({ item: below }) => [item.order, below.order] as const));
    for (let first = 0; first < segments.length; first += 1) {
      for (let second = first + 1; second < segments.length; second += 1) {
        const [a, b] = [segments[first]!, segments[second]!];
        if ((a[0] - b[0]) * (a[1] - b[1]) < 0) total += 1;
      }
    }
  }
  return total;
}

/** How a kind of layered diagram grows, sizes its boxes and routes its connectors. */
interface LayeredSpec {
  /** A flowchart runs down the page; an architecture runs across it. */
  readonly direction: "down" | "right";
  readonly space: LayeredSpace;
  readonly size: (node: ProjectDiagramViewNode) => { readonly w: number; readonly h: number; readonly lines: string[] };
  /** Whether an entry point stays in the first layer; any other sits just before the first node it leads to. */
  readonly first: (node: ProjectDiagramViewNode, start: boolean) => boolean;
  /** Whether a node that leads nowhere moves to the last layer. */
  readonly last: (node: ProjectDiagramViewNode) => boolean;
  /** Whether each box's connectors keep a lane of their own between two layers. */
  readonly lanes: boolean;
}

const FLOWCHART: LayeredSpec = { direction: "down", space: FLOW, size: flowchartBox, first: (_node, start) => start, last: () => false, lanes: false };
const ARCHITECTURE: LayeredSpec = {
  direction: "right", space: SYSTEM, size: componentBox, lanes: true,
  // Clients and people are the way in, on the left; stores and outside systems line up on the right.
  first: (node, start) => start || node.shape === "client" || node.shape === "person",
  last: (node) => node.shape === "database" || node.shape === "queue" || node.shape === "external",
};

/** Lay out a flowchart top to bottom, or an architecture left to right, in layers. */
function layoutLayered(view: ProjectDiagramView, spec: LayeredSpec): DiagramLayout {
  const { space } = spec;
  const nodes = view.nodes;
  if (nodes.length === 0) return { width: space.pad * 2, height: space.pad * 2, boxes: [], connectors: [] };
  const position = new Map(nodes.map((node, index) => [node.id, index]));
  const edges = view.edges.filter((edge) => position.has(edge.from) && position.has(edge.to) && edge.from !== edge.to)
    .map((edge, index) => ({ ...edge, index }));
  const outgoing = new Map(nodes.map((node) => [node.id, edges.filter((edge) => edge.from === node.id)]));
  const incoming = new Map(nodes.map((node) => [node.id, edges.filter((edge) => edge.to === node.id).length]));

  // A connector to a step still on the walk from the start goes back: it is drawn as a loop, not a layer.
  const back = new Set<number>();
  const state = new Map<string, "open" | "done">();
  const visit = (id: string): void => {
    state.set(id, "open");
    for (const edge of outgoing.get(id)!) {
      const seen = state.get(edge.to);
      if (seen === "open") back.add(edge.index);
      else if (seen === undefined) visit(edge.to);
    }
    state.set(id, "done");
  };
  const starts = [...nodes.filter((node) => node.shape === "start"), ...nodes.filter((node) => incoming.get(node.id) === 0), ...nodes];
  for (const node of starts) if (!state.has(node.id)) visit(node.id);
  const forward = edges.filter((edge) => !back.has(edge.index));

  // Each step sits one layer below the lowest step that leads to it.
  const rank = new Map<string, number>();
  const pending = new Map(nodes.map((node) => [node.id, forward.filter((edge) => edge.to === node.id).length]));
  const ready = nodes.filter((node) => pending.get(node.id) === 0).map((node) => node.id);
  for (const id of ready) rank.set(id, 0);
  while (ready.length > 0) {
    ready.sort((a, b) => position.get(a)! - position.get(b)!);
    const id = ready.shift()!;
    for (const edge of forward.filter((candidate) => candidate.from === id)) {
      rank.set(edge.to, Math.max(rank.get(edge.to) ?? 0, rank.get(id)! + 1));
      pending.set(edge.to, pending.get(edge.to)! - 1);
      if (pending.get(edge.to) === 0) ready.push(edge.to);
    }
  }
  // Some ends line up in the last layer, as an architecture's stores do.
  const deepest = Math.max(0, ...rank.values());
  for (const node of nodes) {
    if (spec.last(node) && outgoing.get(node.id)!.length === 0 && incoming.get(node.id)! > 0) rank.set(node.id, deepest);
  }
  // A later entry point sits just above the first step it leads to, rather than at the top.
  const first = starts[0]!.id;
  for (const node of nodes) {
    const next = forward.filter((edge) => edge.from === node.id).map((edge) => rank.get(edge.to)!);
    if (!spec.first(node, node.id === first) && forward.every((edge) => edge.to !== node.id) && next.length > 0) rank.set(node.id, Math.min(...next) - 1);
  }

  // Layers of boxes, with a waypoint wherever a connector crosses a layer. Sizes run across and along the flow.
  const items = new Map<string, Layered>();
  for (const node of nodes) {
    const drawn = spec.size(node);
    const box = spec.direction === "down" ? drawn : { w: drawn.h, h: drawn.w, lines: drawn.lines };
    // A flowchart's decision makes room beside it for its answers; an architecture's labels find their own runs.
    const answers = node.shape === "decision" && spec.direction === "down"
      ? outgoing.get(node.id)!.flatMap((edge) => edge.label === undefined ? [] : [labelWidth(edge.label)]) : [];
    items.set(node.id, { key: node.id, node, ...box, room: answers.length === 0 ? 0 : Math.max(...answers) + 8, rank: rank.get(node.id) ?? 0, order: 0, x: 0, ups: [], downs: [] });
  }
  // Discovery order from the start, following each step's connectors as the Agent listed them.
  const discovered = new Map<string, number>();
  const discover = (id: string): void => {
    if (discovered.has(id)) return;
    discovered.set(id, discovered.size);
    for (const edge of forward.filter((candidate) => candidate.from === id)) discover(edge.to);
  };
  for (const node of starts) discover(node.id);
  const sortKey = new Map<string, number>();
  for (const [id, index] of discovered) sortKey.set(id, index);
  const chains = new Map<number, Layered[]>();
  for (const edge of forward) {
    const from = items.get(edge.from)!;
    const to = items.get(edge.to)!;
    // A step's first connector is its main line, kept straight where it can be; a first connector that loops back leaves none.
    const main = outgoing.get(edge.from)![0]?.index === edge.index;
    const chain: Layered[] = [from];
    for (let layer = from.rank + 1; layer < to.rank; layer += 1) {
      const waypoint: Layered = { key: `${edge.from}->${edge.to}#${layer}`, w: 0, h: 0, room: 0, lines: [], rank: layer, order: 0, x: 0, ups: [], downs: [] };
      items.set(waypoint.key, waypoint);
      // A waypoint sorts just after its step, in the order of that step's connectors.
      sortKey.set(waypoint.key, sortKey.get(edge.from)! + (outgoing.get(edge.from)!.indexOf(edge) + 1) / 100);
      chain.push(waypoint);
    }
    chain.push(to);
    for (let index = 1; index < chain.length; index += 1) {
      const [upper, lower] = [chain[index - 1]!, chain[index]!];
      const weight = (main ? MAIN_LINE : 1) * (upper.node === undefined && lower.node === undefined ? 2 : 1);
      upper.downs.push({ item: lower, weight });
      lower.ups.push({ item: upper, weight });
    }
    chains.set(edge.index, chain);
  }
  const depth = Math.max(0, ...[...items.values()].map((item) => item.rank));
  const layers: Layered[][] = Array.from({ length: depth + 1 }, () => []);
  for (const item of items.values()) layers[item.rank]!.push(item);
  for (const layer of layers) {
    layer.sort((a, b) => (sortKey.get(a.key) ?? 1e6) - (sortKey.get(b.key) ?? 1e6));
    layer.forEach((item, index) => { item.order = index; });
  }

  // Reorder each layer toward its neighbors, keeping the order with the fewest crossings.
  let best = crossings(layers);
  let kept = layers.map((layer) => [...layer]);
  for (let pass = 0; pass < 12 && best > 0; pass += 1) {
    const downward = pass % 2 === 0;
    const sequence = downward ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of sequence) {
      const center = new Map(layer.map((item) => {
        const neighbors = downward ? item.ups : item.downs;
        return [item, neighbors.length === 0 ? item.order : neighbors.reduce((sum, { item: other }) => sum + other.order, 0) / neighbors.length];
      }));
      layer.sort((a, b) => center.get(a)! - center.get(b)! || a.order - b.order);
      layer.forEach((item, index) => { item.order = index; });
    }
    const count = crossings(layers);
    if (count < best) { best = count; kept = layers.map((layer) => [...layer]); }
  }
  kept.forEach((layer, index) => { layers[index] = layer; layer.forEach((item, order) => { item.order = order; }); });

  // Across: each layer centered, then pulled toward the layers above and below in turn.
  for (const layer of layers) {
    placeLayer(layer, layer.map(() => 0), layer.map(() => 1), space);
  }
  for (let pass = 0; pass < 10; pass += 1) {
    const downward = pass % 2 === 0;
    const sequence = downward ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of sequence) {
      const desired: number[] = [];
      const weights: number[] = [];
      for (const item of layer) {
        const neighbors = downward ? item.ups : item.downs;
        const total = neighbors.reduce((sum, { weight }) => sum + weight, 0);
        desired.push(total === 0 ? item.x : neighbors.reduce((sum, { item: other, weight }) => sum + other.x * weight, 0) / total);
        weights.push(total === 0 ? 0.5 : total);
      }
      placeLayer(layer, desired, weights, space);
    }
  }

  // Finally, each main line runs straight down wherever its layers have room: its steps line up
  // with the step above and below in turn, so a branch beside it moves out of its way. Every
  // other step keeps following its neighbors meanwhile: a main line that others join can move
  // as a whole, and its branches move with it rather than stay behind.
  for (let pass = 0; pass < 9; pass += 1) {
    const downward = pass % 2 === 0;
    for (const layer of downward ? layers.slice(1) : layers.slice(0, -1).reverse()) {
      const main = layer.map((item) => (downward ? item.ups : item.downs).find(({ weight }) => weight >= MAIN_LINE)?.item);
      const desired = layer.map((item, index) => {
        const neighbors = downward ? item.ups : item.downs;
        const total = neighbors.reduce((sum, { weight }) => sum + weight, 0);
        return main[index]?.x ?? (total === 0 ? item.x : neighbors.reduce((sum, { item: other, weight }) => sum + other.x * weight, 0) / total);
      });
      // A main line's step all but holds its place; the branches beside it give way.
      placeLayer(layer, desired, main.map((neighbor) => neighbor === undefined ? 1 : 1e6), space);
    }
  }

  // Down: each layer as tall as its tallest box.
  const heights = layers.map((layer) => Math.max(24, ...layer.map((item) => item.h)));
  const tops: number[] = [];
  let top = space.pad;
  for (const height of heights) { tops.push(top); top += height + space.rankGap; }
  const left = Math.min(...[...items.values()].map((item) => item.x - item.w / 2));
  const shift = space.pad - left;
  // These boxes run across (x) and along (y) the flow; an architecture turns them on their side at the end.
  const boxes: DiagramBox[] = nodes.map((node) => {
    const item = items.get(node.id)!;
    return { id: node.id, node, x: item.x + shift - item.w / 2, y: tops[item.rank]! + (heights[item.rank]! - item.h) / 2, w: item.w, h: item.h, lines: item.lines };
  });
  const boxOf = new Map(boxes.map((box) => [box.id, box]));
  let right = Math.max(...boxes.map((box) => box.x + box.w), ...[...items.values()].map((item) => item.x + shift));
  /** The x where a connector meets a box's right side at mid-height; an input's side leans in by half its slant. */
  const rightSide = (box: DiagramBox): number => box.x + box.w - (box.node.shape === "input" ? FLOW.slant / 2 : 0);

  // Between two layers, the connectors from each box or waypoint take their own lane where their runs would overlap.
  const lanes = new Map<string, number>();
  if (spec.lanes) {
    const runs = new Map<number, Map<string, { lo: number; hi: number }>>();
    for (const chain of chains.values()) {
      for (let index = 1; index < chain.length; index += 1) {
        const [upper, lower] = [chain[index - 1]!, chain[index]!];
        if (Math.abs(upper.x - lower.x) <= 0.5) continue;
        const owners = runs.get(lower.rank) ?? new Map<string, { lo: number; hi: number }>();
        runs.set(lower.rank, owners);
        const known = owners.get(upper.key);
        owners.set(upper.key, { lo: Math.min(upper.x, lower.x, known?.lo ?? Infinity), hi: Math.max(upper.x, lower.x, known?.hi ?? -Infinity) });
      }
    }
    for (const [layer, owners] of runs) {
      const taken: { lo: number; hi: number; lane: number }[] = [];
      const assigned = [...owners.entries()].sort(([, a], [, b]) => a.lo - b.lo || a.hi - b.hi).map(([key, run]) => {
        let lane = 0;
        while (taken.some((other) => other.lane === lane && other.lo < run.hi + 6 && run.lo < other.hi + 6)) lane += 1;
        taken.push({ ...run, lane });
        return [key, lane] as const;
      });
      const count = Math.max(...assigned.map(([, lane]) => lane)) + 1;
      const step = count === 1 ? 0 : Math.min(12, (space.rankGap - 36) / (count - 1));
      for (const [key, lane] of assigned) lanes.set(`${layer}|${key}`, (lane - (count - 1) / 2) * step);
    }
  }

  const routes: { readonly edge: typeof edges[number]; readonly points: Point[]; readonly label?: Point; readonly loop?: boolean }[] = [];
  const labelAt = (points: readonly Point[], fromDecision: boolean, label: string): Point => {
    if (!fromDecision || points.length < 2) return midpoint(points);
    // A decision's answer sits on its connector just past the diamond.
    const [[x1, y1], [x2, y2]] = [points[0]!, points[1]!];
    const length = Math.hypot(x2 - x1, y2 - y1) || 1;
    const along = Math.min(length / 2, x1 === x2 ? 17 : labelWidth(label) / 2 + 10);
    return [x1 + (x2 - x1) / length * along, y1 + (y2 - y1) / length * along];
  };
  for (const edge of forward) {
    const chain = chains.get(edge.index)!;
    const from = boxOf.get(edge.from)!;
    const decision = from.node.shape === "decision";
    const next = chain[1]!;
    const nextX = next.node === undefined ? next.x + shift : boxOf.get(next.key)!.x + boxOf.get(next.key)!.w / 2;
    const [cx, cy] = [from.x + from.w / 2, from.y + from.h / 2];
    const points: Point[] = [];
    let [x, y] = [cx, from.y + from.h];
    if (decision && Math.abs(nextX - cx) > from.w / 2 - 4) {
      // A decision's side answer leaves from the diamond's side point.
      x = nextX > cx ? from.x + from.w : from.x;
      y = cy;
      points.push([x, y], [nextX, y]);
      x = nextX;
    } else points.push([x, y]);
    for (const [index, waypoint] of chain.slice(1).entries()) {
      const gap = tops[waypoint.rank]! - space.rankGap / 2 + (lanes.get(`${waypoint.rank}|${chain[index]!.key}`) ?? 0);
      const target = waypoint.node === undefined ? waypoint.x + shift : boxOf.get(waypoint.key)!.x + boxOf.get(waypoint.key)!.w / 2;
      if (Math.abs(target - x) > 0.5) {
        y = Math.max(y, gap);
        points.push([x, y], [target, y]);
        x = target;
      }
      if (waypoint.node === undefined) {
        y = tops[waypoint.rank]! + heights[waypoint.rank]!;
        points.push([x, y]);
      } else points.push([x, boxOf.get(waypoint.key)!.y]);
    }
    const route = simplify(points);
    routes.push({ edge, points: route, ...(edge.label === undefined || spec.direction !== "down" ? {} : { label: labelAt(route, decision, edge.label) }) });
  }

  // A loop runs up the right-hand side in its own lane, shortest loops nearest the steps.
  const loops = edges.filter((edge) => back.has(edge.index)).map((edge) => {
    const [from, to] = [boxOf.get(edge.from)!, boxOf.get(edge.to)!];
    const [low, high] = [Math.min(rank.get(edge.from) ?? 0, rank.get(edge.to) ?? 0), Math.max(rank.get(edge.from) ?? 0, rank.get(edge.to) ?? 0)];
    return { edge, from, to, low, high };
  }).sort((a, b) => (a.high - a.low) - (b.high - b.low) || a.edge.index - b.edge.index);
  const loopLanes: { low: number; high: number; lane: number }[] = [];
  for (const loop of loops) {
    let lane = 0;
    while (loopLanes.some((taken) => taken.lane === lane && taken.low <= loop.high && loop.low <= taken.high)) lane += 1;
    loopLanes.push({ low: loop.low, high: loop.high, lane });
    const extent = Math.max(...[...items.values()].filter((item) => item.rank >= loop.low && item.rank <= loop.high)
      .map((item) => item.x + shift + item.w / 2));
    const channel = extent + space.loopGap + lane * space.loopLane;
    const decision = loop.from.node.shape === "decision";
    const start: Point = [rightSide(loop.from), loop.from.y + loop.from.h / 2];
    const end: Point = [rightSide(loop.to), loop.to.y + loop.to.h / 2];
    const points = simplify([start, [channel, start[1]], [channel, end[1]], end]);
    right = Math.max(right, channel);
    routes.push({ edge: loop.edge, points, loop: true,
      ...(loop.edge.label === undefined ? {} : { label: decision ? [start[0] + Math.min(28, (channel - start[0]) / 2), start[1]] : [channel, (start[1] + end[1]) / 2] }) });
  }

  // An architecture turns the drawing on its side: layers become columns, left to right, and its labels find their own runs.
  const across = spec.direction === "down";
  const turn = (point: Point): Point => across ? point : [point[1], point[0]];
  const drawn = routes.map(({ points }) => points.map(turn));
  const placed = across ? boxes : boxes.map((box) => ({ ...box, x: box.y, y: box.x, w: box.h, h: box.w }));
  const spots = across ? routes.map(({ label }) => label) : placeLabels(routes.map(({ edge }) => edge.label), drawn, placed);
  const notes = new Set(nodes.filter((node) => node.shape === "note").map((node) => node.id));
  const connectors = routes.map(({ edge, loop }, index): DiagramConnector => {
    const [labelX, labelY] = spots[index] ?? [0, 0];
    return { key: `${edge.from}->${edge.to}`, from: edge.from, to: edge.to, path: roundedPath(drawn[index]!), ...(loop === true ? { loop } : {}),
      ...(edge.label === undefined ? {} : { label: edge.label, labelX, labelY }),
      ...(edge.style === "dashed" ? { dashed: true } : {}), ...(edge.tone === undefined || edge.tone === "neutral" ? {} : { tone: edge.tone }),
      ...(notes.has(edge.from) || notes.has(edge.to) ? { note: true } : {}) };
  });
  const [width, height] = [Math.ceil(right + space.pad), Math.ceil(top - space.rankGap + space.pad)];
  return { width: across ? width : height, height: across ? height : width, connectors, boxes: placed };
}

/** Lay out a flowchart top to bottom. */
export function layoutFlowchart(view: ProjectDiagramView): DiagramLayout {
  return layoutLayered(view, FLOWCHART);
}

/** Lay out an architecture left to right, each group of components in its own color. */
export function layoutArchitecture(view: ProjectDiagramView): DiagramLayout {
  const groups: string[] = [];
  for (const node of view.nodes) if (node.group !== undefined && !groups.includes(node.group)) groups.push(node.group);
  const color = (group: string): number => (groups.indexOf(group) % DIAGRAM_BRANCHES) + 1;
  const layout = layoutLayered(view, ARCHITECTURE);
  return {
    ...layout,
    boxes: layout.boxes.map((box) => box.node.group === undefined ? box : { ...box, branch: color(box.node.group) }),
    groups: groups.map((name) => ({ name, branch: color(name) })),
  };
}

const MIND = { pad: 36, rootGap: 56, gap: 34, siblingGap: [0, 18, 8] } as const;

interface Branch {
  readonly node: ProjectDiagramViewNode;
  readonly children: Branch[];
  readonly depth: number;
  branch: number;
  side: "left" | "right";
  w: number;
  h: number;
  lines: readonly string[];
  span: number;
  x: number;
  y: number;
}

/** A mind map node's size: the topic, a first-level branch and a leaf each have their own weight. */
function mindmapBox(node: ProjectDiagramViewNode, depth: number): { readonly w: number; readonly h: number; readonly lines: string[] } {
  if (depth === 0) {
    const lines = wrapLabel(node.label, 240, 2, 16, 1.1);
    return { w: Math.max(...lines.map((line) => textWidth(line, 16, 1.1))) + 44, h: 28 + lines.length * 20, lines };
  }
  if (depth === 1) {
    const lines = wrapLabel(node.label, 200, 2, 13.5, 1.06);
    return { w: Math.max(...lines.map((line) => textWidth(line, 13.5, 1.06))) + 32 + (node.tone === undefined ? 0 : 14), h: 16 + lines.length * 18, lines };
  }
  const lines = wrapLabel(node.label, 220, 2, 13);
  return { w: Math.max(...lines.map((line) => textWidth(line, 13))) + 12 + (node.tone === undefined ? 0 : 14), h: 10 + lines.length * 17, lines };
}

/** Lay out a mind map from its topic (its first node) outward to both sides. */
export function layoutMindmap(view: ProjectDiagramView): DiagramLayout {
  const topic = view.nodes[0];
  if (topic === undefined) return { width: MIND.pad * 2, height: MIND.pad * 2, boxes: [], connectors: [] };
  const byId = new Map(view.nodes.map((node) => [node.id, node]));
  const children = new Map<string, string[]>();
  for (const edge of view.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
    children.set(edge.from, [...(children.get(edge.from) ?? []), edge.to]);
  }
  const seen = new Set<string>();
  const grow = (node: ProjectDiagramViewNode, depth: number): Branch => {
    seen.add(node.id);
    const box = mindmapBox(node, depth);
    const branch: Branch = { node, children: [], depth, branch: 0, side: "right", ...box, span: 0, x: 0, y: 0 };
    for (const id of children.get(node.id) ?? []) if (!seen.has(id)) branch.children.push(grow(byId.get(id)!, depth + 1));
    return branch;
  };
  const root = grow(topic, 0);
  const leaves = (branch: Branch): number => branch.children.length === 0 ? 1 : branch.children.reduce((sum, child) => sum + leaves(child), 0);
  const paint = (branch: Branch, color: number, side: "left" | "right"): void => {
    branch.branch = color;
    branch.side = side;
    for (const child of branch.children) paint(child, color, side);
  };

  // The first branches go right and the rest left, splitting the leaves as evenly as the order allows.
  const weights = root.children.map(leaves);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let split = root.children.length === 1 ? 1 : 0;
  let best = Number.POSITIVE_INFINITY;
  for (let index = 1; index <= root.children.length; index += 1) {
    const rightWeight = weights.slice(0, index).reduce((sum, weight) => sum + weight, 0);
    const difference = Math.abs(total - 2 * rightWeight);
    if (difference < best) { best = difference; split = index; }
  }
  root.children.forEach((child, index) => paint(child, (index % DIAGRAM_BRANCHES) + 1, index < split ? "right" : "left"));

  const gapBelow = (depth: number): number => MIND.siblingGap[Math.min(depth, MIND.siblingGap.length - 1)]!;
  const measure = (branch: Branch): number => {
    const inner = branch.children.reduce((sum, child) => sum + measure(child), 0) + gapBelow(branch.depth + 1) * Math.max(0, branch.children.length - 1);
    branch.span = Math.max(branch.h, inner);
    return branch.span;
  };
  const place = (branch: Branch, top: number): void => {
    branch.y = top + branch.span / 2 - branch.h / 2;
    const inner = branch.children.reduce((sum, child) => sum + child.span, 0) + gapBelow(branch.depth + 1) * Math.max(0, branch.children.length - 1);
    let y = top + (branch.span - inner) / 2;
    for (const child of branch.children) {
      const gap = branch.depth === 0 ? MIND.rootGap : MIND.gap;
      child.x = child.side === "right" ? branch.x + branch.w + gap : branch.x - gap - child.w;
      place(child, y);
      y += child.span + gapBelow(branch.depth + 1);
    }
  };
  root.x = 0;
  root.y = 0;
  for (const side of ["right", "left"] as const) {
    const group = root.children.filter((child) => child.side === side);
    const span = group.reduce((sum, child) => sum + measure(child), 0) + gapBelow(1) * Math.max(0, group.length - 1);
    let y = root.h / 2 - span / 2;
    for (const child of group) {
      child.x = side === "right" ? root.w + MIND.rootGap : -MIND.rootGap - child.w;
      place(child, y);
      y += child.span + gapBelow(1);
    }
  }

  const all: Branch[] = [];
  const walk = (branch: Branch): void => { all.push(branch); branch.children.forEach(walk); };
  walk(root);
  const left = Math.min(...all.map((branch) => branch.x));
  const topEdge = Math.min(...all.map((branch) => branch.y));
  const [dx, dy] = [MIND.pad - left, MIND.pad - topEdge];
  const boxes: DiagramBox[] = all.map((branch) => ({
    id: branch.node.id, node: branch.node, x: branch.x + dx, y: branch.y + dy, w: branch.w, h: branch.h, lines: branch.lines, depth: branch.depth,
    ...(branch.depth === 0 ? {} : { branch: branch.branch, side: branch.side }),
  }));
  const boxOf = new Map(boxes.map((box) => [box.id, box]));
  const connectors: DiagramConnector[] = [];
  for (const parent of all) {
    for (const child of parent.children) {
      const [from, to] = [boxOf.get(parent.node.id)!, boxOf.get(child.node.id)!];
      const right = child.side === "right";
      // A branch leaves its parent's outer side; a leaf's line meets the connector at its baseline.
      const start: Point = parent.depth <= 1
        ? [right ? from.x + from.w : from.x, from.y + from.h / 2]
        : [right ? from.x + from.w : from.x, from.y + from.h];
      const end: Point = child.depth <= 1 ? [right ? to.x : to.x + to.w, to.y + to.h / 2] : [right ? to.x : to.x + to.w, to.y + to.h];
      const bend = (end[0] - start[0]) * 0.5;
      const round = (value: number) => Math.round(value * 10) / 10;
      connectors.push({ key: `${parent.node.id}->${child.node.id}`, from: parent.node.id, to: child.node.id, branch: child.branch, depth: child.depth,
        path: `M${round(start[0])},${round(start[1])} C${round(start[0] + bend)},${round(start[1])} ${round(end[0] - bend)},${round(end[1])} ${round(end[0])},${round(end[1])}` });
    }
  }
  const width = Math.max(...boxes.map((box) => box.x + box.w)) + MIND.pad;
  const height = Math.max(...boxes.map((box) => box.y + box.h)) + MIND.pad;
  return { width: Math.ceil(width), height: Math.ceil(height), boxes, connectors };
}

const SEQUENCE = { pad: 28, head: 20, row: 44, selfDrop: 22, selfWidth: 34, minGap: 132, labelRoom: 76, bar: 3, reach: 11, size: 13 } as const;

/** A participant's width: its badge and words on up to two lines, with room for its outline. */
function participantBox(node: ProjectDiagramViewNode): { readonly w: number; readonly lines: string[] } {
  const lines = wrapLabel(node.label, 150, 2, SEQUENCE.size, CARD_WEIGHT);
  return { w: clamp(Math.max(...lines.map((line) => textWidth(line, SEQUENCE.size, CARD_WEIGHT))) + CARD_CHROME, 112, 232) + outlineRoom(node.shape ?? "service").w, lines };
}

/** Lay out a sequence: its participants side by side, left to right, and its messages in order down their lifelines. */
export function layoutSequence(view: ProjectDiagramView): DiagramLayout {
  const nodes = view.nodes;
  if (nodes.length === 0) return { width: SEQUENCE.pad * 2, height: SEQUENCE.pad * 2, boxes: [], connectors: [] };
  const column = new Map(nodes.map((node, index) => [node.id, index]));
  const sizes = nodes.map(participantBox);
  const messages = view.edges.filter((edge) => column.has(edge.from) && column.has(edge.to));

  // Lifelines stand far enough apart for their boxes and for every message's words between them.
  const gaps = nodes.slice(1).map((_, index) => Math.max(SEQUENCE.minGap, (sizes[index]!.w + sizes[index + 1]!.w) / 2 + 24));
  let tail = sizes.at(-1)!.w / 2;
  const spans = messages.map((edge) => {
    const [a, b] = [column.get(edge.from)!, column.get(edge.to)!];
    return { low: Math.min(a, b), high: Math.max(a, b), words: edge.label === undefined ? 0 : labelWidth(edge.label) };
  }).sort((a, b) => (a.high - a.low) - (b.high - b.low));
  for (const span of spans) {
    if (span.low === span.high) {
      // A message to itself loops out to the right, its words beside the loop.
      const need = SEQUENCE.selfWidth + 10 + span.words + 12;
      if (span.low === nodes.length - 1) tail = Math.max(tail, need);
      else gaps[span.low] = Math.max(gaps[span.low]!, need + 12);
      continue;
    }
    const have = gaps.slice(span.low, span.high).reduce((sum, gap) => sum + gap, 0);
    const need = span.words + SEQUENCE.labelRoom;
    for (let index = span.low; index < span.high && have < need; index += 1) gaps[index] = gaps[index]! + (need - have) / (span.high - span.low);
  }
  const xs = [SEQUENCE.pad + sizes[0]!.w / 2];
  for (const gap of gaps) xs.push(xs.at(-1)! + gap);

  // Every participant is as tall as the tallest, with room for the tallest outline, so the lifelines start together;
  // each participant takes the next color, as phases do.
  const head = Math.max(40, Math.max(...sizes.map(({ lines }) => lines.length)) * 18 + SEQUENCE.head)
    + Math.max(...nodes.map((node) => outlineRoom(node.shape ?? "service").h));
  const color = (index: number): number => (index % DIAGRAM_BRANCHES) + 1;
  const boxes: DiagramBox[] = nodes.map((node, index) => ({ id: node.id, node, x: xs[index]! - sizes[index]!.w / 2, y: SEQUENCE.pad,
    w: sizes[index]!.w, h: head, lines: sizes[index]!.lines, branch: color(index) }));
  const connectors: DiagramConnector[] = [];
  const bars: DiagramBar[] = [];
  let y = SEQUENCE.pad + head + SEQUENCE.row * 0.75;
  messages.forEach((edge, index) => {
    const [from, to] = [column.get(edge.from)!, column.get(edge.to)!];
    const [a, b] = [xs[from]!, xs[to]!];
    const style = { ...(edge.style === "dashed" ? { dashed: true } : {}), ...(edge.tone === undefined || edge.tone === "neutral" ? {} : { tone: edge.tone }) };
    const key = `${index}:${edge.from}->${edge.to}`;
    if (a === b) {
      const points: Point[] = [[a + SEQUENCE.bar, y], [a + SEQUENCE.selfWidth, y], [a + SEQUENCE.selfWidth, y + SEQUENCE.selfDrop], [a + SEQUENCE.bar + 1, y + SEQUENCE.selfDrop]];
      connectors.push({ key, from: edge.from, to: edge.to, path: roundedPath(points), ...style,
        ...(edge.label === undefined ? {} : { label: edge.label, labelX: a + SEQUENCE.selfWidth + 10 + labelWidth(edge.label) / 2, labelY: y + SEQUENCE.selfDrop / 2 }) });
      bars.push({ key: `${key}:self`, x: a, y: y - SEQUENCE.reach, h: SEQUENCE.selfDrop + SEQUENCE.reach * 2, branch: color(from) });
      y += SEQUENCE.row + SEQUENCE.selfDrop;
      return;
    }
    const toward = Math.sign(b - a);
    connectors.push({ key, from: edge.from, to: edge.to, path: roundedPath([[a + toward * SEQUENCE.bar, y], [b - toward * (SEQUENCE.bar + 1), y]]), ...style,
      ...(edge.label === undefined ? {} : { label: edge.label, labelX: (a + b) / 2, labelY: y }) });
    bars.push({ key: `${key}:from`, x: a, y: y - SEQUENCE.reach, h: SEQUENCE.reach * 2, branch: color(from) },
      { key: `${key}:to`, x: b, y: y - SEQUENCE.reach, h: SEQUENCE.reach * 2, branch: color(to) });
    y += SEQUENCE.row;
  });
  const bottom = y - SEQUENCE.row * 0.25;
  const lifelines = nodes.map((node, index) => ({ key: node.id, x: xs[index]!, top: SEQUENCE.pad + head, bottom }));
  return { width: Math.ceil(xs.at(-1)! + tail + SEQUENCE.pad), height: Math.ceil(bottom + SEQUENCE.pad), boxes, connectors, lifelines, bars };
}

/** Lay out a diagram by its kind. */
export function layoutDiagram(view: ProjectDiagramView): DiagramLayout {
  switch (view.kind) {
    case "mindmap": return layoutMindmap(view);
    case "architecture": return layoutArchitecture(view);
    case "sequence": return layoutSequence(view);
    default: return layoutFlowchart(view);
  }
}
