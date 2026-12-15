/** Project catalog, folder selection, Manager/Consultant rosters and explicit Manager activation/retry over HTTP. Registry commits precede shell reconciliation; project creation progress is scoped to the requesting human and replay key. */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { OperationalDiagnosticsPort, OperationalDiagnosticEvent } from "../ports/index.js";
import { projectRegistryNavigationProjection, ProjectCreationProgressTracker, type ProjectResetResult } from "../application/index.js";
import { PROJECT_RUNTIME_KINDS, PROJECT_TEAM_ROLES, isProjectAgentModelId, isProjectTeamAddition, isValidProjectAgentBilling } from "../domain/index.js";
import type {
  ProjectAgentBinding,
  ProjectAgentReasoningEffort,
  ProjectAgentSpeed,
  ProjectRegistryState,
  ProjectTeam,
} from "../domain/index.js";
import type {
  ProjectRegistryAuthority,
  ProjectRegistryService,
} from "../application/index.js";

const MAX_DEFINITION_BYTES = 256 * 1024;

export interface ProjectRegistryRouteAuthorizer {
  authorize(request: {
    readonly tenantId: string;
    readonly subjectId: string;
  }): Promise<
    | { readonly status: "denied" }
    | {
        readonly status: "authorized";
        readonly authority: ProjectRegistryAuthority;
      }
  >;
}

export interface ProjectRegistryRouteDependencies {
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly now?: () => number;
  readonly registry: ProjectRegistryService;
  readonly authorizer: ProjectRegistryRouteAuthorizer;
  readonly fingerprint: (preimage: string) => string;
  /**
   * Idempotent projection reconciler. It runs before a catalog is exposed, so a crash
   * after the registry append cannot leave a selectable project without a shell.
   */
  readonly reconcile: (registry: ProjectRegistryState, teamChangedProjectId?: string) => Promise<void>;
  /** Releases cold-start manager attention for this authenticated project only. */
  readonly activate: (projectId: string) => Promise<void>;
  /** Explicitly re-prepares the selected Manager and replays its durable failed sources. */
  readonly retryManager?: (projectId: string) => Promise<{
    readonly retried: number;
    readonly status: "completed" | "failed" | "nothingToRetry";
    readonly reasonCode?: string;
    readonly failure?: ExecutionFailure;
  }>;
  /**
   * ADR-373: the human's Reset and retry. Restarts each stuck Task, or the named ones, as a fresh copy for a new subagent and wakes
   * the Agent with what was reset.
   */
  readonly resetProject?: (projectId: string, input: {
    readonly idempotencyKey: string;
    readonly workItemIds?: readonly string[];
    readonly providerRetry?: { readonly expectedVersion: number; readonly expectedAgentId: string };
  }) => Promise<ProjectResetResult>;
  /** Fails with a typed conflict while project-owned execution is still active. */
  readonly assertDeletable: (projectId: string) => Promise<void>;
  /** Role/owner changes wait for the current project work to reach a safe boundary. */
  readonly assertTeamEditable?: (projectId: string) => Promise<void>;
}

