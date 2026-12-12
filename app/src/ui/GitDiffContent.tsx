/** Render authorized patch text as verified editor hunks or a verbatim fallback. Syntax coloring and context folding affect presentation only. */
import { Fragment, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent, ReactElement, ReactNode } from "react";
import { Decoration, Diff, Hunk, getChangeKey, parseDiff } from "react-diff-view";
import type { ChangeData, FileData, HunkData, HunkTokens, RenderGutter, RenderToken } from "react-diff-view";
import { LineNote, lineLabel, type LineAnchor, type ReviewDraft } from "./CodeFeedback.js";
import { gitChangePath } from "../core/project-git-changes.js";
import { sourceLanguageForPath } from "../core/source-language-registry.js";
import "react-diff-view/style/index.css";

const CONTEXT_LINES = 3;
const MAX_HIGHLIGHT_CHARACTERS = 200_000;
const MAX_HIGHLIGHT_LINES = 3_000;

/** UI-123/159/160, FR-GIT-004: library-rendered presentation of already-authorized bytes. */
export function GitDiffContent({ lines, path, provenance, reviewContext, draft, requestedPath }: {
  readonly lines: readonly string[];
  readonly path?: string;
  readonly provenance?: string;
  readonly reviewContext?: ReactNode;
  readonly draft?: ReviewDraft | undefined;
  readonly requestedPath?: string | undefined;
}) {
  const files = useMemo(() => parseReview(lines), [lines]);
  const [raw, setRaw] = useState(false);
  const highlightBudget = lines.length <= MAX_HIGHLIGHT_LINES
    && lines.reduce((count, line) => count + line.length, 0) <= MAX_HIGHLIGHT_CHARACTERS;
  return <>
    <div className="git-diff-view__legend">
      <span>+ Added</span><span>− Removed</span>
      {path !== undefined && <span className="git-diff-view__path" title={path}>{path}</span>}
      {provenance !== undefined && <span className="git-diff-view__provenance">{provenance}</span>}
      {reviewContext}
      {files !== undefined && <button type="button" aria-pressed={raw} onClick={() => setRaw((value) => !value)}>
        {raw ? "Editor diff" : "Raw patch"}
      </button>}
    </div>
    {files === undefined || raw ? <>
      {files === undefined && <p className="git-diff-view__notice" role="status">
        Raw patch — binary, metadata-only, or unsupported patch format.
      </p>}
      <pre className="git-diff-view__patch" tabIndex={0} role="region" aria-label="Read-only unified diff">
        <code>{lines.map((line, index) => <span key={index}
          className={`git-diff-view__line git-diff-view__line--${diffLineKind(line)}`}>{line}</span>)}</code>
      </pre>
    </> : <div className="git-diff-view__editor" tabIndex={0} role="region" aria-label="Read-only editor diff">
      {files.map((file, index) => <EditorFile key={index} draft={draft && reviewablePath(file, requestedPath) ? draft : undefined} file={file} highlightBudget={highlightBudget} />)}
    </div>}
  </>;
}

/** Path labels come from the patch. Keep uncertain or mismatched paths out of feedback. */
function reviewablePath(file: FileData, requested?: string): boolean {
  try {
    const paths = [file.oldPath, file.newPath].filter(path => path !== "/dev/null").map(gitChangePath);
    return paths.length > 0 && (requested === undefined || paths.includes(requested));
  } catch { return false; }
}

/** The parser is deliberately tolerant. Verify its projection before assigning gutters;
 * unsupported bytes remain available verbatim, never silently disappear in the editor. */
