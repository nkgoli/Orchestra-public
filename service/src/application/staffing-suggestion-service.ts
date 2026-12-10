/** STAFF-102 suggestion commands over one project event stream. Agent/work-item rate counts share the same expected-version fence, so concurrent emissions cannot bypass limits; defaults leave suggestions disabled. */

import {
  DEFAULT_SUGGESTION_POLICY,
  assignFromSuggestion,
  dismissSuggestion,
  emitSuggestion,
  type AssignPrefill,
  type ActorRef,
  type JsonObject,
  type StaffingSuggestion,
  type SuggestionPolicy,
  type SuggestionRejection,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";

const AGGREGATE_TYPE = "staffing_suggestions";
export const SUGGESTION_SCHEMA = "orchestra.staffing.suggestion.v1";

/** Return domain suggestion refusals and persistence conflicts through one application error type. */
export class SuggestionServiceError extends Error {

  /** Preserve the specific refusal string and application error name. */
  constructor(message: string) {
    super(message);
    this.name = "SuggestionServiceError";
  }
}

export interface SuggestionAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  /** Authenticated subject. Never read from the command body. */
  readonly actorId: string;
  readonly actorKind: "human" | "agent";
  readonly correlationId: string;
  readonly classification: readonly string[];
}

export interface SuggestionServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  /** Per-project policy. Absent means the STAFF-102 default, which is off. */
  readonly policyFor: (projectId: string) => Promise<SuggestionPolicy | undefined>;
}

export interface EmitSuggestionCommand {
  readonly scopeId: string;
  readonly affectedWorkItemId: string;
  readonly suggestedRoleVersion: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

interface StoredSuggestionEvent {
  readonly transition: "emitted" | "assigned" | "dismissed";
  readonly suggestion: StaffingSuggestion;
  /** Last command key lets exact assign/dismiss retries precede lifecycle guards. */
  readonly idempotencyKey: string;
}

/** Persist scoped suggestions and human composer decisions while deriving counts and retry state from committed events. */
export class StaffingSuggestionService {
  readonly #deps: SuggestionServiceDependencies;

  /** Bind project policy, persistence, timestamps and deterministic suggestion identities. */
  constructor(dependencies: SuggestionServiceDependencies) {
    this.#deps = dependencies;
  }

  /** Emit from the authenticated actor’s identity, applying current project policy and persisted rate counts. */
  async emit(
    command: EmitSuggestionCommand,
    authority: SuggestionAuthority,
  ): Promise<StaffingSuggestion> {
    const suggestionId = this.#deps.digest(
      `suggestion:${authority.projectId}:${command.idempotencyKey}`,
    );
    const { suggestions, lastKeys, eventCount } = await this.#load(authority);
    const previous = suggestions.get(suggestionId);
    if (previous !== undefined && lastKeys.get(suggestionId) === command.idempotencyKey) {
      const exactRetry =
        previous.projectId === authority.projectId &&
        previous.scopeId === command.scopeId &&
        previous.emittedByAgentId === authority.actorId &&
        previous.affectedWorkItemId === command.affectedWorkItemId &&
        previous.suggestedRoleVersion === command.suggestedRoleVersion &&
        previous.reason === command.reason;
      if (!exactRetry) throw new SuggestionServiceError("idempotencyConflict");
      return previous;
    }

    const policy =
      (await this.#deps.policyFor(authority.projectId)) ?? DEFAULT_SUGGESTION_POLICY;
    const now = this.#deps.clock.now();

    const counts = countWithinWindow(
      suggestions,
      authority.actorId,
      command.affectedWorkItemId,
      now,
      policy.windowMinutes,
    );

    const result = emitSuggestion(
      {
        suggestionId,
        projectId: authority.projectId,
        scopeId: command.scopeId,
        // Authenticated, not claimed.
        emittedByAgentId: authority.actorId,
        affectedWorkItemId: command.affectedWorkItemId,
        suggestedRoleVersion: command.suggestedRoleVersion,
        reason: command.reason,
      },
      { policy, counts, nowIso: now },
    );
    if (!result.ok) throw new SuggestionServiceError(result.rejection);

    return await this.#append(
      { transition: "emitted", suggestion: result.suggestion },
      eventCount,
      command.idempotencyKey,
      authority,
    );
  }

  /** Record the human’s Assign choice and return composer prefill; this does not execute a staffing transition. */
  async assign(
    command: { readonly suggestionId: string; readonly idempotencyKey: string },
    authority: SuggestionAuthority,
  ): Promise<{ readonly suggestion: StaffingSuggestion; readonly prefill: AssignPrefill }> {
    const { suggestion, eventCount, lastKey } = await this.#require(
      command.suggestionId,
      authority,
    );
    this.#requireHuman(authority);

    // A retry of this exact command. Return what it already produced rather than refusing
    // it as `notOpen`, which would report the first attempt's own effect as a conflict.
    if (suggestion.state === "assigned" && lastKey === command.idempotencyKey) {
      return { suggestion, prefill: prefillFor(suggestion) };
    }

    const result = assignFromSuggestion(suggestion);
    if (!result.ok) throw new SuggestionServiceError(result.rejection);

