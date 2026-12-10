/** Reads committed project or run events and issues per-event continuation cursors bound to the current reader, scope and projection generation. */
import type { CommittedDomainEvent } from "../../domain/index.js";
import type { EventStorePort } from "../../ports/index.js";
import type {
  FeedCursorBinding,
  FeedCursorCodec,
  FeedCursorState,
} from "./feed-cursor.js";

/** Selects a bounded page with an optional previously sealed continuation cursor. */
export interface FeedReadRequest extends FeedCursorBinding {
  readonly cursor?: string;
  readonly limit: number;
}

/** Pairs a committed event with an opaque cursor positioned immediately after that event. */
export interface CommittedFeedFrame {
  readonly event: "committed";
  readonly id: string;
  readonly data: CommittedDomainEvent;
}

/** Distinguishes valid feed frames from a cursor that cannot be used under the current binding. */
export type FeedReadResult =
  | { readonly status: "ok"; readonly frames: readonly CommittedFeedFrame[] }
  | { readonly status: "cursorInvalid" };

/** Injects ordered storage, cursor cryptography and expiry timing without coupling to HTTP. */
export interface CommittedFeedOptions {
  readonly store: EventStorePort;
  readonly cursors: FeedCursorCodec;
  readonly now: () => string;
  readonly cursorTtlMs: number;
}

/** Translates private feed positions into after-event cursor capabilities. */
export class CommittedFeed {
  readonly #store: EventStorePort;
  readonly #cursors: FeedCursorCodec;
  readonly #now: () => string;
  readonly #cursorTtlMs: number;

  /** Requires a positive cursor lifetime before accepting feed reads. */
  constructor(options: CommittedFeedOptions) {
    if (!Number.isSafeInteger(options.cursorTtlMs) || options.cursorTtlMs <= 0) {
      throw new Error("cursor TTL must be a positive safe integer");
    }
    this.#store = options.store;
    this.#cursors = options.cursors;
    this.#now = options.now;
    this.#cursorTtlMs = options.cursorTtlMs;
  }

  /** Validates the cursor against current scope, reads the chosen feed and seals a continuation for every returned event. */
  async read(request: FeedReadRequest): Promise<FeedReadResult> {
    if (!Number.isSafeInteger(request.limit) || request.limit <= 0) {
      throw new Error("feed limit must be a positive safe integer");
    }
    let after: string | undefined;
    if (request.cursor !== undefined) {
      const opened = this.#cursors.open(
        request.cursor,
        bindingOf(request),
        this.#now(),
      );
      if (opened.status !== "valid") {
        return { status: "cursorInvalid" };
      }
      after = opened.state.position;
    }
    const page =
      request.scope.kind === "project"
        ? await this.#store.readProjectFeed({
            tenantId: request.tenantId,
            projectId: request.scope.resourceId,
            ...(after === undefined ? {} : { after }),
            limit: request.limit,
          })
        : await this.#store.readRunFeed({
            tenantId: request.tenantId,
            runId: request.scope.resourceId,
            ...(after === undefined ? {} : { after }),
            limit: request.limit,
          });

    return {
      status: "ok",
      frames: page.events.map((event) => {
        const position =
          request.scope.kind === "project"
            ? event.projectFeed?.position
            : event.runFeed?.position;
        if (position === undefined) {
          throw new Error(
            "event store returned an event without its feed position",
          );
        }
        return {
          event: "committed" as const,
          id: this.#cursors.seal(this.#cursorState(request, position)),
          data: event,
        };
      }),
    };
  }

  /** Binds one feed position to the reader's current authority and a fresh expiration time. */
  #cursorState(request: FeedReadRequest, position: string): FeedCursorState {
    const issuedAt = this.#now();
    return {
      ...bindingOf(request),
      position,
      issuedAt,
      expiresAt: new Date(
        Date.parse(issuedAt) + this.#cursorTtlMs,
      ).toISOString(),
    };
  }
}

/** Copies only cursor authority and projection coordinates, excluding page-size and cursor text. */
function bindingOf(request: FeedReadRequest): FeedCursorBinding {
  return {
    tenantId: request.tenantId,
    subjectId: request.subjectId,
    authorizationGeneration: request.authorizationGeneration,
    scope: request.scope,
    filterHash: request.filterHash,
    snapshotGeneration: request.snapshotGeneration,
  };
}
