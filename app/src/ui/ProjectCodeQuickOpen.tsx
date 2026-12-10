/**
 * ADR-387: Code mode's quick open (Ctrl+P). Text opens files by name through the project's file search, `#` lists
 * declarations whose names contain the text, and `:` goes to a line of the open file. Results keep the service's order;
 * with no text the palette lists the open files.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  validateProjectWorkspaceSearchResponse,
  type ProjectWorkspaceFileLocation,
  type ProjectWorkspaceFilesPort,
  type ProjectWorkspaceSearchResponse,
} from "../core/project-workspace-files.js";
import { FactoryIcon, type FactoryIconName } from "./FactoryWorkspaceShared.js";
import "./project-code-quick-open.css";

/** A file the palette can offer before anything is typed. */
export interface QuickOpenFile {
  readonly relativePath: string;
  readonly workspaceRevision: string;
}

export interface ProjectCodeQuickOpenProps {
  readonly projectId: string;
  readonly client?: ProjectWorkspaceFilesPort;
  /** The revision the tree shows: the folder (absent) or a Git snapshot. */
  readonly workspaceRevision?: string;
  readonly openFiles: readonly QuickOpenFile[];
  /** The file `:` goes to a line in; without one, `:` says to open a file first. */
  readonly activeFile?: QuickOpenFile;
  readonly onOpen: (relativePath: string, workspaceRevision: string, location?: ProjectWorkspaceFileLocation) => void;
  readonly onClose: () => void;
}

type Query =
  | { readonly kind: "files" | "definitions"; readonly text: string }
  | { readonly kind: "line"; readonly location?: ProjectWorkspaceFileLocation };

/** One row of the palette. */
interface Option {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly badge?: string;
  readonly icon: FactoryIconName;
  readonly open: () => void;
}

type Search =
  | { readonly status: "idle" | "loading" | "failed" }
  | { readonly status: "ready"; readonly kind: "files" | "definitions"; readonly text: string; readonly response: ProjectWorkspaceSearchResponse };

