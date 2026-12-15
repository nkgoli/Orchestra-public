/** Render bounded conversation Markdown under the closed ADR-073 profile. Preserve original text for explicit copying while treating HTML, images and truncated links as inert content. */
import {
  Children,
  cloneElement,
  isValidElement,
  lazy,
  memo,
  Suspense,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Components } from "react-markdown";
import type { ProjectArtifactCitation } from "../core/workspace-tabs.js";
import { ExpandableText } from "./ExpandableText.js";
import { CopyTextButton, copyText } from "./CopyTextButton.js";
import { conversationArtifactLink, parseSavedFileReference } from "./conversation-artifact-link.js";

const MAX_SOURCE_CHARACTERS = 24_000;
const MAX_SOURCE_LINES = 400;

const ALLOWED_ELEMENTS = [
  "a",
  "blockquote",
  "br",
  "code",
  "del",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "img",
  "input",
  "li",
  "ol",
  "p",
  "pre",
  "strong",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "ul",
] as const;

/** Message text plus an optional governed link-opening capability; text alone cannot trigger navigation. */
export interface ConversationMarkdownProps {
  readonly source: string;
  readonly onOpenLink?: (href: string) => void;
  /** ADR-360 step 2: opens a cited design, Designs/<name>, in Design mode. */
  readonly onOpenDesign?: (name: string) => void;
  /** Read a project-local artifact through its governed reader; its citation never authorizes filesystem access. */
  readonly onOpenArtifact?: (artifact: ProjectArtifactCitation) => void;
  /** Resolve a local text-file citation through the service's exact retained-project custody checks. */
  readonly onOpenSavedFile?: (reference: string) => void;
  /** ADR-316 step 2: an artifact preview shows the whole text at once, as plain text past the Markdown bound. */
  readonly whole?: boolean;
}

interface MarkdownBodyProps extends Omit<ConversationMarkdownProps, "whole"> {
  // A cut Markdown prefix may contain an incomplete URL or code block, so it is inert.
  readonly preview?: boolean;
}

/** Load the Markdown parser on demand and disable link and copy actions on truncated previews. */
const MarkdownBody = lazy(async () => {
  const [{ default: ReactMarkdown }, { default: remarkGfm }] =
    await Promise.all([import("react-markdown"), import("remark-gfm")]);
  const allowedElements = [...ALLOWED_ELEMENTS];
  const plugins = [remarkGfm, remarkRawHtmlAsText];
  const designPlugins = [...plugins, remarkDesignCitations];

  return {
    default: memo(function MarkdownBody({
      source,
      onOpenLink,
      onOpenDesign,
      onOpenArtifact,
      onOpenSavedFile,
      preview = false,
    }: MarkdownBodyProps) {
      const renderers = useMemo(() => components(preview ? undefined : onOpenLink, !preview, preview ? undefined : onOpenDesign,
        preview ? undefined : onOpenArtifact, preview ? undefined : onOpenSavedFile), [onOpenLink, onOpenDesign, onOpenArtifact, onOpenSavedFile, preview]);
      return (
        <ReactMarkdown
          allowedElements={allowedElements}
          components={renderers}
          remarkPlugins={onOpenDesign === undefined ? plugins : designPlugins}
          skipHtml
          unwrapDisallowed
          urlTransform={safeUrl}
        >
          {source}
        </ReactMarkdown>
      );
    }),
  };
});

/**
 * Renders the closed ADR-073 Markdown profile as inert first-party React elements.
 *
 * No parser output is injected as HTML. Links remain disabled unless a caller supplies
 * the matching governed navigation capability, and image syntax never creates a network load.
 */
