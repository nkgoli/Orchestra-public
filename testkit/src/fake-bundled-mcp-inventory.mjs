/** In-memory BundledMcpInventoryPort for gateway tests: stores cloned inventories by bundled server ID. */
export class FakeBundledMcpInventory {
  entries = new Map();
  writes = [];
  /** Return a detached copy of the stored inventory, if any. */
  async read(id) {
    return this.entries.has(id) ? structuredClone(this.entries.get(id)) : undefined;
  }
  /** Record and store a detached copy of the written inventory. */
  async write(id, inventory) {
    this.writes.push(id);
    this.entries.set(id, structuredClone(inventory));
  }
}
