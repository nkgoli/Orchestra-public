/** Validates native Manager tool arguments and translates authored assignments into the existing work-decision contract. Generated identifiers do not select new scope or owners. */
import { WORK_ITEM_KINDS, agentAssignableProfileIds, isTaskDesignSkill, isAgentAssignableProfile, isSubagentId, isTeamAgent, spawnSubagentId, subagentProfileId, subagentsDoTheWork, validHelperProfileIds } from "../domain/index.js";
import type { ProjectTeam, TaskRecoveryStep } from "../domain/index.js";
import type { JsonObject } from "../domain/index.js";
import type { ManagerTurnDecision } from "../ports/index.js";

/** The native Manager surface carries work intent, never a final-response envelope. */
export const MANAGER_MCP_READ_COMMANDS = ["get_project_context", "list_work", "read_project_context", "get_work", "plan_read", "get_playbook",
  "diagram_list", "diagram_read", "design_list", "design_read", "design_themes", "design_templates", "review_assets"] as const;
/**
 * ADR-311: plan_edit, plan_propose and submit_stage change the shared plan; approving a phase stays the human's. ADR-315: the Agent draws and
 * removes diagrams. ADR-323: ask_human asks the human a question they answer in the flyout on their message box. ADR-360: the Agent designs;
 * ADR-389: subagents design too, through their bridge tools, and design_screen_write writes one screen against the revision read. ADR-484:
 * design_themes browses the theme catalog, and design_theme_write applies a theme and records the themes suggested for a design. ADR-485:
 * design_templates lists the design templates, and design_from_template starts a new design from one. ADR-487: design_screen_edit makes
 * exact text edits to a screen and the stylesheet, and (ADR-488) fills picture slots.
 */
export const MANAGER_MCP_COMMANDS = [...MANAGER_MCP_READ_COMMANDS, "delegate_work", "respond_to_agent", "retry_work", "repair_work", "accept_work", "request_changes", "stop_work",
  "forward_to_project",
  "restart_work",
  "plan_edit", "plan_propose", "submit_stage", "diagram_write", "diagram_remove", "design_write", "design_screen_write", "design_screen_edit", "design_remove",
  "design_theme_write", "design_from_template", "ask_human"] as const;
/** Recognizes only the closed read-command set for read-versus-mutation routing. */
export const isManagerMcpRead = (command: string): boolean => (MANAGER_MCP_READ_COMMANDS as readonly string[]).includes(command);

/**
 * ADR-391/393: the human session runs reads and forward_to_project; project coordination runs everything else. The bridge, the
 * command service and the forward handler all ask this one check, so a refusal names the same code wherever it is raised.
 */
export function assertManagerSessionCommand(command: string, sessionKind: "human" | "project" | undefined): void {
  if (sessionKind === "human" && !isManagerMcpRead(command) && command !== "forward_to_project") {
    throw managerToolFailure("MANAGER_TOOL_PROJECT_SESSION_REQUIRED", 403);
  }
  if (command === "forward_to_project" && sessionKind !== "human") throw managerToolFailure("MANAGER_TOOL_HUMAN_SESSION_REQUIRED", 403);
}
export type ManagerMcpCommand = typeof MANAGER_MCP_COMMANDS[number];

/** These conflicts refuse a private Output handoff without authorizing a different selection. */
export function dependencyOutputGuidance(code: string): string | undefined {
  if (code === "PROJECT_OUTPUT_DEPENDENCY_CONFLICT") {
    return "A dependency file conflicts with another submission or the checkout. Compare the submitted paths and local edits. Resolve the conflict with the owners, or ask which Output to use if the choice is unclear. Preserve the originals.";
  }
  if (code === "PROJECT_OUTPUT_DEPENDENCY_CHANGED") {
    return "A dependency changed or is no longer eligible. Check the submitted revisions and asset reviews before continuing. Preserve saved work and respect any review hold.";
  }
  return undefined;
}

/** Carries a stable tool reason and HTTP status through ordinary Error handling. */
export function managerToolFailure(code: string, statusCode = 400, instruction?: string): Error {
  // An instruction tells the Agent how to fix what it sent; it travels with the typed rejection.
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code, ...(instruction === undefined ? {} : { orchestraInstruction: instruction }) });
}

