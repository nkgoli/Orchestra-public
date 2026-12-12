/** Project registry state records portable definitions and human-selected teams; runtime history and repository custody live in separate aggregates. */
import { isValidSubagentProfileId } from "./subagent.js";
import type { JsonObject } from "./platform-event.js";
import { isProviderModelId } from "./provider-model-preferences.js";

export const PROJECT_REGISTRY_EVENT_SCHEMA =
  "orchestra.projectRegistry.event.v1";

export const PROJECT_RUNTIME_KINDS = [
  "codex-cli",
  "claude-code-cli",
  "github-copilot-cli",
  "gemini-cli",
  "qwen-code-cli",
  "muse-code-cli",
  "grok-build-cli",
  "openrouter-api",
  "custom-api",
  "nvidia-kimi-api",
  "ollama-local",
] as const;

export type ProjectRuntimeKind = (typeof PROJECT_RUNTIME_KINDS)[number];

/** ADR-399: saved records keep these kinds readable; nothing discovers, admits or launches them. */
export const RETIRED_RUNTIME_KINDS = ["gemini-cli", "qwen-code-cli", "grok-build-cli"] as const;

/** Tell a runtime this build can launch from a retired kind kept only for saved records. */
export function isLaunchableRuntimeKind<Kind extends string>(
  kind: Kind,
): kind is Exclude<Kind, (typeof RETIRED_RUNTIME_KINDS)[number]> {
  return !(RETIRED_RUNTIME_KINDS as readonly string[]).includes(kind);
}

/** Shared syntax boundary for the saved selection and its execution attribution. */
export function isProjectAgentModelId(value: unknown): value is string {
  return value !== "" && isProviderModelId(value);
}

export const PROJECT_AGENT_REASONING_EFFORTS = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "adaptive",
  "max",
  "ultra",
] as const;

export type ProjectAgentReasoningEffort =
  (typeof PROJECT_AGENT_REASONING_EFFORTS)[number];

export const PROJECT_AGENT_SPEEDS = ["standard", "fast"] as const;

export type ProjectAgentSpeed = (typeof PROJECT_AGENT_SPEEDS)[number];

/** One logical agent and its explicit runtime/model preferences; syntax validation does not establish runtime readiness. */
export interface ProjectAgentBinding {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly color: string;
  readonly runtimeKind?: ProjectRuntimeKind;
  readonly configuredModel?: string;
  readonly configuredReasoningEffort?: ProjectAgentReasoningEffort;
  readonly configuredSpeed?: ProjectAgentSpeed;
  /** Human opt-in; provider context never replaces authoritative project memory. */
  readonly experimentalContextManagement?: boolean;
  /** Explicit provider-neutral execution route. Legacy omission migrates to ACP. */
  readonly executionBackendId?: string;
  /** Exact human-selected provider profile; no service-side default or fallback. */
  readonly providerProfileId?: string;
  /** Retired by ADR-290: read only as the legacy form of conserveTokens. */
  readonly delegateOnly?: boolean;
  /** Retired by ADR-356, which made its rules the only way of working: stored values are accepted and ignored. */
  readonly conserveTokens?: boolean;
  /** Retired by ADR-290: stored values are accepted and ignored. */
  readonly agentMerges?: boolean;
  /** Retired by ADR-290: stored values are accepted and ignored. */
  readonly subagentRole?: ProjectSubagentRole;
  /** ADR-280: human-set instructions every subagent from this profile receives. */
  readonly roleInstructions?: string;
  /** ADR-496: how a Claude Code profile is billed; absent keeps the person's usual Claude Code sign-in. */
  readonly billing?: ProjectAgentBilling;
  /**
   * ADR-499: the work the human gives this subagent profile: the team's designs, or each request's review. Absent, any work. The Agent
   * reads it to choose owners; Orchestra never chooses one by it. Only subagent profiles carry one.
   */
  readonly teamRole?: ProjectTeamRole;
}

/**
 * ADR-496: a Claude Code profile's billing. `subscription` is the person's usual Claude Code sign-in; `anthropicApi` is a
 * separate Claude Code sign-in to an Anthropic Console account, kept in its own folder; Bedrock and Vertex name only
 * where to run, and their credentials stay in the person's own AWS or Google configuration. No key is held anywhere here.
 */
