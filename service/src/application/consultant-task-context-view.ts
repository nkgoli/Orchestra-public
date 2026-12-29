/** ADR-266 (FR-TOOL-001, MEM-101, REQ-111): bounded consultant reads of the exact Task packet and its linked work. Reads grant no authority. */
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type ProjectJiraItem, type ProjectJiraProjection } from "../domain/index.js";
import type { AgentBridgeTaskPacket } from "../ports/index.js";
import { taskPredecessors } from "./task-predecessors.js";

/** One returned page of a Task packet section, measured as serialized JSON. A fixed paging unit: every part stays readable. */
export const TASK_CONTEXT_PART_BYTES = 24 * 1024;

export const TASK_CONTEXT_SECTIONS = ["index", "contract", "objective", "reviews", "checkpoint",
  "attachments", "handoff", "project", "full"] as const;
export type TaskContextSection = typeof TASK_CONTEXT_SECTIONS[number];

type Digest = (preimage: string) => string;

/** Typed read refusal the bridge maps to a 4xx response. */
export class ConsultantContextReadError extends Error {
  /** Carry a stable reason code and HTTP status. */
  constructor(readonly code: string, readonly statusCode = 400) {
    super(code);
    this.name = "ConsultantContextReadError";
  }
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");

const SECTION_DESCRIPTIONS: Readonly<Record<Exclude<TaskContextSection, "index">, string>> = {
  contract: "Execution contract, Manager-authored Task fields, constraints and requirement/check references.",
  objective: "Resolved objective, requirement text, acceptance criteria, decisions and any review subject binding.",
  reviews: "Signed review digests and the review findings linked to this Task.",
  checkpoint: "The complete saved working-set checkpoint, including evidence.",
  attachments: "Input attachments materialized into the workspace.",
  handoff: "Results and checks from linked Tasks and relevant project history, including observed input changes.",
  project: "Project repository, output files, Preview state, visual direction, memory selection and requirement/plan coordinates.",
  full: "The complete Task packet. Prefer a narrower section.",
};

/** Build the requested section value from the exact packet; absent sections are empty, never guessed. */
function sectionValue(packet: AgentBridgeTaskPacket, section: Exclude<TaskContextSection, "index">): unknown {
  const task = packet.task;
  switch (section) {
    case "contract":
      return {
        scope: task.scope, outcomeRef: task.outcomeRef, requirementRefs: task.requirementRefs,
        acceptanceCriteriaRefs: task.acceptanceCriteriaRefs, dependencyWorkItemIds: task.dependencyWorkItemIds,
        decisionAndSourceRefs: task.decisionAndSourceRefs, expectedArtifactKinds: task.expectedArtifactKinds,
        requiredCheckKeys: task.requiredCheckKeys, constraints: task.constraints, escalationRef: task.escalationRef,
        executionContract: task.executionContract ?? null, executionContractAuthor: task.executionContractAuthor ?? null,
        managerTask: task.managerTask ?? null,
      };
    case "objective":
      return packet.resolved;
    case "reviews":
      return { reviewDigests: task.reviewDigests ?? [], reviewFindings: task.projectBaseline?.jira.reviewFindings ?? [] };
    case "checkpoint":
      return task.workingSet ?? null;
    case "attachments":
      return task.inputAttachments ?? [];
    case "handoff":
      return task.projectBaseline?.linkedTaskHandoff ?? null;
    case "project": {
      const direction = task.visualDirection;
      if (task.projectBaseline === undefined) return direction === undefined ? null : { visualDirection: direction };
      const { jira: _jira, ...project } = task.projectBaseline;
      return direction === undefined ? project : { ...project, visualDirection: direction };
    }
    case "full":
      return packet;
  }
}

/** Exact corpus coordinates for the Task's bound Requirement Sets and Plans. */
export function taskSourceCoordinates(packet: AgentBridgeTaskPacket) {
  const baseline = packet.task.projectBaseline;
  return {
    requirementSetIds: (baseline?.requirementSets ?? []).map(({ id }) => id),
    planIds: (baseline?.planVersions ?? []).map(({ id }) => id),
    planVersionId: packet.task.scope.planVersionId,
  };
}

/**
 * Read one section of the exact Task packet. The default index lists sections
 * with their sizes so an agent pays only for the detail it needs. Large
 * sections page as exact JSON text fragments bound to one section hash.
 */
export function consultantTaskContextSection(
  packet: AgentBridgeTaskPacket,
  args: { readonly section?: unknown; readonly part?: unknown; readonly recordId?: unknown },
  digest: Digest,
) {
  const section = args.section ?? "index";
  if (typeof section !== "string" || !(TASK_CONTEXT_SECTIONS as readonly string[]).includes(section)) {
    throw new ConsultantContextReadError("TASK_CONTEXT_SECTION_INVALID");
  }
  const part = args.part ?? 0;
  if (!Number.isSafeInteger(part) || Number(part) < 0) throw new ConsultantContextReadError("TASK_CONTEXT_PART_INVALID");
  const task = packet.task;
  // Only look inside the current attempt's frozen selection. Never fetch a live record by arbitrary ID.
  let selected: unknown;
  if (args.recordId !== undefined) {
    const id = args.recordId;
    if (typeof id !== "string" || !id || id.length > 512) throw new ConsultantContextReadError("TASK_CONTEXT_RECORD_INVALID");
    const matches = section === "project" ? task.projectBaseline?.projectMemory?.filter(note => note.recordId === id)
      : section === "handoff" ? task.projectBaseline?.linkedTaskHandoff?.items.filter(item => item.workItemId === id) : undefined;
    if (matches?.length !== 1) throw new ConsultantContextReadError("TASK_CONTEXT_RECORD_INVALID");
    selected = matches[0];
  }
  if (section === "index") {
    if (part !== 0) throw new ConsultantContextReadError("TASK_CONTEXT_PART_INVALID");
    const title = task.projectBaseline?.jira.items.find(({ id }) => id === task.workItemId)?.title;
    return {
      schemaVersion: "orchestra.task-context-index.v1",
      task: { workItemId: task.workItemId, workItemKey: task.workItemKey, workItemVersion: task.workItemVersion,
        lifecycle: task.lifecycle, ...(title === undefined ? {} : { title: title.slice(0, 200) }),
        workKind: task.scope.workKind, agentId: packet.agentId, attemptId: packet.attemptId },
      sections: (Object.keys(SECTION_DESCRIPTIONS) as Exclude<TaskContextSection, "index">[]).map((name) => {
        const size = bytes(sectionValue(packet, name));
        return { section: name, bytes: size, parts: Math.max(1, Math.ceil(size / TASK_CONTEXT_PART_BYTES)),
          description: SECTION_DESCRIPTIONS[name] };
      }),
      sources: taskSourceCoordinates(packet),
      retrieval: {
        section: "get_current_task_context(section, part)",
        relatedWork: "get_related_work lists dependencies, dependents, review subjects and Tasks from the same request; get_related_work(workItemId) reads one item's contract, submissions and checks.",
        requirements: "corpus_search with sourceKinds=[requirementSet] or [plan] and canonicalObjectIds from sources, then corpus_fetch.",
        memory: "memory_search / memory_fetch (built-in), or the memory component in mcp_connections",
      },
    };
  }
  const text = JSON.stringify(selected ?? sectionValue(packet, section as Exclude<TaskContextSection, "index">)) ?? "null";
  const sectionHash = `sha256:${digest(text)}`;
  const partCount = Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / TASK_CONTEXT_PART_BYTES));
  if (Number(part) >= partCount) throw new ConsultantContextReadError("TASK_CONTEXT_PART_INVALID");
  if (partCount === 1) return { section, part: 0, partCount, sectionHash, value: JSON.parse(text) as unknown };
  return { section, part, partCount, sectionHash, jsonFragment: utf8Slice(text, Number(part) * TASK_CONTEXT_PART_BYTES, TASK_CONTEXT_PART_BYTES),
    joinRule: "Concatenate jsonFragment for parts 0..partCount-1 with the same sectionHash, then parse." };
}

