/** Persist the last tool inventory each release-owned MCP server reported, so discovery alone need not start it (ADR-254). */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { BUNDLED_MCP_SERVERS } from "@orchestra/schemas/wire/mcp";
import type { BundledMcpInventory, BundledMcpInventoryPort } from "../../ports/index.js";

const LIMIT = 1024 * 1024;

/** One bounded file per bundled server; unreadable or foreign data is treated as absent, never as an error. */
export class BundledMcpInventoryStore implements BundledMcpInventoryPort {
  /** Require an absolute private root owned by the managed MCP supervisor. */
  constructor(private readonly root: string, private readonly releaseDigest = "development") {
    if (!isAbsolute(root)) throw new Error("MCP_BUNDLED_INVENTORY_ROOT_INVALID");
  }

  /** Return the stored inventory for a known bundled server, or undefined when none is usable. */
  async read(id: string): Promise<BundledMcpInventory | undefined> {
    if (!known(id)) return undefined;
    try {
      const bytes = await readFile(this.#path(id));
      if (bytes.length > LIMIT) return undefined;
      const value = JSON.parse(bytes.toString("utf8")) as { id?: unknown; releaseDigest?: unknown } & Partial<BundledMcpInventory>;
      return value.id === id && value.releaseDigest === this.releaseDigest && usable(value) ? { discovery: value.discovery!, toolsList: value.toolsList! } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Atomically replace the stored inventory; oversize inventories are skipped. */
  async write(id: string, inventory: BundledMcpInventory): Promise<void> {
    if (!known(id) || !usable(inventory)) return;
    const bytes = Buffer.from(JSON.stringify({ ...inventory, id, releaseDigest: this.releaseDigest }), "utf8");
    if (bytes.length > LIMIT) return;
    await mkdir(this.root, { recursive: true });
    const target = this.#path(id);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, target);
  }

  /** Hash the identity so server IDs never become path segments. */
  #path(id: string): string {
    return join(this.root, `${createHash("sha256").update(id).digest("hex")}.json`);
  }
}

/** Only release-owned servers have a cacheable, Orchestra-controlled inventory. */
function known(id: string): boolean {
  return BUNDLED_MCP_SERVERS.some((server) => server.id === id);
}

/** A usable inventory advertises tools and carries a complete single-page tools array. */
function usable(value: Partial<BundledMcpInventory>): boolean {
  const list = value.toolsList as { tools?: unknown; nextCursor?: unknown } | undefined;
  return value.discovery?.capabilities?.tools === true &&
    Array.isArray(list?.tools) && list.tools.length <= 256 && list.nextCursor === undefined;
}
