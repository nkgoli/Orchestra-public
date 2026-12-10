/**
 * ADR-387: Code mode's editor, loaded on demand. Edits a current file and saves it under the fence of the bytes it opened;
 * a Git snapshot, a shortened large file or mixed line endings open read-only. Text, cursor, scroll and undo history live
 * in the file's session, so they survive tab switches.
 */
import "./code-editor-base.css";
import "./project-code-editor.css";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { EditorState, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { codeEditorCompartments, codeEditorExtensions, detectIndentation, identifierAt, readOnlyExtension, referenceQueryAt,
  type CodeEditorCompartments, type CodeEditorHooks } from "./code-editor-setup.js";
import { codeEditorLanguageLabel, loadCodeEditorLanguage } from "./code-editor-languages.js";
import type { CodeDefinitionOutcome, CodeEditorSaveOutcome, CodeEditorSession, CodeEditorSessions } from "./code-editor-sessions.js";
import type { ProjectWorkspaceFileLocation, ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import { saveFailureMessage } from "./code-editor-messages.js";

const WRAP_STORAGE_KEY = "orchestra.code.wrap";

/** The editor parts that must outlive one view of a file: its compartments, hooks and saves. */
interface EditorParts {
  readonly compartments: CodeEditorCompartments;
  readonly indentLabel: string;
  hooks?: CodeEditorHooks;
  languageLoaded?: boolean;
  appliedLocation?: ProjectWorkspaceFileLocation;
  saving: Promise<unknown>;
}
const editorParts = new WeakMap<CodeEditorSession, EditorParts>();

/** What the editor tells the human about the file, above the text. */
type Notice =
  | { readonly kind: "saving" | "saved" | "deleted" | "loading" }
  | { readonly kind: "failed"; readonly code: string }
  | { readonly kind: "definition"; readonly identifier: string; readonly outcome: "none" | "failed" };

export interface ProjectCodeEditorProps {
  readonly projectId: string;
  readonly session: CodeEditorSession;
  readonly sessions: CodeEditorSessions;
  readonly workspaceFiles: ProjectWorkspaceFilesPort;
  readonly location?: ProjectWorkspaceFileLocation;
  /** Go to where the name at this line and column is declared; the outcome says whether anything was found. */
  readonly onDefinition?: (request: { readonly identifier: string; readonly line: number; readonly column: number }) => Promise<CodeDefinitionOutcome>;
  readonly onReferences?: (identifier: string) => void;
}

/** UI-176: one file's editor with its notices and status bar. */
export default function ProjectCodeEditor({ projectId, session, sessions, workspaceFiles, location, onDefinition, onReferences }: ProjectCodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const [cursor, setCursor] = useState({ line: 1, column: 1, selected: 0, ranges: 1 });
  const [notice, setNotice] = useState<Notice>();
  const [wrap, setWrap] = useState(readWrap);
  const [editing, setEditing] = useState(session.editing);
  const parts = editorPartsFor(session);
  // Show Edited as soon as the file gains or loses unsaved edits.
  useSyncExternalStore(sessions.subscribe, sessions.version);

  const currentState = useCallback((): EditorState => (view.current?.state ?? session.state) as EditorState, [session]);

  /** Save, optionally over the file now on disk once the human chose to; saves of one file run one after another. */
  const save = useCallback(async (overwrite?: { readonly sha256: string | null }): Promise<void> => {
    setNotice({ kind: "saving" });
    const outcome = await saveSession({ projectId, session, sessions, workspaceFiles, state: currentState, ...(overwrite === undefined ? {} : { overwrite }) });
    // A refusal because the file changed on disk shows as the session's conflict.
    setNotice(outcome.status === "saved" ? { kind: "saved" } : outcome.status === "changed" ? undefined : { kind: "failed", code: outcome.code });
  }, [currentState, projectId, session, sessions, workspaceFiles]);

  /** Replace the text with the file as it is now, as one change, so Undo brings the human's version back. */
  const reload = useCallback(async (): Promise<void> => {
    if (workspaceFiles.readCurrentFile === undefined) return;
    setNotice({ kind: "loading" });
    try {
      const file = await workspaceFiles.readCurrentFile({ projectId, relativePath: session.relativePath, signal: new AbortController().signal });
      const nextEditing = file.editing ?? { editable: false as const, reason: "snapshot" as const };
      // Its own undo step, never joined with the human's last edit.
      const replace = { changes: { from: 0, to: currentState().doc.length, insert: file.content },
        effects: parts.compartments.readOnly.reconfigure(readOnlyExtension(!nextEditing.editable)), annotations: isolateHistory.of("full") };
      if (view.current !== undefined) view.current.dispatch(replace);
      else session.state = currentState().update(replace).state;
      session.editing = nextEditing;
      if (file.sha256 === undefined) delete session.baseSha256; else session.baseSha256 = file.sha256;
      session.savedDoc = currentState().doc;
      sessions.setConflict(session.key, undefined);
      sessions.setDirty(session.key, false);
      setEditing(nextEditing);
      setNotice(undefined);
    } catch (error) {
      const code = error instanceof Error ? error.message : "PROJECT_WORKSPACE_REQUEST_FAILED";
      setNotice(code === "PROJECT_WORKSPACE_FILE_UNAVAILABLE" ? { kind: "deleted" } : { kind: "failed", code });
    }
  }, [currentState, parts, projectId, session, sessions, workspaceFiles]);

  /** Save over whatever is on disk now, after the human chose it: the file's current bytes, or none if it was deleted. */
  const saveAnyway = useCallback(async (): Promise<void> => {
    if (workspaceFiles.readCurrentFile === undefined) return;
    setNotice({ kind: "saving" });
    try {
      const file = await workspaceFiles.readCurrentFile({ projectId, relativePath: session.relativePath, signal: new AbortController().signal });
      await save({ sha256: file.sha256 ?? null });
    } catch (error) {
      const code = error instanceof Error ? error.message : "PROJECT_WORKSPACE_REQUEST_FAILED";
      if (code === "PROJECT_WORKSPACE_FILE_UNAVAILABLE") await save({ sha256: null });
      else setNotice({ kind: "failed", code });
    }
  }, [projectId, save, session, workspaceFiles]);

  const toggleWrap = useCallback((): void => {
    setWrap((value) => {
      const next = !value;
      try { window.localStorage.setItem(WRAP_STORAGE_KEY, String(next)); } catch { /* A per-viewer convenience only. */ }
      view.current?.dispatch({ effects: parts.compartments.wrap.reconfigure(next ? EditorView.lineWrapping : []) });
      return next;
    });
  }, [parts]);

  // The hooks the editor's keys and clicks call; the latest mounted view of this file supplies them.
  parts.hooks = {
    save: () => { if (!session.editing.editable) return true; void save(); return true; },
    definition: (editor, position) => {
      const identifier = identifierAt(editor.state, position);
      if (identifier === undefined || onDefinition === undefined) return false;
      void onDefinition({ identifier: identifier.text, line: identifier.line, column: identifier.column }).then((outcome) => {
        if (outcome === "none" || outcome === "failed") setNotice({ kind: "definition", identifier: identifier.text, outcome });
        else setNotice((current) => current?.kind === "definition" ? undefined : current);
      });
      return true;
    },
    references: (editor) => {
      const query = referenceQueryAt(editor.state);
      if (query === undefined || onReferences === undefined) return false;
      onReferences(query);
      return true;
    },
    toggleWrap: () => { toggleWrap(); return true; },
  };

  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    if (session.state === undefined) {
      const indent = detectIndentation(session.initialText);
      const state = EditorState.create({ doc: session.initialText, extensions: [
        codeEditorExtensions({ compartments: parts.compartments, readOnly: !session.editing.editable, indentUnit: indent.unit,
          wrapLines: readWrap(), hooks: () => editorParts.get(session)?.hooks }),
        EditorView.contentAttributes.of({ "aria-label": session.relativePath }),
      ] });
      session.state = state;
      session.savedDoc = state.doc;
    }
    const editor = new EditorView({ state: session.state as EditorState, parent: element,
      dispatchTransactions: (transactions, current) => {
        current.update(transactions);
        if (transactions.some((transaction) => transaction.docChanged)) {
          sessions.setDirty(session.key, !current.state.doc.eq(session.savedDoc as Text));
        }
        if (transactions.some((transaction) => transaction.docChanged || transaction.selection !== undefined)) setCursor(cursorOf(current.state));
      } });
    view.current = editor;
    session.save = () => saveSession({ projectId, session, sessions, workspaceFiles,
      state: () => (view.current?.state ?? session.state) as EditorState });
    const scroll = session.scroll;
    if (scroll !== undefined) editor.requestMeasure({ read: () => undefined, write: () => {
      editor.scrollDOM.scrollTop = scroll.top;
      editor.scrollDOM.scrollLeft = scroll.left;
    } });
    setCursor(cursorOf(editor.state));
    if (parts.languageLoaded !== true) {
      void loadCodeEditorLanguage(session.language).then((language) => {
        if (language === undefined || view.current !== editor) return;
        editor.dispatch({ effects: parts.compartments.language.reconfigure(language) });
        parts.languageLoaded = true;
      }, () => undefined);
    }
    return () => {
      session.state = editor.state;
      session.scroll = { top: editor.scrollDOM.scrollTop, left: editor.scrollDOM.scrollLeft };
      if (view.current === editor) view.current = undefined;
      editor.destroy();
    };
  }, [parts, projectId, session, sessions, workspaceFiles]);

  useEffect(() => {
    const editor = view.current;
    if (editor === undefined || location === undefined || parts.appliedLocation === location) return;
    parts.appliedLocation = location;
    const line = editor.state.doc.line(Math.min(location.line, editor.state.doc.lines));
    const position = Math.min(line.from + location.column - 1, line.to);
    editor.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: "center" }) });
    editor.focus();
  }, [location, parts]);

  const readOnlyReason = !editing.editable ? READ_ONLY_REASONS[editing.reason] : undefined;
  const dirty = sessions.isDirty(session.key);
  return <section className="project-code-editor" aria-label={`Editor: ${session.relativePath}`} data-read-only={readOnlyReason === undefined ? undefined : true}>
    {session.conflict === "changed" && notice?.kind !== "saving" && notice?.kind !== "loading" && <div className="project-code-editor__notice is-warning" role="alert">
      <span>This file changed on disk after you opened it.</span>
      <button type="button" onClick={() => void reload()}>Reload from disk</button>
      <button type="button" onClick={() => void saveAnyway()}>Save anyway</button>
    </div>}
    {notice?.kind === "deleted" && <div className="project-code-editor__notice is-warning" role="alert">
      <span>This file is no longer in the project folder.</span>
      <button type="button" onClick={() => void saveAnyway()}>Save it again</button>
    </div>}
    {notice?.kind === "failed" && <div className="project-code-editor__notice is-error" role="alert">
      <span>{saveFailureMessage(notice.code)}</span>
      <button type="button" onClick={() => setNotice(undefined)}>Dismiss</button>
    </div>}
    {notice?.kind === "definition" && <div className="project-code-editor__notice" role="status">
      <span>{notice.outcome === "none" ? <>No definition found for <code>{notice.identifier}</code>.</>
        : <>Couldn’t look up <code>{notice.identifier}</code> right now. Try again.</>}</span>
      <button type="button" onClick={() => setNotice(undefined)}>Dismiss</button>
    </div>}
    <div ref={host} className="project-code-editor__host" />
    <footer className="project-code-editor__status" aria-label="Editor status">
      <span className="project-code-editor__state" role="status" aria-live="polite">{readOnlyReason ?? (notice?.kind === "saving" ? "Saving…"
        : notice?.kind === "loading" ? "Reloading…" : dirty ? "Edited" : notice?.kind === "saved" ? "Saved" : "")}</span>
      <span>Ln {cursor.line}, Col {cursor.column}</span>
      {cursor.ranges > 1 ? <span>{cursor.ranges} cursors</span> : cursor.selected > 0 ? <span>{cursor.selected} selected</span> : null}
      <span>{parts.indentLabel}</span>
      <span>{editing.editable && editing.byteOrderMark ? "UTF-8 with BOM" : "UTF-8"}</span>
      {editing.editable && <span>{editing.lineSeparator === "\r\n" ? "CRLF" : "LF"}</span>}
      <span>{codeEditorLanguageLabel(session.language)}</span>
      <button type="button" aria-pressed={wrap} title="Word wrap (Alt+Z)" onClick={toggleWrap}>Wrap</button>
    </footer>
  </section>;
}

