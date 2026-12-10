/** Persists authored Plan proposals against an exact accepted Requirement Set binding. Stable IDs translate client references; Jira materialization and execution occur elsewhere. */
import {
  canonicalize,
  type CanonicalValue,
  type PlanVersionContent,
  type RequirementSetState,
} from "../domain/index.js";
import type { ManagerPlanAction, ManagerPlanContent } from "../ports/index.js";
import type { PlanVersionAuthority, PlanVersionService } from "./plan-version-service.js";
import type { RequirementSetService } from "./requirement-set-service.js";

type ManagerPlanProposalAction = Exclude<
  ManagerPlanAction,
  { readonly action: "materialize" }
>;

/** Supplies immutable Plan and Requirement Set reads plus proposal persistence and deterministic identities. */
export interface ManagerPlanCommandServiceDependencies {
  readonly plans: Pick<PlanVersionService, "load" | "propose">;
  readonly requirementSets: Pick<RequirementSetService, "load">;
  readonly digest: (canonicalValue: string) => string;
  readonly uuid: (scope: string) => string;
}

/** Carries the authored proposal batch, source receipt and current eligible owner set. */
export interface ApplyManagerPlanActionsInput {
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly contextReceiptId: string;
  readonly actions: readonly ManagerPlanProposalAction[];
  readonly eligibleAgentIds: ReadonlySet<string>;
  readonly authority: PlanVersionAuthority;
}

/** Reports each proposal or revision with its client reference and resulting aggregate version. */
export interface ManagerPlanActionResult {
  readonly clientRef: string;
  readonly action: "propose" | "revise";
  readonly planId: string;
  readonly expectedVersion: number;
  readonly currentVersion: number;
}

/** Persists only the exact Project Lead-authored plan; it creates no Jira work. */
export class ManagerPlanCommandService {
  readonly #dependencies: ManagerPlanCommandServiceDependencies;

