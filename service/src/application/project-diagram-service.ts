/** Persists project diagrams (ADR-315) with expected revisions and idempotency receipts. The domain validates each document; this service records it and never draws one. */
import {
  PROJECT_DIAGRAM_AGGREGATE_TYPE,
  PROJECT_DIAGRAM_EVENT_SCHEMA,
  PROJECT_DIAGRAM_LIMITS,
  ProjectDiagramError,
  canonicalize,
  projectDiagramAggregateId,
  projectDiagramPayload,
  removeProjectDiagram,
  replayProjectDiagram,
  saveProjectDiagram,
  type ActorRef,
  type CanonicalValue,
  type CommittedDomainEvent,
  type ProjectDiagramActor,
  type ProjectDiagramDocument,
  type ProjectDiagramState,
  type ProjectDiagramTransition,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";

export interface ProjectDiagramServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  /** The project's current diagrams, newest first, from its committed events. */
  readonly list: (tenantId: string, projectId: string) => Promise<readonly ProjectDiagramState[]>;
}

/** The authenticated actor and project scope of one diagram command. */
export interface ProjectDiagramAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

/** One saved revision of a diagram, as its history lists it. */
export interface ProjectDiagramRevision {
  readonly revision: number;
  readonly title: string;
  readonly savedAt: string;
  readonly savedBy: ProjectDiagramActor["kind"];
}

/** How many saved revisions a history lists, from how many of the diagram's newest events. */
const PROJECT_DIAGRAM_HISTORY = 50;
const PROJECT_DIAGRAM_HISTORY_EVENTS = 100;

export interface ProjectDiagramCommandResult {
  readonly status: "appended" | "deduplicated";
  readonly action: "saved" | "removed";
  readonly state: ProjectDiagramState;
}

/** Reads and records one project's diagrams. */
export class ProjectDiagramService {
  readonly #dependencies: ProjectDiagramServiceDependencies;