export type ProjectAgentBilling =
  | { readonly kind: "subscription" }
  | { readonly kind: "anthropicApi" }
  | { readonly kind: "bedrock"; readonly region: string; readonly awsProfile?: string }
  | { readonly kind: "vertex"; readonly region: string; readonly projectId: string };
export const PROJECT_AGENT_BILLING_KINDS = ["subscription", "anthropicApi", "bedrock", "vertex"] as const;
/** Cloud regions such as us-east-1, europe-west4 or global. */
const BILLING_REGION = /^[a-z][a-z0-9-]{1,31}$/u;
/** AWS named profiles from the person's AWS configuration. */
const AWS_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._+=,@-]{0,63}$/u;
/** Google Cloud project ids, including domain-scoped ones. */
const GCP_PROJECT = /^[a-z][a-z0-9.:-]{4,62}[a-z0-9]$/u;

/** ADR-496: a stable name for a profile's billing, for runtime cache keys; no choice is the usual sign-in. */
export function projectAgentBillingIdentity(billing: ProjectAgentBilling | undefined): string {
  if (billing === undefined || billing.kind === "subscription") return "billing:subscription";
  if (billing.kind === "anthropicApi") return "billing:anthropic-api";
  if (billing.kind === "bedrock") return `billing:bedrock:${billing.region}:${billing.awsProfile ?? ""}`;
  return `billing:vertex:${billing.region}:${billing.projectId}`;
}

/** ADR-496: whether a stored billing choice is well formed; only Claude Code profiles carry one. */
export function isValidProjectAgentBilling(value: unknown): value is ProjectAgentBilling {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const billing = value as Record<string, unknown>;
  const keys = Object.keys(billing);
  switch (billing["kind"]) {
    case "subscription":
    case "anthropicApi":
      return keys.length === 1;
    case "bedrock":
      return typeof billing["region"] === "string" && BILLING_REGION.test(billing["region"])
        && (billing["awsProfile"] === undefined || (typeof billing["awsProfile"] === "string" && AWS_PROFILE.test(billing["awsProfile"])))
        && keys.every((key) => key === "kind" || key === "region" || key === "awsProfile");
    case "vertex":
      return typeof billing["region"] === "string" && BILLING_REGION.test(billing["region"])
        && typeof billing["projectId"] === "string" && GCP_PROJECT.test(billing["projectId"])
        && keys.length === 3;
    default:
      return false;
  }
}

/** ADR-280 roles, retired by ADR-290; kept so stored teams still validate. */
export const PROJECT_SUBAGENT_ROLES = ["explorer", "worker"] as const;
export type ProjectSubagentRole = (typeof PROJECT_SUBAGENT_ROLES)[number];
/** ADR-499: the roles a human gives subagent profiles: Designer and Code reviewer. The Manager is the team's Agent. */
export const PROJECT_TEAM_ROLES = ["designer", "reviewer"] as const;
export type ProjectTeamRole = (typeof PROJECT_TEAM_ROLES)[number];
export const MAX_ROLE_INSTRUCTIONS_LENGTH = 2000;

/** A single Manager and a user-chosen roster of equally capable Consultants. */
export interface ProjectTeam {
  readonly manager?: ProjectAgentBinding;
  readonly consultants: readonly ProjectAgentBinding[];
}

/** Portable configuration snapshot suitable for import/export, excluding live execution state. */
export interface ProjectDefinitionSnapshot {
  readonly schemaVersion: 1;
  readonly projectName: string;
  readonly agents: readonly {
    readonly id: string;
    readonly roleRef: string;
  }[];
  readonly workflows: readonly {
    readonly id: string;
    readonly version: string;
  }[];
  readonly policyRefs: readonly string[];
  readonly providerRefs: readonly string[];
  readonly channels: readonly {
    readonly id: string;
    readonly name: string;
  }[];
}