/** Slice by UTF-8 byte offsets without splitting a code point. */
function utf8Slice(text: string, start: number, length: number): string {
  const buffer = Buffer.from(text, "utf8");
  let from = start, to = Math.min(buffer.length, start + length);
  while (from > 0 && from < buffer.length && (buffer[from]! & 0xc0) === 0x80) from--;
  while (to < buffer.length && (buffer[to]! & 0xc0) === 0x80) to--;
  return buffer.subarray(from, to).toString("utf8");
}

type Relation = "task" | "dependency" | "dependent" | "reviewSubject" | "sibling" | "requestFixSource";

/** The Task's linked work: dependencies both ways, review links and Tasks from the same request. */
function relatedItems(jira: ProjectJiraProjection, packet: AgentBridgeTaskPacket): Map<string, Set<Relation>> {
  const task = packet.task;
  const byId = new Map(jira.items.map((item) => [item.id, item]));
  const current = byId.get(task.workItemId);
  const relations = new Map<string, Set<Relation>>();
  const add = (id: string | null | undefined, relation: Relation) => {
    if (id === null || id === undefined || !byId.has(id)) return;
    relations.set(id, (relations.get(id) ?? new Set()).add(relation));
  };
  add(task.workItemId, "task");
  const predecessors = taskPredecessors(jira.items, task, current);
  for (const id of predecessors.dependencies) add(id, "dependency");
  for (const [id, relation] of predecessors.links) {
    add(id, relation === "sourceReview" || relation === "fixToRecheck" ? "reviewSubject" : relation);
  }
  for (const item of jira.items) {
    if (item.id === task.workItemId) continue;
    if (item.dependencyWorkItemIds.includes(task.workItemId)) add(item.id, "dependent");
    // ADR-268: Tasks filed by the same request are siblings.
    if (current?.request !== undefined && item.request?.requestId === current.request.requestId) add(item.id, "sibling");
  }
  return relations;
}

