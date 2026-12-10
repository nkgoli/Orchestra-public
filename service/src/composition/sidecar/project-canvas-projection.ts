/** Builds vision and accepted-plan canvases from committed requirements, consultations and work, retaining versioned source/evidence coordinates. */
import { createHash } from "node:crypto";

import {
  buildCanvasEnvelope,
  type CanvasEnvelope,
  type CanvasFact,
  type CanvasGroup,
  type CanvasPresentationProposal,
  type ConsultationRunState,
  type PlanVersionRecord,
  type PlanVersionState,
  type RequirementSetState,
  type RequirementSetVersion,
  type WorkItemState,
} from "../../domain/index.js";

const AUTHORIZED_VIEWER_CLASS = "project-member";
const AUTHORIZATION_GENERATION = "local-auth-1";
const PROJECTION_VERSION = "project-canvas-v1";
const MAX_BLUEPRINT_FACTS = 240;

export interface ProjectCanvasProjection {
  readonly envelope: CanvasEnvelope;
  readonly proposal?: CanvasPresentationProposal;
}

/**
 * UI-150/UI-151/UI-152/UI-153/UI-156: build bounded contextual views from one
 * committed project-feed boundary. The projection never asks a provider to restate
 * facts and never infers completion from chat prose.
 */
export function projectCanvasProjections(input: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly asOfPosition: string;
  readonly asOfInstant: string;
  readonly requirementSets: readonly RequirementSetState[];
  readonly planVersions: readonly PlanVersionState[];
  readonly consultations: readonly ConsultationRunState[];
  readonly workItems: readonly WorkItemState[];
}): readonly ProjectCanvasProjection[] {
  const requirement = currentRequirement(input.requirementSets);
  if (requirement === undefined) return [];
  const vision = visionProjection(input, requirement.state, requirement.version);
  const plan = currentAcceptedPlan(input.planVersions);
  return plan === undefined
    ? [vision]
    : [vision, blueprintProjection(input, plan.state, plan.version)];
}

/** Group the selected requirement’s outcome, open questions and related consultations, with an exact open-requirement action and invalidation subjects. */
function visionProjection(
  input: Parameters<typeof projectCanvasProjections>[0],
  state: RequirementSetState,
  version: RequirementSetVersion,
): ProjectCanvasProjection {
  const source = requirementCoordinate(state, version);
  const relevantConsultations = input.consultations.filter(
    ({ specification }) => specification.requirementSetVersionId === version.id,
  );
  const openQuestions = version.content.openQuestions.filter(
    ({ status }) => status === "open",
  );
  const groups: CanvasGroup[] = [
    {
      groupId: "outcome",
      order: 0,
      label: "Outcome",
      facts: [
        fact("desired-outcome", 0, "Desired outcome", lifecycle(state, version), "observed", source, {
          detail: version.content.desiredOutcome,
          actionId: "openRequirement",
        }),
        fact("scope", 1, "Established scope", scopeLabel(version), "observed", source, {
          detail: `${version.content.acceptanceCriteria.length} acceptance criteria · ${version.content.constraints.length} constraints`,
          actionId: "openRequirement",
        }),
      ],
    },
    {
      groupId: "questions",
      order: 1,
      label: "Open questions",
      facts: openQuestions.length === 0
        ? [fact("questions-settled", 0, "Open questions", "None recorded", "passed", source)]
        : openQuestions.map((question, order) =>
            fact(`question:${question.key}`, order, question.key, question.blocking ? "Blocking" : "Open", "unknown", source, {
              detail: `${question.text} · affects ${question.affectsDecision}`,
              actionId: "openRequirement",
            }),
          ),
    },
    {
      groupId: "consultations",
      order: 2,
      label: "Consultations",
      facts: relevantConsultations.length === 0
        ? [fact("consultations-none", 0, "Consultations", "None recorded", "observed", source)]
        : relevantConsultations.map((consultation, order) => consultationFact(consultation, order)),
    },
    {
      groupId: "decisions",
      order: 3,
      label: "Decision points",
      facts: decisionFacts(openQuestions, relevantConsultations, source),
    },
  ];
  const sources = coordinates(groups, "sourceCoordinates");
  const evidence = coordinates(groups, "evidenceCoordinates");
  const generation = Math.max(1, state.version + relevantConsultations.reduce((sum, item) => sum + item.version, 0));
  const envelope = buildCanvasEnvelope({
    tenantId: input.tenantId,
    projectId: input.projectId,
    authorizedViewerClass: AUTHORIZED_VIEWER_CLASS,
    projectionName: "ProjectVisionCanvas",
    projectionVersion: PROJECTION_VERSION,
    projectionGeneration: generation,
    snapshotGeneration: snapshotGeneration(input.asOfPosition),
    authorizationGeneration: AUTHORIZATION_GENERATION,
    asOf: input.asOfInstant,
    subjectIds: [state.id, version.id, ...relevantConsultations.map(({ id }) => id)],
    sourceCoordinates: sources,
    evidenceCoordinates: evidence,
    viewModel: {
      kind: "vision",
      desiredOutcome: version.content.desiredOutcome,
      groups,
    },
    actions: [{
      actionId: "openRequirement",
      targetId: state.id,
      expectedVersion: state.version,
      sourceCoordinate: source,
    }],
    invalidationSubjects: [
      `requirement-set:${state.id}`,
      ...relevantConsultations.map(({ id }) => `consultation:${id}`),
    ],
    presentationHints: ["quiet", "dense"],
    auditCorrelationId: `canvas:vision:${input.projectId}:${input.asOfPosition}`,
  }, digest);
  return {
    envelope,
    proposal: {
      proposalId: `vision:${version.id}:${generation}`,
      purpose: openQuestions.some(({ blocking }) => blocking) ? "decide" : "explain",
      viewKind: "vision",
      subjectId: state.id,
      sourceCoordinate: source,
      preferredOccupancy: "compact",
      projectionGeneration: generation,
      introduction: "The current Requirement Set and its open decisions are available.",
      current: true,
    },
  };
}