/** Rejects null, arrays and scalar tool arguments before field validation. */
export function managerToolObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw managerToolFailure("MANAGER_TOOL_ARGUMENTS_INVALID");
  return value as Record<string, unknown>;
}

/** Validates bounded nonblank text and returns its trimmed authored value. */
export function managerToolText(value: unknown, field: string, max = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw managerToolFailure(`MANAGER_TOOL_${field.toUpperCase()}_INVALID`);
  }
  return value.trim();
}

/** Only an explicit authored enum can amend Task history authority; prose and arbitrary Git objects cannot. */
export function managerHistoryPolicy(value: unknown): "preserve" | "rewrite" | undefined {
  if (value === undefined) return undefined;
  if (value !== "preserve" && value !== "rewrite") throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_INVALID");
  return value;
}

/** Parses a bounded list of authored strings, distinguishing optional absence from a required empty list. */
function texts(value: unknown, field: string, required = false): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.length > 64 || (required && !value.length)) throw managerToolFailure(`MANAGER_TOOL_${field.toUpperCase()}_INVALID`);
  return value.map(v => managerToolText(v, field));
}

/** The stop condition every delegated Task carries; ADR-397: the subagent's standing instructions already say it, so its brief leaves it out. */
export const MANAGER_TASK_STOP_CONDITION = "Complete the assigned outcome and record its result. Repair ordinary failures within scope; ask for a decision only when required. Honor user stop and pause.";