/** One active registry entry with independent project revision and creation/update timestamps. */
export interface RegisteredProject {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly environment: string;
  readonly dataClassification: string;
  readonly definitionSchemaVersion: number;
  /** Portable configuration only; runtime history and authority never enter it. */
  readonly definition: ProjectDefinitionSnapshot;
  readonly team: ProjectTeam;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Subject-owned project list and deletion facts, advanced by contiguous registry transitions. */
export interface ProjectRegistryState {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly version: number;
  readonly projects: readonly RegisteredProject[];
  /** Append-only deletion facts. Project content is deliberately absent. */
  readonly deletions: readonly ProjectDeletionTombstone[];
}

export type ProjectRegistryAction =
  | "projectCreated"
  | "projectImported"
  | "teamReplaced"
  | "projectRenamed"
  | "projectDeleted";

/** Carries the full created/imported project or replacement team state for a registry append. */
export interface ProjectRegistryMutationTransition {
  readonly type: typeof PROJECT_REGISTRY_EVENT_SCHEMA;
  readonly action: Exclude<ProjectRegistryAction, "projectDeleted">;
  readonly previousVersion: number;
  readonly project: RegisteredProject;
}

/** Minimal deletion evidence preserves the retired ID and deleted project revision without retaining project content. */
export interface ProjectDeletionTombstone {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly deletedAt: string;
  readonly auditHash: string;
}

/** Removes one exact active project revision and appends its deletion evidence. */
export interface ProjectRegistryDeletionTransition {
  readonly type: typeof PROJECT_REGISTRY_EVENT_SCHEMA;
  readonly action: "projectDeleted";
  readonly previousVersion: number;
  readonly deletion: ProjectDeletionTombstone;
}

export type ProjectRegistryTransition =
  | ProjectRegistryMutationTransition
  | ProjectRegistryDeletionTransition;

/** Caller-supplied portable definition and team for project creation or import. */
export interface CreateRegisteredProjectInput {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly environment: string;
  readonly dataClassification: string;
  readonly definitionSchemaVersion: number;
  readonly definition?: ProjectDefinitionSnapshot;
  readonly team: ProjectTeam;
  readonly occurredAt: string;
}

/** Signals invalid registry input, identity changes or noncontiguous replay. */
export class ProjectRegistryInvariantError extends Error {
  override readonly name = "ProjectRegistryInvariantError";
}

/** Validates project metadata and team, refuses active or previously deleted IDs, and records a first project revision. */
export function createRegisteredProject(
  state: ProjectRegistryState | undefined,
  input: CreateRegisteredProjectInput,
  action: "projectCreated" | "projectImported",
): ProjectRegistryTransition {
  validateProjectId(input.id);
  validateText(input.name, 256, "project name");
  validateText(input.organization, 256, "organization");
  validateText(input.environment, 128, "environment");
  validateText(input.dataClassification, 128, "data classification");
  if (
    !Number.isSafeInteger(input.definitionSchemaVersion) ||
    input.definitionSchemaVersion < 1
  ) {
    throw new ProjectRegistryInvariantError(
      "definition schema version must be positive",
    );
  }
  if (state?.projects.some(({ id }) => id === input.id) === true) {
    throw new ProjectRegistryInvariantError("project already exists");
  }
  if (state?.deletions.some(({ projectId }) => projectId === input.id) === true) {
    throw new ProjectRegistryInvariantError("deleted project id cannot be reused");
  }
  const project: RegisteredProject = {
    id: input.id,
    name: input.name.trim(),
    organization: input.organization.trim(),
    environment: input.environment.trim(),
    dataClassification: input.dataClassification.trim(),
    definitionSchemaVersion: input.definitionSchemaVersion,
    definition: validateDefinition(
      input.definition ?? {
        schemaVersion: 1,
        projectName: input.name.trim(),
        agents: [],
        workflows: [],
        policyRefs: [],
        providerRefs: [],
        channels: [],
      },
    ),
    team: validateTeam(input.team),
    revision: 1,
    createdAt: validInstant(input.occurredAt),
    updatedAt: validInstant(input.occurredAt),
  };
  return {
    type: PROJECT_REGISTRY_EVENT_SCHEMA,
    action,
    previousVersion: state?.version ?? 0,
    project,
  };
}

/** Bounds portable definition collections and validates their IDs/text before returning a detached snapshot. */
function validateDefinition(
  definition: ProjectDefinitionSnapshot,
): ProjectDefinitionSnapshot {
  if (
    definition.schemaVersion !== 1 ||
    !Array.isArray(definition.agents) ||
    definition.agents.length > 128 ||
    !Array.isArray(definition.workflows) ||
    definition.workflows.length > 128 ||
    !Array.isArray(definition.policyRefs) ||
    definition.policyRefs.length > 128 ||
    !Array.isArray(definition.providerRefs) ||
    definition.providerRefs.length > 128 ||
    !Array.isArray(definition.channels) ||
    definition.channels.length > 256
  ) {
    throw new ProjectRegistryInvariantError("project definition is invalid");
  }
  validateText(definition.projectName, 256, "definition project name");
  for (const agent of definition.agents) {
    validateProjectId(agent.id);
    validateProjectId(agent.roleRef);
  }
  for (const workflow of definition.workflows) {
    validateProjectId(workflow.id);
    validateProjectId(workflow.version);
  }
  for (const reference of [
    ...definition.policyRefs,
    ...definition.providerRefs,
  ]) {
    validateProjectId(reference);
  }
  for (const channel of definition.channels) {
    validateProjectId(channel.id);
    validateText(channel.name, 256, "definition channel name");
  }
  return structuredClone(definition);
}

/** One binding field compared by value: billing by the account it names (absent is the usual sign-in), the rest exactly. */
function sameBindingValue(key: keyof ProjectAgentBinding, before: ProjectAgentBinding, after: ProjectAgentBinding): boolean {
  return key === "billing"
    ? projectAgentBillingIdentity(before.billing) === projectAgentBillingIdentity(after.billing)
    : before[key] === after[key];
}

/** Recognize additions that leave every existing profile and its authority unchanged. */
export function isProjectTeamAddition(previous: ProjectTeam, next: ProjectTeam): boolean {
  /** Ignore normalized role labels and retired flags, Conserve tokens among them (ADR-356). */
  const unchanged = (before: ProjectAgentBinding | undefined, after: ProjectAgentBinding | undefined): boolean => {
    if (before === undefined || after === undefined) return before === after;
    const keys = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof ProjectAgentBinding)[]);
    return [...keys].every(key => ["role", "agentMerges", "subagentRole", "delegateOnly", "conserveTokens"].includes(key) ||
      sameBindingValue(key, before, after));
  };
  return next.consultants.length > previous.consultants.length &&
    unchanged(previous.manager, next.manager) &&
    previous.consultants.every(before => unchanged(before, next.consultants.find(after => after.id === before.id)));
}

