/**
 * ADR-353/ADR-027 §6: turn a native file pick into a short-lived, single-use grant. The renderer only ever holds the
 * grant's ID and a label; the service writes or reads the file itself. An export target is a new or replaced
 * `.orchestra-project` file in an existing folder; an import source is an existing regular file.
 */
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { PROJECT_ARCHIVE_EXTENSION } from "../../domain/index.js";

export type ProjectArchiveSelectionMode = "exportArchive" | "importArchive";

interface Selection {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly mode: ProjectArchiveSelectionMode;
  readonly path: string;
  readonly expiresAt: number;
}

const PRIVATE_SEGMENTS = [".git", ".orchestra", ".codex", ".ssh", ".gnupg"];
const GRANT_MILLISECONDS = 15 * 60_000;
const MAX_GRANTS = 64;

/** Native-picked archive files, granted for one use by the same human. */
export class LocalProjectArchiveSelections {
  readonly #selections = new Map<string, Selection>();

  /** Protected roots (the data root, system folders) never hold a picked archive. */
  constructor(private readonly options: { readonly now: () => string; readonly createId: () => string; readonly protectedRoots?: readonly string[] }) {}

  /** Validate the pick and issue a grant; the label is the file name. */
  async select(input: { readonly tenantId: string; readonly subjectId: string; readonly mode: ProjectArchiveSelectionMode; readonly selectedPath: string }):
    Promise<{ readonly selectionId: string; readonly label: string; readonly mode: ProjectArchiveSelectionMode }> {
    const raw = input.selectedPath;
    if (typeof raw !== "string" || !isAbsolute(raw) || /^[\\/]{2}/u.test(raw) || /[\0-\x1f\x7f]/u.test(raw) || raw.length > 4096) throw invalid();
    const path = resolve(raw);
    const name = basename(path);
    if (path === parse(path).root || !name.toLowerCase().endsWith(`.${PROJECT_ARCHIVE_EXTENSION}`) || name.length <= PROJECT_ARCHIVE_EXTENSION.length + 1) throw invalid();
    await this.#requireRealFolders(dirname(path));
    const folder = await realpath(dirname(path)).catch(() => { throw invalid(); });
    const canonical = resolve(folder, name);
    if (canonical.split(/[\\/]/u).some((part) => PRIVATE_SEGMENTS.includes(part.toLowerCase())) ||
      this.options.protectedRoots?.some((root) => contains(root, canonical))) throw invalid();
    const existing = await lstat(canonical).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw invalid(); });
    if (input.mode === "importArchive" ? existing === undefined || !existing.isFile() || existing.isSymbolicLink()
      : existing !== undefined && (!existing.isFile() || existing.isSymbolicLink())) throw invalid();
    const now = Date.parse(this.options.now());
    for (const [id, selection] of this.#selections) if (selection.expiresAt <= now) this.#selections.delete(id);
    if (this.#selections.size >= MAX_GRANTS) throw invalid();
    const selectionId = `archive-selection:${this.options.createId()}`;
    this.#selections.set(selectionId, { tenantId: input.tenantId, subjectId: input.subjectId, mode: input.mode, path: canonical, expiresAt: now + GRANT_MILLISECONDS });
    return { selectionId, label: name, mode: input.mode };
  }

  /** Spend the grant once, for the same human and mode, and return its path. */
  claim(selectionId: string, tenantId: string, subjectId: string, mode: ProjectArchiveSelectionMode): string {
    const selection = this.#selections.get(selectionId);
    if (selection === undefined || selection.tenantId !== tenantId || selection.subjectId !== subjectId || selection.mode !== mode ||
      selection.expiresAt <= Date.parse(this.options.now())) throw invalid();
    this.#selections.delete(selectionId);
    return selection.path;
  }

  /** Every folder from the pick up to the root must be a real folder, never a link. */
  async #requireRealFolders(folder: string): Promise<void> {
    for (let cursor = folder; ; cursor = dirname(cursor)) {
      const info = await lstat(cursor).catch(() => { throw invalid(); });
      if (info.isSymbolicLink() || !info.isDirectory()) throw invalid();
      if (cursor === dirname(cursor)) return;
    }
  }
}

function contains(root: string, candidate: string): boolean {
  const value = relative(resolve(root), candidate);
  return value === "" || (!isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`));
}

function invalid(): Error {
  return Object.assign(new Error("PROJECT_ARCHIVE_SELECTION_INVALID"), { statusCode: 400, orchestraReasonCode: "PROJECT_ARCHIVE_SELECTION_INVALID" });
}
