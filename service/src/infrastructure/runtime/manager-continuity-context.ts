/** Compile restart-safe project and Task context from canonical projections. Keep active decisions and exact retrieval coordinates, with omission counts and hashes distinguishing bounded context from absent history. */
import { createHash } from "node:crypto";
import { compileProjectRepositoryWorkingIndex } from "./manager-working-context.js";
import { linkedTaskHandoff, withRelevantTaskHistory } from "./linked-task-handoff.js";
import { selectRelevantProjectMemory, managerVisibleTurnFailures, taskPredecessors } from "../../application/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, type AdjustableLimitsPort, type ProjectJiraItem } from "../../domain/index.js";

import type {
  ManagedWorkTaskContext,
  ManagerContinuityPlanVersion,
  ManagerContinuityRequirementSet,
  ManagerProjectContext,
  ManagerProjectContinuityContext,
} from "../../ports/index.js";

/** ADR-327: what continuity keeps in view (4 older plans, 4 recent and 32 material consultations, 24 history coordinates by default). */
interface ContinuityBounds {
  readonly olderPlans: number;
  readonly recentConsultations: number;
  readonly consultations: number;
  readonly versionHistory: number;
}

/** The bounds in force; material consultations are never fewer than 32, so a project that compiled keeps compiling. */
function continuityBounds(limits: AdjustableLimitsPort): ContinuityBounds {
  return {
    olderPlans: limits.value("continuityOlderPlans"),
    recentConsultations: limits.value("continuityRecentConsultations"),
    consultations: Math.max(32, limits.value("continuityConsultations")),
    versionHistory: limits.value("continuityVersionHistory"),
  };
}

/**
 * Compile the provider-neutral, restart-safe project baseline (ADR-043/048/056/072).
 *
 * The source aggregates remain authoritative and complete. This compiler keeps
 * actionable Requirement/Plan bodies, typed consultation decisions, Jira,
 * evidence and output facts, while replacing superseded bodies with stable
 * history coordinates. It never summarizes or interprets project work.
 */
