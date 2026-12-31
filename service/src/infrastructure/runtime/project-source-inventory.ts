/** Maintain a private, replaceable search index of source coordinates. Saved rows
 * guide inspection only. They never grant access or supply model-visible facts. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagerProjectContinuityContext, ProjectGitWorkspaceAttempt } from "../../ports/index.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

export type SourceModule = NonNullable<ManagerProjectContinuityContext["sourceKnowledge"]>["modules"][number];
type Snapshot = { modules: Map<string, SourceModule>; next?: string };
// One replaceable metadata record per source kind. Bound parsing and storage
// independently of the project's configurable source-file and byte allowances.
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const symbol = /^[\p{L}_$][\p{L}\p{N}_$-]{0,79}$/u;
const marker = /^(?:TODO|FIXME|KNOWN LIMITATION|BUG|UNSUPPORTED|NOTIMPLEMENTEDERROR|TODO!|UNIMPLEMENTED!)$/u;
const lineNumber = (line: number) => Number.isSafeInteger(line) && line > 0;

/** Reconstruct only bounded coordinates from disk. Never read a path from the
 * index unless independently present in the current prepared file list. */
function restore(row: SourceModule, allowed: ReadonlySet<string>, limit: number): SourceModule | undefined {
  if (!row || !allowed.has(row.path) || typeof row.digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(row.digest)) return;
  const imports = row.imports?.slice(0, limit).filter(link => lineNumber(link.line) && allowed.has(link.target))
    .map(({ line, target }) => ({ line, target }));
  const featureSymbols = row.featureSymbols?.slice(0, limit).filter(item =>
    lineNumber(item.line) && typeof item.name === "string" && symbol.test(item.name)).map(({ line, name }) => ({ line, name }));
  const limitations = row.limitations?.slice(0, limit).filter(item =>
    lineNumber(item.line) && typeof item.marker === "string" && marker.test(item.marker))
    .map(({ line, marker, afterSymbol }) => ({ line, marker,
      ...(typeof afterSymbol === "string" && symbol.test(afterSymbol) ? { afterSymbol } : {}) }));
  return { path: row.path, digest: row.digest, ...(imports?.length && { imports }),
    ...(featureSymbols?.length && { featureSymbols }), ...(limitations?.length && { limitations }) };
}

/** Keep the latest project inventory outside agent checkouts, Output and recovery
 * packets. Independent checkouts may overlap. Each publishes one complete snapshot. */
export class ProjectSourceInventory {
  readonly #file: string;
  readonly #binding: string;

  /** Use only service-owned coordinates. Rebinding a repository invalidates its prior inventory. */
  constructor(private readonly directory: string, tenantId: string, projectId: string, git?: ProjectGitWorkspaceAttempt) {
    this.#file = git ? ".source-inventory-git.json" : ".source-inventory-output.json";
    this.#binding = createHash("sha256").update(JSON.stringify([tenantId, projectId, git?.repositoryId, git?.repositoryGeneration])).digest("hex");
  }

  /** Ignore unavailable or malformed records. Even valid records can only affect read order. */
  async load(allowed: ReadonlySet<string>, limit: number, signal: AbortSignal): Promise<Snapshot> {
    const empty = { modules: new Map<string, SourceModule>() };
    try {
      const directory = await lstat(this.directory);
      if (!directory.isDirectory() || directory.isSymbolicLink()) return empty;
      const bytes = await readSelectedWorkspaceFile(this.directory, this.#file, MAX_INDEX_BYTES, undefined,
        { requireSingleLink: true, signal });
      if (!bytes) return empty;
      const saved = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (saved?.version !== 1 || saved.binding !== this.#binding || !Array.isArray(saved.modules)) return empty;
      const modules = new Map<string, SourceModule>();
      for (const item of saved.modules) {
        const row = restore(item, allowed, limit);
        if (row) modules.set(row.path, row);
      }
      return { modules, ...(allowed.has(saved.next) && { next: saved.next }) };
    } catch {
      return empty;
    }
  }

  /** Atomically install metadata without retaining any file bodies or comment text.
   * Drop less recent rows if the single-record size bound would be exceeded. */
  async save(rows: Iterable<SourceModule>, next?: string): Promise<void> {
    const modules: SourceModule[] = [];
    const snapshot = { version: 1, binding: this.#binding, next, modules };
    let bytes = Buffer.byteLength(JSON.stringify(snapshot));
    for (const row of rows) {
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > MAX_INDEX_BYTES) break;
      modules.push(row);
    }
    // Never retain edges to files removed, refused, or omitted by the storage cap.
    const retained = new Set(modules.map(row => row.path));
    snapshot.modules = modules.map(({ imports, ...row }) => {
      const links = imports?.filter(link => retained.has(link.target));
      return links?.length ? { ...row, imports: links } : row;
    });
    await mkdir(this.directory, { recursive: true });
    const directory = await lstat(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return;
    const temporary = join(this.directory, "." + randomUUID() + ".tmp");
    const handle = await open(temporary, "wx", 0o600);
    try {
      try { await handle.writeFile(JSON.stringify(snapshot)); }
      finally { await handle.close(); }
      await rename(temporary, join(this.directory, this.#file));
    } finally { await rm(temporary, { force: true }); }
  }
}