export function ConversationMarkdown({
  source,
  onOpenLink,
  onOpenDesign,
  onOpenArtifact,
  onOpenSavedFile,
  whole = false,
}: ConversationMarkdownProps) {
  const openers = useRef({ onOpenLink, onOpenDesign, onOpenArtifact, onOpenSavedFile });
  // Navigation callbacks can change on every composer render. Publish only committed
  // capabilities while keeping unchanged Markdown outside that render path.
  useLayoutEffect(() => {
    openers.current = { onOpenLink, onOpenDesign, onOpenArtifact, onOpenSavedFile };
    return () => { openers.current = { onOpenLink: undefined, onOpenDesign: undefined, onOpenArtifact: undefined, onOpenSavedFile: undefined }; };
  }, [onOpenLink, onOpenDesign, onOpenArtifact, onOpenSavedFile]);
  const openLink = useCallback((href: string) => openers.current.onOpenLink?.(href), []);
  const openDesign = useCallback((name: string) => openers.current.onOpenDesign?.(name), []);
  const openArtifact = useCallback((artifact: ProjectArtifactCitation) => openers.current.onOpenArtifact?.(artifact), []);
  const openSavedFile = useCallback((reference: string) => openers.current.onOpenSavedFile?.(reference), []);
  return <MessageContent
    source={source}
    whole={whole}
    onOpenLink={onOpenLink === undefined ? undefined : openLink}
    onOpenDesign={onOpenDesign === undefined ? undefined : openDesign}
    onOpenArtifact={onOpenArtifact === undefined ? undefined : openArtifact}
    onOpenSavedFile={onOpenSavedFile === undefined ? undefined : openSavedFile}
  />;
}

/** Keep disclosure, copy controls and parsed content together when only the surrounding transcript refreshes.
 * Replacing a handler updates its committed target above. Adding or revoking a capability still changes these props. */
const MessageContent = memo(function MessageContent({ source, whole, ...navigation }: ConversationMarkdownProps) {
  const bounded = useMemo(() => boundSource(source), [source]);
  const body = (visibleSource: string, preview: boolean) => <Suspense
    fallback={
      <p className="conversation-markdown__fallback">{visibleSource}</p>
    }
  >
    <MarkdownBody
      key={visibleSource}
      source={visibleSource}
      {...navigation}
      preview={preview}
    />
  </Suspense>;
  // A whole text past the bound stays inert plain text rather than being cut.
  if (whole && bounded.truncated) {
    return (
      <div className="conversation-markdown" data-markdown-profile="orchestra.markdown.v1">
        <p className="conversation-markdown__fallback">{source.replaceAll("\0", "\uFFFD")}</p>
        <CopyTextButton text={source} />
      </div>
    );
  }
  return (
    <div
      className="conversation-markdown"
      data-markdown-profile="orchestra.markdown.v1"
      data-truncated={bounded.truncated ? "true" : undefined}
    >
      {whole ? body(bounded.source, false) : <ExpandableText key={source} source={bounded.source}>{body}</ExpandableText>}
      {bounded.truncated && (
        <p className="conversation-markdown__truncated" role="status">
          Content shortened. Open the linked artifact or output for the complete
          result.
        </p>
      )}
      <CopyTextButton text={source} />
    </div>
  );
});

/** Callback-free renderers retain their identity when navigation capabilities change. */
const STATIC_COMPONENTS: Components = {
    h1: ({ node: _node, ...props }) => <h3 {...props} />,
    h2: ({ node: _node, ...props }) => <h3 {...props} />,
    h3: ({ node: _node, ...props }) => <h4 {...props} />,
    h4: ({ node: _node, ...props }) => <h4 {...props} />,
    h5: ({ node: _node, ...props }) => <h4 {...props} />,
    h6: ({ node: _node, ...props }) => <h4 {...props} />,
    img: ({ node: _node, alt }) => (
      <span className="conversation-markdown__image-omitted">
        [Image omitted{alt?.trim() ? `: ${alt.trim()}` : ""}]
      </span>
    ),
    input: ({ node: _node, checked, type }) =>
      type === "checkbox" ? (
        <span
          className="conversation-markdown__task-marker"
          role="checkbox"
          aria-checked={Boolean(checked)}
          aria-readonly="true"
        >
          {checked ? "✓" : ""}
        </span>
      ) : null,
    code: ({ node: _node, className, children }) => (
      <code className={languageClass(className)}>{children}</code>
    ),
    // A cell wraps only between words, so a table wider than the conversation scrolls in its own box.
    td: ({ node: _node, children, ...props }) => <td {...props}>{unbrokenTokens(children)}</td>,
    th: ({ node: _node, children, ...props }) => <th {...props}>{unbrokenTokens(children)}</th>,
};
const COMPLETE_CODE_BLOCK: Components["pre"] = ({ node: _node, children }) =>
  <ConversationCodeBlock allowCopy>{children}</ConversationCodeBlock>;