/** Recognize a saved future subagent runtime choice without changing the Agent or any roster authority. */
export function isProjectSubagentRuntimeSelectionChange(previous: ProjectTeam, next: ProjectTeam): boolean {
  const selectionFields = new Set<keyof ProjectAgentBinding>(["runtimeKind", "configuredModel", "configuredReasoningEffort",
    "configuredSpeed", "experimentalContextManagement", "executionBackendId", "providerProfileId", "billing"]);
  const keys = (before: ProjectAgentBinding, after: ProjectAgentBinding) =>
    new Set([...Object.keys(before), ...Object.keys(after)] as (keyof ProjectAgentBinding)[]);
  if (previous.manager === undefined || next.manager === undefined ||
      [...keys(previous.manager, next.manager)].some(key => !sameBindingValue(key, previous.manager!, next.manager!)) ||
      previous.consultants.length !== next.consultants.length) return false;
  let changed = false;
  for (const before of previous.consultants) {
    const after = next.consultants.find(agent => agent.id === before.id);
    if (after === undefined) return false;
    for (const key of keys(before, after)) {
      if (sameBindingValue(key, before, after)) continue;
      if (!selectionFields.has(key)) return false;
      changed = true;
    }
  }
  return changed;
}

/** Additions and isolated subagent runtime choices preserve execution revision; authority edits advance it. */
export function replaceRegisteredProjectTeam(
  state: ProjectRegistryState,
  projectId: string,
  team: ProjectTeam,
  occurredAt: string,
): ProjectRegistryMutationTransition {
  validateProjectId(projectId);
  const existing = state.projects.find(({ id }) => id === projectId);
  if (existing === undefined) {
    throw new ProjectRegistryInvariantError("project not found");
  }
  const validated = validateTeam(team);
  return {
    type: PROJECT_REGISTRY_EVENT_SCHEMA,
    action: "teamReplaced",
    previousVersion: state.version,
    project: {
      ...existing,
      team: validated,
      revision: existing.revision + (isProjectTeamAddition(existing.team, validated) ||
        isProjectSubagentRuntimeSelectionChange(existing.team, validated) ? 0 : 1),
      updatedAt: validInstant(occurredAt),
    },
  };
}

