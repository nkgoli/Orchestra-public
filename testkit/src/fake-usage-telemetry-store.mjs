/** In-memory UsageTelemetryStorePort: append-only records, read by project or Task in measured order. */
export class FakeUsageTelemetryStore {
  records = [];
  /** Append a detached copy; a repeated id is a no-op, as in the SQLite store. */
  append(record) {
    if (this.records.some((existing) => existing.id === record.id)) return;
    this.records.push(structuredClone(record));
  }
  /** Same inclusive accounting as the local meter, scoped by tenant and project. */
  projectSpend(tenantId, projectId) {
    const result = { tokens: 0, microUsd: 0, unpriced: 0 };
    for (const record of this.records) {
      if (record.tenantId !== tenantId || record.projectId !== projectId) continue;
      result.tokens += (record.inputTokens ?? 0) + (record.outputTokens ?? 0) +
        (record.cacheWriteTokens ?? 0) + Math.ceil((record.cacheReadTokens ?? 0) / 10);
      if (record.costUsd == null) result.unpriced++;
      else result.microUsd += Math.max(0, Math.round(Number(record.costUsd) * 1_000_000));
    }
    return result;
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
