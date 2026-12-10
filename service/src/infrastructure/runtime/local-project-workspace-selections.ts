/** Turn a native folder pick into a short-lived tenant/user grant. Canonical path checks protect excluded roots, and a selection can bind to only one project. */
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import type { ProjectWorkspaceSelectionPort } from "../../application/index.js";

interface Selection {
  readonly tenantId: string; readonly subjectId: string;
  readonly mode: "useFolder" | "importFolder"; readonly selectedPath: string;
  readonly expiresAt: number; projectId?: string;
}

/** A native-picked directory grant is short lived, user scoped, and binds once. */
export class LocalProjectWorkspaceSelections implements ProjectWorkspaceSelectionPort {
  private readonly selections = new Map<string, Selection>();
  /** Retain selection identity/time sources, protected roots and optional on-demand repository inspection. */
  constructor(private readonly options: {
    readonly now: () => string; readonly createId: () => string;
    readonly protectedRoots?: readonly string[];
    readonly broadRoots?: readonly string[];
    readonly inspect?: (root: string) => Promise<import("../../ports/index.js").ProjectWorkspaceInspection>;
  }) {}

  /** Validate the picked directory and canonical ancestors, prune expired grants and issue a bounded-lifetime selection. */
  async select(input: Parameters<ProjectWorkspaceSelectionPort["select"]>[0]): ReturnType<ProjectWorkspaceSelectionPort["select"]> {
    if (!isAbsolute(input.selectedPath) || /^[\\/]{2}/u.test(input.selectedPath) || /[\0-\x1f\x7f]/u.test(input.selectedPath) || input.selectedPath.length > 4096) {
      throw invalid();
    }
    const selectedPath = resolve(input.selectedPath);
    if (selectedPath === parse(selectedPath).root) throw invalid();
    if (selectedPath.split(/[\\/]/u).some((part) => [".git", ".orchestra", ".codex", ".ssh", ".gnupg"].includes(part.toLowerCase())) ||
        this.options.protectedRoots?.some((root) => contains(root, selectedPath) || contains(selectedPath, root)) ||
        this.options.broadRoots?.some((root) => contains(selectedPath, root))) throw invalid();
    for (let cursor = selectedPath; cursor !== dirname(cursor); cursor = dirname(cursor)) {
      const info = await lstat(cursor).catch(() => { throw invalid(); });
      if (info.isSymbolicLink() || !info.isDirectory()) throw invalid();
    }
    const canonical = await realpath(selectedPath).catch(() => { throw invalid(); });
    // Windows may expand an 8.3 name (including the hosted runner's temp root).
    // The ancestor walk rejects links; spelling equality is not source identity.
    if (canonical.split(/[\\/]/u).some((part) => [".git", ".orchestra", ".codex", ".ssh", ".gnupg"].includes(part.toLowerCase())) ||
        this.options.protectedRoots?.some((root) => contains(root, canonical) || contains(canonical, root)) ||
        this.options.broadRoots?.some((root) => contains(canonical, root))) throw invalid();
    const now = Date.parse(this.options.now());
    for (const [id, selection] of this.selections) if (selection.expiresAt <= now) this.selections.delete(id);
    if (this.selections.size >= 128) throw invalid();
    const selectionId = `workspace-selection:${this.options.createId()}`;
    this.selections.set(selectionId, { ...input, selectedPath: canonical, expiresAt: now + 15 * 60_000 });
    const inspection = await this.options.inspect?.(canonical);
    return { selectionId, label: basename(canonical), mode: input.mode,
      ...(inspection === undefined ? {} : { inspection }) };
  }

  /** Require the same tenant/user and an unexpired grant before exposing its selected path. */
  read(selectionId: string, tenantId: string, subjectId: string): Selection {
    const selection = this.selections.get(selectionId);
    if (selection === undefined || selection.tenantId !== tenantId || selection.subjectId !== subjectId ||
        selection.expiresAt <= Date.parse(this.options.now())) throw invalid();
    return selection;
  }

  /** Bind once to a project while allowing the same project to replay its claim. */
  claim(selectionId: string, tenantId: string, subjectId: string, projectId: string): Selection {
    const selection = this.read(selectionId, tenantId, subjectId);
    if (selection.projectId !== undefined && selection.projectId !== projectId) throw invalid();
    selection.projectId = projectId;
    return selection;
  }
}

/** Compare lexical containment for protected/broad-root checks. */
function contains(root: string, candidate: string): boolean {
  const value = relative(resolve(root), candidate);
  return value === "" || (!isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`));
}

/** Return one typed bad-request reason for unusable or unauthorized folder selections. */
function invalid(): Error {
  return Object.assign(new Error("PROJECT_WORKSPACE_SELECTION_INVALID"), { statusCode: 400, orchestraReasonCode: "PROJECT_WORKSPACE_SELECTION_INVALID" });
}
