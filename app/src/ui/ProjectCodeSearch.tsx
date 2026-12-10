/** Search the active project scope through its admitted service port, preserving server result order and binding each opened result to the returned revision. */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  validateProjectWorkspaceSearchResponse,
  type ProjectWorkspaceFileLocation,
  type ProjectCodeSearchScope,
  type ProjectWorkspaceFilesPort,
  type ProjectWorkspaceSearchKind,
  type ProjectWorkspaceSearchResponse,
  type ProjectWorkspaceSearchResult,
  type ProjectWorkspaceSearchSite,
} from "../core/project-workspace-files.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./project-code-search.css";

/**
 * ADR-387: a search the editor asks for, such as Shift+F12's references or the several definitions F12 found. It shows
 * until the human changes the query or category; a definitions search keeps its site and revision while it shows.
 */
export interface ProjectCodeSearchRequest {
  readonly kind: ProjectWorkspaceSearchKind;
  readonly query: string;
  readonly site?: ProjectWorkspaceSearchSite;
  readonly workspaceRevision?: string;
  readonly nonce: number;
}

type SearchState =
  | { readonly status: "idle" | "loading" | "failed" }
  | { readonly status: "ready"; readonly projectId: string; readonly client: ProjectWorkspaceFilesPort; readonly revision: string | undefined; readonly response: ProjectWorkspaceSearchResponse };

