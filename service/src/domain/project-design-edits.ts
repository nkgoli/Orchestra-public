/**
 * ADR-487: exact text edits to an HTML design. An agent names a screen and sends `old_str` → `new_str` replacements for its markup
 * (`edits`), for the design's stylesheet (`cssEdits`), and (ADR-488) pictures for its slots. Edits apply in order to the text as it
 * now stands; each `old_str` occurs there exactly once. The edited design is the next revision only when the scanner accepts it,
 * so an edit is all or nothing. A refusal names where it went wrong, never the text written there. Its exact text is an edit's
 * fence: it applies to the latest revision, and text someone else changed no longer matches.
 */
import { PROJECT_DESIGN_HTML_LIMITS } from "./project-design-html.js";
import { ProjectDesignError, parseProjectDesignDocument, type ProjectDesignDocument } from "./project-design.js";
import { fillProjectDesignPictureSlots, parseProjectDesignPictureFills, type ProjectDesignPictureFill } from "./project-design-pictures.js";

/** How many replacements one call makes in a screen's markup and in the stylesheet. */
export const PROJECT_DESIGN_EDIT_LIMITS = { edits: 64 } as const;

/** One exact replacement: `old_str` as the text holds it now, and what it becomes; an empty `new_str` deletes it. */
export interface ProjectDesignTextEdit {
  readonly old_str: string;
  readonly new_str: string;
}

/** One call's changes: the screen they apply to, replacements in its markup and in the stylesheet, and pictures for its slots. */
export interface ProjectDesignScreenEdit {
  readonly screen?: string;
  readonly edits?: readonly ProjectDesignTextEdit[];
  readonly cssEdits?: readonly ProjectDesignTextEdit[];
  readonly pictures?: readonly ProjectDesignPictureFill[];
}

/** What one edit changed, counted, for the reply. */
export interface ProjectDesignEditCount {
  readonly screen?: string;
  readonly edits: number;
  readonly cssEdits: number;
  readonly pictures: number;
}

const SCREEN = /^[a-z0-9][a-z0-9-]{0,39}$/u;

/** Reads one call's changes: a screen when its markup or slots change, and at least one replacement or picture. */
export function parseProjectDesignScreenEdit(value: { readonly screen?: unknown; readonly edits?: unknown; readonly cssEdits?: unknown;
  readonly pictures?: unknown }): ProjectDesignScreenEdit {
  const edits = value.edits === undefined ? undefined : textEdits(value.edits, "edits", PROJECT_DESIGN_HTML_LIMITS.html);
  const cssEdits = value.cssEdits === undefined ? undefined : textEdits(value.cssEdits, "cssEdits", PROJECT_DESIGN_HTML_LIMITS.css);
  const pictures = value.pictures === undefined ? undefined : parseProjectDesignPictureFills(value.pictures);
  if (edits === undefined && cssEdits === undefined && pictures === undefined) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", "edits, cssEdits or pictures: at least one change");
  }
  const screen = value.screen;
  if (screen !== undefined && (typeof screen !== "string" || !SCREEN.test(screen))) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", "screen: the id of the screen to change, such as home");
  }
  if (screen === undefined && (edits !== undefined || pictures !== undefined)) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", "screen: the id of the screen whose markup or picture slots change");
  }
  return { ...(screen === undefined ? {} : { screen }), ...(edits === undefined ? {} : { edits }), ...(cssEdits === undefined ? {} : { cssEdits }),
    ...(pictures === undefined ? {} : { pictures }) };
}

