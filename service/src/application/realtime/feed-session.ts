/** Coordinates authorized snapshot-to-stream continuity. Every emitted committed event is reauthorized; cursor or generation changes require a fresh snapshot instead of silently skipping history. */
import type { JsonObject } from "../../domain/index.js";
import type { CommittedFeed, CommittedFeedFrame } from "./committed-feed.js";
import type {
  FeedCursorBinding,
  FeedCursorCodec,
  FeedScope,
} from "./feed-cursor.js";

/** Carries the authenticated tenant and subject used for feed access checks. */
export interface FeedPrincipal {
  readonly tenantId: string;
  readonly subjectId: string;
}

/** Requests read authority for one project or run feed. */
export interface FeedAccessRequest extends FeedPrincipal {
  readonly scope: FeedScope;
}

/** Returns current authority and snapshot generations only when feed access is allowed. */
export type FeedAccessDecision =
  | {
      readonly status: "allowed";
      readonly authorizationGeneration: string;
      readonly snapshotGeneration: string;
    }
  | { readonly status: "denied" };

/** Checks current feed authority independently of event reads and cursor possession. */
export interface RealtimeAccessPort {
  /** Reads the current access decision and generation bindings for the requested feed. */
  authorize(request: FeedAccessRequest): Promise<FeedAccessDecision>;
}

/** Supplies an abortable latency wait between empty feed reads. */
export interface FeedWaitPort {
  /** Waits for the next polling opportunity or cancellation. */
  wait(signal: AbortSignal): Promise<void>;
}

/** Identifies the tenant-scoped projection whose ephemeral state changed. */
export interface ProjectionInvalidationCoordinate {
  readonly tenantId: string;
  readonly scope: FeedScope;
}

/** Observes invalidation generations and waits for changes without treating them as committed events. */
export interface ProjectionInvalidationPort {
  /** Reads the latest in-memory invalidation generation for this scope. */
  generation(coordinate: ProjectionInvalidationCoordinate): number;
  /** Waits for a generation different from the supplied observation or returns cancellation. */
  wait(
    coordinate: ProjectionInvalidationCoordinate,
    afterGeneration: number,
    signal: AbortSignal,
  ): Promise<number | undefined>;
}

/** Adds publication of ephemeral projection invalidations to the observation port. */
export interface ProjectionInvalidationHub extends ProjectionInvalidationPort {
  /** Advances the scope generation and wakes its pending readers. */
  publish(coordinate: ProjectionInvalidationCoordinate): void;
}

/** Separates committed events from heartbeat, projection refresh, resynchronization and revoked-access signals. */
export type FeedSessionFrame =
  | CommittedFeedFrame
  | { readonly event: "heartbeat" }
  | { readonly event: "projection_invalidated" }
  | {
      readonly event: "resync_required";
      readonly data: {
        readonly reason: "authorization_scope_changed" | "feed_compacted";
        readonly snapshotUrl: string;
        readonly cursor: string;
      };
    }
  | {
      readonly event: "stream_closed";
      readonly data: { readonly reason: "authorization_revoked" };
    };

/** Binds a streaming read to its scope, filter, snapshot route and cancellation signal. */
export interface FeedSessionRequest extends FeedPrincipal {
  readonly scope: FeedScope;
  readonly filterHash: string;
  readonly snapshotUrl: string;
  readonly cursor?: string;
  readonly pageSize: number;
  readonly signal: AbortSignal;
}

/** Provides feed reads, current access, wakeups and consistent snapshot recovery. */
export interface CommittedFeedSessionOptions {
  readonly feed: CommittedFeed;
  readonly access: RealtimeAccessPort;
  readonly waiter: FeedWaitPort;
  readonly projectionInvalidations?: ProjectionInvalidationPort;
  readonly snapshots: SnapshotService;
}

/**
 * Replay-to-follow state machine. Polling/wakeup only affects latency: every
 * iteration resumes from the last committed cursor, so a commit racing the
 * empty-page handoff cannot be omitted.
 */
export class CommittedFeedSession {
  readonly #feed: CommittedFeed;
  readonly #access: RealtimeAccessPort;
  readonly #waiter: FeedWaitPort;
  readonly #projectionInvalidations: ProjectionInvalidationPort | undefined;
  readonly #snapshots: SnapshotService;

  /** Retains the read and wakeup dependencies used by each streaming session. */
  constructor(options: CommittedFeedSessionOptions) {
    this.#feed = options.feed;
    this.#access = options.access;
    this.#waiter = options.waiter;
    this.#projectionInvalidations = options.projectionInvalidations;
    this.#snapshots = options.snapshots;
  }

