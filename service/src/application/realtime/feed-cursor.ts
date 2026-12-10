/** Defines opaque feed continuation bindings. Infrastructure supplies cryptography; the application binds cursors to reader authority, feed scope and projection generation. */
/** Selects one project or run feed without exposing an arbitrary storage query. */
export type FeedScope =
  | { readonly kind: "project"; readonly resourceId: string }
  | { readonly kind: "run"; readonly resourceId: string };

/** Names the reader and projection state under which a continuation may be opened. */
export interface FeedCursorBinding {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly authorizationGeneration: string;
  readonly scope: FeedScope;
  readonly filterHash: string;
  readonly snapshotGeneration: string;
}

/** Adds a private feed position and validity interval to the cursor binding. */
export interface FeedCursorState extends FeedCursorBinding {
  readonly position: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

/** Returns usable cursor state only after codec validation, otherwise a closed invalid result. */
export type FeedCursorOpenResult =
  | { readonly status: "valid"; readonly state: FeedCursorState }
  | { readonly status: "invalid" };

/** Application port; cryptography is supplied by infrastructure. */
export interface FeedCursorCodec {
  /** Encodes the bound position into a protected opaque cursor. */
  seal(state: FeedCursorState): string;
  /** Validates a cursor against the expected binding and current time before returning its position. */
  open(
    cursor: string,
    expected: FeedCursorBinding,
    now: string,
  ): FeedCursorOpenResult;
}

/** Supplies the active key version and retained keys needed to open still-valid older cursors. */
export interface EncryptedFeedCursorOptions {
  readonly activeKeyVersion: string;
  readonly keys: Readonly<Record<string, Uint8Array>>;
}
