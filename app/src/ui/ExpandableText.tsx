/** Bound long-message disclosure locally while retaining the original text. Disclosure state belongs to one source string and resets when that content changes. */
import { type ReactNode, useId, useState } from "react";

const LONG_TEXT_CHARACTERS = 800;
const LONG_TEXT_LINES = 14;
const PREVIEW_CHARACTERS = 480;
const PREVIEW_LINES = 7;

interface ExpandableTextProps {
  readonly source: string;
  readonly children?: (visibleSource: string, preview: boolean) => ReactNode;
}

/** Local presentation only: never rewrites projected content or invokes a command. */
export function ExpandableText(props: ExpandableTextProps) {
  // Replacement content must not inherit the previous record's disclosure state.
  return <TextDisclosure key={props.source} {...props} />;
}

/** Show an accessible preview toggle only for long content and identify truncated rendering to the child renderer. */
function TextDisclosure({ source, children }: ExpandableTextProps) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const long = source.length > LONG_TEXT_CHARACTERS ||
    source.split(/\r?\n/u).length > LONG_TEXT_LINES;
  const preview = long && !expanded;
  const visibleSource = preview ? previewSource(source) : source;
  return (
    <div className="expandable-text">
      <div className="expandable-text__body" id={bodyId}>
        {children === undefined
          ? <p className="expandable-text__plain">{visibleSource}</p>
          : children(visibleSource, preview)}
        {preview && <span className="expandable-text__ellipsis" aria-hidden="true">…</span>}
      </div>
      {long && (
        <button
          type="button"
          className="expandable-text__toggle"
          aria-controls={bodyId}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Read more"}
        </button>
      )}
    </div>
  );
}

/** Limit the preview by lines and characters, avoiding split surrogate pairs and preferring a nearby word boundary. */
function previewSource(source: string): string {
  const lines = source.split(/\r?\n/u).slice(0, PREVIEW_LINES).join("\n");
  if (lines.length <= PREVIEW_CHARACTERS) return lines.trimEnd();
  let end = PREVIEW_CHARACTERS;
  // Keep surrogate pairs intact, including text without word boundaries.
  if (/[\uD800-\uDBFF]/u.test(lines[end - 1]!)) end -= 1;
  const prefix = lines.slice(0, end);
  const boundary = prefix.search(/\s+\S*$/u);
  return (boundary >= PREVIEW_CHARACTERS * 0.7 ? prefix.slice(0, boundary) : prefix).trimEnd();
}
