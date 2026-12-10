/** In-memory diagnostic recorder for correlation and publication assertions. */

/** Assign deterministic diagnostic IDs; production redaction and retention are not implemented by this fake. */
export class FakeOperationalDiagnostics {
  #nextId = 0;
  records = [];

  /** Append a detached event with the next diagnostic ID and return that coordinate. */
  async record(event) {
    const diagnosticId = `diagnostic-${++this.#nextId}`;
    this.records.push(structuredClone({ ...event, diagnosticId }));
    return { diagnosticId };
  }
}
