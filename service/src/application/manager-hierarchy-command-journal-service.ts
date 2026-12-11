/** Persists exact composite Manager commands, completed steps and final results using manager-hierarchy-command.changed.v1 events. The journal records progress without deriving project intent. */
import type { ActorRef, CommittedDomainEvent, JsonObject } from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";

export const MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA =
  "orchestra.manager-hierarchy-command.changed.v1";

const AGGREGATE_TYPE = "manager_hierarchy_command";

/** Retains the original command fingerprint and step/result evidence needed for restart-safe continuation. */
export interface ManagerHierarchyCommandState {
  readonly commandId: string;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly commandFingerprint: string;
  readonly command: JsonObject;
  readonly status: "accepted" | "applying" | "completed";
  readonly completedStepIds: readonly string[];
  readonly version: number;
  readonly acceptedAt: string;
  readonly completedAt?: string;
  readonly result?: JsonObject;
}

/** Carries authenticated project scope and actor attribution for journal events. */
export interface ManagerHierarchyCommandAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

/** Provides atomic event storage, time, event identities and command hashing. */
export interface ManagerHierarchyCommandJournalDependencies {
  readonly events: EventStorePort;
  readonly readCommandHeads?: (tenantId: string, projectId: string) => Promise<readonly CommittedDomainEvent[]>;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
}

/**
 * Durable exact-command journal for Project Lead hierarchy mutations (ADR-078).
 *
 * It records the normalized composite before Jira changes begin. Each Jira step
 * is then receipted independently, so a crash after a Work Item append but
 * before its receipt simply repeats the idempotent Work Item command and records
 * the missing receipt. The journal never derives or edits project intent.
 */
export class ManagerHierarchyCommandJournalService {
  readonly #dependencies: ManagerHierarchyCommandJournalDependencies;

  /** Retains persistence dependencies for accepted commands and subsequent checkpoints. */
  constructor(dependencies: ManagerHierarchyCommandJournalDependencies) {
    this.#dependencies = dependencies;
  }

  /** Records a command before effects begin, or returns an existing command only after exact identity and payload comparison. */
  async accept(
    input: {
      readonly commandId: string;
      readonly sourceMessageId: string;
      readonly commandFingerprint: string;
      readonly command: JsonObject;
    },
    authority: ManagerHierarchyCommandAuthority,
  ): Promise<ManagerHierarchyCommandState> {
    const existing = await this.load(authority.tenantId, input.commandId);
    if (existing !== undefined) {
      this.#requireSame(existing, input, authority.projectId);
      return existing;
    }
    const state: ManagerHierarchyCommandState = {
      commandId: input.commandId,
      projectId: authority.projectId,
      sourceMessageId: input.sourceMessageId,
      commandFingerprint: input.commandFingerprint,
      command: structuredClone(input.command),
      status: "accepted",
      completedStepIds: [],
      version: 1,
      acceptedAt: this.#dependencies.clock.now(),
    };
    return this.#append(state, 0, "accepted", authority);
  }

  /** Marks one completed step idempotently and rejects new steps after command completion. */
  async recordStep(
    commandId: string,
    stepId: string,
    authority: ManagerHierarchyCommandAuthority,
  ): Promise<ManagerHierarchyCommandState> {
    const current = await this.#required(authority.tenantId, commandId);
    if (current.completedStepIds.includes(stepId)) return current;
    if (current.status === "completed") {
      throw new Error("MANAGER_HIERARCHY_COMMAND_ALREADY_COMPLETED");
    }
    const state: ManagerHierarchyCommandState = {
      ...current,
      status: "applying",
      completedStepIds: [...current.completedStepIds, stepId],
      version: current.version + 1,
    };
    return this.#append(state, current.version, `step:${stepId}`, authority);
  }