/** Register catalog and lifecycle commands with version/replay checks and injected execution/editability gates. */
export function registerProjectRegistryRoutes(
  server: FastifyInstance,
  dependencies: ProjectRegistryRouteDependencies,
): void {
  const creationProgress = new ProjectCreationProgressTracker();
  server.get("/projects/:projectId/creation-progress/:idempotencyKey", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const params = object(request.params);
    await reply.header("Cache-Control", "no-store").send({ progress: creationProgress.read(
      authority.tenantId, authority.subjectId, identifier(params["projectId"]), identifier(params["idempotencyKey"]),
    ) });
  });
  server.get("/projects", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const registry = await dependencies.registry.load(authority);
    if (registry === undefined) throw notFound();
    await dependencies.reconcile(registry);
    await reply.send({ registry: projectRegistryNavigationProjection(registry) });
  });

  server.post("/projects", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, [
      "project",
      "expectedVersion",
      "idempotencyKey",
      ...(body["workspace"] === undefined ? [] : ["workspace"]),
    ]);
    const project = parseProject(object(body["project"]));
    const workspace = body["workspace"] === undefined ? {} : parseWorkspace(body["workspace"]);
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const expectedVersion = nonNegativeInteger(body["expectedVersion"]);
    const observe = creationProgress.begin(authority.tenantId, authority.subjectId, project.id, idempotencyKey);
    try {
      const result = await dependencies.registry.create(
        {
          project,
          workspace,
          expectedVersion,
          idempotencyKey,
          idempotencyFingerprint: dependencies.fingerprint(
            JSON.stringify({ operation: "projectCreated", project, workspace }),
          ),
        },
        authority,
        "projectCreated",
        observe,
      );
      observe({ stage: "opening" });
      await dependencies.reconcile(result.registry);
      observe({ stage: "complete" });
      await reply.code(201).send({ ...result, registry: projectRegistryNavigationProjection(result.registry) });
    } catch (error) {
      observe({ stage: "failed" });
      throw error;
    }
  });

  server.post("/projects/open-folder", async (request, reply) => {
    if (request.orchestraAuth.method !== "localSession") throw Object.assign(new Error("PROJECT_WORKSPACE_FORBIDDEN"), { statusCode: 403 });
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, ["project", "workspace", "expectedVersion", "idempotencyKey"]);
    const project = parseProject(object(body["project"]));
    const workspace = parseWorkspace(body["workspace"]);
    if (workspace.selectionId === undefined) throw invalid();
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const observe = creationProgress.begin(authority.tenantId, authority.subjectId, project.id, idempotencyKey);
    try {
      const result = await dependencies.registry.openFolder({
        project, workspace: { selectionId: workspace.selectionId }, expectedVersion: nonNegativeInteger(body["expectedVersion"]), idempotencyKey,
        idempotencyFingerprint: dependencies.fingerprint(JSON.stringify({ operation: "openFolder", project, workspace })),
      }, authority, observe);
      observe({ stage: "opening" });
      await dependencies.reconcile(result.registry);
      observe({ stage: "complete" });
      await reply.code(result.created ? 201 : 200).send({ projectId: result.project.id, created: result.created,
        registry: projectRegistryNavigationProjection(result.registry) });
    } catch (error) { observe({ stage: "failed" }); throw error; }
  });

  server.post("/projects/import", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, [
      "projectId",
      "definition",
      "expectedVersion",
      "idempotencyKey",
      ...(body["team"] === undefined ? [] : ["team"]),
    ]);
    const projectId = identifier(body["projectId"]);
    const definition = parseDefinition(body["definition"]);
    const project = {
      id: projectId,
      name: definition.projectName,
      organization: "Local",
      environment: "Development",
      dataClassification: "local",
      definitionSchemaVersion: definition.schemaVersion,
      definition,
      team: body["team"] === undefined ? defaultTeam(projectId) : parseTeam(object(body["team"])),
    };
    const result = await dependencies.registry.create(
      {
        project,
        workspace: {},
        expectedVersion: nonNegativeInteger(body["expectedVersion"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
        idempotencyFingerprint: dependencies.fingerprint(
          JSON.stringify({
            operation: "projectImported",
            project,
            definition,
          }),
        ),
      },
      authority,
      "projectImported",
    );
    await dependencies.reconcile(result.registry);
    await reply.code(201).send({ ...result, registry: projectRegistryNavigationProjection(result.registry) });
  });

  server.post("/projects/:projectId/activate", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const projectId = identifier(object(request.params)["projectId"]);
    const registry = await dependencies.registry.load(authority);
    if (
      registry === undefined ||
      !registry.projects.some(({ id }) => id === projectId)
    ) {
      throw notFound();
    }
    await dependencies.activate(projectId);
    await reply.send({ activated: true });
  });

  server.post("/projects/:projectId/manager/retry", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const projectId = identifier(object(request.params)["projectId"]);
    const registry = await dependencies.registry.load(authority);
    if (
      dependencies.retryManager === undefined ||
      registry === undefined ||
      !registry.projects.some(({ id }) => id === projectId)
    ) {
      throw notFound();
    }
    const started = (dependencies.now ?? Date.now)();
    const coordinates = { subsystem: "runtime" as const, stage: "managerRetry", projectId,
      requestId: request.id, correlationId: request.orchestraCorrelationId, operationId: `manager-retry:${projectId}` };
    /** Record bounded Manager retry outcomes without allowing diagnostic failure to fail the retry request. */
    const record = async (event: OperationalDiagnosticEvent) => {
      try { return await dependencies.diagnostics?.record(event); } catch { return undefined; }
    };
    await record({ ...coordinates, severity: "info", code: "MANAGER_RETRY_STARTED", outcome: "started" });
    // HTTP success only means a retry receipt arrived; record its actual outcome.
    let result: Awaited<ReturnType<NonNullable<ProjectRegistryRouteDependencies["retryManager"]>>>;
    try { result = await dependencies.retryManager(projectId); }
    catch (error) {
      await record({ ...coordinates, severity: "warning", code: "MANAGER_RETRY_REQUEST_FAILED",
        outcome: "failed", durationMs: Math.max(0, (dependencies.now ?? Date.now)() - started),
      });
      throw error;
    }
    const diagnostic = await record({ ...coordinates,
      severity: result.status === "failed" ? "warning" : "info", code: "MANAGER_RETRY_FINISHED",
      outcome: result.status === "failed" ? "failed" : "succeeded",
      ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
      durationMs: Math.max(0, (dependencies.now ?? Date.now)() - started), counters: { retried: result.retried },
    });
    await reply.send({ ...result, ...(result.failure === undefined ? {} : { failure: parseExecutionFailure(result.failure) }),
      ...(diagnostic === undefined ? {} : { diagnosticId: diagnostic.diagnosticId }) });
  });

  // ADR-373: one command gets a project out of a bind and retries its stuck work with new subagents.
  server.post("/projects/:projectId/reset", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const projectId = identifier(object(request.params)["projectId"]);
    const body = object(request.body ?? {});
    if (Object.keys(body).some(key => key !== "idempotencyKey" && key !== "workItemIds" && key !== "providerRetry")) throw invalid();
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const workItemIds = body["workItemIds"];
    if (workItemIds !== undefined && (!Array.isArray(workItemIds) || workItemIds.length === 0 || workItemIds.length > 32)) {
      throw Object.assign(new Error("PROJECT_RESET_TASKS_INVALID"), { statusCode: 400, orchestraReasonCode: "PROJECT_RESET_TASKS_INVALID" });
    }
    const retry = body["providerRetry"] === undefined ? undefined : object(body["providerRetry"]);
    if (retry) {
      exactKeys(retry, ["expectedVersion", "expectedAgentId"]);
      if (!Array.isArray(workItemIds) || workItemIds.length !== 1) throw invalid();
    }
    const registry = await dependencies.registry.load(authority);
    if (dependencies.resetProject === undefined || registry === undefined || !registry.projects.some(({ id }) => id === projectId)) {
      throw notFound();
    }
    await reply.send(await dependencies.resetProject(projectId, { idempotencyKey,
      ...(retry ? { providerRetry: { expectedVersion: positiveInteger(retry["expectedVersion"]), expectedAgentId: identifier(retry["expectedAgentId"]) } } : {}),
      ...(workItemIds === undefined ? {} : { workItemIds: [...new Set((workItemIds as unknown[]).map(identifier))] }) }));
  });

  server.put("/projects/:projectId/team", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const params = object(request.params);
    const body = object(request.body);
    exactKeys(body, [
      "team",
      "expectedProjectRevision",
      "expectedVersion",
      "idempotencyKey",
    ]);
    const projectId = identifier(params["projectId"]);
    const team = parseTeam(object(body["team"]));
    if (dependencies.assertTeamEditable !== undefined) {
      const current = await dependencies.registry.load(authority);
      const previous = current?.projects.find(({ id }) => id === projectId)?.team;
      if (previous !== undefined && teamOwnership(previous) !== teamOwnership(team) && !isProjectTeamAddition(previous, team)) {
        await dependencies.assertTeamEditable(projectId);
      }
    }
    const command = {
      projectId,
      team,
      expectedProjectRevision: positiveInteger(
        body["expectedProjectRevision"],
      ),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      idempotencyKey: identifier(body["idempotencyKey"]),
      idempotencyFingerprint: dependencies.fingerprint(
        JSON.stringify({ operation: "teamReplaced", projectId, team }),
      ),
    };
    const result = await dependencies.registry.replaceTeam(
      command,
      authority,
    );
    await dependencies.reconcile(result.registry, projectId);
    await reply.send({ ...result, registry: projectRegistryNavigationProjection(result.registry) });
  });

  // ADR-328: rename in place; authenticated, deny-by-default and fenced like every registry command.
  server.put("/projects/:projectId/name", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const params = object(request.params);
    const body = object(request.body);
    exactKeys(body, ["name", "expectedVersion", "idempotencyKey"]);
    const projectId = identifier(params["projectId"]);
    const name = boundedText(body["name"], 256);
    const result = await dependencies.registry.rename({
      projectId,
      name,
      expectedVersion: positiveInteger(body["expectedVersion"]),
      idempotencyKey: identifier(body["idempotencyKey"]),
      idempotencyFingerprint: dependencies.fingerprint(JSON.stringify({ operation: "projectRenamed", projectId, name })),
    }, authority);
    await dependencies.reconcile(result.registry);
    await reply.send({ ...result, registry: projectRegistryNavigationProjection(result.registry) });
  });

  server.delete("/projects/:projectId", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const projectId = identifier(object(request.params)["projectId"]);
    const body = object(request.body);
    exactKeys(body, [
      "expectedProjectRevision",
      "expectedVersion",
      "idempotencyKey",
    ]);
    await dependencies.assertDeletable(projectId);
    const fingerprint = dependencies.fingerprint(
      JSON.stringify({
        operation: "projectDeleted",
        projectId,
        expectedProjectRevision: body["expectedProjectRevision"],
      }),
    );
    const result = await dependencies.registry.delete(
      {
        projectId,
        expectedProjectRevision: positiveInteger(
          body["expectedProjectRevision"],
        ),
        expectedVersion: positiveInteger(body["expectedVersion"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
        idempotencyFingerprint: fingerprint,
      },
      authority,
    );
    await dependencies.reconcile(result.registry);
    await reply.send({ registry: projectRegistryNavigationProjection(result.registry), deletion: result.deletion });
  });
}

