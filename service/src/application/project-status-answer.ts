/** Build and resolve status answers against one receipted Jira boundary. Observed claims reference committed state; forecasts remain explicitly authored scenarios with validated input coordinates. */
import {
  createProjectStatusView,
  validateForecastScenario,
  type ForecastScenario,
  type ObservedStatusClaim,
  type ProjectJiraItem,
  type ProjectJiraProjection,
  type ProjectStatusView,
} from "../domain/index.js";
import type {
  ManagerProjectContext,
  ManagerStatusAnswerDecision,
} from "../ports/index.js";

const FORECAST_METHOD_VERSION = "project-lead-forecast-v1";
const FORECAST_CONFIDENCE_CLASSES = new Set(["low", "medium", "high"]);

/** Reject missing or stale observed claims and forecasts that do not bind the supplied status view. */
export class ManagerStatusAnswerError extends Error {
  override readonly name = "ManagerStatusAnswerError";
}

/**
 * Build the one named observed boundary supplied to a Project Lead turn (ADR-053 section 7).
 * These claims are mechanical projections of Jira. Missing schedule or budget aggregates are
 * represented as unavailable rather than inferred from chat, wall clock, or model prose.
 */
export function buildProjectStatusView(
  projectId: string,
  jira: ProjectJiraProjection,
): ProjectStatusView {
  const asOf = `project-feed:${jira.asOfPosition}`;
  const projectEvidence = `project-jira:${projectId}:${jira.asOfPosition}`;
  const claims: ObservedStatusClaim[] = [];
  for (const item of [...jira.items].sort((left, right) =>
    left.id.localeCompare(right.id, "en")
  )) {
    const valueRef = workItemValueRef(item);
    const evidenceRef = workItemEvidenceRef(item);

    const add = (suffix: string, kind: ObservedStatusClaim["kind"]) => {
      claims.push({
        key: workItemClaimKey(item.id, suffix),
        kind,
        valueRef,
        evidenceRef,
        asOf,
      });
    };
    if (item.state === "CLOSED") add("completion", "completion");
    if (["CLAIMED", "IN_PROGRESS", "VERIFYING"].includes(item.state)) {
      add("active", "activeWork");
    }
    if (item.waitKind !== "NONE" || item.attention === "BLOCKED") {
      add("blocker", "blocker");
    }
    if (["AT_RISK", "STALE", "ESCALATED"].includes(item.attention)) {
      add("risk", "risk");
    }
    if (
      item.attention === "NEEDS_INPUT" ||
      item.waitKind === "APPROVAL" ||
      item.waitKind === "USER_INPUT"
    ) {
      add("next-decision", "nextDecision");
    }
    if (item.waitKind === "TIME") add("schedule", "schedule");
  }
  const activeCount = jira.items.filter(({ state }) =>
    state === "CLAIMED" || state === "IN_PROGRESS" || state === "VERIFYING"
  ).length;
  const assignedCount = jira.items.filter(({ assignedTo }) => assignedTo !== null).length;
  claims.push({
    key: "project:capacity",
    kind: "activeWork",
    valueRef: `capacity:active:${activeCount}:assigned:${assignedCount}`,
    evidenceRef: projectEvidence,
    asOf,
  });
  claims.push({
    key: "project:budget",
    kind: "budget",
    valueRef: "budget:unavailable:project-status-v1",
    evidenceRef: projectEvidence,
    asOf,
  });
  return createProjectStatusView(projectId, asOf, claims);
}

export interface ResolvedManagerStatusAnswer {
  readonly statusView: ProjectStatusView;
  readonly observedClaims: readonly ObservedStatusClaim[];
  readonly forecast?: ForecastScenario;
}

/**
 * Resolve only coordinates present in the exact receipted status view. The model may select
 * relevant observed claims and author a labeled forecast, but cannot create an observed fact
 * or bind a forecast to an absent work/budget/capacity/risk input.
 */
export function resolveManagerStatusAnswer(
  decision: ManagerStatusAnswerDecision,
  projectContext: ManagerProjectContext,
): ResolvedManagerStatusAnswer {
  const statusView = projectContext.statusView;
  if (statusView === undefined) {
    throw new ManagerStatusAnswerError("MANAGER_STATUS_VIEW_UNAVAILABLE");
  }
  const byKey = new Map(statusView.claims.map((claim) => [claim.key, claim]));
  if (
    decision.observedClaimKeys.length > 128 ||
    new Set(decision.observedClaimKeys).size !== decision.observedClaimKeys.length
  ) {
    throw new ManagerStatusAnswerError("MANAGER_STATUS_CLAIMS_INVALID");
  }
  const observedClaims = decision.observedClaimKeys.map((key) => {
    const claim = byKey.get(key);
    if (claim === undefined) {
      throw new ManagerStatusAnswerError("MANAGER_STATUS_CLAIM_NOT_CURRENT");
    }
    return structuredClone(claim);
  });
  if (observedClaims.length === 0 && decision.forecast === undefined) {
    throw new ManagerStatusAnswerError("MANAGER_STATUS_ANSWER_EMPTY");
  }
  const forecast = decision.forecast === undefined
    ? undefined
    : resolveForecast(decision.forecast, projectContext, statusView);
  return {
    statusView: structuredClone(statusView),
    observedClaims,
    ...(forecast === undefined ? {} : { forecast }),
  };
}

