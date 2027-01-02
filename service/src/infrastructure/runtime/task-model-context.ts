/** REQ-106/111/112: model-only working view; canonical receipts and guards stay full. */
import { createHash } from "node:crypto";
import { MANAGER_TASK_STOP_CONDITION } from "../../application/index.js";
import { fitSourceBrief } from "./task-source-brief.js";
import { briefLinkedTaskHandoff } from "./linked-task-handoff.js";
import type { CodingAgentResolvedTaskContext, ManagedWorkTaskContext } from "../../ports/index.js";

/** Only an exact, fully delivered map may be reused in the same live Task attempt. */
export interface SourceBriefDelivery {
  readonly held?: boolean;
  /** Last complete map in this same retained attempt, never recovered from disk. */
  readonly previous?: NonNullable<ManagedWorkTaskContext["projectBaseline"]>["sourceKnowledge"];
  /** Ephemeral output for this render only. Never attach to a Task or its recovery packet. */
  readonly receipt?: { complete: boolean };
}

/** The default starting-brief size; ADR-327: the human sets it (subagentContextKib). */
const CONSULTANT_WORKING_CONTEXT_BYTE_LIMIT = 64 * 1_024;
function handoffReference(handoff: NonNullable<NonNullable<ManagedWorkTaskContext["projectBaseline"]>["linkedTaskHandoff"]>) {
  // Bind a retained retry's pointer to the exact current section, even when both briefs omit its body.
  return { section: "handoff", tool: "get_current_task_context",
    sectionHash: `sha256:${createHash("sha256").update(JSON.stringify(handoff)).digest("hex")}` } as const;
}

function escapedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)), "utf8");
}

/** Remove only exact duplicate contract/criteria fields from model input while retaining canonical Task authority. */
export function taskModelContext(task: ManagedWorkTaskContext, resolvedContext: CodingAgentResolvedTaskContext) {
  const contract = task.executionContract;
  const managerTask = task.managerTask === undefined || contract === undefined
    ? task.managerTask
    : Object.fromEntries(Object.entries(task.managerTask).filter(([key, value]) =>
      !(key in contract) || !equalJson(value, contract[key as keyof typeof contract])));
  const { acceptanceCriteria, ...resolved } = resolvedContext;
  const criteriaAreDuplicate = contract !== undefined && equalJson(acceptanceCriteria, contract.acceptanceCriteria);
  return {
    ...task,
    ...(managerTask === undefined ? {} : { managerTask }),
    ...(task.projectBaseline === undefined ? {} : {
      projectBaseline: consultantModelBaseline(task.projectBaseline),
    }),
    resolvedContext: criteriaAreDuplicate
      ? { ...resolved, acceptanceCriteriaRef: "executionContract.acceptanceCriteria" }
      : resolvedContext,
  };
}

/** ADR-397: provenance and routing codes Orchestra records on every Task; the subagent's standing instructions already state their rules. */
const BOOKKEEPING_CONSTRAINT = /^(?:authority|work-item-scope|work-item-kind|routing|completion|parent-feature):|^jira-before-chat$/u;

/**
 * ADR-397: the Task as its subagent starts it. The authored instructions travel once, as `instructions`, instead of again as
 * the outcome reference and the requirement that copies them; provenance, routing codes and the fixed stop condition stay
 * in the exact packet, which get_current_task_context reads in full. Every other field passes through unchanged.
 */