function parseReview(lines: readonly string[]): FileData[] | undefined {
  if (!lines[0]?.startsWith("diff --git ")) return undefined;
  try {
    const files = parseDiff(lines.join(""));
    const fileStarts = lines.flatMap((line, index) => line.startsWith("diff --git ") ? [index] : []);
    if (files.length !== fileStarts.length || files.length === 0) return undefined;
    for (const [fileIndex, file] of files.entries()) {
      if (file.isBinary || file.hunks.length === 0) return undefined;
      const fileLines = lines.slice(fileStarts[fileIndex], fileStarts[fileIndex + 1]);
      const hunkStarts = fileLines.flatMap((line, index) => line.startsWith("@@") ? [index] : []);
      if (hunkStarts.length !== file.hunks.length) return undefined;
      let previousOldEnd = 0;
      let previousNewEnd = 0;
      for (const [hunkIndex, hunk] of file.hunks.entries()) {
        const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)\r?\n?$/u.exec(hunk.content);
        if (header === null) return undefined;
        const [oldStart, oldLines, newStart, newLines] = [Number(header[1]), Number(header[2] ?? 1), Number(header[3]), Number(header[4] ?? 1)];
        if ([oldStart, oldLines, newStart, newLines, oldStart + oldLines, newStart + newLines]
          .some((value) => !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647)
          || (oldLines > 0 && oldStart === 0) || (newLines > 0 && newStart === 0)
          || oldStart < previousOldEnd || newStart < previousNewEnd) return undefined;
        const body = fileLines.slice(hunkStarts[hunkIndex] + 1, hunkStarts[hunkIndex + 1]);
        let changeIndex = 0;
        let oldLine = oldStart;
        let newLine = newStart;
        for (const line of body) {
          const original = line.endsWith("\n") ? line.slice(0, -1) : line;
          if (original === "\\ No newline at end of file" || original === "\\ No newline at end of file\r") continue;
          const change = hunk.changes[changeIndex++];
          if (change === undefined || original !== `${change.type === "insert" ? "+" : change.type === "delete" ? "-" : " "}${change.content}`) return undefined;
          if (change.type === "normal") {
            if (change.oldLineNumber !== oldLine++ || change.newLineNumber !== newLine++) return undefined;
          } else if (change.type === "delete") {
            if (change.lineNumber !== oldLine++) return undefined;
          } else if (change.lineNumber !== newLine++) return undefined;
        }
        if (changeIndex !== hunk.changes.length || oldLine - oldStart !== oldLines || newLine - newStart !== newLines) return undefined;
        // gitdiff-parser treats explicit zero counts as one; retain the verified header counts.
        hunk.oldLines = oldLines;
        hunk.newLines = newLines;
        previousOldEnd = oldLine;
        previousNewEnd = newLine;
      }
    }
    return files;
  } catch {
    return undefined;
  }
}

const noSubscription = () => () => undefined;
const noNotes = () => undefined;