/** Resolve installation registry authority from the authenticated tenant and subject, concealing denied access. */
async function authorize(
  request: FastifyRequest,
  dependencies: ProjectRegistryRouteDependencies,
): Promise<ProjectRegistryAuthority> {
  const result = await dependencies.authorizer.authorize({
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
  });
  if (result.status !== "authorized") throw notFound();
  return result.authority;
}

/** Validate project metadata and supply the one default Manager when no roster is provided. */
function parseProject(value: Record<string, unknown>): {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly environment: string;
  readonly dataClassification: string;
  readonly definitionSchemaVersion: number;
  readonly team: ProjectTeam;
} {
  exactKeys(value, [
    "id",
    "name",
    "organization",
    "environment",
    "dataClassification",
    "definitionSchemaVersion",
    ...(value["team"] === undefined ? [] : ["team"]),
  ]);
  const id = identifier(value["id"]);
  return {
    id,
    name: boundedText(value["name"], 256),
    organization: boundedText(value["organization"], 256),
    environment: boundedText(value["environment"], 128),
    dataClassification: boundedText(value["dataClassification"], 128),
    definitionSchemaVersion: positiveInteger(
      value["definitionSchemaVersion"],
    ),
    team: value["team"] === undefined ? defaultTeam(id) : parseTeam(object(value["team"])),
  };
}