  /** Replays from the last cursor, rechecks access before each emission and follows new events until cancellation or resynchronization. */
  async *stream(request: FeedSessionRequest): AsyncGenerator<FeedSessionFrame> {
    const initialAccess = await this.#access.authorize(request);
    if (initialAccess.status !== "allowed") {
      yield {
        event: "stream_closed",
        data: { reason: "authorization_revoked" },
      };
      return;
    }
    const binding: FeedCursorBinding = {
      tenantId: request.tenantId,
      subjectId: request.subjectId,
      authorizationGeneration: initialAccess.authorizationGeneration,
      scope: request.scope,
      filterHash: request.filterHash,
      snapshotGeneration: initialAccess.snapshotGeneration,
    };
    let cursor = request.cursor;
    let projectionGeneration = this.#projectionInvalidations?.generation({
      tenantId: request.tenantId,
      scope: request.scope,
    }) ?? 0;
    if (projectionGeneration > 0) {
      // The caller may have read its initial projection immediately before the
      // stream subscribed. Reconcile once so an ephemeral readiness change in
      // that gap cannot be missed; subsequent refreshes are wakeup-driven.
      yield { event: "projection_invalidated" };
    }

    while (!request.signal.aborted) {
      const access = await this.#access.authorize(request);
      if (access.status !== "allowed") {
        yield {
          event: "stream_closed",
          data: { reason: "authorization_revoked" },
        };
        return;
      }
      if (
        access.authorizationGeneration !== binding.authorizationGeneration ||
        access.snapshotGeneration !== binding.snapshotGeneration
      ) {
        yield await this.#resync(request, "authorization_scope_changed");
        return;
      }
      const result = await this.#feed.read({
        ...binding,
        ...(cursor === undefined ? {} : { cursor }),
        limit: request.pageSize,
      });
      if (result.status === "cursorInvalid") {
        yield await this.#resync(request, "feed_compacted");
        return;
      }
      if (result.frames.length === 0) {
        yield { event: "heartbeat" };
        const nextProjectionGeneration = await this.#waitForChange(
          request,
          projectionGeneration,
        );
        if (
          nextProjectionGeneration !== undefined &&
          nextProjectionGeneration !== projectionGeneration &&
          !request.signal.aborted
        ) {
          projectionGeneration = nextProjectionGeneration;
          yield { event: "projection_invalidated" };
        }
        continue;
      }
      for (const frame of result.frames) {
        const beforeEmit = await this.#access.authorize(request);
        if (beforeEmit.status !== "allowed") {
          yield {
            event: "stream_closed",
            data: { reason: "authorization_revoked" },
          };
          return;
        }
        if (
          beforeEmit.authorizationGeneration !==
            binding.authorizationGeneration ||
          beforeEmit.snapshotGeneration !== binding.snapshotGeneration
        ) {
          yield await this.#resync(request, "authorization_scope_changed");
          return;
        }
        yield frame;
        cursor = frame.id;
      }
    }
  }

  /** Races polling with projection invalidation and cancels the losing wait when either completes. */
  async #waitForChange(
    request: FeedSessionRequest,
    projectionGeneration: number,
  ): Promise<number | undefined> {
    if (this.#projectionInvalidations === undefined) {
      await this.#waiter.wait(request.signal);
      return undefined;
    }
    const localAbort = new AbortController();

    const abort = (): void => localAbort.abort();
    request.signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([
        this.#waiter.wait(localAbort.signal).then(() => undefined),
        this.#projectionInvalidations.wait(
          { tenantId: request.tenantId, scope: request.scope },
          projectionGeneration,
          localAbort.signal,
        ),
      ]);
    } finally {
      localAbort.abort();
      request.signal.removeEventListener("abort", abort);
    }
  }

  /** Obtains a fresh authorized snapshot cursor or closes the stream if access has been revoked. */
  async #resync(
    request: FeedSessionRequest,
    reason: "authorization_scope_changed" | "feed_compacted",
  ): Promise<FeedSessionFrame> {
    const fresh = await this.#snapshots.read({
      tenantId: request.tenantId,
      subjectId: request.subjectId,
      scope: request.scope,
      filterHash: request.filterHash,
    });
    if (fresh === undefined) {
      return {
        event: "stream_closed",
        data: { reason: "authorization_revoked" },
      };
    }
    return {
      event: "resync_required",
      data: {
        reason,
        snapshotUrl: request.snapshotUrl,
        cursor: fresh.cursor,
      },
    };
  }
}

/** Selects an authorized projection snapshot for one feed scope. */
export interface ProjectionSnapshotReadRequest extends FeedPrincipal {
  readonly scope: FeedScope;
}

/** Pairs projection state with the exact feed boundary and generation read from one consistency barrier. */
export interface ProjectionSnapshotRecord {
  readonly boundaryPosition: string;
  readonly snapshotGeneration: string;
  readonly version: number;
  readonly projection: JsonObject;
}

/** Reads projection data and its continuation boundary atomically. */
export interface ProjectionSnapshotPort {
  /**
   * Returns projection, generation, and boundary from one storage consistency
   * barrier. Implementations must not perform these as separate reads.
   */
  readAuthorized(
    request: ProjectionSnapshotReadRequest,
  ): Promise<ProjectionSnapshotRecord>;
}

