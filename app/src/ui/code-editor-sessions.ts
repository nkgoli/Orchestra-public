/**
 * ADR-387: open editors' state, kept outside their views so text, cursor and undo history survive tab switches. A
 * presentation cache for this window only (UI-106): nothing here is durable, shared or sent anywhere but the file's own
 * authenticated save.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { ProjectWorkspaceEditing, ProjectWorkspaceTextFile } from "../core/project-workspace-files.js";

/** ADR-387: where Go to definition was asked from: the name under the cursor and where it starts (one-based). */
export interface CodeDefinitionRequest {
  readonly identifier: string;
  readonly relativePath: string;
  readonly workspaceRevision: string;
  readonly line: number;
  readonly column: number;
}

/** What Go to definition came to: a file opened, matches listed in the search tab, none found, or no search. */
export type CodeDefinitionOutcome = "opened" | "listed" | "none" | "failed";

/** What a save, a reload or a deletion of an open file came to. */
export type CodeEditorSaveOutcome =
  | { readonly status: "saved" }
  | { readonly status: "changed" }
  | { readonly status: "failed"; readonly code: string };

/** One open file's editor. The editor chunk owns `state` and `savedDoc`; this module never reads them. */
export interface CodeEditorSession {
  readonly key: string;
  readonly relativePath: string;
  readonly language: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  /** Whether the file can be edited, and how it is written back. A reload replaces it. */
  editing: ProjectWorkspaceEditing;
  /** SHA-256 of the file's bytes as last read or saved: the fence of the next save. Absent for a Git snapshot. */
  baseSha256?: string;
  /** The text the editor first opened with. */
  initialText: string;
  /** The editor's own state, opaque here. */
  state?: unknown;
  /** The document as last read or saved, which tells whether there are unsaved edits. */
  savedDoc?: unknown;
  scroll?: { readonly top: number; readonly left: number };
  dirty: boolean;
  /** A save the folder refused because the file changed on disk after it was opened. */
  conflict?: "changed";
  /** Save this file from its stored state, even while its view is not shown. Set by the editor once it exists. */
  save?: () => Promise<CodeEditorSaveOutcome>;
}

/** The open editors of one project, with a version that changes whenever one gains or loses unsaved edits. */
export class CodeEditorSessions {
  readonly #sessions = new Map<string, CodeEditorSession>();
  readonly #listeners = new Set<() => void>();
  #version = 0;

  get(key: string): CodeEditorSession | undefined { return this.#sessions.get(key); }

  /** Keep a newly opened file's editor. */
  open(session: CodeEditorSession): void {
    this.#sessions.set(session.key, session);
    this.#emit();
  }

  /** Forget a closed or deleted file's editor and any unsaved edits in it. */
  close(key: string): void {
    if (this.#sessions.delete(key)) this.#emit();
  }

  isDirty(key: string): boolean { return this.#sessions.get(key)?.dirty === true; }

  /** Record whether a file holds unsaved edits. */
  setDirty(key: string, dirty: boolean): void {
    const session = this.#sessions.get(key);
    if (session === undefined || session.dirty === dirty) return;
    session.dirty = dirty;
    this.#emit();
  }

  /** Record that the folder refused a save because the file changed on disk, or that this was settled. */
  setConflict(key: string, conflict: "changed" | undefined): void {
    const session = this.#sessions.get(key);
    if (session === undefined || session.conflict === conflict) return;
    if (conflict === undefined) delete session.conflict;
    else session.conflict = conflict;
    this.#emit();
  }

  /** Files holding unsaved edits, in the order they were opened. */
  dirtyKeys(): readonly string[] {
    return [...this.#sessions.values()].filter(({ dirty }) => dirty).map(({ key }) => key);
  }

  /** Forget every editor without unsaved edits, as when its project's tabs close. */
  closeUnedited(): void {
    let closed = false;
    for (const [key, session] of this.#sessions) if (!session.dirty) { this.#sessions.delete(key); closed = true; }
    if (closed) this.#emit();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  readonly version = (): number => this.#version;

  #emit(): void {
    this.#version += 1;
    for (const listener of this.#listeners) listener();
  }
}

/** Each project's editors for the life of this window, so switching projects never drops unsaved edits. */
const projectSessions = new Map<string, CodeEditorSessions>();

/** One store per project, re-rendering its owner when a file gains or loses unsaved edits. */
export function useCodeEditorSessions(projectId: string): CodeEditorSessions {
  let sessions = projectSessions.get(projectId);
  if (sessions === undefined) {
    sessions = new CodeEditorSessions();
    projectSessions.set(projectId, sessions);
  }
  useSyncExternalStore(sessions.subscribe, sessions.version);
  useEffect(() => {
    const store = sessions;
    // Leaving a project closes its tabs: only editors with unsaved edits stay, for when the human comes back.
    return () => {
      store.closeUnedited();
      if (store.dirtyKeys().length === 0 && projectSessions.get(projectId) === store) projectSessions.delete(projectId);
    };
  }, [projectId, sessions]);
  useEffect(() => {
    // Reloading the page would drop unsaved edits; the WebView asks first where it can.
    const leaving = (event: BeforeUnloadEvent): void => {
      if (![...projectSessions.values()].some((store) => store.dirtyKeys().length > 0)) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", leaving);
    return () => window.removeEventListener("beforeunload", leaving);
  }, []);
  return sessions;
}

/** Bound both the editor and the comparison to the requested file and the same text limit. */
export function validCodeFile(file: ProjectWorkspaceTextFile, relativePath: string): boolean {
  return file !== null && typeof file === "object" && file.relativePath === relativePath && typeof file.content === "string" &&
    file.content.length <= 1_048_576 && typeof file.language === "string" && file.language.length <= 128 &&
    typeof file.mediaType === "string" && file.mediaType.length <= 128 && Number.isSafeInteger(file.byteLength) && file.byteLength >= 0 &&
    typeof file.truncated === "boolean" && (file.sha256 === undefined || /^[a-f0-9]{64}$/u.test(file.sha256));
}
