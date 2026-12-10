/** ADR-315: how a diagram reads outside the service: in the app, in the Agent's and subagents' tools, and in the Files view. */
import type { ProjectDiagramSummary, ProjectDiagramView } from "@orchestra/schemas/wire";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type ProjectDiagramState } from "../domain/index.js";

/** A diagram as the app draws it and agents read it: its document, revision, and who saved it when. */
export function projectDiagramView(state: ProjectDiagramState & { readonly document: NonNullable<ProjectDiagramState["document"]> }): ProjectDiagramView {
  const { document } = state;
  return {
    name: state.name, revision: state.version, kind: document.kind, title: document.title,
    ...(document.summary === undefined ? {} : { summary: document.summary }),
    nodes: document.nodes.map((node) => ({ ...node, ...(node.ref === undefined ? {} : { ref: { ...node.ref } }) })),
    edges: document.edges.map((edge) => ({ ...edge })),
    savedAt: state.savedAt, savedBy: state.savedBy.kind,
  };
}

/** One entry of a project's diagram list: what it is, its revision, and who saved it when. */
export function projectDiagramSummary(state: ProjectDiagramState & { readonly document: NonNullable<ProjectDiagramState["document"]> }): ProjectDiagramSummary {
  return { name: state.name, kind: state.document.kind, title: state.document.title, revision: state.version,
    savedAt: state.savedAt, savedBy: state.savedBy.kind };
}

const KIND_NAMES: Record<ProjectDiagramView["kind"], string> = { flowchart: "Flowchart", mindmap: "Mind map", architecture: "Architecture", sequence: "Sequence" };
type ViewNode = ProjectDiagramView["nodes"][number];
type ViewEdge = ProjectDiagramView["edges"][number];

/**
 * A diagram in words, for the Agent and subagents that build from it: each node with its id,
 * shape, tone and code, and how the nodes connect, in its kind's own reading order. A
 * flowchart lists its steps then its flow, a mind map its tree, an architecture its components
 * by group then their connections, and a sequence its participants then its messages in order.
 * It says only what the diagram says.
 */
export function projectDiagramOutline(view: ProjectDiagramView): string {
  const code = (node: ViewNode) => node.ref === undefined ? [] : [`code: ${node.ref.path}${node.ref.line === undefined ? "" : `:${node.ref.line}`}`];
  const details = (parts: readonly string[]) => parts.length === 0 ? "" : ` (${parts.join(", ")})`;
  const node = (item: ViewNode, shape = item.shape) => `${item.id}: ${item.label}${details([...(shape === undefined ? [] : [shape]),
    ...(item.tone === undefined ? [] : [item.tone]), ...code(item)])}`;
  // A dashed connector is a sequence's reply, and elsewhere a flow that does not wait.
  const dashed = view.kind === "sequence" ? "reply" : view.kind === "architecture" ? "does not wait" : "dashed";
  const edge = (item: ViewEdge, words: string) => `${item.from} → ${item.to}${words}${details([...(item.style === "dashed" ? [dashed] : []),
    ...(item.tone === undefined ? [] : [item.tone])])}`;
  const lines = [`Diagrams/${view.name}, revision ${view.revision}: ${KIND_NAMES[view.kind]} "${view.title}".${view.summary === undefined ? "" : ` ${view.summary}`}`];
  if (view.kind === "mindmap") {
    const children = new Map<string, string[]>();
    for (const { from, to } of view.edges) children.set(from, [...(children.get(from) ?? []), to]);
    const byId = new Map(view.nodes.map((item) => [item.id, item]));
    const seen = new Set<string>();
    const walk = (id: string, depth: number): void => {
      const item = byId.get(id);
      if (item === undefined || seen.has(id)) return;
      seen.add(id);
      lines.push(`${"  ".repeat(Math.max(0, depth - 1))}${depth === 0 ? "Topic: " : "- "}${item.label}${details([...(item.tone === undefined ? [] : [item.tone]), ...code(item)])}`);
      for (const child of children.get(id) ?? []) walk(child, depth + 1);
    };
    if (view.nodes[0] !== undefined) walk(view.nodes[0].id, 0);
  } else if (view.kind === "sequence") {
    lines.push(`Participants, left to right: ${view.nodes.map((item) => node(item, item.shape ?? "service")).join("; ")}`, "Messages, in order:",
      ...view.edges.map((item, index) => `${index + 1}. ${edge(item, item.label === undefined ? "" : `: ${item.label}`)}`));
  } else if (view.kind === "architecture") {
    const groups = [...new Set(view.nodes.flatMap(({ group }) => group === undefined ? [] : [group]))];
    for (const group of [...groups, undefined]) {
      const members = view.nodes.filter((item) => item.group === group);
      if (members.length === 0) continue;
      lines.push(`${group ?? (groups.length === 0 ? "Components" : "Other components")}:`, ...members.map((item) => `- ${node(item, item.shape ?? "service")}`));
    }
    if (view.edges.length > 0) lines.push("Connections:", ...view.edges.map((item) => `- ${edge(item, item.label === undefined ? "" : ` [${item.label}]`)}`));
  } else {
    lines.push("Steps:", ...view.nodes.map((item) => `- ${node(item)}`));
    if (view.edges.length > 0) lines.push("Flow:", ...view.edges.map((item) => `- ${edge(item, item.label === undefined ? "" : ` [${item.label}]`)}`));
  }
  return lines.join("\n");
}

/** ADR-315: the diagrams a Task's words cite as Diagrams/<name>, in the order they first appear; a cited file name counts too. */
export function citedDiagramNames(texts: readonly string[], limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): string[] {
  const names: string[] = [];
  for (const text of texts) {
    for (const [, name] of text.matchAll(/(?<![A-Za-z0-9_])Diagrams\/([a-z0-9][a-z0-9-]{0,39})/gu)) if (!names.includes(name!)) names.push(name!);
  }
  return names.slice(0, limits.value("taskDiagramCount"));
}

/**
 * ADR-315: the outlines a Task carries of the diagrams it cites. Each gets an equal share of the
 * budget, cut at a line, and a cut outline ends by saying how many lines remain and where to read them.
 */
export function taskDiagramOutlines(views: readonly ProjectDiagramView[],
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): { readonly cite: string; readonly revision: number; readonly outline: string }[] {
  const count = limits.value("taskDiagramCount");
  const share = Math.floor(limitAmount(limits, "taskDiagramKib") / Math.max(1, Math.min(views.length, count)));
  const size = (line: string) => new TextEncoder().encode(line).length + 1;
  return views.slice(0, count).map((view) => {
    const cite = `Diagrams/${view.name}`;
    const lines = projectDiagramOutline(view).split("\n");
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      if (kept.length > 0 && used + size(line) > share - 96) break;
      kept.push(line);
      used += size(line);
    }
    const rest = lines.length - kept.length;
    return { cite, revision: view.revision, outline: [...kept, ...(rest === 0 ? [] : [`… ${rest} more lines: read ${cite} with diagram_read.`])].join("\n") };
  });
}

/** Narrows a listed or read diagram to one that exists, with its document. */
export function hasProjectDiagramDocument(state: ProjectDiagramState | undefined): state is ProjectDiagramState & { readonly document: NonNullable<ProjectDiagramState["document"]> } {
  return state?.document !== undefined;
}
