/** Bounded, revisioned projections. Authorization is checked before every read. */
/** Maps known event families to affected views; unknown families invalidate every view until dependencies are declared. */
export function cockpitInvalidatedViews(aggregateType: string): readonly string[] {
  if (aggregateType === "work_item_channel") return ["summary", "memory", "output"];
  if (aggregateType === "agent-public-activity-observation") return ["summary"];
  if (aggregateType === "memory_record") return ["memory"];
  // Unknown/new events invalidate every view until their dependency is specified.
  return ["summary", "memory", "review", "output"];
}

/** Caches projection promises by project, view and revision; callers remain responsible for authorization before every read. */
export class CockpitReadModels {
  readonly #entries = new Map<string, { readonly revision: string; readonly value: Promise<unknown> }>();
  /** Requires a positive bound for the retained project/view entries. */
  constructor(readonly capacity = 256) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error("COCKPIT_CACHE_CAPACITY_INVALID");
  }

  /** Coalesces builds for the same revision, refreshes cache recency and evicts only the matching entry when a build fails. */
  read<T>(projectId: string, view: string, revision: string, build: () => Promise<T> | T): Promise<T> {
    const key = JSON.stringify([projectId, view]);
    const previous = this.#entries.get(key);
    if (previous?.revision === revision) {
      this.#entries.delete(key);
      this.#entries.set(key, previous);
      return previous.value as Promise<T>;
    }
    const entry = { revision, value: Promise.resolve().then(build) };
    this.#entries.set(key, entry);
    while (this.#entries.size > this.capacity) this.#entries.delete(this.#entries.keys().next().value!);
    void entry.value.catch(() => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    });
    return entry.value;
  }

  /** Drops all cached views for a project when its lifecycle invalidates retained projections. */
  forget(projectId: string): void {
    for (const key of this.#entries.keys()) if (JSON.parse(key)[0] === projectId) this.#entries.delete(key);
  }
}
