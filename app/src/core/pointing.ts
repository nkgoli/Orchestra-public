/**
 * ADR-498 (UI-175): an element the human points at in an HTML design's screen or in the running app's Preview. The service draws the
 * picture and maps its elements; the client shows them and names the one picked in the message box, and the next message carries it to
 * the Agent as context, never authority.
 */
import type { MessagePreviewFocus, PointableElement, PointedElement } from "@orchestra/schemas/wire";

export type { DesignScreenElements, MessagePreviewFocus, PointableElement, PointedElement, PreviewSnapshot } from "@orchestra/schemas/wire";

/** What people call each kind of element, for the message box and the picker's words. */
const ELEMENT_NAMES: Readonly<Record<string, string>> = {
  a: "Link", button: "Button", input: "Field", select: "Choice", textarea: "Text box", img: "Picture", picture: "Picture", svg: "Drawing",
  video: "Video", canvas: "Drawing", h1: "Heading", h2: "Heading", h3: "Heading", h4: "Heading", h5: "Heading", h6: "Heading", p: "Text",
  li: "List item", ul: "List", ol: "List", dl: "List", nav: "Navigation", header: "Header", footer: "Footer", main: "Main area", section: "Section",
  article: "Article", aside: "Side panel", form: "Form", label: "Label", figure: "Figure", figcaption: "Caption", table: "Table", thead: "Table head",
  tbody: "Table body", tr: "Table row", td: "Table cell", th: "Table heading", blockquote: "Quote", pre: "Code", code: "Code", summary: "Summary",
  details: "Details", dialog: "Dialog", span: "Text", div: "Box", small: "Small text", strong: "Bold text", em: "Emphasis", hr: "Divider",
};

/** The element as a person names it: its kind and the first words it shows, such as Button “Sign up”. */
export function pointedElementLabel(element: PointedElement): string {
  const kind = ELEMENT_NAMES[element.tag] ?? element.tag;
  const words = element.text ?? element.label;
  return words === undefined ? kind : `${kind} “${words.length > 40 ? `${words.slice(0, 39)}…` : words}”`;
}

/** The element a message carries: its path, tag, words and label, without where it sat on the picture. */
export function pointedElement(element: PointableElement): PointedElement {
  return { path: element.path, tag: element.tag, ...(element.text === undefined ? {} : { text: element.text }),
    ...(element.label === undefined ? {} : { label: element.label }) };
}

/** ADR-498: the running app's page and element a message about the Preview names. */
export function previewFocus(path: string, element: PointableElement): MessagePreviewFocus {
  return { path, element: pointedElement(element) };
}