/** Stable identity keeps a retried create/import command's fingerprint unchanged. */
function defaultTeam(projectId: string): ProjectTeam {
  const id = `manager-${createHash("sha256").update(projectId).digest("hex").slice(0, 32)}`;
  return { manager: { id, name: "Manager", role: "Manager", color: "#7ea8ee" }, consultants: [] };
}

/** Accept only a native selection receipt ID; folder paths cannot be smuggled into the project command. */
function parseWorkspace(value: unknown): { readonly selectionId: string } {
  const workspace = object(value);
  exactKeys(workspace, ["selectionId"]);
  return { selectionId: identifier(workspace["selectionId"]) };
}

/** Require one Manager and a bounded Consultant roster without specialist roles. */
function parseTeam(value: Record<string, unknown>): ProjectTeam {
  const keys = Object.keys(value);
  if (
    keys.some((key) => !["manager", "consultants"].includes(key)) ||
    !keys.includes("consultants")
  ) {
    throw invalid();
  }
  if (value["manager"] === undefined) throw invalid();
  const manager = parseAgent(object(value["manager"]));
  const consultants = array(value["consultants"], 32).map((entry) =>
    parseAgent(object(entry)),
  );
  return { manager, consultants };
}

/** Compare the Manager and Consultant roster independently of model and presentation settings. */
function teamOwnership(team: ProjectTeam): string {
  return JSON.stringify({
    lead: team.manager?.id,
    members: [team.manager?.id, ...team.consultants.map(({ id }) => id)].filter(Boolean).sort(),
  });
}

