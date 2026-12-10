/** Persist the human’s project registry, team revisions and deletion tombstones. Folder opening reuses an existing selection binding or prepares a new workspace before committing the project definition. */
import {
  PROJECT_REGISTRY_EVENT_SCHEMA,
  applyProjectRegistryTransition,
  createRegisteredProject,
  deleteRegisteredProject,
  projectRegistryId,
  projectRegistryPayload,
  projectRegistryTransition,
  renameRegisteredProject,
  replaceRegisteredProjectTeam,
  type ProjectRegistryState,
  type ProjectDeletionTombstone,
  type ProjectDefinitionSnapshot,
  type ProjectTeam,
  type RegisteredProject,
} from "../domain/index.js";
import type {
  AppendDomainEventRequest,
  AppendDomainEventResult,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  ProjectWorkspacePreparationProgress,
} from "../ports/index.js";
import type { ProjectCreationProgress } from "./project-creation-progress.js";

export interface ProjectRegistryServiceDependencies {
  readonly findSelectedProject?: (selectionId: string, projectIds: readonly string[], authority: ProjectRegistryAuthority) => Promise<string | undefined>;
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly prepareWorkspace?: (projectId: string, selectionId: string | undefined, authority: ProjectRegistryAuthority,
    onProgress?: (progress: ProjectWorkspacePreparationProgress) => void) => Promise<void>;
  readonly modelSelectionAllowed?: (
    runtimeKind: string, configuredModel: string | undefined,
    authority: Pick<ProjectRegistryAuthority, "tenantId" | "subjectId">,
  ) => Promise<boolean>;
}

export interface ProjectRegistryAuthority {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly actorId: string;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

export interface ProjectRegistryCommand {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}

export interface CreateProjectCommand extends ProjectRegistryCommand {
  /** Local setup only; never included in the portable definition. */
  readonly workspace?: { readonly selectionId?: string };
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly organization: string;
    readonly environment: string;
    readonly dataClassification: string;
    readonly definitionSchemaVersion: number;
    readonly definition?: ProjectDefinitionSnapshot;
    readonly team: ProjectTeam;
  };
}

export interface ReplaceProjectTeamCommand extends ProjectRegistryCommand {
  readonly projectId: string;
  readonly expectedProjectRevision: number;
  readonly team: ProjectTeam;
}

/** ADR-328: a new display name for one project, fenced by the registry version. */
export interface RenameProjectCommand extends ProjectRegistryCommand {
  readonly projectId: string;
  readonly name: string;
}

export interface DeleteProjectCommand extends ProjectRegistryCommand {
  readonly projectId: string;
  readonly expectedProjectRevision: number;
}

export interface ProjectRegistryCommandResult {
  readonly append: AppendDomainEventResult;
  readonly registry: ProjectRegistryState;
  readonly project: RegisteredProject;
}

export interface ProjectDeletionCommandResult {
  readonly append: AppendDomainEventResult;
  readonly registry: ProjectRegistryState;
  readonly deletion: ProjectDeletionTombstone;
}

/** Report an absent registry or project within the caller’s scoped registry. */
export class ProjectRegistryNotFoundError extends Error {
  override readonly name = "ProjectRegistryNotFoundError";
}

/** Preserve registry/project version and idempotency conflicts rather than silently replacing concurrent edits. */
export class ProjectRegistryConflictError extends Error {
  override readonly name = "ProjectRegistryConflictError";
}

/** Own subject-scoped registry replay and versioned commands, with serialized folder opens and injected workspace/model admission. */
export class ProjectRegistryService {
  readonly #deps: ProjectRegistryServiceDependencies;
  readonly #folderOpens = new Map<string, Promise<unknown>>();