/** Join accepted plan Tasks to committed work and evidence, capping displayed milestones at 31 and plan facts at 240. */
function blueprintProjection(
  input: Parameters<typeof projectCanvasProjections>[0],
  state: PlanVersionState,
  version: PlanVersionRecord,
): ProjectCanvasProjection {
  const planSource = planCoordinate(state, version);
  const relevantWorkItems = input.workItems.filter(
    ({ planTask }) => planTask?.planVersionId === version.id,
  );
  const workByTask = new Map(
    relevantWorkItems
      .map((workItem) => [workItem.planTask!.taskId, workItem]),
  );
  const featureById = new Map(version.content.features.map((feature) => [feature.featureId, feature]));
  let factCount = 0;
  const groups = version.content.milestones.slice(0, 31).map((milestone, groupOrder) => {
    const facts: CanvasFact[] = [];
    for (const featureId of milestone.featureIds) {
      if (factCount >= MAX_BLUEPRINT_FACTS) break;
      const feature = featureById.get(featureId);
      if (feature === undefined) continue;
      facts.push(fact(
        `feature:${feature.featureId}`,
        facts.length,
        feature.title ?? feature.titleRef,
        "Accepted plan",
        "forecast",
        `${planSource}/feature:${feature.featureId}`,
        {
          detail: feature.dependsOnFeatureIds?.length
            ? `Depends on ${feature.dependsOnFeatureIds.join(", ")}`
            : "No Feature dependencies",
        },
      ));
      factCount += 1;
      for (const taskId of feature.taskIds) {
        if (factCount >= MAX_BLUEPRINT_FACTS) break;
        const task = version.content.tasks.find((candidate) => candidate.taskId === taskId);
        if (task === undefined) continue;
        const workItem = workByTask.get(task.taskId);
        const taskSource = `${planSource}/task:${task.taskId}`;
        const workSource = workItem === undefined
          ? undefined
          : `work-item:${workItem.id}@${workItem.version}`;
        facts.push(fact(
          `task:${task.taskId}`,
          facts.length,
          task.title ?? task.titleRef,
          workItem?.lifecycle ?? "Accepted plan",
          workItemState(workItem),
          taskSource,
          {
            detail: taskDetail(task.assignedAgentId, task.dependsOnTaskIds),
            additionalSources: workSource === undefined ? [] : [workSource],
            evidenceCoordinates: workItem?.evidence.map(({ id }) => `evidence:${id}`) ?? [],
          },
        ));
        factCount += 1;
      }
    }
    return {
      groupId: `milestone:${milestone.milestoneId}`,
      order: groupOrder,
      label: milestone.title ?? milestone.titleRef,
      facts,
    };
  }).filter(({ facts }) => facts.length > 0);
  const totalFacts = version.content.features.length + version.content.tasks.length;
  if (factCount < totalFacts) {
    groups.push({
      groupId: "projection-boundary",
      order: groups.length,
      label: "Projection boundary",
      facts: [fact("projection-boundary", 0, "Visible plan records", `${factCount} of ${totalFacts}`, "observed", planSource)],
    });
  }
  if (groups.length === 0) {
    groups.push({
      groupId: "accepted-plan",
      order: 0,
      label: "Accepted plan",
      facts: [fact("plan-empty", 0, "Plan records", "None recorded", "observed", planSource)],
    });
  }
  const sources = coordinates(groups, "sourceCoordinates");
  const evidence = coordinates(groups, "evidenceCoordinates");
  const generation = Math.max(1, state.version + relevantWorkItems.reduce((sum, item) => sum + item.version, 0));
  const envelope = buildCanvasEnvelope({
    tenantId: input.tenantId,
    projectId: input.projectId,
    authorizedViewerClass: AUTHORIZED_VIEWER_CLASS,
    projectionName: "ProjectBlueprintCanvas",
    projectionVersion: PROJECTION_VERSION,
    projectionGeneration: generation,
    snapshotGeneration: snapshotGeneration(input.asOfPosition),
    authorizationGeneration: AUTHORIZATION_GENERATION,
    asOf: input.asOfInstant,
    subjectIds: [state.id, version.id, ...relevantWorkItems.map(({ id }) => id)],
    sourceCoordinates: sources,
    evidenceCoordinates: evidence,
    viewModel: {
      kind: "blueprint",
      planVersionLabel: `Plan v${version.ordinal}`,
      groups,
    },
    actions: [],
    invalidationSubjects: [
      `plan-version:${state.id}`,
      ...relevantWorkItems.map(({ id }) => `work-item:${id}`),
    ],
    presentationHints: ["dense"],
    auditCorrelationId: `canvas:blueprint:${input.projectId}:${input.asOfPosition}`,
  }, digest);
  return { envelope };
}