  /** Append related checkpoint markers together so older readers retain positive execution custody. */
  async recordExecution(commandId: string, attemptId: string, authority: ManagerHierarchyCommandAuthority): Promise<ManagerHierarchyCommandState> {
    if (!attemptId.trim() || attemptId.length > 256) throw new Error("MANAGER_HIERARCHY_COMMAND_EXECUTION_BINDING_INVALID");
    const stepIds = ["execution", `execution:${attemptId}`];
    const current = await this.#required(authority.tenantId, commandId);
    if (stepIds.every(step => current.completedStepIds.includes(step))) return current;
    if (current.completedStepIds.some(step => step === "execution" || step.startsWith("execution:"))) {
      throw new Error("MANAGER_HIERARCHY_COMMAND_EXECUTION_BINDING_CONFLICT");
    }
    if (current.status === "completed") throw new Error("MANAGER_HIERARCHY_COMMAND_ALREADY_COMPLETED");
    const state: ManagerHierarchyCommandState = { ...current, status: "applying", version: current.version + 1,
      completedStepIds: [...new Set([...current.completedStepIds, ...stepIds])] };
    return this.#append(state, current.version, `execution:${this.#dependencies.digest(attemptId)}`, authority);
  }

  /** Records terminal journal state and an optional result, preserving a previously completed outcome on replay. */
  async complete(
    commandId: string,
    authority: ManagerHierarchyCommandAuthority,
    result?: JsonObject,
  ): Promise<ManagerHierarchyCommandState> {
    const current = await this.#required(authority.tenantId, commandId);
    if (current.status === "completed") return current;
    const state: ManagerHierarchyCommandState = {
      ...current,
      status: "completed",
      version: current.version + 1,
      completedAt: this.#dependencies.clock.now(),
      ...(result === undefined ? {} : { result: structuredClone(result) }),
    };
    return this.#append(state, current.version, "completed", authority);
  }