  /** Injects event persistence, authoritative time, event identities, command hashing and the project's diagram list. */
  constructor(dependencies: ProjectDiagramServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** The project's current diagrams, newest first. */
  list(tenantId: string, projectId: string): Promise<readonly ProjectDiagramState[]> {
    return this.#dependencies.list(tenantId, projectId);
  }

  /** A diagram at its latest revision, or at an earlier one; undefined when it does not exist or is removed. */
  async read(tenantId: string, projectId: string, name: string, revision?: number): Promise<ProjectDiagramState | undefined> {
    const request = { tenantId, aggregateType: PROJECT_DIAGRAM_AGGREGATE_TYPE, aggregateId: projectDiagramAggregateId(projectId, name) };
    if (revision === undefined) {
      const latest = await this.#dependencies.events.loadAggregate({ ...request, limit: 1 });
      const state = latest.length === 0 ? undefined : replayProjectDiagram(latest);
      return state?.document === undefined ? undefined : state;
    }
    if (!Number.isSafeInteger(revision) || revision < 1) throw new ProjectDiagramError("DIAGRAM_REVISION_INVALID");
    const history = await this.#dependencies.events.loadAggregate({ ...request, afterSequence: revision - 1 });
    const event = history.find((candidate) => (candidate.payload as { readonly state?: ProjectDiagramState }).state?.version === revision);
    const state = event === undefined ? undefined : replayProjectDiagram([event]);
    return state?.document === undefined ? undefined : state;
  }

  /**
   * The diagram's saved revisions, newest first, so people can open an earlier one. Removals are skipped; at
   * most 50 are listed.
   */
  async history(tenantId: string, projectId: string, name: string): Promise<readonly ProjectDiagramRevision[]> {
    const events = await this.#dependencies.events.loadAggregate({ tenantId, aggregateType: PROJECT_DIAGRAM_AGGREGATE_TYPE,
      aggregateId: projectDiagramAggregateId(projectId, name), limit: PROJECT_DIAGRAM_HISTORY_EVENTS });
    return events.flatMap((event) => {
      const state = replayProjectDiagram([event]);
      return state?.document === undefined ? []
        : [{ revision: state.version, title: state.document.title, savedAt: state.savedAt, savedBy: state.savedBy.kind }];
    }).sort((a, b) => b.revision - a.revision).slice(0, PROJECT_DIAGRAM_HISTORY);
  }

  /** Creates a diagram (expected revision 0, also for a removed one) or replaces it as its next revision. */
  async save(command: { readonly name: string; readonly expectedRevision: number; readonly document: ProjectDiagramDocument; readonly idempotencyKey: string },
    authority: ProjectDiagramAuthority): Promise<ProjectDiagramCommandResult> {
    return this.#mutate("save", command.name, command, authority, async (current, actor, at) => {
      if ((current?.document === undefined) && (await this.list(authority.tenantId, authority.projectId)).length >= PROJECT_DIAGRAM_LIMITS.diagrams) {
        throw new ProjectDiagramError("DIAGRAM_LIMIT_REACHED");
      }
      return saveProjectDiagram(current, { aggregateId: projectDiagramAggregateId(authority.projectId, command.name), tenantId: authority.tenantId,
        projectId: authority.projectId, name: command.name, document: command.document, actor, at });
    });
  }

  /** Removes a diagram at its expected revision. */
  async remove(command: { readonly name: string; readonly expectedRevision: number; readonly idempotencyKey: string },
    authority: ProjectDiagramAuthority): Promise<ProjectDiagramCommandResult> {
    return this.#mutate("remove", command.name, command, authority, async (current, actor, at) => removeProjectDiagram(current, { actor, at }));
  }

  /** Replays an exact committed command, requires the expected revision, then appends the domain's transition. */
  async #mutate(kind: "save" | "remove", name: string, command: { readonly expectedRevision: number; readonly idempotencyKey: string },
    authority: ProjectDiagramAuthority,
    apply: (current: ProjectDiagramState | undefined, actor: ProjectDiagramActor, at: string) => Promise<ProjectDiagramTransition>): Promise<ProjectDiagramCommandResult> {
    const actor = diagramActor(authority.actor);
    const aggregateId = projectDiagramAggregateId(authority.projectId, name);
    const idempotencyFingerprint = this.#dependencies.digest(canonicalize(JSON.parse(JSON.stringify([kind, authority.projectId, command])) as CanonicalValue));
    const receipt = await this.#dependencies.events.readIdempotencyReceipt({ tenantId: authority.tenantId, aggregateType: PROJECT_DIAGRAM_AGGREGATE_TYPE,
      aggregateId, idempotencyKey: command.idempotencyKey, idempotencyFingerprint });
    if (receipt.status === "idempotencyConflict") throw new ProjectDiagramError("DIAGRAM_IDEMPOTENCY_CONFLICT");
    if (receipt.status === "deduplicated") return committed(receipt.event);
    const history = await this.#dependencies.events.loadAggregate({ tenantId: authority.tenantId, aggregateType: PROJECT_DIAGRAM_AGGREGATE_TYPE, aggregateId, limit: 1 });
    const current = history.length === 0 ? undefined : replayProjectDiagram(history);
    // Only an existing diagram is removed; a removed one counts as absent, and expected revision 0 draws it again.
    if (kind === "remove" && current?.document === undefined) throw new ProjectDiagramError("DIAGRAM_NOT_FOUND");
    const revision = current?.document === undefined ? 0 : current.version;
    if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision !== revision) throw new ProjectDiagramError("DIAGRAM_REVISION_CONFLICT");
    const at = this.#dependencies.clock.now();
    const transition = await apply(current, actor, at);
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey, idempotencyFingerprint, expectedVersion: transition.previousVersion,
      event: { id: this.#dependencies.eventIds.nextId(), schema: PROJECT_DIAGRAM_EVENT_SCHEMA, tenantId: authority.tenantId,
        aggregateType: PROJECT_DIAGRAM_AGGREGATE_TYPE, aggregateId, projectId: authority.projectId, occurredAt: at, actor: authority.actor,
        correlationId: authority.correlationId, classification: authority.classification, payload: projectDiagramPayload(transition) },
    });
    if (append.status === "versionConflict") throw new ProjectDiagramError("DIAGRAM_REVISION_CONFLICT");
    if (append.status === "idempotencyConflict") throw new ProjectDiagramError("DIAGRAM_IDEMPOTENCY_CONFLICT");
    return append.status === "appended" ? { status: "appended", action: transition.action, state: transition.state } : committed(append.event);
  }
}

/** Maps the authenticated actor to the two parties that draw or remove diagrams. */
function diagramActor(actor: ActorRef): ProjectDiagramActor {
  if (actor.kind === "agent") return { kind: "agent", id: actor.id };
  if (actor.kind === "human" || actor.kind === "user") return { kind: "human", id: actor.id };
  throw new ProjectDiagramError("DIAGRAM_ACTOR_INVALID");
}

/** The exact result of an already committed command. */
function committed(event: CommittedDomainEvent): ProjectDiagramCommandResult {
  const action = (event.payload as { readonly action?: unknown }).action === "removed" ? "removed" : "saved";
  return { status: "deduplicated", action, state: replayProjectDiagram([event]) };
}