export function compileManagerProjectContinuity(
  source: ManagerProjectContext,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS,
  warning?: (observation: { readonly code: "MANAGER_CONTINUITY_MATERIAL_CONSULTATION_OVERFLOW";
    readonly counters: { readonly consultations: number; readonly deliveredConsultations: number; readonly consultationLimit: number } }) => void,
): ManagerProjectContinuityContext {
  const bounds = continuityBounds(limits);
  const requirementSets = source.requirementSets.map((state) => compactRequirementSet(state, bounds.versionHistory));
  const planVersions = source.planVersions.map((state) => compactPlanVersion(state, bounds.versionHistory));
  const consultations = compactConsultations(source, bounds);
  const deliveredConsultations = new Set(consultations.map(({ id }) => id));
  const omittedMaterial = source.consultations.filter(consultation => isMaterialConsultation(consultation) &&
    !deliveredConsultations.has(consultation.id)).length;
  if (omittedMaterial > 0) {
    // Presentation capacity cannot revoke otherwise valid Task authority.
    try { warning?.({ code: "MANAGER_CONTINUITY_MATERIAL_CONSULTATION_OVERFLOW", counters: {
      consultations: source.consultations.filter(isMaterialConsultation).length,
      deliveredConsultations: consultations.filter(isMaterialConsultation).length,
      consultationLimit: bounds.consultations,
    } }); } catch { /* A warning observer cannot block context preparation. */ }
  }
  const projectPlans = source.projectPlans.slice(-bounds.olderPlans);
  const projectMemory = structuredClone(source.projectMemory ?? []);
  const statusAnswers = structuredClone(source.statusAnswers ?? []).slice(-16);
  const omitted = {
    requirementVersionBodies: source.requirementSets.reduce(
      (count, state, index) =>
        count + state.versions.length - (requirementSets[index]?.heads.length ?? 0),
      0,
    ),
    requirementHistoryCoordinates: requirementSets.reduce(
      (count, state) => count + state.historyOmitted,
      0,
    ),
    planVersionBodies: source.planVersions.reduce(
      (count, state, index) =>
        count + state.versions.length - (planVersions[index]?.heads.length ?? 0),
      0,
    ),
    planHistoryCoordinates: planVersions.reduce(
      (count, state) => count + state.historyOmitted,
      0,
    ),
    completedConsultations: source.consultations.filter(consultation =>
      !isMaterialConsultation(consultation) && !deliveredConsultations.has(consultation.id)).length,
    ...(omittedMaterial === 0 ? {} : { materialConsultations: omittedMaterial }),
    legacyProjectPlans: Math.max(0, source.projectPlans.length - projectPlans.length),
  };
  const fullArtifactRoutes = [
    ...source.requirementSets.map(({ id }) => `requirement-set:${id}`),
    ...source.planVersions.map(({ id }) => `plan-version:${id}`),
    ...source.consultations.map(({ id }) => `consultation:${id}`),
    `project-jira:${source.jira.asOfPosition}`,
  ].sort((left, right) => left.localeCompare(right, "en"));
  const coveredSourceHash = digest(JSON.stringify(sourceCoordinates(source)));
  const payload = {
    ...(source.projectRepository === undefined ? {} : { projectRepository: structuredClone(source.projectRepository) }),
    ...(source.chatrooms === undefined ? {} : { chatrooms: structuredClone(source.chatrooms) }),
    ...(source.chatroomObservedAt === undefined ? {} : { chatroomObservedAt: source.chatroomObservedAt }),
    ...(source.technicalCollaboration === undefined ? {} : { technicalCollaboration: structuredClone(source.technicalCollaboration) }),
    schemaVersion: "project-continuity-v1" as const,
    compilerVersion: "project-continuity-compiler-v1" as const,
    asOfPosition: source.jira.asOfPosition,
    truncated: source.truncated || source.jira.truncated,
    coveredSourceHash,
    omitted,
    ...(omittedMaterial === 0 ? {} : { retrieval: { sourceKind: "projectContext" as const,
      canonicalObjectIdPattern: "context:<section>:part:<zeroBasedPart>",
      instructions: "Some material consultation bodies are omitted from this bounded view, not absent or settled. Read the complete consultations section through corpus_search/corpus_fetch before relying on its decisions; begin with part 0, follow partCount and require the same sourceVersion when joining fragments.",
    } }),
    fullArtifactRoutes,
    jira: structuredClone(source.jira),
    projectPlans: structuredClone(projectPlans),
    requirementSets,
    planVersions,
    consultations,
    materialUpdates: structuredClone(source.materialUpdates),
    commandReceipts: structuredClone(source.commandReceipts),
    consultantResponseFailures: structuredClone(
      source.consultantResponseFailures,
    ),
    managerTurnFailures: managerVisibleTurnFailures(source.managerTurnFailures),
    workActivationFailures: structuredClone(source.workActivationFailures ?? []),
    outputFiles: [...source.outputFiles],
    deliveryPreview: structuredClone(source.deliveryPreview),
    projectMemory,
    statusAnswers,
    ...(source.statusView === undefined
      ? {}
      : { statusView: structuredClone(source.statusView) }),
  };
  return {
    ...payload,
    canonicalPayloadHash: digest(JSON.stringify(payload)),
  };
}

function assignedPlanContext(plan: ManagerProjectContext["projectPlan"], task: ManagedWorkTaskContext,
  current?: ProjectJiraItem): ManagerProjectContinuityContext["acceptedPlanContext"] {
  if (!plan?.acceptedAt || plan.projectId !== task.scope.projectId || plan.tenantId !== task.scope.tenantId ||
      !current?.request?.stageId || current.version !== task.workItemVersion) return undefined;
  const stage = plan.stages.find(entry => entry.id === current.request?.stageId);
  if (!stage) return undefined;
  const planned = stage.tasks.find(entry => entry.id === current.request?.planTaskId);
  if (current.request.planTaskId && !planned) return undefined;
  const prerequisites = stage.tasks.flatMap(entry =>
    entry.owner === "you" && entry.done && planned?.after.includes(entry.id)
      ? [{ id: entry.id, title: entry.title, ...entry.done }] : []);
  if (plan.guardrails.length === 0 && prerequisites.length === 0) return undefined;
  return { version: plan.version, stageId: stage.id, guardrails: [...plan.guardrails], prerequisites };
}

/**
 * Scope the shared accepted baseline to the consultant's exact Task, explicit
 * review references and dependencies, with history on demand.
 * This is selection by typed assignment coordinates, not a service-authored
 * work or recovery decision.
 */
