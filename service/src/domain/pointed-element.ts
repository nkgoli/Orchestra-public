/**
 * ADR-498: an element the human pointed at, in a design's screen or in the running app's Preview, named so the Agent can find it: its
 * place in the page as a path of tags from the body (a tag repeated among its siblings carries its position), its tag, and the words and
 * label it shows. It is context for the Agent, never authority, and it holds no address, markup, style or picture.
 */

/** One pointed element as a message carries it. */
export interface ProjectPointedElement {
  /** Such as `main > section:nth-of-type(2) > button`. */
  readonly path: string;
  readonly tag: string;
  /** Up to 120 characters of the words it shows, on one line. */
  readonly text?: string;
  /** Its aria-label, alt, title or placeholder, up to 120 characters on one line. */
  readonly label?: string;
}

/** ADR-498: the running app's page the human had in view in the Preview, and the element they pointed at in it. */
export interface ProjectPreviewFocus {
  /** The page's address inside the Preview, such as `/settings`; the Preview's session capability is never part of it. */
  readonly path: string;
  readonly element: ProjectPointedElement;
}

/** At most this many characters of a pointed element's path. */
export const POINTED_ELEMENT_PATH_CHARACTERS = 400;
/** At most this many characters of the words or label a pointed element shows. */
export const POINTED_ELEMENT_WORDS = 120;
/** At most this many characters of a Preview page's address. */
export const PREVIEW_FOCUS_PATH_CHARACTERS = 200;

const STEP = "[a-z][a-z0-9-]{0,31}(?::nth-of-type\\([1-9][0-9]{0,3}\\))?";
const ELEMENT_PATH = new RegExp(`^${STEP}(?: > ${STEP}){0,63}$`, "u");
const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/u;
const ELEMENT_WORDS = /^\S(?:[^\u0000-\u001f\u007f\u2028\u2029]*\S)?$/u;
/** A page's path inside the Preview: no scheme, host, query or fragment. */
const PAGE_PATH = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,199}$/u;

/** Refuses a pointed element or Preview focus that is not exactly its documented shape. */
export class PointedElementError extends Error {
  override readonly name = "PointedElementError";

  /** Carries the stable reason code. */
  constructor(readonly code: "POINTED_ELEMENT_INVALID" | "PREVIEW_FOCUS_INVALID") {
    super(code);
  }
}

/** Reads a pointed element: exactly these fields, its path ending at its own tag, its words on one line. */
export function parseProjectPointedElement(value: unknown): ProjectPointedElement {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new PointedElementError("POINTED_ELEMENT_INVALID");
  const record = value as Readonly<Record<string, unknown>>;
  const { path, tag, text, label } = record;
  if (Object.keys(record).some((key) => !["path", "tag", "text", "label"].includes(key))
    || typeof path !== "string" || path.length > POINTED_ELEMENT_PATH_CHARACTERS || !ELEMENT_PATH.test(path)
    || typeof tag !== "string" || !ELEMENT_TAG.test(tag) || path.split(" > ").at(-1)!.replace(/:nth-of-type\(\d+\)$/u, "") !== tag
    || !optionalWords(text) || !optionalWords(label)) throw new PointedElementError("POINTED_ELEMENT_INVALID");
  return { path, tag, ...(text === undefined ? {} : { text: text as string }), ...(label === undefined ? {} : { label: label as string }) };
}

/** Reads a message's Preview focus: the page's path inside the Preview and the element pointed at there. */
export function parseProjectPreviewFocus(value: unknown): ProjectPreviewFocus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new PointedElementError("PREVIEW_FOCUS_INVALID");
  const record = value as Readonly<Record<string, unknown>>;
  if (Object.keys(record).some((key) => !["path", "element"].includes(key)) || typeof record.path !== "string" || !PAGE_PATH.test(record.path)
    || record.path.includes("/../") || record.path.endsWith("/..")) throw new PointedElementError("PREVIEW_FOCUS_INVALID");
  return { path: record.path, element: parseProjectPointedElement(record.element) };
}

/** How the Agent reads a pointed element in one line: its tag, its words or label, and its path. */
export function pointedElementNote(element: ProjectPointedElement): string {
  const shown = element.text ?? element.label;
  return `the ${element.tag} element${shown === undefined ? "" : ` “${shown}”`} at \`${element.path}\``;
}

/** Undefined, or one line of shown words within the bound. */
function optionalWords(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length <= POINTED_ELEMENT_WORDS && ELEMENT_WORDS.test(value));
}