  /** Retains the persistence and identity ports used to translate authored Plan content. */
  constructor(dependencies: ManagerPlanCommandServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Checks exact owners and accepted requirements, then persists each proposal with stable identity and expected-version checks. */
  async apply(
    input: ApplyManagerPlanActionsInput,
  ): Promise<readonly ManagerPlanActionResult[]> {
    const results: ManagerPlanActionResult[] = [];
    for (const action of input.actions) {
      this.#assertOwners(action.content, input.eligibleAgentIds);
      const requirementState = await this.#dependencies.requirementSets.load(
        input.authority.tenantId,
        action.requirementSetId,
      );
      const binding = this.#acceptedBinding(action, requirementState, input);
      const scope = [
        "manager-plan-action-v1",
        input.projectId,
        input.sourceMessageId,
        action.clientRef,
      ].join("\0");
      const planId = action.action === "propose"
        ? `plan:${this.#dependencies.uuid(`${scope}\0aggregate`)}`
        : action.planId;
      const current = action.action === "propose"
        ? undefined
        : await this.#dependencies.plans.load(input.authority.tenantId, planId);
      const expectedVersion = action.action === "propose" ? 0 : action.expectedVersion;
      const content = this.#content(action.content, scope, input.sourceMessageId);
      const command = {
        planId,
        versionId: `plan-version:${this.#dependencies.uuid(`${scope}\0version`)}`,
        ordinal: (current?.versions.length ?? 0) + 1,
        requirementSetBinding: binding,
        content,
        contextReceiptId: input.contextReceiptId,
        policyVersion: "policy:manager-plan:v1",
        idempotencyKey: `manager-plan:${this.#dependencies.uuid(scope)}`,
        idempotencyFingerprint: this.#dependencies.digest(
          canonicalize(action as unknown as CanonicalValue),
        ),
        expectedVersion,
        ...(action.action === "revise"
          ? { parentVersionId: action.parentVersionId }
          : {}),
      };
      const result = await this.#dependencies.plans.propose(command, input.authority);
      if (result.appendStatus === "versionConflict") {
        throw new Error("MANAGER_PLAN_VERSION_CONFLICT");
      }
      if (result.appendStatus === "idempotencyConflict") {
        throw new Error("MANAGER_PLAN_IDEMPOTENCY_CONFLICT");
      }
      results.push({
        clientRef: action.clientRef,
        action: action.action,
        planId,
        expectedVersion,
        currentVersion: result.requestedState.version,
      });
    }
    return results;
  }

  /** Requires the requested Requirement Set aggregate version and accepted head before copying its immutable content coordinates. */
  #acceptedBinding(
    action: ManagerPlanProposalAction,
    state: RequirementSetState,
    input: ApplyManagerPlanActionsInput,
  ) {
    const accepted = state.acceptedHead;
    const version = state.versions.find(({ id }) => id === action.requirementSetVersionId);
    if (
      state.projectId !== input.projectId ||
      state.version !== action.expectedRequirementSetVersion ||
      accepted?.versionId !== action.requirementSetVersionId ||
      version === undefined
    ) {
      throw new Error("MANAGER_PLAN_REQUIREMENT_BINDING_INVALID");
    }
    return {
      tenantId: input.authority.tenantId,
      projectId: input.projectId,
      requirementSetId: state.id,
      requirementSetVersionId: version.id,
      requirementSetOrdinal: version.ordinal,
      requirementSetContentHash: version.contentHash,
    };
  }

  /** Rejects an authored feature owner absent from the supplied eligible roster. */
  #assertOwners(content: ManagerPlanContent, eligibleAgentIds: ReadonlySet<string>): void {
    if (content.features.some(({ agentId }) => !eligibleAgentIds.has(agentId))) {
      throw new Error("MANAGER_PLAN_OWNER_INVALID");
    }
  }

  /** Translates authored iteration and feature references into canonical Plan IDs, emitting one Task per feature in this input format. */
  #content(
    authored: ManagerPlanContent,
    scope: string,
    sourceMessageId: string,
  ): PlanVersionContent {
    const iterationIds = new Map(authored.iterations.map(({ clientRef }) => [
      clientRef,
      `iteration:${this.#dependencies.uuid(`${scope}\0iteration\0${clientRef}`)}`,
    ]));
    const featureIds = new Map(authored.features.map(({ clientRef }) => [
      clientRef,
      `feature:${this.#dependencies.uuid(`${scope}\0feature\0${clientRef}`)}`,
    ]));
    const taskIds = new Map(authored.features.map(({ clientRef }) => [
      clientRef,
      `plan-task:${this.#dependencies.uuid(`${scope}\0task\0${clientRef}`)}`,
    ]));

    /** Rejects unresolved client references instead of creating an implicit iteration, feature or dependency. */
    const required = (values: ReadonlyMap<string, string>, key: string, code: string) => {
      const value = values.get(key);
      if (value === undefined) throw new Error(code);
      return value;
    };
    return {
      objectiveRef: `chat-message:${sourceMessageId}`,
      templateKind: authored.templateKind,
      templateVersion: authored.templateVersion,
      milestones: authored.iterations.map((iteration) => {
        const milestoneId = required(iterationIds, iteration.clientRef, "MANAGER_PLAN_ITERATION_INVALID");
        return {
          milestoneId,
          titleRef: `title:${iteration.title}`,
          descriptionRef: `description:${iteration.description}`,
          title: iteration.title,
          description: iteration.description,
          featureIds: authored.features
            .filter(({ iterationRef }) => iterationRef === iteration.clientRef)
            .map(({ clientRef }) => required(featureIds, clientRef, "MANAGER_PLAN_FEATURE_INVALID")),
        };
      }),
      features: authored.features.map((feature) => ({
        featureId: required(featureIds, feature.clientRef, "MANAGER_PLAN_FEATURE_INVALID"),
        milestoneId: required(iterationIds, feature.iterationRef, "MANAGER_PLAN_ITERATION_INVALID"),
        titleRef: `title:${feature.title}`,
        descriptionRef: `description:${feature.description}`,
        title: feature.title,
        description: feature.description,
        assignedAgentId: feature.agentId,
        action: feature.action,
        ...(feature.git === undefined ? {} : { git: structuredClone(feature.git) }),
        ...(feature.githubOperations === undefined ? {} : { githubOperations: structuredClone(feature.githubOperations) }),
        ...(feature.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(feature.gitUpstreamRefresh) }),
        ...(feature.designSkill === undefined ? {} : { designSkill: feature.designSkill }),
        ...(feature.artifactPolicy === undefined
          ? {}
          : { artifactPolicy: feature.artifactPolicy }),
        ...(feature.previewOperationBudget === undefined
          ? {}
          : { previewOperationBudget: feature.previewOperationBudget }),
        acceptanceCriteria: [...feature.acceptanceCriteria],
        evidenceRequirements: [...feature.evidenceRequirements],
        stopCondition: feature.stopCondition,
        ...(feature.reviewTask === undefined
          ? {}
          : { reviewTask: structuredClone(feature.reviewTask) }),
        ...(feature.expectedArtifacts === undefined ? {} : { expectedArtifacts: [...feature.expectedArtifacts] }),
        ...(feature.riskRefs === undefined ? {} : { riskRefs: [...feature.riskRefs] }),
        taskIds: [required(taskIds, feature.clientRef, "MANAGER_PLAN_TASK_INVALID")],
        ...(feature.dependsOn === undefined ? {} : {
          dependsOnFeatureIds: feature.dependsOn.map((ref) =>
            required(featureIds, ref, "MANAGER_PLAN_DEPENDENCY_INVALID")
          ),
        }),
        ...(feature.supersedesFeatureId === undefined
          ? {}
          : { supersedesFeatureId: feature.supersedesFeatureId }),
      })),
      tasks: authored.features.map((feature) => ({
        taskId: required(taskIds, feature.clientRef, "MANAGER_PLAN_TASK_INVALID"),
        taskKey: `PLAN-${this.#dependencies.uuid(`${scope}\0task-key\0${feature.clientRef}`).slice(0, 8).toUpperCase()}`,
        taskHash: `sha256:${this.#dependencies.digest(canonicalize(feature as unknown as CanonicalValue))}`,
        milestoneId: required(iterationIds, feature.iterationRef, "MANAGER_PLAN_ITERATION_INVALID"),
        featureId: required(featureIds, feature.clientRef, "MANAGER_PLAN_FEATURE_INVALID"),
        kind: feature.kind,
        titleRef: `title:${feature.title}`,
        descriptionRef: `description:${feature.description}`,
        title: feature.title,
        description: feature.description,
        requirementKeys: [...feature.requirementRefs],
        acceptanceCriterionKeys: [...feature.acceptanceCriterionRefs],
        action: feature.action,
        ...(feature.git === undefined ? {} : { git: structuredClone(feature.git) }),
        ...(feature.githubOperations === undefined ? {} : { githubOperations: structuredClone(feature.githubOperations) }),
        ...(feature.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(feature.gitUpstreamRefresh) }),
        ...(feature.designSkill === undefined ? {} : { designSkill: feature.designSkill }),
        ...(feature.artifactPolicy === undefined
          ? {}
          : { artifactPolicy: feature.artifactPolicy }),
        ...(feature.previewOperationBudget === undefined
          ? {}
          : { previewOperationBudget: feature.previewOperationBudget }),
        assignedAgentId: feature.agentId,
        acceptanceCriteria: [...feature.acceptanceCriteria],
        evidenceRequirements: [...feature.evidenceRequirements],
        stopCondition: feature.stopCondition,
        ...(feature.reviewTask === undefined
          ? {}
          : { reviewTask: structuredClone(feature.reviewTask) }),
        ...(feature.expectedArtifacts === undefined ? {} : { expectedArtifacts: [...feature.expectedArtifacts] }),
        ...(feature.riskRefs === undefined ? {} : { riskRefs: [...feature.riskRefs] }),
        ...(feature.dependsOn === undefined ? {} : {
          dependsOnTaskIds: feature.dependsOn.map((ref) =>
            required(taskIds, ref, "MANAGER_PLAN_DEPENDENCY_INVALID")
          ),
        }),
      })),
      assumptions: [...authored.assumptions],
      openQuestions: [...authored.openQuestions],
      risks: [...authored.risks],
    };
  }
}