/** ADR-328: rename the project and its portable definition; the revision stays, so revision-keyed agent sessions carry on. */
export function renameRegisteredProject(
  state: ProjectRegistryState,
  projectId: string,
  name: string,
  occurredAt: string,
): ProjectRegistryMutationTransition {
  validateProjectId(projectId);
  validateText(name, 256, "project name");
  const existing = state.projects.find(({ id }) => id === projectId);
  if (existing === undefined) {
    throw new ProjectRegistryInvariantError("project not found");
  }
  const trimmed = name.trim();
  return {
    type: PROJECT_REGISTRY_EVENT_SCHEMA,
    action: "projectRenamed",
    previousVersion: state.version,
    project: {
      ...existing,
      name: trimmed,
      definition: { ...structuredClone(existing.definition), projectName: trimmed },
      updatedAt: validInstant(occurredAt),
    },
  };
}

/** Requires the exact active project revision and bounded audit hash before producing deletion evidence. */
export function deleteRegisteredProject(
  state: ProjectRegistryState,
  projectId: string,
  expectedProjectRevision: number,
  occurredAt: string,
  auditHash: string,
): ProjectRegistryDeletionTransition {
  validateProjectId(projectId);
  const existing = state.projects.find(({ id }) => id === projectId);
  if (existing === undefined) {
    throw new ProjectRegistryInvariantError("project not found");
  }
  if (existing.revision !== expectedProjectRevision) {
    throw new ProjectRegistryInvariantError("project revision conflict");
  }
  if (
    typeof auditHash !== "string" ||
    auditHash.length < 16 ||
    auditHash.length > 256 ||
    auditHash.includes("\0")
  ) {
    throw new ProjectRegistryInvariantError("deletion audit hash is invalid");
  }
  return {
    type: PROJECT_REGISTRY_EVENT_SCHEMA,
    action: "projectDeleted",
    previousVersion: state.version,
    deletion: {
      projectId,
      projectRevision: existing.revision,
      deletedAt: validInstant(occurredAt),
      auditHash,
    },
  };
}

/** Checks registry identity and event continuity, then applies creation, team replacement or exact-revision deletion. */
export function applyProjectRegistryTransition(
  state: ProjectRegistryState | undefined,
  transition: ProjectRegistryTransition,
  identity: {
    readonly registryId: string;
    readonly tenantId: string;
    readonly subjectId: string;
  },
): ProjectRegistryState {
  if (
    transition.type !== PROJECT_REGISTRY_EVENT_SCHEMA ||
    transition.previousVersion !== (state?.version ?? 0)
  ) {
    throw new ProjectRegistryInvariantError("registry transition is not contiguous");
  }
  if (
    state !== undefined &&
    (state.id !== identity.registryId ||
      state.tenantId !== identity.tenantId ||
      state.subjectId !== identity.subjectId)
  ) {
    throw new ProjectRegistryInvariantError("registry identity changed");
  }
  const projects = state?.projects ?? [];
  const deletions = state?.deletions ?? [];
  if (transition.action === "projectDeleted") {
    const existing = projects.find(
      ({ id }) => id === transition.deletion.projectId,
    );
    if (
      existing === undefined ||
      existing.revision !== transition.deletion.projectRevision
    ) {
      throw new ProjectRegistryInvariantError(
        "project deletion does not match active revision",
      );
    }
    return {
      id: identity.registryId,
      tenantId: identity.tenantId,
      subjectId: identity.subjectId,
      version: transition.previousVersion + 1,
      projects: projects.filter(({ id }) => id !== existing.id),
      deletions: [...deletions, transition.deletion],
    };
  }
  const existingIndex = projects.findIndex(
    ({ id }) => id === transition.project.id,
  );
  if (
    transition.action === "projectCreated" ||
    transition.action === "projectImported"
  ) {
    if (existingIndex !== -1) {
      throw new ProjectRegistryInvariantError("project was created twice");
    }
    return {
      id: identity.registryId,
      tenantId: identity.tenantId,
      subjectId: identity.subjectId,
      version: transition.previousVersion + 1,
      projects: [...projects, transition.project],
      deletions,
    };
  }
  if (existingIndex === -1) {
    throw new ProjectRegistryInvariantError(`${transition.action === "projectRenamed" ? "rename" : "team replaced"} for unknown project`);
  }
  return {
    id: identity.registryId,
    tenantId: identity.tenantId,
    subjectId: identity.subjectId,
    version: transition.previousVersion + 1,
    projects: projects.map((project, index) =>
      index === existingIndex ? transition.project : project,
    ),
    deletions,
  };
}