/** Walk supplied states from the end, preferring a proposed version over the accepted head and then a draft within each state. */
function currentRequirement(states: readonly RequirementSetState[]): {
  readonly state: RequirementSetState;
  readonly version: RequirementSetVersion;
} | undefined {
  for (const state of [...states].reverse()) {
    const proposed = [...state.standings]
      .reverse()
      .find(({ lifecycle }) => lifecycle === "proposed")?.versionId;
    const draft = [...state.standings]
      .reverse()
      .find(({ lifecycle }) => lifecycle === "draft")?.versionId;
    const versionId = proposed ?? state.acceptedHead?.versionId ?? draft;
    const version = state.versions.find(({ id }) => id === versionId);
    if (version !== undefined) return { state, version };
  }
  return undefined;
}

/** Select the accepted head from the last supplied plan state that has one. */
function currentAcceptedPlan(states: readonly PlanVersionState[]): {
  readonly state: PlanVersionState;
  readonly version: PlanVersionRecord;
} | undefined {
  for (const state of [...states].reverse()) {
    const version = state.versions.find(({ id }) => id === state.acceptedHead?.versionId);
    if (version !== undefined) return { state, version };
  }
  return undefined;
}

/** Read the selected requirement version’s standing, using draft when no standing is recorded. */
function lifecycle(state: RequirementSetState, version: RequirementSetVersion): string {
  return state.standings.find(({ versionId }) => versionId === version.id)?.lifecycle ?? "draft";
}

/** Count functional and nonfunctional requirement entries for the established-scope label. */
function scopeLabel(version: RequirementSetVersion): string {
  return `${version.content.functionalRequirements.length + version.content.nonfunctionalRequirements.length} requirements`;
}

