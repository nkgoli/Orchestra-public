/** In-memory UsageTelemetryStorePort: append-only records, read by project or Task in measured order. */
export class FakeUsageTelemetryStore {
  records = [];
  /** Append a detached copy; a repeated id is a no-op, as in the SQLite store. */
  append(record) {
    if (this.records.some((existing) => existing.id === record.id)) return;
    this.records.push(structuredClone(record));
  }
  /** Read a project's records, optionally from a lower measured-at bound. */
  async read({ tenantId, projectId, since }) {
    return this.#sorted().filter((record) => record.tenantId === tenantId && record.projectId === projectId &&
      (since === undefined || record.measuredAt >= since));
  }
  /** Read one Task's records. */
  async readTask({ tenantId, projectId, taskId }) {
    return this.#sorted().filter((record) => record.tenantId === tenantId && record.projectId === projectId && record.taskId === taskId);
  }
  /** Remove a project's records. */
  deleteProject(tenantId, projectId) {
    this.records = this.records.filter((record) => record.tenantId !== tenantId || record.projectId !== projectId);
  }
  close() {}
  /** Detached records in measured order. */
  #sorted() {
    return structuredClone(this.records).sort((left, right) =>
      left.measuredAt.localeCompare(right.measuredAt) || left.id.localeCompare(right.id));
  }
}