const PREVIEW_CODE_BLOCK: Components["pre"] = ({ node: _node, children }) =>
  <ConversationCodeBlock allowCopy={false}>{children}</ConversationCodeBlock>;

/** Map allowed Markdown nodes to controlled React elements; only link renderers depend on navigation capabilities. */
function components(
  onOpenLink: ((href: string) => void) | undefined,
  allowCopy: boolean,
  onOpenDesign?: (name: string) => void,
  onOpenArtifact?: (artifact: ProjectArtifactCitation) => void,
  onOpenSavedFile?: (reference: string) => void,
): Components {
  return {
    ...STATIC_COMPONENTS,
    pre: allowCopy ? COMPLETE_CODE_BLOCK : PREVIEW_CODE_BLOCK,
    a: ({ node: _node, href, children }) => {
      // ADR-360 step 2: a cited design opens in Design mode, never as a web address.
      const design = href === undefined ? null : DESIGN_LINK.exec(href);
      if (design !== null) {
        return onOpenDesign === undefined
          ? <span className="conversation-markdown__link" role="link" aria-disabled="true">{children}</span>
          : <button type="button" className="conversation-markdown__link" title={`Open Designs/${design[1]} in Design mode`}
            onClick={() => onOpenDesign(design[1]!)}>{children}</button>;
      }
      const artifact = href === undefined ? undefined : conversationArtifactLink(href);
      if (artifact !== undefined) {
        return onOpenArtifact === undefined
          ? <span className="conversation-markdown__link" role="link" aria-disabled="true" title={href}>{children}</span>
          : <button type="button" className="conversation-markdown__link" title="Open project artifact"
            onClick={() => onOpenArtifact(artifact)}>{children}</button>;
      }
      const file = href === undefined ? undefined : parseSavedFileReference(href);
      if (file !== undefined) {
        return onOpenSavedFile === undefined
          ? <span className="conversation-markdown__link" role="link" aria-disabled="true" title={href}>{children}</span>
          : <button type="button" className="conversation-markdown__link" title="Open saved project file"
            onClick={() => onOpenSavedFile(file)}>{children}</button>;
      }
      if (href === undefined || onOpenLink === undefined) {
        return <span className="conversation-markdown__link" role="link" aria-disabled="true" title={href}>{children}</span>;
      }
      return <button type="button" className="conversation-markdown__link" title={href}
        onClick={() => onOpenLink(href)}>{children}</button>;
    },
  };
}

/** Characters a browser may wrap after inside a word, which in a table cell splits dates, IDs and paths ("2026-10-" / "15"). */
const INNER_BREAK = /[-/‐-—]/u;
/** A longer token, such as a link, may still wrap at its hyphens and slashes, so it cannot widen a column without bound. */
const UNBROKEN_TOKEN_MAX = 32;

/** Keep each short hyphenated or slashed token of a table cell on one line; the text itself is unchanged. */
function unbrokenTokens(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return child.split(/(\s+)/u).map((token, index) => token.length <= UNBROKEN_TOKEN_MAX && INNER_BREAK.test(token)
        ? <span key={index} className="conversation-markdown__unbroken">{token}</span>
        : token);
    }
    return isValidElement<{ children?: ReactNode }>(child) && child.props.children !== undefined
      ? cloneElement(child, undefined, unbrokenTokens(child.props.children))
      : child;
  });
}

interface MarkdownNode {
  readonly type?: string;
  readonly value?: unknown;
  readonly url?: string;
  children?: MarkdownNode[];
}

/** ADR-360 step 2: a design cited in text, Designs/<name>, and the internal link it becomes. */
const DESIGN_CITATION = /(?<![\w/])Designs\/([a-z0-9][a-z0-9-]{0,39})/gu;
const DESIGN_LINK = /^orchestra:design\/([a-z0-9][a-z0-9-]{0,39})$/u;

/** Install a Markdown-tree transform that turns each cited design into a link to Design mode. */
function remarkDesignCitations() {
  return (tree: MarkdownNode): void => {
    linkDesignCitations(tree);
  };
}