  /** Serialize folder opens per tenant/subject, recover committed commands, then reuse a selected project or create one. */
  async openFolder(command: CreateProjectCommand & { readonly workspace: { readonly selectionId: string } },
    authority: ProjectRegistryAuthority, onProgress?: (progress: ProjectCreationProgress) => void,
  ): Promise<{ readonly registry: ProjectRegistryState; readonly project: RegisteredProject; readonly created: boolean }> {
    const key = JSON.stringify([authority.tenantId, authority.subjectId]);
    const previous = this.#folderOpens.get(key);
    const operation = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const recovered = await this.#recover(command, authority);
      if (recovered !== undefined) {
        if (!recovered.registry.projects.some(project => project.id === recovered.project.id)) throw new ProjectRegistryNotFoundError("project not found");
        return { registry: recovered.registry, project: recovered.project, created: true };
      }
      if (this.#deps.findSelectedProject === undefined) throw Object.assign(new Error("PROJECT_WORKSPACE_UNAVAILABLE"), { statusCode: 503 });
      const registry = await this.load(authority);
      const projectId = await this.#deps.findSelectedProject(command.workspace.selectionId, registry?.projects.map(project => project.id) ?? [], authority);
      if (projectId !== undefined) {
        const project = registry?.projects.find(project => project.id === projectId);
        if (project === undefined || registry === undefined) throw new ProjectRegistryNotFoundError("project not found");
        return { registry, project, created: false };
      }
      const result = await this.create(command, authority, "projectCreated", onProgress);
      return { registry: result.registry, project: result.project, created: true };
    });
    this.#folderOpens.set(key, operation);
    try { return await operation; }
    finally { if (this.#folderOpens.get(key) === operation) this.#folderOpens.delete(key); }
  }

  /** Bind registry persistence and optional workspace/model adapters without reading source files in this service. */
  constructor(dependencies: ProjectRegistryServiceDependencies) {
    this.#deps = dependencies;
  }

  /** Replay the subject’s registry stream while enforcing registry, tenant and subject identity on each transition. */
  async load(
    authority: Pick<ProjectRegistryAuthority, "tenantId" | "subjectId">,
  ): Promise<ProjectRegistryState | undefined> {
    const registryId = projectRegistryId(authority.subjectId);
    const events = await this.#deps.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "project_registry",
      aggregateId: registryId,
    });
    if (events.length === 0) return undefined;
    let state: ProjectRegistryState | undefined;
    for (const event of events) {
      state = applyProjectRegistryTransition(
        state,
        projectRegistryTransition(event.payload),
        {
          registryId,
          tenantId: authority.tenantId,
          subjectId: authority.subjectId,
        },
      );
    }
    return state;
  }

  /** Recover duplicate commands first, validate new model bindings and prepare the requested workspace before the registry append. */
  async create(
    command: CreateProjectCommand,
    authority: ProjectRegistryAuthority,
    action: "projectCreated" | "projectImported" = "projectCreated",
    onProgress?: (progress: ProjectCreationProgress) => void,
  ): Promise<ProjectRegistryCommandResult> {
    const recovered = await this.#recover(command, authority);
    if (recovered !== undefined) return recovered;
    const state = await this.load(authority);
    await this.#validateModelSelections(command.project.team, undefined, authority);
    const transition = createRegisteredProject(
      state,
      { ...command.project, occurredAt: this.#deps.clock.now() },
      action,
    );
    if (command.expectedVersion !== (state?.version ?? 0)) {
      throw new ProjectRegistryConflictError("registry version conflict");
    }
    if (command.workspace !== undefined) {
      if (this.#deps.prepareWorkspace === undefined && command.workspace.selectionId !== undefined) {
        throw Object.assign(new Error("PROJECT_WORKSPACE_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "PROJECT_WORKSPACE_UNAVAILABLE" });
      }
      await this.#deps.prepareWorkspace?.(command.project.id, command.workspace.selectionId, authority, onProgress);
    }
    onProgress?.({ stage: "saving" });
    return await this.#append(command, authority, state, transition);
  }

  /**
   * ADR-353: the registry entry of a project arriving from an archive, as an append the event store commits together with
   * the project's history. The team was made portable by the caller; the registry still validates it.
   */
  async archiveArrivalAppend(project: CreateProjectCommand["project"], command: Omit<ProjectRegistryCommand, "expectedVersion">,
    authority: ProjectRegistryAuthority): Promise<AppendDomainEventRequest> {
    const state = await this.load(authority);
    const transition = createRegisteredProject(state, { ...project, occurredAt: this.#deps.clock.now() }, "projectImported");
    return {
      expectedVersion: state?.version ?? 0, idempotencyKey: command.idempotencyKey, idempotencyFingerprint: command.idempotencyFingerprint,
      event: {
        id: this.#deps.eventIds.nextId(), schema: PROJECT_REGISTRY_EVENT_SCHEMA, tenantId: authority.tenantId,
        aggregateType: "project_registry", aggregateId: projectRegistryId(authority.subjectId), occurredAt: this.#deps.clock.now(),
        actor: { kind: "human", id: authority.actorId }, correlationId: authority.correlationId, classification: authority.classification,
        payload: projectRegistryPayload(transition),
      },
    };
  }

  /** ADR-353: the project an archive import already registered under this command, if it did. */
  async recoverArchiveArrival(command: Omit<ProjectRegistryCommand, "expectedVersion">, authority: ProjectRegistryAuthority):
    Promise<RegisteredProject | undefined> {
    return (await this.#recover({ ...command, expectedVersion: 0 }, authority))?.project;
  }

  /** Replace the exact project revision and validate new model selections before the version-fenced registry update. */
  async replaceTeam(
    command: ReplaceProjectTeamCommand,
    authority: ProjectRegistryAuthority,
  ): Promise<ProjectRegistryCommandResult> {
    const recovered = await this.#recover(command, authority);
    if (recovered !== undefined) return recovered;
    const state = await this.load(authority);
    if (state === undefined) {
      throw new ProjectRegistryNotFoundError("project registry not found");
    }
    const project = state.projects.find(({ id }) => id === command.projectId);
    if (project === undefined) {
      throw new ProjectRegistryNotFoundError("project not found");
    }
    if (project.revision !== command.expectedProjectRevision) {
      throw new ProjectRegistryConflictError("project revision conflict");
    }
    await this.#validateModelSelections(command.team, project.team, authority);
    const transition = replaceRegisteredProjectTeam(
      state,
      command.projectId,
      command.team,
      this.#deps.clock.now(),
    );
    return await this.#append(command, authority, state, transition);
  }

  /** ADR-328: rename one project at the expected registry version; the project revision and its sessions are unchanged. */
  async rename(
    command: RenameProjectCommand,
    authority: ProjectRegistryAuthority,
  ): Promise<ProjectRegistryCommandResult> {
    const recovered = await this.#recover(command, authority);
    if (recovered !== undefined) return recovered;
    const state = await this.load(authority);
    if (state === undefined) {
      throw new ProjectRegistryNotFoundError("project registry not found");
    }
    if (!state.projects.some(({ id }) => id === command.projectId)) {
      throw new ProjectRegistryNotFoundError("project not found");
    }
    const transition = renameRegisteredProject(state, command.projectId, command.name, this.#deps.clock.now());
    return await this.#append(command, authority, state, transition);
  }

  /** Check newly selected runtime/model/backend bindings against preferences while preserving existing exact assignments. */
  async #validateModelSelections(team: ProjectTeam, previous: ProjectTeam | undefined, authority: ProjectRegistryAuthority): Promise<void> {
    if (this.#deps.modelSelectionAllowed === undefined) return;

    const bindings = (value: ProjectTeam) => [ ...(value.manager === undefined ? [] : [value.manager]), ...value.consultants ];
    const old = previous === undefined ? [] : bindings(previous);
    for (const agent of bindings(team)) {
      if (agent.runtimeKind === undefined) continue;
      // Preferences affect new bindings only, never revoke an existing exact assignment.
      if (old.some((entry) => entry.id === agent.id && entry.runtimeKind === agent.runtimeKind &&
        entry.executionBackendId === agent.executionBackendId && entry.configuredModel === agent.configuredModel)) continue;
      if (!await this.#deps.modelSelectionAllowed(agent.runtimeKind, agent.configuredModel, authority)) {
        throw Object.assign(new Error("PROVIDER_MODEL_NOT_ENABLED"), {
          statusCode: 409, orchestraReasonCode: "PROVIDER_MODEL_NOT_ENABLED",
        });
      }
    }
  }

  /** Commit a project deletion tombstone under both project and registry version fences; physical cleanup belongs to the caller’s lifecycle. */
  async delete(
    command: DeleteProjectCommand,
    authority: ProjectRegistryAuthority,
  ): Promise<ProjectDeletionCommandResult> {
    const recovered = await this.#recoverDeletion(command, authority);
    if (recovered !== undefined) return recovered;
    const state = await this.load(authority);
    if (state === undefined) {
      throw new ProjectRegistryNotFoundError("project registry not found");
    }
    const project = state.projects.find(({ id }) => id === command.projectId);
    if (project === undefined) {
      throw new ProjectRegistryNotFoundError("project not found");
    }
    if (project.revision !== command.expectedProjectRevision) {
      throw new ProjectRegistryConflictError("project revision conflict");
    }
    if (command.expectedVersion !== state.version) {
      throw new ProjectRegistryConflictError("registry version conflict");
    }
    const transition = deleteRegisteredProject(
      state,
      command.projectId,
      command.expectedProjectRevision,
      this.#deps.clock.now(),
      command.idempotencyFingerprint,
    );
    const registryId = projectRegistryId(authority.subjectId);
    const append = await this.#deps.events.append({
      expectedVersion: command.expectedVersion,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: PROJECT_REGISTRY_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "project_registry",
        aggregateId: registryId,
        occurredAt: this.#deps.clock.now(),
        actor: { kind: "human", id: authority.actorId },
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: projectRegistryPayload(transition),
      },
    });
    if (append.status !== "appended" && append.status !== "deduplicated") {
      throw new ProjectRegistryConflictError(append.status);
    }
    const committed = projectRegistryTransition(append.event.payload);
    if (committed.action !== "projectDeleted") {
      throw new ProjectRegistryConflictError("idempotency receipt action conflict");
    }
    const registry =
      append.status === "deduplicated"
        ? await this.#requiredRegistry(authority)
        : applyProjectRegistryTransition(state, committed, {
            registryId,
            tenantId: authority.tenantId,
            subjectId: authority.subjectId,
          });
    return { append, registry, deletion: committed.deletion };
  }

  /** Persist create/team transitions with human attribution and return committed receipt data plus the current registry on replay. */
  async #append(
    command: ProjectRegistryCommand,
    authority: ProjectRegistryAuthority,
    state: ProjectRegistryState | undefined,
    transition: ReturnType<
      typeof createRegisteredProject | typeof replaceRegisteredProjectTeam | typeof renameRegisteredProject
    >,
  ): Promise<ProjectRegistryCommandResult> {
    if (command.expectedVersion !== (state?.version ?? 0)) {
      throw new ProjectRegistryConflictError("registry version conflict");
    }
    const registryId = projectRegistryId(authority.subjectId);
    const append = await this.#deps.events.append({
      expectedVersion: command.expectedVersion,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: PROJECT_REGISTRY_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "project_registry",
        aggregateId: registryId,
        occurredAt: this.#deps.clock.now(),
        actor: { kind: "human", id: authority.actorId },
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: projectRegistryPayload(transition),
      },
    });
    if (
      append.status !== "appended" &&
      append.status !== "deduplicated"
    ) {
      throw new ProjectRegistryConflictError(append.status);
    }
    const committed = projectRegistryTransition(append.event.payload);
    if (committed.action === "projectDeleted") {
      throw new ProjectRegistryConflictError("idempotency receipt action conflict");
    }
    const registry =
      append.status === "deduplicated"
        ? await this.#requiredRegistry(authority)
        : applyProjectRegistryTransition(state, committed, {
            registryId,
            tenantId: authority.tenantId,
            subjectId: authority.subjectId,
          });
    return { append, registry, project: committed.project };
  }

  /** Recover an identical non-deletion command before repeating preparation or mutation, rejecting reused keys with different meaning. */
  async #recover(
    command: ProjectRegistryCommand,
    authority: ProjectRegistryAuthority,
  ): Promise<ProjectRegistryCommandResult | undefined> {
    const registryId = projectRegistryId(authority.subjectId);
    const receipt = await this.#deps.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: "project_registry",
      aggregateId: registryId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new ProjectRegistryConflictError("idempotency conflict");
    }
    const transition = projectRegistryTransition(receipt.event.payload);
    if (transition.action === "projectDeleted") {
      throw new ProjectRegistryConflictError("idempotency receipt action conflict");
    }
    return {
      append: receipt,
      registry: await this.#requiredRegistry(authority),
      project: transition.project,
    };
  }

  /** Recover only a deletion receipt and its current registry without issuing another delete transition. */
  async #recoverDeletion(
    command: DeleteProjectCommand,
    authority: ProjectRegistryAuthority,
  ): Promise<ProjectDeletionCommandResult | undefined> {
    const registryId = projectRegistryId(authority.subjectId);
    const receipt = await this.#deps.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: "project_registry",
      aggregateId: registryId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new ProjectRegistryConflictError("idempotency conflict");
    }
    const transition = projectRegistryTransition(receipt.event.payload);
    if (transition.action !== "projectDeleted") {
      throw new ProjectRegistryConflictError("idempotency receipt action conflict");
    }
    return {
      append: receipt,
      registry: await this.#requiredRegistry(authority),
      deletion: transition.deletion,
    };
  }

  /** Require the current replayed registry when returning a previously committed command receipt. */
  async #requiredRegistry(
    authority: ProjectRegistryAuthority,
  ): Promise<ProjectRegistryState> {
    const registry = await this.load(authority);
    if (registry === undefined) {
      throw new ProjectRegistryNotFoundError("project registry not found");
    }
    return registry;
  }
}