  /** Returns the latest project commands whose journal status is not completed. */
  async pending(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly ManagerHierarchyCommandState[]> {
    return (await this.projectCommands(input)).filter(
      ({ status }) => status !== "completed",
    );
  }

  /** Returns completed project command records for exact-result recovery and source reconstruction. */
  async completed(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly ManagerHierarchyCommandState[]> {
    return (await this.projectCommands(input)).filter(
      ({ status }) => status === "completed",
    );
  }

  /** Reconstructs the latest command snapshots from the project feed, rejecting nonadvancing pagination. */
  async projectCommands(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly ManagerHierarchyCommandState[]> {
    const latest = new Map<string, ManagerHierarchyCommandState>();
    const fold = (events: readonly CommittedDomainEvent[]) => {
      for (const event of events) {
        if (event.aggregate.type !== AGGREGATE_TYPE) continue;
        latest.set(event.aggregate.id, readState(event.payload));
      }
    };
    if (this.#dependencies.readCommandHeads) {
      fold(await this.#dependencies.readCommandHeads(input.tenantId, input.projectId));
    } else {
      const limit = 512;
      let after: string | undefined;
      while (true) {
        const page = await this.#dependencies.events.readProjectFeed({
          tenantId: input.tenantId,
          projectId: input.projectId,
          aggregateType: AGGREGATE_TYPE,
          latestPerAggregate: true,
          ...(after === undefined ? {} : { after }),
          limit,
        });
        fold(page.events);
        if (page.events.length < limit) break;
        if (page.nextAfter === undefined || page.nextAfter === after) {
          throw new Error("MANAGER_HIERARCHY_COMMAND_PROJECT_FEED_CURSOR_INVALID");
        }
        after = page.nextAfter;
      }
    }
    return [...latest.values()].sort((left, right) =>
      left.acceptedAt.localeCompare(right.acceptedAt) ||
      left.commandId.localeCompare(right.commandId)
    );
  }

  /** Reads only the latest full snapshot for one tenant-scoped command aggregate. */
  async load(
    tenantId: string,
    commandId: string,
  ): Promise<ManagerHierarchyCommandState | undefined> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: commandId,
      limit: 1,
    });
    const event = events.at(-1);
    return event === undefined ? undefined : readState(event.payload);
  }

  /** Requires an existing command before recording steps or completion. */
  async #required(
    tenantId: string,
    commandId: string,
  ): Promise<ManagerHierarchyCommandState> {
    const state = await this.load(tenantId, commandId);
    if (state === undefined) throw new Error("MANAGER_HIERARCHY_COMMAND_NOT_FOUND");
    return state;
  }

  /** Rejects command-ID reuse with a changed project, source message, fingerprint or serialized payload. */
  #requireSame(
    existing: ManagerHierarchyCommandState,
    input: {
      readonly sourceMessageId: string;
      readonly commandFingerprint: string;
      readonly command: JsonObject;
    },
    projectId: string,
  ): void {
    if (
      existing.projectId !== projectId ||
      existing.sourceMessageId !== input.sourceMessageId ||
      existing.commandFingerprint !== input.commandFingerprint ||
      JSON.stringify(existing.command) !== JSON.stringify(input.command)
    ) {
      throw new Error("MANAGER_HIERARCHY_COMMAND_IDEMPOTENCY_CONFLICT");
    }
  }

  /** Appends a version-fenced journal snapshot and reconciles a race only when the requested transition is already reflected in current state. */
  async #append(
    state: ManagerHierarchyCommandState,
    expectedVersion: number,
    transition: string,
    authority: ManagerHierarchyCommandAuthority,
  ): Promise<ManagerHierarchyCommandState> {
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${state.commandId}:${transition}`,
      idempotencyFingerprint: this.#dependencies.digest(
        JSON.stringify(["manager-hierarchy-command-v1", transition, state]),
      ),
      expectedVersion,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: state.commandId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        causationId: state.sourceMessageId,
        classification: authority.classification,
        payload: toJsonObject({
          type: MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA,
          snapshot: state,
        }),
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new Error("MANAGER_HIERARCHY_COMMAND_IDEMPOTENCY_CONFLICT");
    }
    if (append.status === "versionConflict") {
      const raced = await this.#required(authority.tenantId, state.commandId);
      if (
        raced.version >= state.version &&
        (transition === "completed"
          ? raced.status === "completed"
          : transition.startsWith("step:")
            ? raced.completedStepIds.includes(transition.slice(5))
            : transition.startsWith("execution:")
              ? state.completedStepIds.every(step => raced.completedStepIds.includes(step))
            : true)
      ) {
        return raced;
      }
      if (transition.startsWith("execution:") && raced.completedStepIds.some(step => step === "execution" || step.startsWith("execution:"))) {
        throw new Error("MANAGER_HIERARCHY_COMMAND_EXECUTION_BINDING_CONFLICT");
      }
      throw new Error("MANAGER_HIERARCHY_COMMAND_VERSION_CONFLICT");
    }
    return readState(append.event.payload);
  }
}

/** Requires the expected event schema and an object snapshot before reading committed journal state. */
function readState(payload: object): ManagerHierarchyCommandState {
  const record = payload as { readonly type?: unknown; readonly snapshot?: unknown };
  if (
    record.type !== MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA ||
    typeof record.snapshot !== "object" ||
    record.snapshot === null ||
    Array.isArray(record.snapshot)
  ) {
    throw new Error("MANAGER_HIERARCHY_COMMAND_EVENT_INVALID");
  }
  return record.snapshot as ManagerHierarchyCommandState;
}

/** Normalizes journal state to JSON before event persistence. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** The request behind a Task: its identity and title, and for a plan request its phase, filing time and planned tasks. */
export interface FlatTaskRequest {
  readonly requestId: string;
  readonly title: string;
  readonly stageId?: string;
  readonly filedAt?: string;
  /** ADR-326: filed while the phase's round still worked, so it continues that round. */
  readonly continuesRound?: boolean;
  /** ADR-311: planned-task ids in filing order; the Task numbered PLAN-n files entry n-1. */
  readonly planTaskIds?: readonly (string | null)[];
  /** ADR-385: the request this one fixes after its one review. */
  readonly fixOf?: string;
}

/**
 * ADR-268/270: the request behind each Task, read from journaled hierarchy
 * commands. Each delegation or accepted-Plan command names its authored title
 * and the Tasks it has filed so far.
 */
export function flatTaskRequests(
  events: readonly { readonly aggregate: { readonly type: string; readonly id: string }; readonly payload: object }[],
): ReadonlyMap<string, FlatTaskRequest> {
  const latest = new Map<string, ManagerHierarchyCommandState>();
  for (const event of events) {
    if (event.aggregate.type !== AGGREGATE_TYPE) continue;
    const payload = event.payload as { readonly type?: unknown };
    if (payload.type !== MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA) continue;
    latest.set(event.aggregate.id, readState(event.payload));
  }
  const requests = new Map<string, FlatTaskRequest>();
  for (const state of latest.values()) {
    const request = { requestId: state.commandId, title: requestTitle(state.command).slice(0, 160), ...requestPlan(state), ...requestFix(state) };
    for (const step of state.completedStepIds) {
      if (step.startsWith("work-item:")) requests.set(step.slice("work-item:".length), request);
    }
  }
  return requests;
}

/** ADR-311: one Task's request, with the planned task it files; the Task numbered PLAN-n files entry n-1. */
export function flatTaskRequestFor(request: FlatTaskRequest, planTaskKey: string | undefined): {
  readonly requestId: string; readonly title: string; readonly stageId?: string; readonly planTaskId?: string; readonly filedAt?: string;
  readonly continuesRound?: boolean; readonly fixOf?: string;
} {
  const { planTaskIds, ...rest } = request;
  const ordinal = /^PLAN-([1-9][0-9]{0,2})$/u.exec(planTaskKey ?? "")?.[1];
  const planTaskId = ordinal === undefined ? undefined : planTaskIds?.[Number(ordinal) - 1];
  return typeof planTaskId === "string" ? { ...rest, planTaskId } : rest;
}

/** ADR-311: a delegation filed under a plan phase names it; its assignments may each file a planned task. */
function requestPlan(state: ManagerHierarchyCommandState): Pick<FlatTaskRequest, "stageId" | "filedAt" | "continuesRound" | "planTaskIds"> {
  const decision = (state.command as { readonly decision?: { readonly stageId?: unknown; readonly continuesRound?: unknown;
    readonly features?: unknown } }).decision;
  if (typeof decision?.stageId !== "string" || !Array.isArray(decision.features)) return {};
  const features = decision.features as readonly { readonly clientRef: string; readonly dependsOn?: readonly string[]; readonly planTaskId?: unknown }[];
  let ordered: readonly (typeof features)[number][];
  try { ordered = orderDelegatedAssignments(features); }
  catch { ordered = []; }
  return { stageId: decision.stageId, filedAt: state.acceptedAt, ...(decision.continuesRound === true ? { continuesRound: true } : {}),
    planTaskIds: ordered.map(({ planTaskId }) => typeof planTaskId === "string" ? planTaskId : null) };
}

/** ADR-385: a fix names the request it fixes, inside a plan phase or not. */
function requestFix(state: ManagerHierarchyCommandState): Pick<FlatTaskRequest, "fixOf"> {
  const fixOf = (state.command as { readonly decision?: { readonly fixOf?: unknown } }).decision?.fixOf;
  return typeof fixOf === "string" ? { fixOf } : {};
}

/**
 * The order the materializer files a delegation's assignments in: each after the ones it
 * depends on, otherwise as authored. Tasks are numbered PLAN-1, PLAN-2, ... in this order.
 */
export function orderDelegatedAssignments<T extends { readonly clientRef: string; readonly dependsOn?: readonly string[] | undefined }>(
  assignments: readonly T[],
): readonly T[] {
  const byRef = new Map(assignments.map((assignment) => [assignment.clientRef, assignment]));
  if (!assignments.length || byRef.size !== assignments.length) throw new Error("MANAGER_JIRA_FEATURE_REFS_INVALID");
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: T[] = [];
  const visit = (ref: string): void => {
    if (visited.has(ref)) return;
    if (visiting.has(ref)) throw new Error("MANAGER_JIRA_DEPENDENCY_CYCLE");
    const assignment = byRef.get(ref);
    if (assignment === undefined) throw new Error("MANAGER_JIRA_DEPENDENCY_MISSING");
    visiting.add(ref);
    for (const dependency of assignment.dependsOn ?? []) visit(dependency);
    visiting.delete(ref);
    visited.add(ref);
    ordered.push(assignment);
  };
  for (const assignment of assignments) visit(assignment.clientRef);
  return ordered;
}

/** A delegation's authored title, or an accepted Plan's first milestone title; untitled requests stay empty. */
function requestTitle(command: unknown): string {
  const value = command as {
    readonly decision?: { readonly iteration?: { readonly title?: unknown } };
    readonly planVersion?: { readonly content?: { readonly milestones?: readonly { readonly title?: unknown; readonly titleRef?: unknown }[] } };
  };
  if (typeof value.decision?.iteration?.title === "string") return value.decision.iteration.title;
  const milestone = value.planVersion?.content?.milestones?.[0];
  if (typeof milestone?.title === "string") return milestone.title;
  if (typeof milestone?.titleRef === "string") {
    const separator = milestone.titleRef.indexOf(":");
    return (separator >= 0 ? milestone.titleRef.slice(separator + 1) : milestone.titleRef).trim();
  }
  return "";
}