export function compileConsultantProjectBaseline(
  project: ManagerProjectContinuityContext,
  task: ManagedWorkTaskContext,
  agentId: string,
  followup?: string,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS,
  plan?: ManagerProjectContext["projectPlan"],
): ManagerProjectContinuityContext {
  const current = project.jira.items.find(({ id }) => id === task.workItemId);
  const acceptedPlanContext = assignedPlanContext(plan, task, current);
  const { links, review: reviewTask } = taskPredecessors(project.jira.items, task, current);
  const includedIds = new Set<string>([task.workItemId]);
  // A correction can address a large request. Its results travel only in the bounded handoff.
  for (const [id, relation] of links) if (relation !== "requestFixSource") includedIds.add(id);
  const sourceJiraItems = project.jira.items.filter(({ id }) => includedIds.has(id));
  const jiraItems = sourceJiraItems.map((item) =>
    consultantJiraIndexItem(item, item.id === task.workItemId));

  const reviewFindings = (project.jira.reviewFindings ?? []).filter((finding) =>
    ((reviewTask?.kind === "findingFix" || reviewTask?.kind === "focusedRecheck") &&
      reviewTask.findings.some(({ findingId }) => findingId === finding.findingId)) ||
    includedIds.has(finding.subjectWorkItemId) ||
    includedIds.has(finding.sourceReviewWorkItemId) ||
    (finding.fix !== undefined && includedIds.has(finding.fix.workItemId)) ||
    (finding.recheck !== undefined && includedIds.has(finding.recheck.workItemId))
  );
  const selectedPlanVersions = project.planVersions.filter(({ heads }) =>
    heads.some(({ id }) => id === task.scope.planVersionId)
  );
  const requirementSetIds = new Set(
    selectedPlanVersions.flatMap(({ heads }) =>
      heads
        .filter(({ id }) => id === task.scope.planVersionId)
        .map(({ requirementSetBinding }) =>
          requirementSetBinding.requirementSetId
        )
    ),
  );
  const requirementSets = project.requirementSets.filter(({ id }) =>
    requirementSetIds.has(id)
  );
  const requirementVersionIds = new Set(
    selectedPlanVersions.flatMap(({ heads }) =>
      heads
        .filter(({ id }) => id === task.scope.planVersionId)
        .map(({ requirementSetBinding }) =>
          requirementSetBinding.requirementSetVersionId
        )
    ),
  );
  const consultations = project.consultations.filter(({ specification }) =>
    requirementVersionIds.has(specification.requirementSetVersionId) ||
    specification.planVersionId === task.scope.planVersionId
  );
  const materialUpdates = project.materialUpdates.filter(({ authorId, workItemId }) =>
    authorId === agentId ||
    (workItemId !== null && includedIds.has(workItemId))
  );
  const linked = linkedTaskHandoff(task, links, reviewTask, project.jira.items, project.jira.reviewFindings ?? [],
    project.jira.contextForm === "index", limits, current);
  const query = [followup, task.executionContract?.humanDirection?.followup?.instructions ??
      task.managerTask?.humanDirection?.followup?.instructions,
    current?.title, task.managerTask?.summary, ...(task.executionContract?.git?.ownedPaths ?? []),
    ...task.decisionAndSourceRefs, ...(task.requirementRefs ?? []), current?.description, task.outcomeRef,
    ...(task.executionContract?.acceptanceCriteria ?? [])].filter(Boolean).join("\n");
  const handoff = withRelevantTaskHistory(linked, links, project, task, query, limits);
  const covered = new Set([`observed:jira:${task.workItemId}`]);
  for (const result of handoff?.items ?? []) {
    if (result.latestSubmission !== undefined) covered.add(`observed:jira:${result.workItemId}`);
  }
  // The plain observed Jira text has no source hashes. Never let an older, unqualified
  // copy of a submitted result bypass the handoff's repository and evidence checks.
  for (const item of project.jira.items) {
    if (item.level === "task" && (item.submissions.length || item.state === "CANCELLED" || item.state === "CLOSED" ||
        item.reconciliationRequired || item.evidence.some(entry => entry.quarantined) || item.checks.some(check => check.state === "FAILED")))
      covered.add(`observed:jira:${item.id}`);
  }
  for (const failure of project.workActivationFailures ?? []) covered.add(`observed:jira:${failure.workItemId}`);
  // Drafts and replaced plan heads can still be retrieved deliberately. Only
  // accepted heads matching the Task's binding belong in the automatic brief.
  const accepted = new Map<string, number>();
  for (const set of requirementSets) {
    if (set.acceptedHead && requirementVersionIds.has(set.acceptedHead.versionId))
      accepted.set(`observed:requirement-set:${set.id}`, set.version);
  }
  for (const plan of selectedPlanVersions) {
    if (plan.acceptedHead?.versionId === task.scope.planVersionId) accepted.set(`observed:plan:${plan.id}`, plan.version);
  }
  const memorySelection = selectRelevantProjectMemory(
    project.projectMemory.filter(({ recordId, factKind, version }) => !covered.has(recordId) &&
      (factKind !== "plan" && factKind !== "requirementSet" || accepted.get(recordId) === version)),
    query, limits, new Set([...task.decisionAndSourceRefs, ...(task.requirementRefs ?? []), ...accepted.keys()]),
    project.jira.items, includedIds);
  const fullArtifactRoutes = [
    ...requirementSets.map(({ id }) => `requirement-set:${id}`),
    ...selectedPlanVersions.map(({ id }) => `plan-version:${id}`),
    ...consultations.map(({ id }) => `consultation:${id}`),
    ...sourceJiraItems.map(({ id }) => `work-item:${id}`),
    ...reviewFindings.map(({ fullArtifactRoute }) => fullArtifactRoute),
  ].sort((left, right) => left.localeCompare(right, "en"));
  const coveredSourceHash = digest(JSON.stringify({
    asOfPosition: project.asOfPosition,
    jira: sourceJiraItems.map(({ id, version }) => ({ id, version })),
    acceptedPlanContext,
    ...(handoff ? { linkedTaskHandoff: handoff } : {}),
    reviewFindings: reviewFindings.map(({ findingId, generation, lifecycle }) => ({
      findingId,
      generation,
      lifecycle,
    })),
    requirementSets: requirementSets.map(({ id, version, latestVersionId }) => ({
      id,
      version,
      latestVersionId,
    })),
    planVersions: selectedPlanVersions.map(({ id, version, latestVersionId }) => ({
      id,
      version,
      latestVersionId,
    })),
    consultations: consultations.map(({ id, version, status }) => ({
      id,
      version,
      status,
    })),
    ...(project.projectRepository === undefined ? {} : { projectRepository: project.projectRepository }),
    outputFiles: project.outputFiles,
    deliveryPreview: project.deliveryPreview,
    projectMemory: project.projectMemory.map(
      ({ recordId, version, contentHash, epistemic, trust }) => ({
        recordId,
        version,
        contentHash,
        epistemic,
        trust,
      }),
    ),
  }));
  const { linkedTaskHandoff: _priorHandoff, acceptedPlanContext: _priorPlan,
    sourceKnowledge: _previousCheckout, ...projectContext } = project;
  const scoped = {
    ...projectContext,
    ...(acceptedPlanContext === undefined ? {} : { acceptedPlanContext }),
    ...(handoff === undefined ? {} : { linkedTaskHandoff: handoff }),
    ...(project.projectRepository === undefined ? {} : { projectRepository: compileProjectRepositoryWorkingIndex(project.projectRepository, limits) }),
    contextForm: "workingSet" as const,
    retrieval: { sourceKind: "projectContext" as const,
      canonicalObjectIdPattern: "context:<section>:part:<zeroBasedPart>",
      instructions: "Jira items here are an index, not complete Task bodies. Use get_related_work(workItemId) for linked Tasks, or corpus_search with sourceKinds=[jira] and an exact ID followed by corpus_fetch. Inspect source files in the assigned checkout using executionContract.git.ownedPaths and sourceCandidates. Other corpus sections include requirementSets, planVersions, consultations, projectPlans, projectRepository, outputFiles and chatrooms; begin with part 0, follow its partCount and require the same sourceVersion when joining JSON fragments. Use memory_search/memory_fetch for prior knowledge. Omitted bodies are not absent records.",
    },
    coveredSourceHash,
    jira: {
      ...project.jira,
      contextForm: "index" as const,
      items: structuredClone(jiraItems),
      reviewFindings: structuredClone(reviewFindings),
    },
    projectPlans: [],
    requirementSets: requirementSets.map((state) => ({ ...structuredClone(state), heads: [], history: [], historyOmitted: state.historyTotal })),
    planVersions: selectedPlanVersions.map((state) => ({ ...structuredClone(state), heads: [], history: [], historyOmitted: state.historyTotal })),
    consultations: [],
    materialUpdates: structuredClone(materialUpdates.filter(({ workItemId }) => workItemId === task.workItemId)),
    chatrooms: [],
    technicalCollaboration: {},
    projectMemory: memorySelection.memory,
    projectMemorySelection: memorySelection.selection,
    omitted: {
      ...project.omitted,
      requirementVersionBodies: project.omitted.requirementVersionBodies + project.requirementSets.reduce((count, state) => count + state.heads.length, 0),
      requirementHistoryCoordinates: project.requirementSets.reduce((count, state) => count + state.historyTotal, 0),
      planVersionBodies: project.omitted.planVersionBodies + project.planVersions.reduce((count, state) => count + state.heads.length, 0),
      planHistoryCoordinates: project.planVersions.reduce((count, state) => count + state.historyTotal, 0),
      completedConsultations: project.omitted.completedConsultations + project.consultations.filter(consultation => !isMaterialConsultation(consultation)).length,
      ...(project.omitted.materialConsultations === undefined && !project.consultations.some(isMaterialConsultation) ? {} : {
        materialConsultations: (project.omitted.materialConsultations ?? 0) + project.consultations.filter(isMaterialConsultation).length,
      }),
      legacyProjectPlans: project.omitted.legacyProjectPlans + project.projectPlans.length,
      projectMemoryRecords: memorySelection.selection.omittedRecords,
      jiraItemBodies: sourceJiraItems.length,
      jiraSubmissionBodies: sourceJiraItems.reduce((count, item) => count + item.submissions.length, 0),
    },
    truncated: project.truncated,
    commandReceipts: [],
    consultantResponseFailures: [],
    managerTurnFailures: [],
    workActivationFailures: [],
    statusAnswers: [],
    fullArtifactRoutes,
    ...(project.statusView === undefined
      ? {}
      : {
          statusView: {
            ...structuredClone(project.statusView),
            claims: project.statusView.claims.filter(({ key }) =>
              key.startsWith("project:") ||
              [...includedIds].some((id) => key.startsWith(`work:${id}:`))
            ),
          },
        }),
  };
  const result = {
    ...scoped,
    canonicalPayloadHash: digest(JSON.stringify({
      ...scoped,
      canonicalPayloadHash: undefined,
    })),
  };
  return result;
}