function taskBriefView(task: ManagedWorkTaskContext, resolvedContext: CodingAgentResolvedTaskContext) {
  const { scope: _scope, outcomeRef, acceptanceCriteriaRefs: _criteriaRefs, decisionAndSourceRefs: _sourceRefs,
    expectedArtifactKinds: _artifactKinds, requiredCheckKeys: _checkKeys, escalationRef: _escalation,
    executionContractAuthor: _author, constraints, requirementRefs, executionContract, managerTask,
    resolvedContext: resolved, ...rest } = taskModelContext(task, resolvedContext);
  const instructions = outcomeRef.startsWith("description:") ? outcomeRef.slice("description:".length) : undefined;
  const { decisionsAndSources: _decisions, requirements, ...context } = resolved;
  // A resolved requirement reads "<requirement version>#<key>: <text>"; the one whose text is the instructions is a copy.
  const kept = instructions === undefined ? requirements
    : requirements.filter(requirement => requirement.slice(requirement.indexOf(": ") + 2) !== instructions);
  const authoredConstraints = constraints.filter(constraint => !BOOKKEEPING_CONSTRAINT.test(constraint));
  const { assignedByAgentId: _assignedBy, ...authored } = managerTask ?? {};
  const authoredTask = Object.fromEntries(Object.entries(authored).filter(([key, value]) =>
    !(key === "kind" && value === task.scope.workKind) && !(key === "summary" && value === resolvedContext.objective)));
  const { stopCondition, ...contract } = executionContract ?? {};
  return {
    ...rest,
    ...(instructions === undefined ? { outcomeRef } : instructions.trim() === "" ? {} : { instructions }),
    ...(kept.length === 0 && requirements.length > 0 ? {} : { requirementRefs }),
    ...(authoredConstraints.length === 0 ? {} : { constraints: authoredConstraints }),
    ...(executionContract === undefined ? {}
      : { executionContract: stopCondition === MANAGER_TASK_STOP_CONDITION ? contract : executionContract }),
    ...(Object.keys(authoredTask).length === 0 ? {} : { managerTask: authoredTask }),
    resolvedContext: { ...context, ...(kept.length === 0 ? {} : { requirements: kept }) },
  };
}

/**
 * Build the bounded initial brief. The attempt workspace and bridge retain the
 * complete receipt-bound packet, so large project indexes and checkpoint
 * evidence do not need to be repeated in every new provider session.
 */