/** Render selected facts with evidence references and label forecasts separately, escaping all inserted text. */
export function renderManagerStatusAnswer(
  answer: ResolvedManagerStatusAnswer,
  jira: ProjectJiraProjection,
): string {
  const sections = [`Project status — observed as of ${inert(answer.statusView.asOf)}`];
  if (answer.observedClaims.length > 0) {
    sections.push(answer.observedClaims
      .map((claim) => `- ${renderObservedClaim(claim, jira)}`)
      .join("\n"));
  }
  if (answer.forecast !== undefined) {
    const forecast = answer.forecast;
    const affected = forecast.affectedWorkRefs.map((reference) => {
      const item = jira.items.find((candidate) =>
        workItemEvidenceRef(candidate) === reference
      );
      return inert(item?.key ?? reference);
    });
    sections.push([
      "Forecast — Project Lead-authored; not an observed fact",
      `- Range: ${inert(forecast.range.earliest)} to ${inert(forecast.range.latest)}`,
      `- Confidence: ${inert(forecast.confidenceClass)}`,
      `- Method: ${inert(forecast.methodVersion)}`,
      `- Affected work: ${affected.join(", ")}`,
      `- Assumptions: ${forecast.assumptions.map(inert).join("; ")}`,
      `- Excluded uncertainties: ${forecast.excludedUncertainties.length === 0 ? "none declared" : forecast.excludedUncertainties.map(inert).join("; ")}`,
      `- Invalidates when: ${forecast.invalidationSubjects.map(inert).join(", ")}`,
      `- Budget input: ${inert(forecast.budgetInputRef)}`,
      `- Capacity input: ${inert(forecast.capacityInputRef)}`,
    ].join("\n"));
  }
  return sections.join("\n\n");
}

/** Require the known forecast method/version and exact current work, risk, budget, capacity and invalidation references. */
function resolveForecast(
  input: ForecastScenario,
  projectContext: ManagerProjectContext,
  statusView: ProjectStatusView,
): ForecastScenario {
  const scenario = validateForecastScenario(input);
  const allowedRefs = new Set(statusView.claims.flatMap(({ valueRef, evidenceRef }) =>
    [valueRef, evidenceRef]
  ));
  const workRefs = new Set(projectContext.jira.items.map(workItemEvidenceRef));
  const riskRefs = new Set(statusView.claims
    .filter(({ kind }) => kind === "risk")
    .map(({ valueRef }) => valueRef));
  const budgetRef = statusView.claims.find(({ key }) => key === "project:budget")?.valueRef;
  const capacityRef = statusView.claims.find(({ key }) => key === "project:capacity")?.valueRef;
  if (
    scenario.projectId !== statusView.projectId ||
    scenario.inputBoundary !== statusView.asOf ||
    scenario.version !== 1 ||
    scenario.methodVersion !== FORECAST_METHOD_VERSION ||
    !FORECAST_CONFIDENCE_CLASSES.has(scenario.confidenceClass) ||
    scenario.affectedWorkRefs.length === 0 ||
    scenario.affectedWorkRefs.some((reference) => !workRefs.has(reference)) ||
    scenario.dependencyInputRefs.some((reference) => !workRefs.has(reference)) ||
    scenario.riskRefs.some((reference) => !riskRefs.has(reference)) ||
    scenario.invalidationSubjects.some((reference) => !allowedRefs.has(reference)) ||
    scenario.budgetInputRef !== budgetRef ||
    scenario.capacityInputRef !== capacityRef
  ) {
    throw new ManagerStatusAnswerError("MANAGER_FORECAST_BINDING_INVALID");
  }
  return scenario;
}

/** Render the selected claim from Jira state, reporting unavailable budget data explicitly rather than deriving it. */
function renderObservedClaim(
  claim: ObservedStatusClaim,
  jira: ProjectJiraProjection,
): string {
  if (claim.key === "project:capacity") {
    const active = jira.items.filter(({ state }) =>
      state === "CLAIMED" || state === "IN_PROGRESS" || state === "VERIFYING"
    ).length;
    const assigned = jira.items.filter(({ assignedTo }) => assignedTo !== null).length;
    return `${active} active work item(s); ${assigned} assigned item(s). Evidence: ${inert(claim.evidenceRef)}`;
  }
  if (claim.key === "project:budget") {
    return `Budget status is unavailable from this authoritative projection. Evidence: ${inert(claim.evidenceRef)}`;
  }
  const item = jira.items.find((candidate) =>
    claim.key.startsWith(`work:${candidate.id}:`)
  );
  if (item === undefined) {
    throw new ManagerStatusAnswerError("MANAGER_STATUS_CLAIM_ITEM_MISSING");
  }
  const fact = claim.kind === "completion"
    ? `${item.key} is CLOSED`
    : claim.kind === "activeWork"
      ? `${item.key} is ${item.state}`
      : claim.kind === "blocker"
        ? `${item.key} has wait ${item.waitKind} and attention ${item.attention}`
        : claim.kind === "risk"
          ? `${item.key} has attention ${item.attention}`
          : claim.kind === "nextDecision"
            ? `${item.key} requires ${item.waitKind === "NONE" ? item.attention : item.waitKind}`
            : `${item.key} has the observed schedule wait ${item.waitKind}`;
  return `${inert(fact)}. Evidence: ${inert(claim.evidenceRef)}`;
}

/** Give each observed Task status category a stable claim coordinate. */
function workItemClaimKey(itemId: string, suffix: string): string {
  return `work:${itemId}:${suffix}`;
}

/** Pin status evidence to the exact Work Item aggregate version. */
function workItemEvidenceRef(item: ProjectJiraItem): string {
  return `work-item:${item.id}:version:${item.version}`;
}

/** Encode the observed lifecycle, wait and attention values independently of their evidence version. */
function workItemValueRef(item: ProjectJiraItem): string {
  return `work-item:${item.id}:state:${item.state}:wait:${item.waitKind}:attention:${item.attention}`;
}

/** Escape Markdown/autolink metacharacters and collapse model-authored multiline text. */
function inert(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/([`*_{}\[\]()<>#+\-.!|:])/gu, "\\$1");
}
