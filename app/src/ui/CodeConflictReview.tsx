/** UI-176. Resolve a lost file version without discarding either author's text. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectWorkspaceFilesPort, ProjectWorkspaceTextFile } from "../core/project-workspace-files.js";
import { validCodeFile } from "./code-editor-sessions.js";
import { CopyTextButton } from "./CopyTextButton.js";
import { SelectionSheet } from "./SelectionSheet.js";

interface Change {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

/** The smallest contiguous set of whole lines containing all edits. Linear even on very large files. */
function changedLines(base: string, text: string): Change | undefined {
  if (base === text) return undefined;
  let start = 0;
  while (start < base.length && start < text.length && base[start] === text[start]) start++;
  const from = start === 0 ? 0 : base.lastIndexOf("\n", start - 1) + 1;
  let a = base.length, b = text.length;
  while (a > from && b > from && base[a - 1] === text[b - 1]) { a--; b--; }
  // Only include a common suffix if both copies agree it begins at a line boundary.
  while (a < base.length && ((a > 0 && base[a - 1] !== "\n") || (b > 0 && text[b - 1] !== "\n"))) { a++; b++; }
  return { from, to: a, insert: text.slice(from, b) };
}

/** Suggest a combination only when it can preserve both edits without guessing their order. */
function combine(base: string, mine: Change | undefined, theirs: Change | undefined): string | undefined {
  if (!mine || !theirs) return undefined;
  const [a, b] = mine.from < theirs.from ? [mine, theirs] : [theirs, mine];
  if (a.from === b.from || a.to > b.from) return undefined;
  // An edit that drops the final newline would splice an appended line into the preceding one.
  if (a.to === b.from && a.insert !== "" && !a.insert.endsWith("\n")) return undefined;
  return base.slice(0, a.from) + a.insert + base.slice(a.to, b.from) + b.insert + base.slice(b.to);
}

/** Show full text without a node per line. The marker identifies a deletion even for an empty file. */
function CompareText({ title, text, change }: { title: string; text: string; change?: Change | undefined }) {
  const highlight = useRef<HTMLElement>(null);
  useEffect(() => {
    const mark = highlight.current;
    if (mark && mark.parentElement) mark.parentElement.scrollTop = Math.max(0, mark.offsetTop - 40);
  }, [text]);
  return <section className="code-compare__version">
    <header><strong>{title}</strong><CopyTextButton text={text} /></header>
    <pre tabIndex={0} aria-label={title}>{!change ? text : <>{text.slice(0, change.from)}
      <mark ref={highlight}>{change.insert || <span>Lines removed</span>}</mark>{text.slice(change.from + change.insert.length)}</>}</pre>
  </section>;
}

type Disk = ProjectWorkspaceTextFile | null;