export function taskBootstrapContext(task: ManagedWorkTaskContext, resolvedContext: CodingAgentResolvedTaskContext,
  contextByteLimit: number = CONSULTANT_WORKING_CONTEXT_BYTE_LIMIT,
  warning?: (observation: { readonly code: "CONSULTANT_WORKING_CONTEXT_BUDGET_EXCEEDED";
    readonly counters: { readonly contextBytes: number; readonly contextByteLimit: number } }) => void,
  sourceBrief?: SourceBriefDelivery) {
  const { projectBaseline: _projectBaseline, workingSet: _workingSet, ...taskWithoutDetachedEvidence } = task;
  const taskAuthority = taskBriefView(taskWithoutDetachedEvidence, resolvedContext);
  // ADR-397: the memory records selected for this Task travel with it; the project index, its hashes and counters stay in the
  // exact packet (get_current_task_context section project), which also carries the repository index.
  const memory = task.projectBaseline?.projectMemory ?? [];
  const acceptedPlanContext = task.projectBaseline?.acceptedPlanContext;
  const linkedTaskHandoff = task.projectBaseline?.linkedTaskHandoff;
  // Leave the most relevant body and cited decisions in place. Later background notes
  // share a fraction of the existing memory budget and have exact, single-record reads.
  let remaining = Math.floor((task.projectBaseline?.projectMemorySelection?.byteLimit ?? contextByteLimit) / 2);
  const included = new Set<string>();
  const citations = new Set([...task.decisionAndSourceRefs, ...(task.requirementRefs ?? [])]);
  const notes = memory.map((note, index) => {
    const { recordId, version, origin, epistemic, freshness, title, content, trust } = note;
    const head = { recordId, version, origin, epistemic, freshness, title, trust };
    const size = escapedBytes(content ?? null);
    const direct = note.factKind === "plan" || note.factKind === "requirementSet" || citations.has(recordId) ||
      (note.provenance && citations.has(note.provenance.sourceRef));
    if (index > 0 && !direct && origin !== "humanRecorded" && note.agentKey?.split(/[.:_-]/u)[0]?.toLowerCase() !== "decision"
      && typeof content === "string" && (remaining < size || included.has(content))) {
      const pointer = { ...head, section: "project", tool: "get_current_task_context",
        sectionHash: "sha256:" + createHash("sha256").update(JSON.stringify(note)).digest("hex") };
      if (escapedBytes(pointer) < escapedBytes({ ...head, content })) return pointer;
    }
    remaining -= size;
    if (typeof content === "string") included.add(content);
    return { ...head, content };
  });
  const bootstrap = {
    schemaVersion: "orchestra.task-bootstrap.v1",
    task: linkedTaskHandoff === undefined || task.decisionAndSourceRefs.length === 0
      ? taskAuthority : { ...taskAuthority, decisionAndSourceRefs: task.decisionAndSourceRefs },
    ...(linkedTaskHandoff === undefined ? {} : { linkedTaskHandoff: briefLinkedTaskHandoff(linkedTaskHandoff) }),
    ...(acceptedPlanContext === undefined ? {} : { acceptedPlanContext }),
    ...(memory.length === 0 ? {} : { projectMemory: notes }),
    ...(task.workingSet === undefined ? {} : { continuity: compactWorkingSet(task.workingSet) }),
  };
  // The complete Task packet is retained for exact, paged reads. Only this
  // brief enters the provider's starting context, so admit its escaped size.
  const contextBytes = escapedBytes(bootstrap);
  if (contextBytes > contextByteLimit) {
    const observation = { code: "CONSULTANT_WORKING_CONTEXT_BUDGET_EXCEEDED" as const,
      counters: { contextBytes, contextByteLimit } };
    try { warning?.(observation); } catch { /* A warning observer cannot block an authorized Task. */ }
    if (acceptedPlanContext) {
      const reference = { ...bootstrap, acceptedPlanContext: { version: acceptedPlanContext.version,
        section: "project", tool: "get_current_task_context" } };
      if (escapedBytes(reference) <= contextByteLimit) return reference;
    }
    if (linkedTaskHandoff !== undefined) {
      const briefWithReference = { ...bootstrap, linkedTaskHandoff: handoffReference(linkedTaskHandoff) };
      if (escapedBytes(briefWithReference) <= contextByteLimit) return briefWithReference;
    }
    if (memory.length) {
      const withoutNotes = { ...bootstrap, projectMemory: { section: "project", tool: "get_current_task_context",
        selectionHash: `sha256:${createHash("sha256").update(JSON.stringify(memory)).digest("hex")}` } };
      if (escapedBytes(withoutNotes) <= contextByteLimit) return withoutNotes;
      if (linkedTaskHandoff !== undefined) {
        const withReferences = { ...withoutNotes, linkedTaskHandoff: handoffReference(linkedTaskHandoff) };
        if (escapedBytes(withReferences) <= contextByteLimit) return withReferences;
      }
    }
    if (acceptedPlanContext) {
      // Multiple sections may each fit while their sum crowds out the actual assignment.
      const references = { ...bootstrap, acceptedPlanContext: { version: acceptedPlanContext.version,
        section: "project", tool: "get_current_task_context" },
        ...(linkedTaskHandoff ? { linkedTaskHandoff: handoffReference(linkedTaskHandoff) } : {}),
        ...(memory.length ? { projectMemory: { section: "project", tool: "get_current_task_context",
          selectionHash: "sha256:" + createHash("sha256").update(JSON.stringify(memory)).digest("hex") } } : {}) };
      if (escapedBytes(references) <= contextByteLimit) return references;
    }
    // The exact packet is written before invocation and exposed by the existing
    // section reader. A pointer does not reinterpret or truncate Task criteria.
    return {
      schemaVersion: bootstrap.schemaVersion,
      contextForm: "packetReference",
      ...(linkedTaskHandoff === undefined ? {} : { linkedTaskHandoff: handoffReference(linkedTaskHandoff) }),
      task: {
        workItemId: task.workItemId,
        workItemKey: task.workItemKey,
        workItemVersion: task.workItemVersion,
        lifecycle: task.lifecycle,
        ...(task.assignmentGeneration === undefined ? {} : { assignmentGeneration: task.assignmentGeneration }),
        scope: task.scope,
        ...(task.executionContractAuthor === undefined ? {} : { executionContractAuthor: task.executionContractAuthor }),
      },
      warning: observation,
      retrieval: {
        localPacket: ".orchestra/TASK.json",
        taskContextTool: "get_current_task_context(section, part)",
        sections: ["contract", "objective", "reviews", "checkpoint", "attachments", "handoff", "project"],
        instructions: "The complete current Task packet is retained on disk and through the Task context reader. Before doing work, read contract and objective, including every part with the same sectionHash, for the exact objective, requirements, criteria, evidence, constraints and stop condition. Read any reviews, checkpoint, attachments, project details, diagrams and designs needed for this Task. Do not infer omitted instructions from history. The local packet binds task, resolved, agentId, attemptId and executorId; keep its exact assignment and preserve existing work and unresolved effects.",
      },
    };
  }
  // Optional source hints yield to the actual request, decisions and prior evidence.
  const sourceKnowledge = task.projectBaseline?.sourceKnowledge;
  if (sourceKnowledge) {
    const hints = fitSourceBrief(sourceKnowledge, value => escapedBytes({ ...bootstrap, sourceKnowledge: value }) <= contextByteLimit);
    if (sourceBrief?.receipt) sourceBrief.receipt.complete = hints === sourceKnowledge;
    if (hints) return { ...bootstrap, sourceKnowledge: hints };
  }
  return bootstrap;
}