/** Why a file opened read-only, in the status bar. */
const READ_ONLY_REASONS: Readonly<Record<"snapshot" | "truncated" | "lineEndings", string>> = {
  snapshot: "Read-only: Git snapshot",
  truncated: "Read-only: too large to edit here",
  lineEndings: "Read-only: mixed line endings",
};

/** This file's lasting editor parts, made once. */
function editorPartsFor(session: CodeEditorSession): EditorParts {
  let parts = editorParts.get(session);
  if (parts === undefined) {
    parts = { compartments: codeEditorCompartments(), indentLabel: detectIndentation(session.initialText).label, saving: Promise.resolve() };
    editorParts.set(session, parts);
  }
  return parts;
}

/**
 * Write the editor's text under the file's fence. The text is joined with the file's own line ending and keeps its
 * byte-order mark. Saves of one file run one after another, so a second save waits for the first's new fence.
 */
function saveSession(input: {
  readonly projectId: string;
  readonly session: CodeEditorSession;
  readonly sessions: CodeEditorSessions;
  readonly workspaceFiles: ProjectWorkspaceFilesPort;
  readonly state: () => EditorState;
  readonly overwrite?: { readonly sha256: string | null };
}): Promise<CodeEditorSaveOutcome> {
  const parts = editorPartsFor(input.session);
  const run = parts.saving.then(async (): Promise<CodeEditorSaveOutcome> => {
    const { session, sessions, workspaceFiles } = input;
    if (!session.editing.editable || workspaceFiles.writeFile === undefined) return { status: "failed", code: "PROJECT_WORKSPACE_READ_ONLY" };
    const { lineSeparator, byteOrderMark } = session.editing;
    const doc = input.state().doc;
    const content = `${byteOrderMark ? "﻿" : ""}${doc.sliceString(0, doc.length, lineSeparator)}`;
    try {
      const receipt = await workspaceFiles.writeFile({ projectId: input.projectId, relativePath: session.relativePath, content,
        expectedSha256: input.overwrite === undefined ? session.baseSha256 ?? null : input.overwrite.sha256 });
      session.baseSha256 = receipt.sha256;
      session.savedDoc = doc;
      sessions.setConflict(session.key, undefined);
      sessions.setDirty(session.key, !input.state().doc.eq(doc));
      return { status: "saved" };
    } catch (error) {
      const code = error instanceof Error ? error.message : "PROJECT_WORKSPACE_REQUEST_FAILED";
      if (code === "PROJECT_WORKSPACE_FILE_CHANGED") {
        sessions.setConflict(session.key, "changed");
        return { status: "changed" };
      }
      return { status: "failed", code };
    }
  });
  parts.saving = run.catch(() => undefined);
  return run;
}

/** The main cursor's line and column (one-based), the selected characters and the number of cursors. */
function cursorOf(state: EditorState): { line: number; column: number; selected: number; ranges: number } {
  const head = state.selection.main.head, line = state.doc.lineAt(head);
  return { line: line.number, column: head - line.from + 1, ranges: state.selection.ranges.length,
    selected: state.selection.ranges.reduce((total, range) => total + range.to - range.from, 0) };
}

/** The viewer's own word-wrap choice; unwrapped when it cannot be read. */
function readWrap(): boolean {
  try { return window.localStorage.getItem(WRAP_STORAGE_KEY) === "true"; } catch { return false; }
}