/** Startup coordinates only; exact Jira bodies remain available from live Task reads and the project corpus. */
function consultantJiraIndexItem(item: ProjectJiraItem, current: boolean): ProjectJiraItem {
  const latest = current ? item.submissions.at(-1) : undefined;
  return {
    ...item,
    ...(item.executionContract?.git?.ownedPaths === undefined
      ? {} : { gitOwnedPaths: [...item.executionContract.git.ownedPaths] }),
    description: "",
    executionContract: null,
    checks: current ? item.checks : [],
    evidence: current ? item.evidence : [],
    submissions: latest === undefined ? [] : [{
      id: latest.id,
      summary: latest.summary.slice(0, 240),
      artifactRefs: [...latest.artifactRefs],
      checkRefs: [],
      evidenceRefs: [],
      risks: [],
      submittedAt: latest.submittedAt,
    }],
    resolutionProposal: null,
    latestResolution: item.latestResolution === null ? null : {
      ...item.latestResolution, summary: "", evidenceIds: [], checkVersions: {},
    },
  };
}

/** Retain latest, accepted and currently draft/proposed bodies plus bounded history coordinates and current acceptance. */
function compactRequirementSet(
  state: ManagerProjectContext["requirementSets"][number],
  historyLimit: number,
): ManagerContinuityRequirementSet {
  const latest = state.versions.at(-1);
  if (latest === undefined) throw new Error("MANAGER_CONTINUITY_REQUIREMENT_EMPTY");
  const latestStanding = new Map<string, typeof state.standings[number]>();
  for (const standing of state.standings) {
    latestStanding.set(standing.versionId, standing);
  }
  const headIds = new Set<string>([latest.id]);
  if (state.acceptedHead !== undefined) headIds.add(state.acceptedHead.versionId);
  for (const [versionId, standing] of latestStanding) {
    if (standing.lifecycle === "draft" || standing.lifecycle === "proposed") {
      headIds.add(versionId);
    }
  }
  const heads = state.versions
    .filter(({ id }) => headIds.has(id))
    .map((version) => structuredClone(version));
  const fullHistory = state.versions.map((version) => {
    const standing = latestStanding.get(version.id);
    return {
      versionId: version.id,
      ordinal: version.ordinal,
      contentHash: version.contentHash,
      ...(version.parentVersionId === undefined
        ? {}
        : { parentVersionId: version.parentVersionId }),
      ...(standing === undefined ? {} : { lifecycle: standing.lifecycle }),
      createdAt: version.createdAt,
    };
  });
  const history = fullHistory.slice(-historyLimit);
  const currentAcceptance = state.acceptedHead === undefined
    ? undefined
    : state.acceptances.findLast(({ version }) =>
        version.versionId === state.acceptedHead?.versionId
      );
  return {
    id: state.id,
    version: state.version,
    headGeneration: state.headGeneration,
    latestVersionId: latest.id,
    heads,
    historyTotal: fullHistory.length,
    historyOmitted: fullHistory.length - history.length,
    history,
    ...(state.acceptedHead === undefined
      ? {}
      : { acceptedHead: structuredClone(state.acceptedHead) }),
    ...(currentAcceptance === undefined
      ? {}
      : { currentAcceptance: structuredClone(currentAcceptance) }),
    requirementsOutdatedPlanVersionIds: [
      ...state.requirementsOutdatedPlanVersionIds,
    ],
    dispatchHolds: [...state.dispatchHolds],
  };
}