/** Same-attempt replies replace current continuity, including explicit absence. */
export function taskReplyContinuity(task: ManagedWorkTaskContext, contextByteLimit = CONSULTANT_WORKING_CONTEXT_BYTE_LIMIT,
  linkedHandoffHeld = false, sourceBrief?: SourceBriefDelivery) {
  const workingSet = task.workingSet === undefined ? null : compactWorkingSet(task.workingSet);
  const linkedTaskHandoff = task.projectBaseline?.linkedTaskHandoff ?? null;
  const continuity = { workingSet, linkedTaskHandoff: linkedTaskHandoff === null ? null :
    linkedHandoffHeld ? { unchanged: true } : briefLinkedTaskHandoff(linkedTaskHandoff) };
  const brief = linkedTaskHandoff !== null && !linkedHandoffHeld && escapedBytes(continuity) > contextByteLimit
    ? { workingSet, linkedTaskHandoff: handoffReference(linkedTaskHandoff) } : continuity;
  if (!task.projectBaseline?.projectMemorySelection) return brief;
  const heads = task.projectBaseline.projectMemory.map(({ recordId, version }) => ({ recordId, version }));
  // Even when the selected notes need an on-demand read, explicitly retire stale plan decisions.
  const versioned = { ...brief, acceptedPlanVersion: task.projectBaseline.acceptedPlanContext?.version ?? null };
  // Replace hints even when their source was renamed, deleted or can no longer be observed.
  const sourceKnowledge = task.projectBaseline.sourceKnowledge ?? null;
  if (sourceKnowledge) {
    if (sourceBrief?.held) {
      const held = { ...versioned, selectedMemoryHeads: heads, sourceKnowledge: { unchanged: true } };
      if (escapedBytes(held) <= contextByteLimit) return held;
    }
    // Preserve the current order and coverage. A changed symbol, limitation,
    // import or digest forces a full row even when the path stays the same.
    const previous = sourceBrief?.previous;
    if (previous && previous.scope === sourceKnowledge.scope && !sourceBrief.receipt) {
      const prior = new Map(previous.modules.map(row => [row.path, row]));
      const modules = sourceKnowledge.modules.map(row => equalJson(prior.get(row.path), row)
        ? { path: row.path, unchanged: true } : row);
      const compact = { ...sourceKnowledge, modules,
        reuse: "Keep unchanged rows by exact path from the last map. Replace all other rows. Drop absent paths." };
      if (prior.size === previous.modules.length && new Set(modules.map(row => row.path)).size === modules.length &&
          escapedBytes(compact) < escapedBytes(sourceKnowledge)) {
        const update = { ...versioned, selectedMemoryHeads: heads, sourceKnowledge: compact };
        if (escapedBytes(update) <= contextByteLimit) return update;
      }
    }
    const hints = fitSourceBrief(sourceKnowledge, value =>
      escapedBytes({ ...versioned, selectedMemoryHeads: heads, sourceKnowledge: value }) <= contextByteLimit);
    if (sourceBrief?.receipt) sourceBrief.receipt.complete = hints === sourceKnowledge;
    if (hints) return { ...versioned, selectedMemoryHeads: heads, sourceKnowledge: hints };
  }
  const project = { section: "project", tool: "get_current_task_context" } as const;
  const refreshed = { ...versioned, selectedMemoryHeads: heads, sourceKnowledge: sourceKnowledge && project };
  if (escapedBytes(refreshed) <= contextByteLimit) return refreshed;
  // References can cost more than short selections. Check the entire envelope
  // before replacing larger sections, preserving explicit nulls and held history.
  const compact = escapedBytes(heads) > escapedBytes(project) ? { ...refreshed, selectedMemoryHeads: project } : refreshed;
  if (escapedBytes(compact) <= contextByteLimit) return compact;
  const linked = linkedTaskHandoff && !linkedHandoffHeld ? handoffReference(linkedTaskHandoff) : undefined;
  const referenced = linked && escapedBytes(linked) < escapedBytes(compact.linkedTaskHandoff)
    ? { ...compact, linkedTaskHandoff: linked } : compact;
  if (escapedBytes(referenced) <= contextByteLimit || !workingSet) return referenced;
  return { ...referenced, workingSet: { section: "checkpoint", tool: "get_current_task_context" } };
}