/** Split text nodes at Designs/<name>, leaving links and code as they are. */
function linkDesignCitations(node: MarkdownNode): void {
  if (node.children === undefined || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text" || typeof child.value !== "string") {
      linkDesignCitations(child);
      return [child];
    }
    const text = child.value;
    const parts: MarkdownNode[] = [];
    let last = 0;
    for (const match of text.matchAll(DESIGN_CITATION)) {
      if (match.index > last) parts.push({ type: "text", value: text.slice(last, match.index) });
      parts.push({ type: "link", url: `orchestra:design/${match[1]!}`, children: [{ type: "text", value: match[0] }] });
      last = match.index + match[0].length;
    }
    if (parts.length === 0) return [child];
    if (last < text.length) parts.push({ type: "text", value: text.slice(last) });
    return parts;
  });
}

/** Install a Markdown-tree transform that displays raw HTML literally rather than interpreting it. */
function remarkRawHtmlAsText() {

  return (tree: MarkdownNode): void => {
    replaceRawHtmlChildren(tree);
  };
}

/** Walk nested Markdown children and replace HTML nodes with plain text nodes. */
function replaceRawHtmlChildren(node: MarkdownNode): void {
  if (node.children === undefined) return;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    if (child.type === "html") {
      node.children[index] = {
        type: "text",
        value: typeof child.value === "string" ? child.value : "",
      };
      continue;
    }
    replaceRawHtmlChildren(child);
  }
}

/** Render code with an explicit copy action only when the source is complete enough for interactive rendering. */
function ConversationCodeBlock({ children, allowCopy }: {
  readonly children: ReactNode;
  readonly allowCopy: boolean;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const text = reactText(children).replace(/\n$/u, "");
  const language =
    isValidElement<{ className?: string }>(children) &&
    typeof children.props.className === "string"
      ? children.props.className.replace(/^language-/u, "")
      : "";

  return (
    <div className="conversation-markdown__code-block">
      <div className="conversation-markdown__code-toolbar">
        <span>{language || "code"}</span>
        {allowCopy && <button
          type="button"
          onClick={() => {
            void copyText(text).then(
              () => setCopyState("copied"),
              () => setCopyState("failed"),
            );
          }}
        >
          {copyState === "copied"
            ? "Copied"
            : copyState === "failed"
              ? "Copy failed"
              : "Copy"}
        </button>}
      </div>
      <pre>{children}</pre>
    </div>
  );
}

/** Admit closed project citations, Design links and credential-free HTTP(S); matching capabilities still own navigation. */
function safeUrl(value: string): string | undefined {
  if (DESIGN_LINK.test(value)) return value;
  if (conversationArtifactLink(value) !== undefined) return value;
  if (parseSavedFileReference(value) !== undefined) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return undefined;
    }
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** Allow a bounded language tag rather than passing arbitrary Markdown classes to the rendered code. */
function languageClass(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const match = /^language-([a-z0-9#+.-]{1,32})$/iu.exec(value);
  return match === null ? undefined : `language-${match[1]!.toLowerCase()}`;
}

/** Replace NUL characters and cap parser input by line and character counts without changing the source used by full-text copying. */
function boundSource(source: string): {
  readonly source: string;
  readonly truncated: boolean;
} {
  const normalized = source.replaceAll("\0", "�");
  const lines = normalized.split(/\r?\n/u);
  const lineBounded =
    lines.length > MAX_SOURCE_LINES
      ? lines.slice(0, MAX_SOURCE_LINES).join("\n")
      : normalized;
  const bounded = lineBounded.slice(0, MAX_SOURCE_CHARACTERS);
  return {
    source: bounded,
    truncated:
      lines.length > MAX_SOURCE_LINES ||
      lineBounded.length > MAX_SOURCE_CHARACTERS,
  };
}

/** Extract copyable text recursively from rendered code children without serializing their markup. */
function reactText(value: ReactNode): string {
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (!isValidElement<{ children?: ReactNode }>(value)) {
    return Children.toArray(value).map(reactText).join("");
  }
  return reactText(value.props.children);
}