/** Retain latest/accepted plan bodies and bounded history coordinates without rewriting authored content. */
function compactPlanVersion(
  state: ManagerProjectContext["planVersions"][number],
  historyLimit: number,
): ManagerContinuityPlanVersion {
  const latest = state.versions.at(-1);
  if (latest === undefined) throw new Error("MANAGER_CONTINUITY_PLAN_EMPTY");
  const headIds = new Set([latest.id]);
  if (state.acceptedHead !== undefined) headIds.add(state.acceptedHead.versionId);
  const fullHistory = state.versions.map((version) => ({
    versionId: version.id,
    ordinal: version.ordinal,
    contentHash: version.contentHash,
    ...(version.parentVersionId === undefined
      ? {}
      : { parentVersionId: version.parentVersionId }),
    requirementSetId: version.requirementSetBinding.requirementSetId,
    requirementSetVersionId:
      version.requirementSetBinding.requirementSetVersionId,
    proposedAt: version.proposedAt,
  }));
  const history = fullHistory.slice(-historyLimit);
  return {
    id: state.id,
    version: state.version,
    latestVersionId: latest.id,
    heads: state.versions
      .filter(({ id }) => headIds.has(id))
      .map((version) => structuredClone(version)),
    historyTotal: fullHistory.length,
    historyOmitted: fullHistory.length - history.length,
    history,
    ...(state.acceptedHead === undefined
      ? {}
      : { acceptedHead: structuredClone(state.acceptedHead) }),
  };
}

