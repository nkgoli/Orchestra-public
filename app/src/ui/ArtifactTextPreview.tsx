/** UI-120/173: keep file previews responsive even when a single line fills the entire service read. */
import { useMemo, useState } from "react";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import { CopyTextButton } from "./CopyTextButton.js";
import type { ReportLinkOpeners } from "./LinkedProjectReport.js";

// Layout budgets, independent of the stored file size. A wrapped data URI can stall WebView2
// before the first paint even when the file fits comfortably inside the transport limit.
const PAGE_CHARACTERS = 24_000;
const PAGE_LINES = 400;
const LINE_CHARACTERS = 4096;

/** Index the read once without allocating one string per line. Keep CRLF and surrogate pairs intact. */
function pageStarts(source: string): number[] {
  const starts = [0];
  let page = 0, line = 0, breaks = 0;
  for (let i = 0; i < source.length;) {
    const newline = source[i] === "\r" || source[i] === "\n";
    const width = (source[i] === "\r" && source[i + 1] === "\n") || source.codePointAt(i)! > 0xffff ? 2 : 1;
    if (i + width - page > PAGE_CHARACTERS || (!newline && i + width - line > LINE_CHARACTERS) || breaks >= PAGE_LINES) {
      starts.push(i);
      page = line = i;
      breaks = 0;
    }
    i += width;
    if (newline) {
      line = i;
      breaks++;
    }
  }
  return starts;
}

/** Render complete short Markdown normally. Never parse partial pages as links or run HTML from a file. */
export function ArtifactTextPreview({ source, markdown, truncated, ...openers }: ReportLinkOpeners & {
  readonly source: string;
  readonly markdown: boolean;
  readonly truncated: boolean;
}) {
  const starts = useMemo(() => pageStarts(source), [source]);
  const [selection, setSelection] = useState({ starts, index: 0 });
  const index = selection.starts === starts ? selection.index : 0;
  const paged = starts.length > 1;
  return <>
    {truncated && <p>Only the beginning is shown.</p>}
    {paged && <nav className="project-artifacts__pages" aria-label="Source pages">
      <button type="button" disabled={index === 0} onClick={() => setSelection({ starts, index: index - 1 })}>Previous</button>
      <span aria-live="polite">Page {index + 1} of {starts.length}</span>
      <button type="button" disabled={index === starts.length - 1} onClick={() => setSelection({ starts, index: index + 1 })}>Next</button>
      <input type="range" aria-label="Go to source page" min={1} max={starts.length} value={index + 1}
        onChange={(event) => setSelection({ starts, index: event.currentTarget.valueAsNumber - 1 })} />
      {!truncated && <CopyTextButton text={source} />}
    </nav>}
    {markdown && !paged ? <ConversationMarkdown source={source} whole {...openers} />
      : <pre>{source.slice(starts[index], starts[index + 1])}</pre>}
  </>;
}