/** Copy authored scope into the legacy ledger and spawn one subagent per Task from its named profile (ADR-273); generated coordinates carry no new scope. */
export function managerDelegationDecision(value: unknown, team: ProjectTeam, sourceId: string): Extract<ManagerTurnDecision, { kind: "projectWork" }> {
  const input = managerToolObject(value);
  const title = managerToolText(input.title, "title", 256);
  const objective = managerToolText(input.objective, "objective", 12000);
  if (!Array.isArray(input.assignments) || !input.assignments.length || input.assignments.length > 16) throw managerToolFailure("MANAGER_TOOL_ASSIGNMENTS_INVALID");
  const features = input.assignments.map((value, index) => {
    const task = managerToolObject(value);
    if (task.git !== undefined) throw managerToolFailure("MANAGER_TOOL_ARGUMENTS_INVALID");
    const profileId = managerToolText(task.profileId, "profile", 512);
    if (isSubagentId(profileId) || !isTeamAgent(team, profileId)) throw managerToolFailure("MANAGER_JIRA_ACTION_AGENT_NOT_ROSTERED");
    const helperProfileIds = task.helperProfileIds;
    if (helperProfileIds !== undefined && (!validHelperProfileIds(helperProfileIds) ||
      helperProfileIds.some(id => !team.consultants.some(profile => profile.id === id)))) {
      throw managerToolFailure("MANAGER_TOOL_HELPER_PROFILES_INVALID", 400,
        "Only list one to three distinct subagent profile IDs the human explicitly requested as helpers for this Task. Otherwise omit helperProfileIds.");
    }
    const kind = task.kind;
    if (typeof kind !== "string" || kind === "epic" || kind === "feature" || !WORK_ITEM_KINDS.includes(kind as never)) throw managerToolFailure("MANAGER_TOOL_KIND_INVALID");
    const designSkill = task.designSkill;
    if (designSkill !== undefined && !isTaskDesignSkill(designSkill)) throw managerToolFailure("MANAGER_TOOL_DESIGN_SKILL_INVALID");
    const artifactPolicy = task.artifactPolicy;
    if (!["evidenceOnly", "workspaceChanges", "projectOutput"].includes(artifactPolicy as string)) throw managerToolFailure("MANAGER_TOOL_ARTIFACT_POLICY_INVALID");
    const clientRef = managerToolText(task.ref, "ref", 128);
    const agentId = spawnSubagentId(profileId, "delegation", sourceId, clientRef);
    const action = task.action ?? "work";
    if (!["work", "publishPreview", "verifyPreview"].includes(action as string)) throw managerToolFailure("MANAGER_TOOL_ACTION_INVALID");
    const historyPolicy = managerHistoryPolicy(task.historyPolicy);
    if (historyPolicy !== undefined && (action !== "work" || artifactPolicy === "evidenceOnly" || task.remoteExecution !== undefined || task.publishToProject === true)) {
      throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_INVALID");
    }
    const dependsOn = texts(task.dependsOn, "dependencies");
    const taskDependencyWorkItemIds = texts(task.taskDependencyWorkItemIds, "dependencies");
    if (historyPolicy !== undefined && dependsOn.length + taskDependencyWorkItemIds.length > 1) {
      throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_INVALID", 400,
        "A history-policy recovery Task may name at most one code dependency. Use one pinned source or one dependency; ordinary multi-dependency Tasks keep their existing behavior. Nothing was filed.");
    }
    return {
      ...(designSkill === undefined ? {} : { designSkill }),
      ...(helperProfileIds === undefined ? {} : { helperProfileIds: [...helperProfileIds] }),
      clientRef, agentId, kind: kind as Exclude<typeof WORK_ITEM_KINDS[number], "epic" | "feature">,
      action: action as "work" | "publishPreview" | "verifyPreview",
      artifactPolicy: artifactPolicy as "evidenceOnly" | "workspaceChanges" | "projectOutput",
      title: managerToolText(task.title, "title", 256),
      description: managerToolText(task.instructions, "instructions", 12000),
      acceptanceCriteria: texts(task.acceptanceCriteria, "acceptance_criteria", true),
      evidenceRequirements: texts(task.evidenceRequirements, "evidence_requirements", true),
      stopCondition: MANAGER_TASK_STOP_CONDITION,
      requirementRefs: [`REQ-${index + 1}`],
      dependsOn,
      ...(taskDependencyWorkItemIds.length === 0 ? {} : { taskDependencyWorkItemIds }),
      attachmentIds: texts(task.attachmentIds, "attachments"),
    };
  });
  const refs = new Set(features.map(t => t.clientRef));
  if (refs.size !== features.length || features.some(t => t.dependsOn.some(ref => ref === t.clientRef || !refs.has(ref)))) throw managerToolFailure("MANAGER_TOOL_DEPENDENCIES_INVALID");
  // ADR-311: a request may be filed under one plan phase, and each assignment may file one of its planned tasks.
  const stageId = input.stageId === undefined ? undefined : planId(input.stageId, "MANAGER_TOOL_STAGE_INVALID");
  const planTaskIds = input.assignments.map(value => {
    const planTaskId = managerToolObject(value).planTaskId;
    return planTaskId === undefined ? undefined : planId(planTaskId, "MANAGER_TOOL_PLAN_TASK_INVALID");
  });
  const filed = planTaskIds.filter(id => id !== undefined);
  if ((filed.length > 0 && stageId === undefined) || new Set(filed).size !== filed.length) throw managerToolFailure("MANAGER_TOOL_PLAN_TASK_INVALID");
  return { kind: "projectWork", intent: objective, reply: `Delegated: ${title}`,
    iteration: { title, description: objective },
    ...(stageId === undefined ? {} : { stageId }),
    features: features.map((feature, index) => planTaskIds[index] === undefined ? feature : { ...feature, planTaskId: planTaskIds[index]! }),
    requirements: { desiredOutcome: objective, assumptions: texts(input.assumptions, "assumptions"), openQuestions: [],
      requirements: features.map((t, i) => ({ clientRef: `REQ-${i + 1}`, text: t.description,
        priority: "P1", priorityRationale: "Included in the Manager-authored delegation." })) },
  };
}

/** A plan phase or planned-task identifier, as the plan stores them. */
function planId(value: unknown, code: string): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(value)) throw managerToolFailure(code);
  return value;
}

/** ADR-275/290: a new Task names an assignable profile; a committed delegation still replays unchanged. */
export function assertAgentAssignments(decision: Extract<ManagerTurnDecision, { kind: "projectWork" }>, team: ProjectTeam): void {
  // ADR-290/356: the Agent plans and reviews; subagents from other profiles do the work.
  if (decision.features.some(({ agentId }) => !isAgentAssignableProfile(team, subagentProfileId(agentId)))) {
    throw managerToolFailure("MANAGER_TOOL_AGENT_CONSERVES_TOKENS", 400, subagentsDoTheWorkInstruction(team));
  }
}