/** Compact row for the related-work list. */
function relatedRow(item: ProjectJiraItem, relation: ReadonlySet<Relation>) {
  const latest = item.submissions.at(-1);
  return { id: item.id, key: item.key, version: item.version, relation: [...relation],
    ...(item.request === undefined ? {} : { request: item.request }),
    title: item.title.slice(0, 160), state: item.state, owner: item.assignedTo?.id ?? null,
    waitKind: item.waitKind, submissions: item.submissions.length,
    ...(latest === undefined ? {} : { latestSubmission: { id: latest.id, submittedAt: latest.submittedAt,
      summary: latest.summary.slice(0, 240) } }),
    resolution: item.latestResolution?.code ?? null };
}

/**
 * List the Task's linked work, or read one linked item in detail. Only items
 * this Task is linked to are readable; the rest of the project stays behind
 * the Manager and corpus retrieval.
 */
export function consultantRelatedWork(jira: ProjectJiraProjection, packet: AgentBridgeTaskPacket, args: { readonly workItemId?: unknown },
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS) {
  const relations = relatedItems(jira, packet);
  const byId = new Map(jira.items.map((item) => [item.id, item]));
  if (args.workItemId === undefined) {
    const rows = [...relations].map(([id, relation]) => relatedRow(byId.get(id)!, relation));
    return { schemaVersion: "orchestra.related-work.v1", asOfPosition: jira.asOfPosition, sourceTruncated: jira.truncated,
      total: rows.length, omitted: Math.max(0, rows.length - limits.value("subagentRelatedTasks")),
      items: rows.slice(0, limits.value("subagentRelatedTasks")), sources: taskSourceCoordinates(packet) };
  }
  if (typeof args.workItemId !== "string" || args.workItemId.length === 0 || args.workItemId.length > 512) {
    throw new ConsultantContextReadError("RELATED_WORK_ID_INVALID");
  }
  const relation = relations.get(args.workItemId);
  const item = byId.get(args.workItemId);
  if (relation === undefined || item === undefined) throw new ConsultantContextReadError("RELATED_WORK_NOT_LINKED", 403);
  const detail = {
    schemaVersion: "orchestra.related-work-item.v1", asOfPosition: jira.asOfPosition,
    ...relatedRow(item, relation), title: item.title, description: item.description,
    kind: item.workKind, dependencyWorkItemIds: item.dependencyWorkItemIds, waitReason: item.waitReason,
    executionContract: item.executionContract, progress: item.progress,
    submissions: item.submissions.slice(-3), omittedSubmissions: Math.max(0, item.submissions.length - 3),
    checks: item.checks, evidence: item.evidence.slice(-20), omittedEvidence: Math.max(0, item.evidence.length - 20),
    latestResolution: item.latestResolution, truncated: false,
  };
  // Oldest submissions and long text leave first; the response states each omission.
  const trimmed = { ...detail, submissions: [...detail.submissions] };
  const detailBytes = limitAmount(limits, "subagentRelatedDetailKib");
  while (bytes(trimmed) > detailBytes && trimmed.submissions.length > 1) {
    trimmed.submissions.shift(); trimmed.omittedSubmissions++;
  }
  if (bytes(trimmed) > detailBytes) {
    trimmed.description = trimmed.description.slice(0, 8_000);
    trimmed.submissions = trimmed.submissions.map(({ workReport: _report, ...submission }) =>
      ({ ...submission, summary: submission.summary.slice(0, 4_000) }));
    trimmed.truncated = true;
  }
  return trimmed.truncated ? { ...trimmed, fullSource: { sourceKind: "jira", canonicalObjectId: item.id,
    sourceVersion: String(item.version), retrieval: "Use corpus_search with this exact Task ID, then corpus_fetch for its full report." } } : trimmed;
}
