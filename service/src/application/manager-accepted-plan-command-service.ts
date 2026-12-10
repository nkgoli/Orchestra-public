/** Materializes only the exact accepted Plan version into Jira work. Current acceptance hash, aggregate version and explicit owner eligibility must agree before persistence. */
import type { ManagerPlanAction } from "../ports/index.js";
import type {
  ManagerJiraCommandService,
  ManagerJiraPlanResult,
} from "./manager-jira-command-service.js";
import type { PlanVersionService } from "./plan-version-service.js";
import type { WorkItemCommandAuthority } from "./work-item-service.js";

type MaterializeAction = Extract<
  ManagerPlanAction,
  { readonly action: "materialize" }
>;

/** Provides accepted-Plan reads and mechanical Jira materialization without runtime dispatch ownership. */
export interface ManagerAcceptedPlanCommandDependencies {
  readonly plans: Pick<PlanVersionService, "load">;
  readonly jira: Pick<ManagerJiraCommandService, "persistAcceptedPlan">;
}

/** Binds authored materialization actions to current project authority and the eligible owner set. */
export interface ApplyManagerAcceptedPlanInput {
  readonly humanDirection?: import("../domain/index.js").HumanTaskDirection;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly managerId: string;
  readonly reply: string;
  readonly actions: readonly MaterializeAction[];
  readonly eligibleAgentIds: ReadonlySet<string>;
  readonly authority: WorkItemCommandAuthority;
}

/** Validates exact accepted Plan authority before mechanical Jira materialization. */
export class ManagerAcceptedPlanCommandService {
  readonly #dependencies: ManagerAcceptedPlanCommandDependencies;

  /** Retains the Plan reader and accepted-plan persistence operation. */
  constructor(dependencies: ManagerAcceptedPlanCommandDependencies) {
    this.#dependencies = dependencies;
  }

  /** Checks each exact accepted version and authored feature owner before recording its Jira hierarchy. */
  async apply(
    input: ApplyManagerAcceptedPlanInput,
  ): Promise<readonly ManagerJiraPlanResult[]> {
    const results: ManagerJiraPlanResult[] = [];
    for (const action of input.actions) {
      const state = await this.#dependencies.plans.load(
        input.authority.tenantId,
        action.planId,
      );
      const version = state.versions.find(({ id }) => id === action.planVersionId);
      if (
        state.projectId !== input.projectId ||
        state.version !== action.expectedVersion ||
        state.acceptedHead?.versionId !== action.planVersionId ||
        version === undefined ||
        version.contentHash !== state.acceptedHead.contentHash
      ) throw new Error("MANAGER_ACCEPTED_PLAN_BINDING_INVALID");
      const owners = version.content.features.map(({ assignedAgentId }) => assignedAgentId);
      if (owners.some((owner) => owner === undefined || !input.eligibleAgentIds.has(owner))) {
        throw new Error("MANAGER_ACCEPTED_PLAN_OWNER_INVALID");
      }
      results.push(await this.#dependencies.jira.persistAcceptedPlan({
        tenantId: input.authority.tenantId,
        ...(input.humanDirection === undefined ? {} : { humanDirection: input.humanDirection }),
        projectId: input.projectId,
        sourceMessageId: input.sourceMessageId,
        managerId: input.managerId,
        reply: input.reply,
        planId: state.id,
        planVersion: version,
        authority: input.authority,
      }));
    }
    return results;
  }
}
