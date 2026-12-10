/** Explicit sources of nondeterminism for application and domain composition. */
export interface ClockPort {
  /** Returns an RFC 3339 UTC instant. */
  now(): string;
}

/** Supplies fresh identities through an injected port so deterministic tests can control allocation. */
export interface IdGeneratorPort {
  /** Allocates the next identity using the configured generator. */
  nextId(): string;
}