/** Validate an authored agent binding, including runtime-dependent model settings and the narrowly admitted experimental context option. */
function parseAgent(value: Record<string, unknown>): ProjectAgentBinding {
  const keys = Object.keys(value);
  if (
    keys.some(
      (key) =>
        ![
          "id",
          "name",
          "role",
          "color",
          "runtimeKind",
          "configuredModel",
          "configuredReasoningEffort",
          "configuredSpeed",
          "experimentalContextManagement",
          "executionBackendId",
          "providerProfileId",
          "delegateOnly",
          "conserveTokens",
          "agentMerges",
          "subagentRole",
          "roleInstructions",
          "billing",
          "teamRole",
        ].includes(key),
    ) ||
    ["id", "name", "role", "color"].some((key) => !keys.includes(key))
  ) {
    throw invalid();
  }
  const runtimeKind = PROJECT_RUNTIME_KINDS.find((kind) => kind === value["runtimeKind"]);
  if (value["runtimeKind"] !== undefined && runtimeKind === undefined) {
    throw invalid();
  }
  const configuredModel = value["configuredModel"];
  const configuredReasoningEffort = value["configuredReasoningEffort"];
  const configuredSpeed = value["configuredSpeed"];
  const experimentalContextManagement = value["experimentalContextManagement"];
  if (
    (experimentalContextManagement !== undefined &&
      typeof experimentalContextManagement !== "boolean") ||
    (experimentalContextManagement === true &&
      (runtimeKind !== "codex-cli" || configuredModel !== "gpt-6-astra" ||
        (value["executionBackendId"] !== undefined && value["executionBackendId"] !== "acp-runtime")))
  ) {
    throw invalid();
  }
  const executionBackendId = value["executionBackendId"];
  const providerProfileId = value["providerProfileId"];
  if (
    configuredModel !== undefined &&
    !isProjectAgentModelId(configuredModel)
  ) {
    throw invalid();
  }
  if (configuredModel !== undefined && runtimeKind === undefined) {
    throw invalid();
  }
  if (
    configuredReasoningEffort !== undefined &&
    (typeof configuredReasoningEffort !== "string" ||
      ![
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "adaptive",
        "max",
        "ultra",
      ].includes(configuredReasoningEffort))
  ) {
    throw invalid();
  }
  if (
    configuredSpeed !== undefined &&
    configuredSpeed !== "standard" &&
    configuredSpeed !== "fast"
  ) {
    throw invalid();
  }
  if (
    (configuredReasoningEffort !== undefined || configuredSpeed !== undefined) &&
    runtimeKind === undefined
  ) {
    throw invalid();
  }
  if (
    executionBackendId !== undefined &&
    (typeof executionBackendId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(executionBackendId))
  ) {
    throw invalid();
  }
  if (
    providerProfileId !== undefined &&
    (typeof providerProfileId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(providerProfileId))
  ) {
    throw invalid();
  }
  if (providerProfileId !== undefined && runtimeKind === undefined) throw invalid();
  const delegateOnly = value["delegateOnly"];
  if (delegateOnly !== undefined && typeof delegateOnly !== "boolean") throw invalid();
  const conserveTokens = value["conserveTokens"];
  if (conserveTokens !== undefined && typeof conserveTokens !== "boolean") throw invalid();
  const agentMerges = value["agentMerges"];
  if (agentMerges !== undefined && typeof agentMerges !== "boolean") throw invalid();
  const subagentRole = value["subagentRole"];
  if (subagentRole !== undefined && subagentRole !== "explorer" && subagentRole !== "worker") throw invalid();
  const roleInstructions = value["roleInstructions"] === undefined ? undefined : boundedText(value["roleInstructions"], 2000);
  // ADR-496: a Claude Code profile's billing, checked in full here and against its runtime by the domain.
  const billing = value["billing"];
  if (billing !== undefined && !isValidProjectAgentBilling(billing)) throw invalid();
  // ADR-499: a subagent profile's role; the domain refuses one on the Agent.
  const teamRole = PROJECT_TEAM_ROLES.find((role) => role === value["teamRole"]);
  if (value["teamRole"] !== undefined && teamRole === undefined) throw invalid();
  return {
    id: identifier(value["id"]),
    name: boundedText(value["name"], 128),
    role: boundedText(value["role"], 128),
    color: color(value["color"]),
    ...(runtimeKind === undefined ? {} : { runtimeKind }),
    ...(configuredModel === undefined ? {} : { configuredModel }),
    ...(configuredReasoningEffort === undefined
      ? {}
      : { configuredReasoningEffort: configuredReasoningEffort as ProjectAgentReasoningEffort }),
    ...(configuredSpeed === undefined
      ? {}
      : { configuredSpeed: configuredSpeed as ProjectAgentSpeed }),
    ...(executionBackendId === undefined ? {} : { executionBackendId }),
    ...(experimentalContextManagement === undefined ? {} : { experimentalContextManagement }),
    ...(providerProfileId === undefined ? {} : { providerProfileId }),
    ...(delegateOnly === undefined ? {} : { delegateOnly }),
    ...(conserveTokens === undefined ? {} : { conserveTokens }),
    ...(agentMerges === undefined ? {} : { agentMerges }),
    ...(subagentRole === undefined ? {} : { subagentRole }),
    ...(roleInstructions === undefined ? {} : { roleInstructions }),
    ...(billing === undefined ? {} : { billing: structuredClone(billing) }),
    ...(teamRole === undefined ? {} : { teamRole }),
  };
}