    const persisted = await this.#append(
      { transition: "assigned", suggestion: result.suggestion },
      eventCount,
      command.idempotencyKey,
      authority,
    );
    return { suggestion: persisted, prefill: result.prefill as AssignPrefill };
  }

  /** Require human authority and record dismissal, returning the existing result for the same last command key. */
  async dismiss(
    command: { readonly suggestionId: string; readonly idempotencyKey: string },
    authority: SuggestionAuthority,
  ): Promise<StaffingSuggestion> {
    const { suggestion, eventCount, lastKey } = await this.#require(
      command.suggestionId,
      authority,
    );
    this.#requireHuman(authority);

    if (suggestion.state === "dismissed" && lastKey === command.idempotencyKey) {
      return suggestion;
    }

    const result = dismissSuggestion(suggestion);
    if (!result.ok) throw new SuggestionServiceError(result.rejection);

    return await this.#append(
      { transition: "dismissed", suggestion: result.suggestion },
      eventCount,
      command.idempotencyKey,
      authority,
    );
  }

  /** Open suggestions for the attention queue. */
  async open(authority: SuggestionAuthority): Promise<readonly StaffingSuggestion[]> {
    const { suggestions } = await this.#load(authority);
    return [...suggestions.values()].filter((s) => s.state === "open");
  }

  /** Refuse agent access to human suggestion assignment/dismissal actions. */
  #requireHuman(authority: SuggestionAuthority): void {
    if (authority.actorKind !== "human") {
      throw new SuggestionServiceError("notAuthorized");
    }
  }

  /** Resolve a project suggestion together with its last command key and stream version. */
  async #require(
    suggestionId: string,
    authority: SuggestionAuthority,
  ): Promise<{
    readonly suggestion: StaffingSuggestion;
    readonly eventCount: number;
    readonly lastKey: string | undefined;
  }> {
    const { suggestions, eventCount, lastKeys } = await this.#load(authority);
    const suggestion = suggestions.get(suggestionId);
    if (suggestion === undefined) throw new SuggestionServiceError("notFound");
    return { suggestion, eventCount, lastKey: lastKeys.get(suggestionId) };
  }

  /** Replay the project's suggestion log. Last write per id wins, in commit order. */
  async #load(authority: SuggestionAuthority): Promise<{
    readonly suggestions: ReadonlyMap<string, StaffingSuggestion>;
    readonly lastKeys: ReadonlyMap<string, string>;
    readonly eventCount: number;
  }> {
    const stored = await this.#deps.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: authority.projectId,
    });
    const suggestions = new Map<string, StaffingSuggestion>();
    const lastKeys = new Map<string, string>();
    for (const event of stored) {
      const payload = event.payload as unknown as StoredSuggestionEvent;
      suggestions.set(payload.suggestion.suggestionId, payload.suggestion);
      lastKeys.set(payload.suggestion.suggestionId, payload.idempotencyKey);
    }
    return { suggestions, lastKeys, eventCount: stored.length };
  }

  /** Append the suggestion under the shared project version and reject races that would bypass rate limits. */
  async #append(
    payload: Omit<StoredSuggestionEvent, "idempotencyKey">,
    expectedVersion: number,
    idempotencyKey: string,
    authority: SuggestionAuthority,
  ): Promise<StaffingSuggestion> {
    const stored: StoredSuggestionEvent = { ...payload, idempotencyKey };
    const result = await this.#deps.events.append({
      idempotencyKey,
      idempotencyFingerprint: this.#deps.digest(JSON.stringify(stored)),
      expectedVersion,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: SUGGESTION_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: authority.projectId,
        projectId: authority.projectId,
        occurredAt: this.#deps.clock.now(),
        actor: { kind: authority.actorKind, id: authority.actorId } as ActorRef,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: stored as unknown as JsonObject,
      },
    });
    // A concurrent emitter that lost the race must not slip through the limit alongside
    // the winner — the whole point of putting both counts behind one expected version.
    if (result.status === "versionConflict" || result.status === "idempotencyConflict") {
      throw new SuggestionServiceError(result.status);
    }
    return (result.event.payload as unknown as StoredSuggestionEvent).suggestion;
  }
}

/** Rebuild the same composer prefill for an assigned suggestion without adding transition authority or a command key. */
function prefillFor(suggestion: StaffingSuggestion): AssignPrefill {
  return {
    scopeId: suggestion.scopeId,
    suggestedRoleVersion: suggestion.suggestedRoleVersion,
    affectedWorkItemId: suggestion.affectedWorkItemId,
    fromSuggestionId: suggestion.suggestionId,
  };
}

/** Count matching agent and work-item suggestions since the window floor, including previously assigned or dismissed suggestions. */
function countWithinWindow(
  suggestions: ReadonlyMap<string, StaffingSuggestion>,
  agentId: string,
  workItemId: string,
  nowIso: string,
  windowMinutes: number,
): { readonly byAgent: number; readonly byWorkItem: number } {
  const now = Date.parse(nowIso);
  const floor = now - windowMinutes * 60_000;
  let byAgent = 0;
  let byWorkItem = 0;
  for (const suggestion of suggestions.values()) {
    const at = Date.parse(suggestion.createdAt);
    if (!Number.isFinite(at) || at < floor) continue;
    if (suggestion.emittedByAgentId === agentId) byAgent += 1;
    if (suggestion.affectedWorkItemId === workItemId) byWorkItem += 1;
  }
  return { byAgent, byWorkItem };
}

export type { SuggestionRejection };