/** A list of 1 to 64 exact replacements, each an `old_str` that is not empty and a different `new_str`, both within the text's size. */
function textEdits(value: unknown, at: string, largest: number): readonly ProjectDesignTextEdit[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROJECT_DESIGN_EDIT_LIMITS.edits) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${at}: a list of 1 to ${PROJECT_DESIGN_EDIT_LIMITS.edits} replacements, each { old_str, new_str }`);
  }
  return value.map((entry: unknown, index): ProjectDesignTextEdit => {
    const place = `${at}[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || Object.keys(entry).sort().join(",") !== "new_str,old_str") {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}: { old_str, new_str }`);
    }
    const { old_str: before, new_str: after } = entry as Record<string, unknown>;
    if (typeof before !== "string" || before.length === 0 || before.length > largest) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}.old_str: the exact text to replace, 1 to ${largest} characters`);
    }
    if (typeof after !== "string" || after.length > largest) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}.new_str: the text that replaces it, at most ${largest} characters; empty deletes it`);
    }
    if (after === before) throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}.new_str: differs from old_str`);
    return { old_str: before, new_str: after };
  });
}

/** Applies replacements in order, each to the text as the ones before it left it, where its `old_str` occurs exactly once. */
function applyTextEdits(text: string, edits: readonly ProjectDesignTextEdit[], at: string, where: string): string {
  return edits.reduce((current, edit, index) => {
    const first = current.indexOf(edit.old_str);
    if (first < 0) {
      throw new ProjectDesignError("DESIGN_EDIT_NOT_FOUND", `${at}[${index}].old_str: not in ${where} as it now stands`);
    }
    if (current.indexOf(edit.old_str, first + 1) >= 0) {
      let count = 0;
      for (let found = current.indexOf(edit.old_str); found >= 0; found = current.indexOf(edit.old_str, found + 1)) count += 1;
      throw new ProjectDesignError("DESIGN_EDIT_AMBIGUOUS", `${at}[${index}].old_str: occurs ${count} times in ${where}`);
    }
    return `${current.slice(0, first)}${edit.new_str}${current.slice(first + edit.old_str.length)}`;
  }, text);
}

/**
 * Edits the latest revision of an HTML design: the named screen's markup, then its picture slots, then the stylesheet. The result is
 * read again as a whole design, so it is in canonical form and every rule of a design holds; a refusal of the edited screen names it
 * as `screen`.
 */
export function editProjectDesignScreen(latest: ProjectDesignDocument, edit: ProjectDesignScreenEdit): ProjectDesignDocument {
  if (latest.format !== "html") {
    throw new ProjectDesignError("DESIGN_EDIT_HTML_ONLY", "this design is written in blocks; write its screen whole with design_screen_write");
  }
  const index = edit.screen === undefined ? -1 : latest.screens.findIndex(({ id }) => id === edit.screen);
  if (edit.screen !== undefined && index < 0) {
    throw new ProjectDesignError("DESIGN_SCREEN_UNKNOWN", `screen: this design has no screen ${edit.screen}; its screens are `
      + latest.screens.map(({ id }) => id).join(", "));
  }
  const screens = latest.screens.map((screen, at) => {
    if (at !== index) return screen;
    const where = `screen ${screen.id}`;
    const edited = applyTextEdits(screen.html ?? "", edit.edits ?? [], "edits", where);
    return { ...screen, html: edit.pictures === undefined ? edited : fillProjectDesignPictureSlots(edited, edit.pictures, screen.id) };
  });
  const css = edit.cssEdits === undefined ? latest.css : applyTextEdits(latest.css ?? "", edit.cssEdits, "cssEdits", "the stylesheet");
  try {
    return parseProjectDesignDocument({ ...latest, ...(css === undefined ? {} : { css }), screens });
  } catch (error) {
    if (!(error instanceof ProjectDesignError) || error.detail === undefined || index < 0) throw error;
    const prefix = `screens[${index}]`;
    throw new ProjectDesignError(error.code, error.detail.startsWith(prefix) ? `screen${error.detail.slice(prefix.length)}` : error.detail);
  }
}

/** What an edit changed, counted, for its reply. */
export function projectDesignEditCount(edit: ProjectDesignScreenEdit): ProjectDesignEditCount {
  return { ...(edit.screen === undefined ? {} : { screen: edit.screen }), edits: edit.edits?.length ?? 0, cssEdits: edit.cssEdits?.length ?? 0,
    pictures: edit.pictures?.length ?? 0 };
}