/** Render one verified patch file with bounded optional coloring and reversible folding of supplied unchanged lines. */
function EditorFile({ file, highlightBudget, draft }: { readonly draft: ReviewDraft | undefined; readonly file: FileData; readonly highlightBudget: boolean }) {
  const [entry, setEntry] = useState<{ key: string; anchor: LineAnchor }>();
  const marked = useSyncExternalStore(draft?.subscribe ?? noSubscription, draft?.marked ?? noNotes);
  const widgets = entry && draft ? { [entry.key]: <LineNote key={lineLabel(entry.anchor)} draft={draft} anchor={entry.anchor}
    onClose={() => setEntry(undefined)} /> } : {};
  // One tab stop per file, even when a patch contains thousands of line numbers.
  const move = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const file = event.currentTarget.closest(".git-diff-view__file");
    if (!file) return;
    const buttons = Array.from(file.querySelectorAll<HTMLButtonElement>(".git-diff-view__line-number"));
    const index = buttons.indexOf(event.currentTarget);
    const next = event.key === "Home" ? buttons[0] : event.key === "End" ? buttons.at(-1)
      : buttons[index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1)];
    if (next) { event.preventDefault(); next.focus(); }
  };
  const gutter: RenderGutter = ({ change, side, renderDefault }) => {
    const original = renderDefault();
    const title = (side === "old" ? "Old" : "New") + " line · " + (change.type === "insert" ? "Added" : change.type === "delete" ? "Removed" : "Unchanged");
    const path = side === "old" ? file.oldPath : file.newPath;
    if (!draft || !path || path === "/dev/null" || (side === "old" ? change.type === "insert" : change.type === "delete"))
      return <span title={title}>{original}</span>;
    const anchor = { path, side, line: changeLineNumber(change, side) };
    const hasNote = marked?.has(lineLabel(anchor));
    const label = (hasNote ? "Edit note on " : "Add note on ") + lineLabel(anchor);
    return <button type="button" title={label} aria-label={label} data-marked={hasNote} className="git-diff-view__line-number"
      tabIndex={change === file.hunks[0].changes[0] && (side === "old" || change.type === "insert") ? 0 : -1} onKeyDown={move}
      onClick={() => setEntry({ key: getChangeKey(change), anchor })}>{original}</button>;
  };
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const gutterWidth = Math.max(6.5, ...file.hunks.map((hunk) =>
    Math.max(String(hunk.oldStart + hunk.oldLines).length, String(hunk.newStart + hunk.newLines).length) + 2));
  const language = sourceLanguageForPath(file.type === "delete" ? file.oldPath : file.newPath);
  const highlightAllowed = highlightBudget && language !== "text"
    && file.hunks.reduce((count, hunk) => count + hunk.changes.length, 0) <= MAX_HIGHLIGHT_LINES
    && file.hunks.reduce((count, hunk) => count + hunk.changes.reduce((size, change) => size + change.content.length, 0), 0) <= MAX_HIGHLIGHT_CHARACTERS
    && file.hunks.every((hunk) => hunk.changes.every((change) => change.content.length <= 10_000));
  const [highlight, setHighlight] = useState<{ readonly file: FileData; readonly tokens?: HunkTokens }>({ file });

  useEffect(() => {
    let active = true;
    if (highlightAllowed) {
      void highlightFile(file, language).then((tokens) => {
        if (active) setHighlight({ file, tokens });
      }).catch(() => { /* Plain source stays visible if a bundled grammar cannot load. */ });
    }

    return () => { active = false; };
  }, [file, language, highlightAllowed]);

  /** Fold long context runs while retaining edge context; mark gaps omitted by the patch rather than fabricating source lines. */
  const renderHunks = (): ReactElement[] => file.hunks.map((hunk, hunkIndex) => {
    const parts: ReactElement[] = [];
    let from = 0;
    for (let index = 0; index < hunk.changes.length;) {
      if (hunk.changes[index].type !== "normal") { index++; continue; }
      const runStart = index;
      while (index < hunk.changes.length && hunk.changes[index].type === "normal") index++;
      const hiddenStart = runStart + CONTEXT_LINES;
      const hiddenEnd = index - CONTEXT_LINES;
      const foldKey = `${hunkIndex}:${runStart}`;
      if (hiddenEnd <= hiddenStart) continue;
      if (expanded.has(foldKey)) {
        if (from < runStart) parts.push(<Hunk key={`lines:${from}`} hunk={sliceHunk(hunk, from, runStart)} />);
        parts.push(<Decoration key={foldKey}><button type="button" aria-expanded="true"
          onClick={() => setExpanded((current) => new Set([...current].filter((key) => key !== foldKey)))}>
          Collapse {hiddenEnd - hiddenStart} unchanged lines
        </button></Decoration>);
        from = runStart;
      } else {
        parts.push(<Hunk key={`lines:${from}`} hunk={sliceHunk(hunk, from, hiddenStart)} />);
        parts.push(<Decoration key={foldKey}><button type="button" aria-expanded="false"
          onClick={() => setExpanded((current) => new Set([...current, foldKey]))}>
          Show {hiddenEnd - hiddenStart} unchanged lines
        </button></Decoration>);
        from = hiddenEnd;
      }
    }
    if (from < hunk.changes.length) parts.push(<Hunk key={`lines:${from}`} hunk={sliceHunk(hunk, from)} />);
    const prior = file.hunks[hunkIndex - 1];
    const gap = hunk.oldStart > (prior === undefined ? 1 : prior.oldStart + prior.oldLines)
      || hunk.newStart > (prior === undefined ? 1 : prior.newStart + prior.newLines);
    return <Fragment key={hunkIndex}>
      {gap && <Decoration><span>⋯ Unchanged lines not included in this patch</span></Decoration>}
      <Decoration><span className="git-diff-view__hunk-label">{hunk.content}</span></Decoration>
      {parts}
    </Fragment>;
  });
  return <section className="git-diff-view__file" aria-label={`Changes in ${file.newPath || file.oldPath}`}
    style={{ "--git-diff-gutter-width": `${gutterWidth}ch` } as CSSProperties}>
    <header className="git-diff-view__file-heading">
      <span className="git-diff-view__file-kind">{file.type}</span>
      <span>{file.oldPath !== file.newPath && file.oldPath !== "/dev/null" && file.newPath !== "/dev/null"
        ? `${file.oldPath} → ${file.newPath}` : file.type === "delete" ? file.oldPath : file.newPath}</span>
    </header>
    <p className="git-diff-view__editor-note">Old / new line · {highlight.file === file && highlight.tokens !== undefined
      ? "Syntax color" : "Plain source"} · Only patch context is available</p>
    <Diff viewType="unified" diffType={file.type} hunks={file.hunks}
      tokens={highlight.file === file ? highlight.tokens : undefined} renderToken={renderSyntaxToken}
      widgets={widgets} renderGutter={gutter}>
      {renderHunks}
    </Diff>
    {(file.oldEndingNewLine === false || file.newEndingNewLine === false) && <p className="git-diff-view__editor-note">
      No newline at end of {file.oldEndingNewLine === false && file.newEndingNewLine === false ? "either revision" : file.oldEndingNewLine === false ? "old revision" : "new revision"}.
    </p>}
  </section>;
}