interface ImportedDefinition {
  readonly schemaVersion: 1;
  readonly projectName: string;
  readonly agents: readonly { readonly id: string; readonly roleRef: string }[];
  readonly workflows: readonly { readonly id: string; readonly version: string }[];
  readonly policyRefs: readonly string[];
  readonly providerRefs: readonly string[];
  readonly channels: readonly { readonly id: string; readonly name: string }[];
}

/** Parse a bounded schema-v1 import with exact fields, inert provider references and no locally unresolved policy grants. */
function parseDefinition(value: unknown): ImportedDefinition {
  if (typeof value !== "string" || value.length > MAX_DEFINITION_BYTES) {
    throw invalid();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid();
  }
  const definition = object(parsed);
  exactKeys(definition, [
    "schemaVersion",
    "projectName",
    "agents",
    "workflows",
    "policyRefs",
    "providerRefs",
    "channels",
  ]);
  if (definition["schemaVersion"] !== 1) throw invalid();
  if (containsForbiddenDefinitionField(parsed)) throw invalid();
  const result: ImportedDefinition = {
    schemaVersion: 1,
    projectName: boundedText(definition["projectName"], 256),
    agents: array(definition["agents"], 128).map((entry) => {
      const agent = object(entry);
      exactKeys(agent, ["id", "roleRef"]);
      return {
        id: identifier(agent["id"]),
        roleRef: identifier(agent["roleRef"]),
      };
    }),
    workflows: array(definition["workflows"], 128).map((entry) => {
      const workflow = object(entry);
      exactKeys(workflow, ["id", "version"]);
      return {
        id: identifier(workflow["id"]),
        version: identifier(workflow["version"]),
      };
    }),
    policyRefs: array(definition["policyRefs"], 128).map(identifier),
    providerRefs: array(definition["providerRefs"], 128).map(identifier),
    channels: array(definition["channels"], 256).map((entry) => {
      const channel = object(entry);
      exactKeys(channel, ["id", "name"]);
      return {
        id: identifier(channel["id"]),
        name: boundedText(channel["name"], 256),
      };
    }),
  };
  // This endpoint has no authority to resolve installation-local policy
  // references. Failing closed is preferable to importing a dangling or
  // self-selected policy. Provider references remain inert configuration and
  // require a separate local authorization.
  if (result.policyRefs.length > 0) throw invalid();
  return result;
}