/** Identify unfinished or dissenting consultations without interpreting their positions. */
function isMaterialConsultation(consultation: ManagerProjectContext["consultations"][number]): boolean {
  return consultation.status !== "completed" || consultation.responses.some(({ dissent }) => dissent !== undefined);
}

/** Keep a bounded material tail and routine completions; omitted bodies stay in the exact source with retrieval coordinates. */
function compactConsultations(
  source: ManagerProjectContext,
  bounds: ContinuityBounds,
): ManagerProjectContext["consultations"] {
  const allMaterial = source.consultations.filter(isMaterialConsultation);
  const material = allMaterial.length <= bounds.consultations ? allMaterial : [...allMaterial]
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt, "en") || left.id.localeCompare(right.id, "en"))
    .slice(-bounds.consultations);
  const recentCompleted = source.consultations
    .filter(consultation => !isMaterialConsultation(consultation))
    .slice(-bounds.recentConsultations);
  return [...material, ...recentCompleted]
    .sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt, "en") ||
      left.id.localeCompare(right.id, "en")
    )
    .map(compactConsultation);
}

/** Copy public consultation positions and evidence while omitting response accounting details. */
function compactConsultation(
  consultation: ManagerProjectContext["consultations"][number],
): ManagerProjectContext["consultations"][number] {
  return {
    ...structuredClone(consultation),
    responses: consultation.responses.map((response) => ({
      responseId: response.responseId,
      participantId: response.participantId,
      round: response.round,
      recommendation: response.recommendation,
      findings: structuredClone(response.findings),
      risks: structuredClone(response.risks),
      openQuestions: structuredClone(response.openQuestions),
      ...(response.dissent === undefined
        ? {}
        : { dissent: structuredClone(response.dissent) }),
      completedAt: response.completedAt,
    })),
  };
}