/**
 * ADR-357: the subagent profiles a delegation passed over while it gave one profile several Tasks that start
 * together: profiles with no active Tasks that got none of the request's Tasks. Advisory only; the Tasks are
 * filed as asked, and Orchestra never chooses, reorders or reassigns an owner (ADR-188, ADR-276).
 */
export function idleProfilesPassedOver(team: ProjectTeam, features: readonly { readonly agentId: string; readonly dependsOn?: readonly string[] | undefined }[],
  activeTasks: ReadonlyMap<string, number>): string[] {
  if (!subagentsDoTheWork(team)) return [];
  const starting = new Map<string, number>();
  for (const { agentId, dependsOn } of features) {
    if ((dependsOn?.length ?? 0) > 0) continue;
    const profileId = subagentProfileId(agentId);
    starting.set(profileId, (starting.get(profileId) ?? 0) + 1);
  }
  if (![...starting.values()].some(count => count > 1)) return [];
  const named = new Set(features.map(({ agentId }) => subagentProfileId(agentId)));
  // ADR-499: a Designer or Code reviewer is suggested only for its own role's work, and a profile without a role only for other work.
  const roleOf = (id: string): string => team.consultants.find(profile => profile.id === id)?.teamRole ?? "";
  const crowded = new Set([...starting].filter(([, count]) => count > 1).map(([id]) => roleOf(id)));
  return team.consultants.filter(({ id, teamRole }) => !named.has(id) && (activeTasks.get(id) ?? 0) === 0 && crowded.has(teamRole ?? ""))
    .map(({ id }) => id).slice(0, 16);
}

/**
 * ADR-319/356: the refusal of the Agent's own profile names the profiles it may use and when its own
 * rescue becomes available, so it hands the work on instead of stopping.
 */
export function subagentsDoTheWorkInstruction(team: ProjectTeam, profiles: readonly string[] = [...agentAssignableProfileIds(team)]): string {
  return `Subagents do the work while you plan and review. Name one of these profiles instead: ${profiles.join(", ")}. `
    + "For a stalled Task, take the next recovery step that get_work names: a retry, a fresh subagent at once, your own rescue (which the human allows), a restart, and then the human. "
    + "For provider sign-in, ask the user to reconnect in Settings → Agents then select Resume after sign-in in Work. Never request credentials. If a provider quota or Task token decision is still pending, ask the user. Never bypass it. The human can also hand you a Task. stop_work would end the Task.";
}

/**
 * ADR-374: the next recovery step in words. A refusal, the overview and get_work give the same step, so the
 * Agent always has one to take and never stops while one is left.
 */
export function taskRecoveryInstruction(step: TaskRecoveryStep): string {
  const left = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many} left`;
  switch (step.next) {
    case "retry":
      return `Next: retry_work without profileId retries the same subagent with its saved work (${left(step.retriesLeft, "retry", "retries")}).`;
    case "handover":
      return `Next: retry_work with profileId hands the Task and its saved work to a fresh subagent at once. Name the first that fits: ${step.profiles.join(", ")}. `
        + `Profiles of models that have not failed it come first; another is a warning, not a refusal (${left(step.takeoversLeft, "takeover", "takeovers")}).`;
    case "agentRescue":
      return "Next: retry_work with your own ID requests one rescue with the user’s project opt-in or explicit approval.";
    case "restart":
      return `Next: restart_work tombstones this Task and files a fresh copy with the same saved work, on which every step starts over. `
        + `Name the first profile that fits: ${step.profiles.join(", ")} (${left(step.restartsLeft, "restart", "restarts")}).`;
    case "human":
      return "Every recovery step is used up. Do not retry it yourself: tell the human in one sentence what keeps failing. "
        + "The panel on their message box asks them to restart it with a new subagent or let you take it over.";
  }
}

/**
 * ADR-374: a takeover by a model that has already failed the Task goes ahead with this warning; `untried`
 * names profiles of the others.
 */
export function repeatedModelWarning(untried: readonly string[], own = false): string {
  return `${own ? "A subagent of your own model" : "A subagent of this model"} already failed this Task since its last submission, and subagents of one model tend to fail it the same way.`
    + (untried.length === 0 ? " No profile of another model is on the team." : ` Profiles of models that have not failed it: ${untried.join(", ")}.`);
}

/** Normalizes tool results to JSON-compatible values before returning them through the bridge. */
export function managerToolJson(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