/** Debounce explicit queries and reject stale results across project, client, revision, category and query changes. */
export default function ProjectCodeSearch({ projectId, active, client, scope, request, onOpenResult, children }: {
  readonly projectId: string;
  readonly active: boolean;
  readonly client?: ProjectWorkspaceFilesPort;
  readonly scope?: ProjectCodeSearchScope;
  readonly request?: ProjectCodeSearchRequest;
  readonly onOpenResult: (relativePath: string, workspaceRevision: string, location?: ProjectWorkspaceFileLocation) => void;
  readonly children: ReactNode;
}) {
  const [kind, setKind] = useState<ProjectWorkspaceSearchKind>("files");
  const [query, setQuery] = useState("");
  const [state, setState] = useState<SearchState>({ status: "idle" });
  const [retry, setRetry] = useState(0);
  // The editor's request shows until the human changes the query or category.
  const [pinned, setPinned] = useState<ProjectCodeSearchRequest>();
  const requestGeneration = useRef(0);
  const list = useRef<HTMLUListElement>(null);
  const normalizedQuery = query.trim();
  const pinnedNow = pinned !== undefined && pinned.kind === kind && pinned.query.trim() === normalizedQuery ? pinned : undefined;
  // A request searches where its file was read: the folder, or the Git snapshot it named.
  const revision = pinnedNow !== undefined ? pinnedNow.workspaceRevision : scope?.workspaceRevision;
  const ready = pinnedNow !== undefined || (scope?.ready ?? true);
  const site = pinnedNow?.kind === "definitions" ? pinnedNow.site : undefined;

  useEffect(() => {
    if (request === undefined) return;
    setPinned(request);
    setKind(request.kind);
    setQuery(request.query);
  }, [request]);

  useEffect(() => {
    const generation = ++requestGeneration.current;
    if (!active || !ready || normalizedQuery.length === 0) {
      setState({ status: "idle" });
      return;
    }
    if (client?.searchFolder === undefined) {
      setState({ status: "failed" });
      return;
    }
    const abort = new AbortController();
    setState({ status: "loading" });
    const timer = window.setTimeout(() => {
      const search = { projectId, kind, query: normalizedQuery, signal: abort.signal, ...(revision === undefined ? {} : { workspaceRevision: revision }),
        ...(site === undefined ? {} : { site }) };
      void Promise.resolve().then(() => client.searchFolder!(search)).then((response) => {
        if (abort.signal.aborted || requestGeneration.current !== generation) return;
        setState({ status: "ready", projectId, client, revision, response: validateProjectWorkspaceSearchResponse(response, search) });
      }).catch(() => {
        if (!abort.signal.aborted && requestGeneration.current === generation) setState({ status: "failed" });
      });
    }, pinnedNow === undefined ? 160 : 0);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [active, client, kind, normalizedQuery, pinnedNow, projectId, revision, ready, retry, site]);

  const currentResponse = ready && state.status === "ready" && state.projectId === projectId && state.client === client && state.revision === revision &&
    state.response.kind === kind && state.response.query === normalizedQuery ? state.response : undefined;
  const results = currentResponse?.results ?? [];
  /** Open a result using the current response revision and optional source location, then clear the search query. */
  const activate = (result: ProjectWorkspaceSearchResult): void => {
    if (currentResponse === undefined) return;
    onOpenResult(result.relativePath, currentResponse.workspaceRevision, "line" in result
      ? { line: result.line, column: result.column } : undefined);
    setQuery("");
  };
  /** Move focus within the rendered result list without opening a file or changing its ordering. */
  const moveResultFocus = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    if (buttons.length === 0) return;
    const index = buttons.indexOf(event.currentTarget);
    const target = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : Math.max(0, Math.min(buttons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
    event.preventDefault();
    buttons[target]?.focus();
  };

  return <section className="project-code-search">
    <form className="project-code-search__bar" role="search" onSubmit={(event) => {
      event.preventDefault();
      if (results[0] !== undefined) activate(results[0]);
      else if (state.status !== "loading") setRetry(value => value + 1);
    }}>
      <FactoryIcon name="search" size={16} />
      <input type="search" aria-label="Search project code" placeholder={revision === undefined ? "Search this project folder" : "Search selected branch / revision"}
        autoComplete="off" spellCheck={false} maxLength={128} value={query} disabled={!ready || client?.searchFolder === undefined}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" || results.length === 0) return;
          event.preventDefault();
          list.current?.querySelector<HTMLButtonElement>("button")?.focus();
        }} />
      <select aria-label="Search category" value={kind} disabled={!ready || client?.searchFolder === undefined}
        onChange={(event) => setKind(event.target.value as ProjectWorkspaceSearchKind)}>
        <option value="files">Files</option>
        <option value="symbols">Symbols</option>
        <option value="functions">Functions</option>
        <option value="references">References</option>
        <option value="definitions">Definitions</option>
      </select>
      <kbd title="Keyboard shortcut">Ctrl Shift F</kbd>
    </form>
    {normalizedQuery.length === 0 ? <div className="project-code-search__content">{children}</div> : (
      <section className="project-code-search__results" aria-label={`${searchKindLabel(kind)} search results`}>
        <header>
          <strong>{searchKindLabel(kind)}</strong>
          <span>{pinnedNow !== undefined && revision !== scope?.workspaceRevision
            ? revision === undefined ? "Working tree" : `Revision ${revision.slice(0, 8)}` : scope?.label ?? "Working tree"}</span>
        </header>
        <div className="project-code-search__status" aria-live="polite">
          {state.status === "loading" ? <span role="status">Searching…</span>
            : state.status === "failed" ? <span role="alert">Search couldn’t be completed. <button type="button" onClick={() => setRetry(value => value + 1)}>Retry search</button></span>
              : currentResponse !== undefined && results.length === 0 ? <span>No results for “{normalizedQuery}”.</span>
                : currentResponse !== undefined ? <span>{results.length}{currentResponse.truncated ? "+" : ""} result{results.length === 1 ? "" : "s"}</span> : null}
        </div>
        {currentResponse !== undefined && <>
          <ul ref={list} className="project-code-search__list">
            {results.map((result, index) => <li key={JSON.stringify([result.kind, result.relativePath, "line" in result ? result.line : 0, "column" in result ? result.column : 0, index])}>
              <button type="button" onClick={() => activate(result)} onKeyDown={moveResultFocus}>
                <FactoryIcon name={result.kind === "file" ? "file" : result.kind === "reference" ? "search" : "code"} size={16} />
                <span className="project-code-search__result">
                  <span className="project-code-search__title">
                    <strong>{result.name}</strong>
                    {"resolution" in result && <span className={`project-code-search__resolution is-${result.resolution}`}>{resolutionLabel(result)}</span>}
                  </span>
                  <span className="project-code-search__path">{result.relativePath}{"line" in result ? `:${result.line}:${result.column}` : ""}</span>
                  {"snippet" in result && result.snippet.length > 0 && <code>{result.snippet}</code>}
                </span>
              </button>
            </li>)}
          </ul>
          {currentResponse.truncated && <p className="project-code-search__limit">More matches exist. Refine the query to narrow the bounded search.</p>}
          {kind === "references" && <p className="project-code-search__coverage">
            Semantic references are resolved for TypeScript and JavaScript. Other supported source files are labeled Text match.
          </p>}
          {kind === "definitions" && <p className="project-code-search__coverage">
            {site === undefined ? "Declarations whose names contain the text. " : ""}TypeScript and JavaScript declarations are parsed;
            other supported source files are labeled Text match.
          </p>}
        </>}
      </section>
    )}
  </section>;
}

/** Label the requested search category without claiming how matches were resolved. */
function searchKindLabel(kind: ProjectWorkspaceSearchKind): string {
  return kind === "files" ? "File search" : kind === "symbols" ? "Symbol matches" : kind === "functions" ? "Function declarations"
    : kind === "definitions" ? "Definitions" : "Reference usages";
}
/** Preserve the server distinction between semantic references, parsed declarations and text matches. */
function resolutionLabel(result: Extract<ProjectWorkspaceSearchResult, { readonly kind: "symbol" | "function" | "reference" | "definition" }>): string {
  if (result.resolution === "semantic") return "Semantic";
  if (result.resolution === "syntax") return "Parsed declaration";
  return "Text match";
}