/** Reject deeply nested imports, authority/history field names and recognizable URLs or credential patterns; this is a bounded screening rule. */
function containsForbiddenDefinitionField(
  value: unknown,
  depth = 0,
): boolean {
  if (depth > 32) return true;
  if (typeof value === "string") {
    return (
      /[a-z][a-z0-9+.-]*:\/\//iu.test(value) ||
      /^sk-[A-Za-z0-9_-]{16,}$/u.test(value) ||
      /^ghp_[A-Za-z0-9]{20,}$/u.test(value) ||
      /^xox[baprs]-[A-Za-z0-9-]{10,}$/u.test(value) ||
      /^-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value) ||
      /^ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./u.test(value)
    );
  }
  if (Array.isArray(value)) {
    return value.some((item) =>
      containsForbiddenDefinitionField(item, depth + 1),
    );
  }
  if (typeof value !== "object" || value === null) return false;
  for (const [key, child] of Object.entries(value)) {
    if (
      /(secret|token|password|credential|apikey|api_key|privatekey|authorization|permissions?|grants?|authority|events?|runs?|messages?|attempts?|artifacts?|audit|cursor)/iu.test(
        key,
      )
    ) {
      return true;
    }
    if (containsForbiddenDefinitionField(child, depth + 1)) return true;
  }
  return false;
}

/** Require object registry command and nested definition envelopes. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Reject missing or unrecognized fields in fixed-shape project/import commands. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalid();
  }
}

/** Bound imported/member collections before parsing each entry. */
function array(value: unknown, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return value;
}

/** Validate bounded registry, role-reference, selection and replay identifiers. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Trim nonblank descriptive text after length and NUL checks. */
function boundedText(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw invalid();
  }
  return value.trim();
}

/** Restrict agent colors to six-digit hexadecimal CSS colors. */
function color(value: unknown): string {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/iu.test(value)) {
    throw invalid();
  }
  return value;
}

/** Require existing positive project revisions, definition versions and aggregate versions. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid();
  return value as number;
}

/** Allow initial registry version zero for project creation and folder opening. */
function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid();
  return value as number;
}

/** Classify malformed catalog, team or import input as a request error. */
function invalid(): Error {
  return Object.assign(new Error("invalid project registry request"), {
    statusCode: 400,
  });
}

/** Hide absent or unauthorized registry/project records behind one response. */
function notFound(): Error {
  return Object.assign(new Error("resource not found"), { statusCode: 404 });
}
import { parseExecutionFailure } from "@orchestra/schemas/wire";
import type { ExecutionFailure } from "../ports/index.js";