/** Collect source versions and selected stable evidence coordinates for the continuity source hash. */
function sourceCoordinates(source: ManagerProjectContext): unknown {
  return {
    ...(source.projectRepository === undefined ? {} : { projectRepository: structuredClone(source.projectRepository) }),
    ...(source.chatrooms === undefined ? {} : { chatrooms: source.chatrooms }),
    ...(source.chatroomObservedAt === undefined ? {} : { chatroomObservedAt: source.chatroomObservedAt }),
    ...(source.technicalCollaboration === undefined ? {} : { technicalCollaboration: source.technicalCollaboration }),
    asOfPosition: source.jira.asOfPosition,
    jira: {
      items: source.jira.items.map(({ id, version, state, evidence, submissions }) => ({
        id,
        version,
        state,
        evidence: evidence.map(({ id: evidenceId }) => evidenceId),
        submissions: (submissions ?? []).map(({ id: submissionId }) => submissionId),
      })),
      reviewFindings: (source.jira.reviewFindings ?? []).map((finding) => ({
        findingId: finding.findingId,
        generation: finding.generation,
        lifecycle: finding.lifecycle,
        sourceReviewWorkItemId: finding.sourceReviewWorkItemId,
        subjectWorkItemId: finding.subjectWorkItemId,
        subjectVersion: finding.subjectVersion,
        fixWorkItemId: finding.fix?.workItemId ?? null,
        recheckWorkItemId: finding.recheck?.workItemId ?? null,
      })),
    },
    requirementSets: source.requirementSets.map(({ id, version, versions }) => ({
      id,
      version,
      versions: versions.map(({ id: versionId, contentHash }) => ({
        versionId,
        contentHash,
      })),
    })),
    planVersions: source.planVersions.map(({ id, version, versions }) => ({
      id,
      version,
      versions: versions.map(({ id: versionId, contentHash }) => ({
        versionId,
        contentHash,
      })),
    })),
    consultations: source.consultations.map(({ id, version, status }) => ({
      id,
      version,
      status,
    })),
    updates: source.materialUpdates.map(({ authorId, workItemId, kind, committedAt }) => ({
      authorId,
      workItemId,
      kind,
      committedAt,
    })),
    receipts: source.commandReceipts.map(({ receiptId, status, currentVersion }) => ({
      receiptId,
      status,
      currentVersion,
    })),
    workActivationFailures: (source.workActivationFailures ?? []).map((failure) => ({
      attentionSourceId: failure.attentionSourceId,
      workItemId: failure.workItemId,
      workItemVersion: failure.workItemVersion,
      agentId: failure.agentId,
      reasonCode: failure.reasonCode,
    })),
    outputFiles: source.outputFiles,
    deliveryPreview: source.deliveryPreview,
    projectMemory: (source.projectMemory ?? []).map(
      ({ recordId, version, contentHash, governance, epistemic, trust }) => ({
        recordId,
        version,
        contentHash,
        governance,
        epistemic,
        trust,
      }),
    ),
    statusAnswers: (source.statusAnswers ?? []).map((answer) => ({
      messageId: answer.messageId,
      committedAt: answer.committedAt,
      contextReceiptId: answer.contextReceiptId,
      contextReceiptHash: answer.contextReceiptHash,
      statusView: {
        projectId: answer.statusView.projectId,
        asOf: answer.statusView.asOf,
        claimKeys: answer.statusView.claims.map(({ key }) => key),
      },
      observedClaimKeys: answer.observedClaims.map(({ key }) => key),
      forecast: answer.forecast === undefined
        ? null
        : {
            scenarioId: answer.forecast.scenarioId,
            version: answer.forecast.version,
            inputBoundary: answer.forecast.inputBoundary,
          },
    })),
    ...(source.statusView === undefined
      ? {}
      : {
          statusView: {
            projectId: source.statusView.projectId,
            asOf: source.statusView.asOf,
            claims: source.statusView.claims.map(
              ({ key, kind, valueRef, evidenceRef }) => ({
                key,
                kind,
                valueRef,
                evidenceRef,
              }),
            ),
          },
        }),
  };
}

/** Fingerprint the constructed continuity payload or source-coordinate representation. */
function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