/** A comparison is scoped to one open editor. Re-read on a decision, then let the service check the same hash at write time. */
export function CodeConflictReview({ projectId, path, original, draft, files, onClose, onResolve }: {
  readonly projectId: string;
  readonly path: string;
  readonly original: string;
  readonly draft: string;
  readonly files: ProjectWorkspaceFilesPort;
  readonly onClose: () => void;
  readonly onResolve: (disk: Disk, result: string | undefined) => void;
}) {
  const [disk, setDisk] = useState<Disk>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [combined, setCombined] = useState<{ sha256: string | null; text: string; previous?: string }>();
  const stale = combined !== undefined && combined.sha256 !== (disk?.sha256 ?? null);
  const active = useRef<AbortController | undefined>(undefined);
  const current = disk?.content.replace(/\r\n?/gu, "\n");
  const mine = useMemo(() => changedLines(original, draft), [original, draft]);
  const theirs = useMemo(() => current === undefined ? undefined : changedLines(original, current), [original, current]);
  const editable = disk === null || (disk?.editing?.editable && !disk.truncated && !!disk.sha256);
  const refresh = async (decision?: { text: string | undefined }) => {
    if (decision?.text !== undefined && stale) return;
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setProblem(undefined);
    try {
      if (!files.readCurrentFile) throw new Error();
      const file = await files.readCurrentFile({ projectId, relativePath: path, signal: request.signal })
        .catch((error: unknown) => {
          if (error instanceof Error && error.message === "PROJECT_WORKSPACE_FILE_UNAVAILABLE") return null;
          throw error;
        });
      if (request.signal.aborted) return;
      if (file !== null && !validCodeFile(file, path)) throw new Error();
      if (decision !== undefined && disk !== undefined && editable) {
        if (file === null ? disk === null : file.editing?.editable && !file.truncated && file.sha256 && file.sha256 === disk?.sha256 && file.content === disk.content) {
          onResolve(file, decision.text);
          return;
        }
        setProblem("The file changed again. Review the new version before continuing. Nothing was saved.");
      }
      setDisk(file);
    } catch {
      if (!request.signal.aborted) setProblem("Couldn’t check the file. Your draft is safe.");
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  };
  useEffect(() => {
    void refresh();
    return () => active.current?.abort();
    // The parent keys this dialog to a single editor and captured draft.
  }, []);
  const suggestion = useMemo(() => combine(original, mine, theirs), [original, mine, theirs]);
  // Keep manual edits available for copying, but never carry a previous combination over to a new disk hash.
  const combineLatest = () => {
    setCombined({ sha256: disk?.sha256 ?? null, text: disk === null ? combined?.text ?? draft : suggestion ?? draft,
      ...(combined ? { previous: combined.text } : {}) });
    setProblem(undefined);
  };
  const close = () => { active.current?.abort(); onClose(); };
  return <SelectionSheet title="Compare versions" description={path} className="code-compare" onClose={close}>
    {disk === undefined && busy && <p role="status">Reading the current file…</p>}
    {problem && <p role="alert">{problem} <button type="button" disabled={busy} onClick={() => void refresh()}>Check again</button></p>}
    {disk !== undefined && <>
      <div className="code-compare__versions">
        <CompareText title="Your draft" text={draft} change={mine} />
        {current === undefined ? <p>The file is no longer on disk. You can recreate it from your draft.</p>
          : <CompareText title={disk?.truncated ? "On disk (partial)" : "On disk"} text={current} change={theirs} />}
      </div>
      <details><summary>Original when you opened or last saved</summary><CompareText title="Original" text={original} /></details>
      {!editable && <p role="alert">The current file can’t be edited here. Copy your draft before opening another version.</p>}
      {combined?.previous !== undefined && <details><summary>Previous combined draft</summary>
        <CompareText title="Previous combination" text={combined.previous} />
      </details>}
      {stale && <p role="status">This draft used an earlier version. {disk === null
        ? "Review the text before recreating the deleted file."
        : "Combine again with the latest file. Your previous draft will stay available to copy."}</p>}
      {combined !== undefined && !stale && disk !== null && <p>{suggestion === undefined
        ? "Check both versions and edit your draft below to keep the changes you want."
        : "Check the suggested combination before saving. You can edit it below."}</p>}
      {combined !== undefined && <label>Combined draft
        <textarea rows={6} disabled={busy} readOnly={stale} value={combined.text} spellCheck={false}
          onChange={event => setCombined({ ...combined, text: event.target.value })} />
      </label>}
      {editable && <p>Saving replaces the file on disk. You can undo a reload in the editor.</p>}
      <footer>
        <button type="button" onClick={close}>Cancel</button>
        {disk !== null && editable && <button type="button" disabled={busy} onClick={() => void refresh({ text: undefined })}>Reload from disk</button>}
        {editable && (stale || (disk !== null && !combined)) && <button type="button" disabled={busy}
          onClick={combineLatest}>{disk === null ? "Prepare to recreate" : stale ? "Combine with latest" : "Combine changes"}</button>}
        {editable && <button type="button" className="code-compare__save" disabled={busy || stale}
          onClick={() => void refresh({ text: combined?.text ?? draft })}>{disk === null ? "Recreate file" : combined === undefined ? "Save my draft" : "Save combined draft"}</button>}
      </footer>
    </>}
  </SelectionSheet>;
}