/** Creates JSON-safe persisted transition data, omitting undefined optional fields through serialization. */
export function projectRegistryPayload(
  transition: ProjectRegistryTransition,
): JsonObject {
  return JSON.parse(JSON.stringify(transition)) as JsonObject;
}

/** Validates the persisted envelope and selected detail object; application of the transition checks its state relationship. */
export function projectRegistryTransition(
  payload: JsonObject,
): ProjectRegistryTransition {
  if (
    payload["type"] !== PROJECT_REGISTRY_EVENT_SCHEMA ||
    !["projectCreated", "projectImported", "teamReplaced", "projectRenamed", "projectDeleted"].includes(
      String(payload["action"]),
    ) ||
    !Number.isSafeInteger(payload["previousVersion"])
  ) {
    throw new ProjectRegistryInvariantError("invalid project registry payload");
  }
  const detail =
    payload["action"] === "projectDeleted"
      ? payload["deletion"]
      : payload["project"];
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) {
    throw new ProjectRegistryInvariantError("invalid project registry payload");
  }
  return payload as unknown as ProjectRegistryTransition;
}

/** Derives a stable registry key from the validated authenticated subject ID. */
export function projectRegistryId(subjectId: string): string {
  validateProjectId(subjectId);
  return `projects:${subjectId}`;
}