/** UI-176: a dialog over the Code workspace; Escape or a click outside closes it and returns focus where it was. */
export function ProjectCodeQuickOpen({ projectId, client, workspaceRevision, openFiles, activeFile, onOpen, onClose }: ProjectCodeQuickOpenProps) {
  const [text, setText] = useState("");
  const [selected, setSelected] = useState(0);
  const [search, setSearch] = useState<Search>({ status: "idle" });
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const query = parseQuery(text);

  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    input.current?.focus();
    return () => { if (returnTo?.isConnected === true) returnTo.focus(); };
  }, []);

  const searchKind = query.kind === "line" ? undefined : query.kind;
  const searchText = query.kind === "line" ? "" : query.text;
  useEffect(() => {
    setSelected(0);
    if (searchKind === undefined || searchText.length === 0) { setSearch({ status: "idle" }); return; }
    if (client?.searchFolder === undefined) { setSearch({ status: "failed" }); return; }
    const abort = new AbortController();
    setSearch({ status: "loading" });
    const timer = window.setTimeout(() => {
      const request = { projectId, kind: searchKind, query: searchText, signal: abort.signal,
        ...(workspaceRevision === undefined ? {} : { workspaceRevision }) };
      void Promise.resolve().then(() => client.searchFolder!(request)).then((response) => {
        if (abort.signal.aborted) return;
        setSearch({ status: "ready", kind: searchKind, text: searchText, response: validateProjectWorkspaceSearchResponse(response, request) });
      }).catch(() => { if (!abort.signal.aborted) setSearch({ status: "failed" }); });
    }, 120);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [client, projectId, searchKind, searchText, workspaceRevision]);

  const choose = (open: () => void): void => { open(); onClose(); };
  const options: readonly Option[] = (() => {
    if (query.kind === "line") {
      if (activeFile === undefined || query.location === undefined) return [];
      const location = query.location;
      return [{ key: "line", title: `Go to line ${location.line}${location.column > 1 ? `, column ${location.column}` : ""}`,
        detail: activeFile.relativePath, icon: "arrowRight",
        open: () => onOpen(activeFile.relativePath, activeFile.workspaceRevision, location) }];
    }
    if (query.text.length === 0) {
      if (query.kind === "definitions") return [];
      return openFiles.map((file): Option => ({ key: `open:${file.workspaceRevision}:${file.relativePath}`, title: fileName(file.relativePath),
        detail: file.relativePath, icon: "file", open: () => onOpen(file.relativePath, file.workspaceRevision) }));
    }
    if (search.status !== "ready" || search.kind !== query.kind || search.text !== query.text) return [];
    const revision = search.response.workspaceRevision;
    return search.response.results.map((result, index): Option => result.kind === "file"
      ? { key: `file:${result.relativePath}`, title: result.name, detail: result.relativePath, icon: "file",
        open: () => onOpen(result.relativePath, revision) }
      : { key: `${result.kind}:${result.relativePath}:${result.line}:${result.column}:${index}`, title: result.name,
        detail: `${result.relativePath}:${result.line}`, icon: "code", ...(result.resolution === "textual" ? { badge: "Text match" } : {}),
        open: () => onOpen(result.relativePath, revision, { line: result.line, column: result.column }) });
  })();
  const current = Math.min(selected, Math.max(0, options.length - 1));

  const keyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = options[current];
      if (option !== undefined) choose(option.open);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (options.length > 0) setSelected((current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
  };

  const status = query.kind === "line" ? activeFile === undefined ? "Open a file to go to one of its lines."
      : query.location === undefined ? "Type a line number, and a column after a colon." : undefined
    : query.text.length === 0 ? query.kind === "definitions" ? "Type part of a name to find where it is declared."
      : openFiles.length === 0 ? "Type part of a file name." : undefined
    : search.status === "loading" ? "Searching…" : search.status === "failed" ? "Search couldn’t be completed. Try again."
      : search.status === "ready" && options.length === 0 ? query.kind === "files" ? "No file names match." : "No declarations match."
        : search.status === "ready" && search.response.truncated ? "More matches exist. Type more to narrow them." : undefined;

  return <div className="project-code-quick-open" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="project-code-quick-open__dialog" role="dialog" aria-modal="true" aria-label="Quick open">
      <input ref={input} type="text" role="combobox" aria-label="Go to file, symbol or line" aria-autocomplete="list" aria-expanded={options.length > 0}
        aria-controls={listId} aria-activedescendant={options[current] === undefined ? undefined : `${listId}-${current}`}
        placeholder="Go to file  ·  # symbol  ·  : line" autoComplete="off" spellCheck={false} maxLength={129}
        value={text} onChange={(event) => setText(event.target.value)} onKeyDown={keyDown} />
      {options.length > 0 && <ul id={listId} role="listbox" aria-label="Matches" className="project-code-quick-open__list">
        {options.map((option, index) => <li key={option.key} id={`${listId}-${index}`} role="option" aria-selected={index === current}
          onMouseMove={() => { if (index !== current) setSelected(index); }}
          onMouseDown={(event) => { event.preventDefault(); choose(option.open); }}>
          <FactoryIcon name={option.icon} size={15} />
          <span className="project-code-quick-open__title">{option.title}</span>
          <span className="project-code-quick-open__detail">{option.detail}</span>
          {option.badge !== undefined && <span className="project-code-quick-open__badge">{option.badge}</span>}
        </li>)}
      </ul>}
      {status !== undefined && <p className="project-code-quick-open__status" role="status">{status}</p>}
    </div>
  </div>;
}

/** What the typed text asks for: `:line[:column]`, `#name`, or a file name. */
function parseQuery(text: string): Query {
  const trimmed = text.trim();
  if (trimmed.startsWith(":")) {
    const match = /^:\s*(\d{1,7})(?:\s*[:,]\s*(\d{1,7}))?\s*$/u.exec(trimmed);
    if (match === null || Number(match[1]) < 1) return { kind: "line" };
    return { kind: "line", location: { line: Number(match[1]), column: Math.max(1, Number(match[2] ?? 1)) } };
  }
  if (trimmed.startsWith("#")) return { kind: "definitions", text: trimmed.slice(1).trim().slice(0, 128) };
  return { kind: "files", text: trimmed.slice(0, 128) };
}

/** The last segment of a project-relative path. */
function fileName(relativePath: string): string { return relativePath.split("/").at(-1) ?? relativePath; }