/** Present recorded response/failure counts and source references without treating consultation completion as verification of the result. */
function consultationFact(consultation: ConsultationRunState, order: number): CanvasFact {
  const source = `consultation:${consultation.id}@${consultation.version}`;
  const participantCount = consultation.specification.participants.length;
  const responseCount = consultation.responses.length;
  const failureCount = consultation.failures.length;
  const settledCount = responseCount + failureCount;
  const stateLabel = consultation.status === "active"
    ? "Review in progress"
    : consultation.status === "needsDecision"
      ? "Manager decision needed"
      : "Review complete";
  return fact(`consultation:${consultation.id}`, order, consultation.specification.purpose, stateLabel, consultation.status === "active" ? "provisional" : consultation.status === "needsDecision" ? "unknown" : "observed", source, {
    detail: `${settledCount} of ${participantCount} specialists finished · ${responseCount} ${responseCount === 1 ? "response" : "responses"} · ${failureCount} ${failureCount === 1 ? "failure" : "failures"}`,
    evidenceCoordinates: consultation.responses.flatMap((response) =>
      [...response.findings, ...response.risks, ...response.openQuestions]
        .flatMap(({ evidenceRefs }) => evidenceRefs),
    ),
  });
}

/** List blocking questions and consultations explicitly awaiting a decision, or a sourced empty-state fact. */
function decisionFacts(
  questions: readonly RequirementSetVersion["content"]["openQuestions"][number][],
  consultations: readonly ConsultationRunState[],
  requirementSource: string,
): CanvasFact[] {
  const decisions = [
    ...questions.filter(({ blocking }) => blocking).map((question) => ({
      id: `decision:${question.key}`,
      label: question.affectsDecision,
      stateLabel: "Needs answer",
      source: requirementSource,
    })),
    ...consultations.filter(({ status }) => status === "needsDecision").map((consultation) => ({
      id: `decision:${consultation.id}`,
      label: consultation.specification.question,
      stateLabel: "Consultation needs decision",
      source: `consultation:${consultation.id}@${consultation.version}`,
    })),
  ];
  return decisions.length === 0
    ? [fact("decisions-none", 0, "Decision points", "None recorded", "passed", requirementSource)]
    : decisions.map((decision, order) => fact(decision.id, order, decision.label, decision.stateLabel, "unknown", decision.source));
}

/** Construct one ordered canvas fact and deduplicate its evidence references. */
function fact(
  factId: string,
  order: number,
  label: string,
  stateLabel: string,
  state: CanvasFact["state"],
  source: string,
  options: {
    readonly detail?: string;
    readonly actionId?: CanvasFact["actionId"];
    readonly additionalSources?: readonly string[];
    readonly evidenceCoordinates?: readonly string[];
  } = {},
): CanvasFact {
  return {
    factId,
    order,
    label,
    stateLabel,
    state,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    sourceCoordinates: [source, ...(options.additionalSources ?? [])],
    evidenceCoordinates: [...new Set(options.evidenceCoordinates ?? [])],
    ...(options.actionId === undefined ? {} : { actionId: options.actionId }),
  };
}

/** Map absence to forecast, closed work to passed, and failed checks to failed; other recorded work remains observed. */
function workItemState(workItem: WorkItemState | undefined): CanvasFact["state"] {
  if (workItem === undefined) return "forecast";
  if (workItem.lifecycle === "CLOSED") return "passed";
  if (workItem.checks.some(({ state }) => state === "FAILED")) return "failed";
  return "observed";
}

/** Describe the plan’s exact authored owner and dependencies, preserving unspecified ownership. */
function taskDetail(agentId: string | undefined, dependencies: readonly string[] | undefined): string {
  const owner = agentId === undefined ? "Owner not specified" : `Owner ${agentId}`;
  const dependency = dependencies === undefined || dependencies.length === 0
    ? "no dependencies"
    : `depends on ${dependencies.join(", ")}`;
  return `${owner} · ${dependency}`;
}

/** Collect distinct source or evidence coordinates across all displayed groups. */
function coordinates(groups: readonly CanvasGroup[], key: "sourceCoordinates" | "evidenceCoordinates"): string[] {
  return [...new Set(groups.flatMap(({ facts }) => facts.flatMap((fact) => fact[key])))];
}

/** Bind a requirement version reference to its aggregate revision. */
function requirementCoordinate(state: RequirementSetState, version: RequirementSetVersion): string {
  return `requirement-set:${state.id}/version:${version.id}@${state.version}`;
}

/** Bind a plan version reference to its aggregate revision. */
function planCoordinate(state: PlanVersionState, version: PlanVersionRecord): string {
  return `plan:${state.id}/version:${version.id}@${state.version}`;
}

/** Namespace the supplied committed-feed position for canvas snapshot identity. */
function snapshotGeneration(position: string): string {
  return `project-feed:${position}`;
}

/** Hash the envelope builder’s serialized input with an explicit SHA-256 prefix. */
function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