/** Retain recovery decisions and progress while leaving detailed evidence in the exact packet. */
export function compactWorkingSet(workingSet: NonNullable<ManagedWorkTaskContext["workingSet"]>) {
  const payload = workingSet.projection.payload;
  const standing = new Map(workingSet.projection.memberDeltas.map(member =>
    [`${member.memberKind}:${member.memberId}`, member.standing]));
  return {
    schemaVersion: workingSet.schemaVersion,
    binding: workingSet.binding,
    projection: {
      ...(payload.workReport === undefined ? {} : { workReport: payload.workReport }),
      ...(payload.inputDigest === undefined ? {} : { inputDigest: payload.inputDigest }),
      workUnits: payload.workUnits.map(({ evidence, ...unit }) => ({ ...unit, evidenceCount: evidence.length,
        standing: standing.get(`workUnit:${unit.workUnitId}`) ?? "unconfirmed" })),
      observations: payload.observations.map(({ subjects, evidence, ...observation }) => ({
        ...observation,
        subjectCount: subjects.length,
        evidenceCount: evidence.length,
      })),
      verifications: payload.verifications.map(verification => ({ ...verification,
        standing: standing.get(`verification:${verification.verificationId}`) ?? "unconfirmed" })),
      unresolvedItems: payload.unresolvedItems,
      changedResources: payload.changedResources,
      ...(workingSet.projection.planningDelta?.standing === "historical"
        ? { historicalNextAction: payload.nextAction } : { nextAction: payload.nextAction }),
      stopConditionRef: payload.stopConditionRef,
      compactionCoverage: {
        sourceKind: payload.compactionCoverage.sourceKind,
        fromSequence: payload.compactionCoverage.fromSequence,
        throughSequence: payload.compactionCoverage.throughSequence,
        coveredSourceHash: payload.compactionCoverage.coveredSourceHash,
        sourceCount: payload.compactionCoverage.sources.length,
      },
      authorityDelta: workingSet.projection.authorityDelta,
      memberDeltas: workingSet.projection.memberDeltas.filter(member =>
        member.standing !== "current" || member.memberKind === "observation" || member.memberKind === "unresolvedItem"),
      changedResourceWarnings: workingSet.projection.changedResourceWarnings,
      ...(workingSet.projection.planningDelta === undefined
        ? {} : { planningDelta: workingSet.projection.planningDelta }),
    },
  };
}

// Exact structural equality only: never summarize, normalize strings or choose
// between differing sources. JSON property order is immaterial; array order is not.
function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => equalJson(value, right[index]));
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) =>
    Object.hasOwn(b, key) && equalJson(value, b[key]));
}

/** Slim Jira bodies only when retrieval remains available, retaining the source hash and hashing the projected payload. */
function consultantModelBaseline(source: NonNullable<ManagedWorkTaskContext["projectBaseline"]>) {
  // Legacy callers without a retrieval directory keep the complete supplied
  // baseline. Omission must never turn previously available context inaccessible.
  if (source.retrieval === undefined) return source;
  const { canonicalPayloadHash, statusView: _managerStatus, ...baseline } = source;
  const payload = {
    ...baseline,
    schemaVersion: "consultant-model-baseline-v1",
    sourceCanonicalPayloadHash: canonicalPayloadHash,
    omittedModelFields: ["statusView", "jira.items.description", "jira.items.executionContract",
      "jira.items.correspondence", "jira.items.progress"],
    jira: {
      ...source.jira,
      contextForm: "index",
      items: source.jira.items.map(({ description: _description, executionContract: _contract,
        correspondence: _routes, progress: _progress, ...coordinate }) => coordinate),
    },
  };
  return { ...payload, canonicalPayloadHash: `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}` };
}