/** Checks distinct agent identities and explicit launch preferences; returns a detached Manager/Consultant roster. */
function validateTeam(team: ProjectTeam): ProjectTeam {
  if (!Array.isArray(team.consultants) || team.consultants.length > 32) {
    throw new ProjectRegistryInvariantError("project team is invalid");
  }
  const bindings = [
    ...(team.manager === undefined ? [] : [team.manager]),
    ...team.consultants,
  ];
  const ids = new Set<string>();
  for (const binding of bindings) {
    validateProjectId(binding.id);
    validateText(binding.name, 128, "agent name");
    validateText(binding.role, 128, "agent role");
    if (!/^#[0-9a-f]{6}$/iu.test(binding.color)) {
      throw new ProjectRegistryInvariantError("agent color is invalid");
    }
    if (
      binding.runtimeKind !== undefined &&
      !(PROJECT_RUNTIME_KINDS as readonly string[]).includes(
        binding.runtimeKind,
      )
    ) {
      throw new ProjectRegistryInvariantError("agent runtime is invalid");
    }
    if (
      binding.configuredModel !== undefined &&
      !isProjectAgentModelId(binding.configuredModel)
    ) {
      throw new ProjectRegistryInvariantError("agent model is invalid");
    }
    if (
      binding.configuredModel !== undefined &&
      binding.runtimeKind === undefined
    ) {
      throw new ProjectRegistryInvariantError(
        "agent model requires a configured runtime",
      );
    }
    if (
      binding.configuredReasoningEffort !== undefined &&
      !(PROJECT_AGENT_REASONING_EFFORTS as readonly string[]).includes(
        binding.configuredReasoningEffort,
      )
    ) {
      throw new ProjectRegistryInvariantError("agent reasoning effort is invalid");
    }
    if (
      binding.configuredSpeed !== undefined &&
      !(PROJECT_AGENT_SPEEDS as readonly string[]).includes(
        binding.configuredSpeed,
      )
    ) {
      throw new ProjectRegistryInvariantError("agent speed is invalid");
    }
    if (
      (binding.configuredReasoningEffort !== undefined ||
        binding.configuredSpeed !== undefined) &&
      binding.runtimeKind === undefined
    ) {
      throw new ProjectRegistryInvariantError(
        "agent launch preferences require a configured runtime",
      );
    }
    if (
      binding.executionBackendId !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(
        binding.executionBackendId,
      )
    ) {
      throw new ProjectRegistryInvariantError(
        "agent execution backend is invalid",
      );
    }
    if (
      (binding.experimentalContextManagement !== undefined &&
        typeof binding.experimentalContextManagement !== "boolean") ||
      (binding.experimentalContextManagement === true &&
        (binding.runtimeKind !== "codex-cli" ||
          binding.configuredModel !== "gpt-6-astra" ||
          (binding.executionBackendId !== undefined && binding.executionBackendId !== "acp-runtime")))
    ) {
      throw new ProjectRegistryInvariantError(
        "experimental context management requires local Codex with gpt-6-astra",
      );
    }
    if (
      binding.providerProfileId !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(binding.providerProfileId)
    ) {
      throw new ProjectRegistryInvariantError("agent provider profile is invalid");
    }
    if (binding.providerProfileId !== undefined && binding.runtimeKind === undefined) {
      throw new ProjectRegistryInvariantError(
        "agent provider profile requires a configured runtime",
      );
    }
    if (
      binding.delegateOnly !== undefined &&
      (typeof binding.delegateOnly !== "boolean" || binding !== team.manager)
    ) {
      throw new ProjectRegistryInvariantError("delegate-only applies to the Agent profile only");
    }
    if (
      binding.agentMerges !== undefined &&
      (typeof binding.agentMerges !== "boolean" || binding !== team.manager)
    ) {
      throw new ProjectRegistryInvariantError("agent merges applies to the Agent profile only");
    }
    // ADR-356: Conserve tokens is retired like delegate-only; a stored value still loads and changes nothing.
    if (
      binding.conserveTokens !== undefined &&
      (typeof binding.conserveTokens !== "boolean" || binding !== team.manager)
    ) {
      throw new ProjectRegistryInvariantError("conserve tokens applies to the Agent profile only");
    }
    if (
      binding.subagentRole !== undefined &&
      !(PROJECT_SUBAGENT_ROLES as readonly unknown[]).includes(binding.subagentRole)
    ) {
      throw new ProjectRegistryInvariantError("agent subagent role is invalid");
    }
    if (
      binding.roleInstructions !== undefined &&
      (typeof binding.roleInstructions !== "string" || !binding.roleInstructions.trim() ||
        binding.roleInstructions.length > MAX_ROLE_INSTRUCTIONS_LENGTH || binding.roleInstructions.includes("\0"))
    ) {
      throw new ProjectRegistryInvariantError("agent role instructions are invalid");
    }
    if (binding.billing !== undefined && (!isValidProjectAgentBilling(binding.billing) || binding.runtimeKind !== "claude-code-cli")) {
      throw new ProjectRegistryInvariantError("agent billing is invalid; only a Claude Code profile chooses one");
    }
    if (binding.teamRole !== undefined && (!(PROJECT_TEAM_ROLES as readonly unknown[]).includes(binding.teamRole) || binding === team.manager)) {
      throw new ProjectRegistryInvariantError("agent team role is invalid; only a subagent profile is a Designer or Code reviewer");
    }
    if (!isValidSubagentProfileId(binding.id)) {
      throw new ProjectRegistryInvariantError("agent id is reserved for subagents");
    }
    if (ids.has(binding.id)) {
      throw new ProjectRegistryInvariantError("agent id is duplicated");
    }
    ids.add(binding.id);
  }
  return {
    ...(team.manager === undefined ? {} : { manager: { ...structuredClone(team.manager), role: "Manager" } }),
    consultants: team.consultants.map((binding) => ({ ...structuredClone(binding), role: "Consultant" })),
  };
}

/** Requires the bounded registry identifier alphabet used for projects, agents and configuration references. */
function validateProjectId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    throw new ProjectRegistryInvariantError("identifier is invalid");
  }
}

/** Validates bounded nonblank labels and rejects NUL while retaining caller text. */
function validateText(value: string, max: number, label: string): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw new ProjectRegistryInvariantError(`${label} is invalid`);
  }
}

/** Accepts a bounded parseable event timestamp without normalizing its original format. */
function validInstant(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 64 ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new ProjectRegistryInvariantError("event time is invalid");
  }
  return value;
}