/** Returns an authorized projection with a sealed cursor for events after its boundary. */
export interface AuthorizedSnapshot {
  readonly snapshotGeneration: string;
  readonly version: number;
  readonly projection: JsonObject;
  readonly cursor: string;
}

/** Supplies consistent snapshot storage, authority checks and cursor lifetime settings. */
export interface SnapshotServiceOptions {
  readonly snapshots: ProjectionSnapshotPort;
  readonly access: RealtimeAccessPort;
  readonly cursors: FeedCursorCodec;
  readonly now: () => string;
  readonly cursorTtlMs: number;
}

/** Brackets snapshot reads with authority checks before issuing a resumable cursor. */
export class SnapshotService {
  readonly #options: SnapshotServiceOptions;

  /** Retains the snapshot, access and cursor ports used for consistent bootstrap reads. */
  constructor(options: SnapshotServiceOptions) {
    this.#options = options;
  }

  /** Returns a snapshot only when authority and generation remain unchanged across the storage read. */
  async read(
    request: ProjectionSnapshotReadRequest & {
      readonly filterHash: string;
    },
  ): Promise<AuthorizedSnapshot | undefined> {
    const access = await this.#options.access.authorize(request);
    if (access.status !== "allowed") {
      return undefined;
    }
    const snapshot = await this.#options.snapshots.readAuthorized(request);
    const afterRead = await this.#options.access.authorize(request);
    if (
      afterRead.status !== "allowed" ||
      afterRead.authorizationGeneration !== access.authorizationGeneration ||
      afterRead.snapshotGeneration !== access.snapshotGeneration ||
      snapshot.snapshotGeneration !== access.snapshotGeneration
    ) {
      throw new Error("snapshot generation changed across consistency barrier");
    }
    const issuedAt = this.#options.now();
    return {
      snapshotGeneration: snapshot.snapshotGeneration,
      version: snapshot.version,
      projection: snapshot.projection,
      cursor: this.#options.cursors.seal({
        tenantId: request.tenantId,
        subjectId: request.subjectId,
        authorizationGeneration: access.authorizationGeneration,
        scope: request.scope,
        filterHash: request.filterHash,
        snapshotGeneration: snapshot.snapshotGeneration,
        position: snapshot.boundaryPosition,
        issuedAt,
        expiresAt: new Date(
          Date.parse(issuedAt) + this.#options.cursorTtlMs,
        ).toISOString(),
      }),
    };
  }
}

/** Creates a positive-interval polling wait that can resolve early on an abort event. */
export function createPollingFeedWaiter(intervalMs: number): FeedWaitPort {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new Error("poll interval must be a positive safe integer");
  }
  return {
    /** Waits for the configured interval or an observed abort event. */
    async wait(signal): Promise<void> {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    },
  };
}

/** Creates an in-memory generation counter and waiter registry for each tenant/feed scope. */
export function createProjectionInvalidationHub(): ProjectionInvalidationHub {
  const generations = new Map<string, number>();
  const waiters = new Map<
    string,
    Set<(generation: number | undefined) => void>
  >();

  /** Keeps tenant, scope kind and resource identity separate in the invalidation key. */
  const keyOf = (coordinate: ProjectionInvalidationCoordinate): string =>
    `${coordinate.tenantId}\0${coordinate.scope.kind}\0${coordinate.scope.resourceId}`;

  /** Treats scopes with no published invalidation as generation zero. */
  const generation = (coordinate: ProjectionInvalidationCoordinate): number =>
    generations.get(keyOf(coordinate)) ?? 0;
  return {
    generation,

    /** Advances a scope once, guards counter exhaustion and settles all currently registered waiters. */
    publish(coordinate) {
      const key = keyOf(coordinate);
      const current = generations.get(key) ?? 0;
      if (current >= Number.MAX_SAFE_INTEGER) {
        throw new Error("PROJECTION_INVALIDATION_GENERATION_EXHAUSTED");
      }
      const next = current + 1;
      generations.set(key, next);
      const pending = waiters.get(key);
      waiters.delete(key);
      for (const settle of pending ?? []) settle(next);
    },

    /** Returns an already changed generation immediately or subscribes until publication or cancellation. */
    async wait(coordinate, afterGeneration, signal) {
      const key = keyOf(coordinate);
      const current = generation(coordinate);
      if (current !== afterGeneration) return current;
      if (signal.aborted) return undefined;
      return await new Promise<number | undefined>((resolve) => {
        const pending = waiters.get(key) ?? new Set();

        /** Removes the waiter and abort listener before completing the pending observation. */
        const settle = (value: number | undefined): void => {
          pending.delete(settle);
          if (pending.size === 0) waiters.delete(key);
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        };

        const onAbort = (): void => settle(undefined);
        pending.add(settle);
        waiters.set(key, pending);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}