/** Narrow rendered changes while retaining the verified hunk metadata and original line coordinates. */
function sliceHunk(hunk: HunkData, from: number, to?: number): HunkData {
  return { ...hunk, changes: hunk.changes.slice(from, to) };
}

/** Color each patch side independently, accepting tokens only when they reproduce the original change text exactly. */
async function highlightFile(file: FileData, language: string): Promise<HunkTokens> {
  const { highlightSource } = await import("./source-highlighter.js");
  // Sparse lookup only: never allocate omitted source lines from untrusted offsets.
  // react-diff-view's unified renderer directly indexes side[lineNumber - 1].
  const tokens: HunkTokens = { old: [], new: [] };
  for (const hunk of file.hunks) {
    for (const side of ["old", "new"] as const) {
      const changes = hunk.changes.filter((change) => side === "old" ? change.type !== "insert" : change.type !== "delete");
      if (changes.length === 0) continue;
      const highlighted = await highlightSource(changes.map((change) => change.content).join("\n"), language);
      for (const [index, change] of changes.entries()) {
        const line = highlighted[index];
        // A grammar must not rewrite source (including a possible CR).
        if (line === undefined || line.map((token) => token.content).join("") !== change.content) continue;
        const lineNumber = changeLineNumber(change, side);
        tokens[side][lineNumber - 1] = line.map((token) => ({ type: "syntax", value: token.content, color: token.color, fontStyle: token.fontStyle }));
      }
    }
  }
  return tokens;
}

/** Select the old/new coordinate for context lines and the single coordinate for insertions or deletions. */
function changeLineNumber(change: ChangeData, side: "old" | "new"): number {
  return change.type === "normal" ? side === "old" ? change.oldLineNumber : change.newLineNumber : change.lineNumber;
}

/** Render syntax text with a restricted hexadecimal color and supported style bits, falling back to the library for other tokens. */
const renderSyntaxToken: RenderToken = (token, renderDefault, index) => {
  if (token.type !== "syntax" || typeof token.value !== "string") return renderDefault(token, index);
  const color = typeof token.color === "string" && /^#[\da-f]{6,8}$/iu.test(token.color) ? token.color : undefined;
  const fontStyle = typeof token.fontStyle === "number" ? token.fontStyle : 0;
  return <span key={index} className="git-diff-view__syntax" style={{ color,
    fontStyle: fontStyle & 1 ? "italic" : undefined, fontWeight: fontStyle & 2 ? 600 : undefined,
    textDecoration: fontStyle & 4 ? "underline" : undefined }}>{token.value}</span>;
};

/** Classify raw patch lines for visual emphasis, recognizing metadata before addition/removal prefixes. */
function diffLineKind(line: string): "added" | "removed" | "hunk" | "metadata" | "context" {
  if (line.startsWith("@@")) return "hunk";
  if (/^(?:diff --git |index |--- |\+\+\+ |(?:new file|deleted file|old|new) mode |rename (?:from|to) |similarity index |Binary files )/u.test(line)) return "metadata";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "removed";
  return "context";
}
