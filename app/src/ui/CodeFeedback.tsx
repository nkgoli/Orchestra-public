/** UI-159/176. Collect human notes against immutable locations, send explicitly through Project Chat only. */
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CodeReviewContext, type ReviewScope } from "./code-review-context.js";
import { CopyTextButton } from "./CopyTextButton.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./code-feedback.css";

export interface LineAnchor {
  readonly path: string;
  readonly side: "old" | "new" | "file";
  readonly line: number;
  readonly end?: number;
}
interface Note extends LineAnchor { readonly text: string }
interface Snapshot {
  readonly notes: readonly Note[];
  readonly sending?: boolean;
  readonly notice?: string;
}

/** Multiple file tabs of the same candidate share a single draft and pending send. */
export class ReviewDraft {
  private snapshot: Snapshot = { notes: [] };
  private listeners = new Set<() => void>();
  private locations = new Set<string>();
  marked = () => this.locations;
  read = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  update(next: Snapshot) {
    if (next.notes.length !== this.snapshot.notes.length) {
      this.locations = new Set(next.notes.map(lineLabel));
    }
    this.snapshot = next;
    this.listeners.forEach(listener => listener());
  }
  edit(anchor: LineAnchor, text: string) {
    const { notes, sending } = this.snapshot;
    if (sending) return;
    const index = notes.findIndex(note => sameAnchor(note, anchor));
    const note = { ...anchor, text };
    this.update({ notes: index < 0 ? [...notes, note] : notes.map((entry, i) => index === i ? note : entry) });
  }
  remove(anchor: LineAnchor) {
    if (!this.snapshot.sending) this.update({ notes: this.snapshot.notes.filter(note => !sameAnchor(note, anchor)) });
  }
}

function sameAnchor(a: LineAnchor, b: LineAnchor): boolean {
  return a.path === b.path && a.side === b.side && a.line === b.line && a.end === b.end;
}

export function lineLabel({ path, side, line, end }: LineAnchor): string {
  return path + " · " + (side === "file" ? "" : side + " ") + (end && end !== line ? "lines " + line + "–" + end : "line " + line);
}

/** Never carry line numbers to another commit or to a replacement Task. */
export function useReviewDraft(scope: ReviewScope | undefined, key: string): ReviewDraft | undefined {
  const drafts = scope?.drafts;
  const draft = useMemo(() => drafts?.get(key) ?? new ReviewDraft(), [drafts, key]);
  useEffect(() => {
    if (!drafts) return;
    // Only keep non-empty drafts after their tab closes.
    return draft.subscribe(() => {
      if (draft.read().notes.length) drafts.set(key, draft);
      else drafts.delete(key);
    });
  }, [draft, drafts, key]);
  return drafts ? draft : undefined;
}

/** Keep editor changes local until Add note. Editing one note never submits any others. */
export function LineNote({ draft, anchor, onClose }: { draft: ReviewDraft; anchor: LineAnchor; onClose: () => void }) {
  const { notes, sending } = useSyncExternalStore(draft.subscribe, draft.read);
  const prior = notes.find(note => sameAnchor(note, anchor));
  const [value, setValue] = useState(prior?.text ?? "");
  return <div className="code-feedback__entry">
    <label>{lineLabel(anchor)}
      <textarea autoFocus rows={2} placeholder="What should change?" value={value} disabled={sending}
        onChange={event => setValue(event.currentTarget.value)} onKeyDown={event => {
          if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        }} />
    </label>
    <div className="code-feedback__actions">
      <button type="button" onClick={onClose}>Cancel</button>
      <button type="button" disabled={sending || !value.trim()} onClick={() => {
        draft.edit(anchor, value.trim());
        onClose();
      }}>{prior ? "Update note" : "Add note"}</button>
    </div>
  </div>;
}

export function ReviewNotes({ draft, title, reference, stale, verify }: {
  draft: ReviewDraft;
  title: string;
  reference: string;
  stale?: string | undefined;
  verify?: () => Promise<boolean>;
}) {
  const scope = useContext(CodeReviewContext);
  const { notes, sending, notice } = useSyncExternalStore(draft.subscribe, draft.read);
  const [open, setOpen] = useState(false);
  const latest = useRef({ scope, stale });
  useLayoutEffect(() => {
    latest.current = { scope, stale };
    return () => { latest.current = { scope: undefined, stale: undefined }; };
  }, [scope, stale]);
  if (notes.length === 0) return notice ? <span role="status">{notice}</span> : null;
  const message = ["Please address this review together, checking the referenced version before making changes.", reference,
    ...notes.map((note, index) => (index + 1) + ". " + lineLabel({ ...note, path: JSON.stringify(note.path) }) + "\n" + note.text.trim())].join("\n\n");
  const send = async () => {
    if (!scope?.send || stale || draft.read().sending || draft.read().notes !== notes) return;
    draft.update({ notes, sending: true });
    try {
      if (verify && !await verify()) {
        draft.update({ notes, notice: "The file version couldn’t be confirmed. Reopen the file and check the lines before sending." });
        return;
      }
      const current = latest.current;
      if (!current.scope?.send || current.scope.drafts !== scope.drafts || current.stale) {
        draft.update({ notes, notice: "Review the current version before sending." });
        return;
      }
      if (await current.scope.send(message)) {
        draft.update({ notes: [], notice: "Review sent to Project Chat" });
        setOpen(false);
        return;
      }
    } catch { /* Keep the original draft for a deliberate retry. */ }
    draft.update({ notes, notice: "Couldn’t confirm delivery. Check Project Chat before trying again." });
  };
  return <>
    <button type="button" onClick={() => setOpen(true)}>Review {notes.length} {notes.length === 1 ? "note" : "notes"}</button>
    {open && <SelectionSheet title="Review feedback" description={title} className="code-feedback" onClose={() => setOpen(false)} closeDisabled={sending === true}>
      {stale && <p role="alert">{stale}</p>}
      {!stale && !scope?.send && <p role="status">Return to Project Chat when the Agent is ready to send these notes.</p>}
      {notes.map(note => <div key={JSON.stringify([note.path, note.side, note.line, note.end])} className="code-feedback__entry">
        <label>{lineLabel(note)}
          <textarea rows={2} value={note.text} disabled={sending} onChange={event => draft.edit(note, event.currentTarget.value)} />
        </label>
        <button type="button" disabled={sending} aria-label={"Remove note on " + lineLabel(note)}
          onClick={() => { if (notes.length === 1) setOpen(false); draft.remove(note); }}>Remove</button>
      </div>)}
      <details><summary>Preview one message to Project Chat</summary><pre>{message}</pre><CopyTextButton text={message} /></details>
      {notice && <p role="status">{notice}</p>}
      <div className="code-feedback__actions">
        <button type="button" disabled={sending} onClick={() => setOpen(false)}>Keep reviewing</button>
        <button type="button" disabled={!scope?.send || !!stale || sending || notes.some(note => !note.text.trim())}
          onClick={() => void send()}>{sending ? "Sending…" : "Send review"}</button>
      </div>
    </SelectionSheet>}
  </>;
}
