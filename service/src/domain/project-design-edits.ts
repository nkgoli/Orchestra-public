/**
 * ADR-487: exact text edits to an HTML design. An agent names a screen and sends `old_str` → `new_str` replacements for its markup
 * (`edits`), for the design's stylesheet (`cssEdits`), and (ADR-488) pictures for its slots. Edits apply in order to the text as it
 * now stands; each `old_str` occurs there exactly once. The edited design is the next revision only when the scanner accepts it,
 * so an edit is all or nothing. A refusal names where it went wrong, never the text written there. Its exact text is an edit's
 * fence for a single screen. Manager batches and token patches also require the exact revision the Manager saw.
 */
import { PROJECT_DESIGN_HTML_LIMITS } from "./project-design-html.js";
import { PROJECT_DESIGN_LIMITS, ProjectDesignError, parseProjectDesignDocument, type ProjectDesignDocument } from "./project-design.js";
import { fillProjectDesignPictureSlots, parseProjectDesignPictureFills, type ProjectDesignPictureFill } from "./project-design-pictures.js";

/** Per-call limits for markup across all changed screens and separately for the stylesheet. */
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
  readonly screens?: readonly { readonly screen: string; readonly edits: readonly ProjectDesignTextEdit[] }[];
  readonly tokens?: Readonly<Record<string, unknown>> & { readonly colors?: Readonly<Record<string, unknown>> };
}

/** What one edit changed, counted, for the reply. */
export interface ProjectDesignEditCount {
  readonly screen?: string;
  readonly edits: number;
  readonly cssEdits: number;
  readonly pictures: number;
  readonly screens?: number;
  readonly tokens?: number;
}

const SCREEN = /^[a-z0-9][a-z0-9-]{0,39}$/u;

/** Read a sparse patch without filling defaults. The whole-document parser checks every token after merging. */
function tokenFields(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length === 0
    || Object.values(value).some((entry) => entry === null || entry === undefined || (typeof entry === "number" && !Number.isSafeInteger(entry)))) {
    throw new ProjectDesignError("DESIGN_TOKENS_INVALID", `${at}: give only the fields to change`);
  }
  return value as Record<string, unknown>;
}

/** All screens together use one call's markup edit budget. Replacements on a screen belong in one ordered list. */
function screenChanges(value: unknown): NonNullable<ProjectDesignScreenEdit["screens"]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROJECT_DESIGN_LIMITS.screens) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", `screens: 1 to ${PROJECT_DESIGN_LIMITS.screens} entries with screen and edits`);
  }
  const seen = new Set<string>();
  let total = 0;
  return value.map((row: unknown, index) => {
    const at = `screens[${index}]`;
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).sort().join(",") !== "edits,screen") {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${at}: expected { screen, edits }`);
    }
    const { screen, edits: changes } = row as Record<string, unknown>;
    if (typeof screen !== "string" || !SCREEN.test(screen) || seen.has(screen)) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${at}.screen: name each screen id once`);
    }
    seen.add(screen);
    const edits = textEdits(changes, `${at}.edits`, PROJECT_DESIGN_HTML_LIMITS.html);
    total += edits.length;
    if (total > PROJECT_DESIGN_EDIT_LIMITS.edits) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `screens: at most ${PROJECT_DESIGN_EDIT_LIMITS.edits} markup edits in total`);
    }
    return { screen, edits };
  });
}

/** Keep the original single-screen syntax, or change several screens together, with optional shared CSS and tokens. */
export function parseProjectDesignScreenEdit(value: { readonly screen?: unknown; readonly edits?: unknown; readonly cssEdits?: unknown;
  readonly pictures?: unknown; readonly screens?: unknown; readonly tokens?: unknown }): ProjectDesignScreenEdit {
  const screens = value.screens === undefined ? undefined : screenChanges(value.screens);
  const fields = value.tokens === undefined ? undefined : tokenFields(value.tokens, "tokens");
  const tokens = fields?.["colors"] === undefined ? fields : { ...fields, colors: tokenFields(fields["colors"], "tokens.colors") };
  if (screens && (value.screen !== undefined || value.edits !== undefined || value.pictures !== undefined)) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", "screens: omit the single-screen fields screen, edits and pictures");
  }
  const edits = value.edits === undefined ? undefined : textEdits(value.edits, "edits", PROJECT_DESIGN_HTML_LIMITS.html);
  const cssEdits = value.cssEdits === undefined ? undefined : textEdits(value.cssEdits, "cssEdits", PROJECT_DESIGN_HTML_LIMITS.css);
  const pictures = value.pictures === undefined ? undefined : parseProjectDesignPictureFills(value.pictures);
  if (!screens && !tokens && edits === undefined && cssEdits === undefined && pictures === undefined) {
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
    ...(pictures === undefined ? {} : { pictures }), ...(screens === undefined ? {} : { screens }), ...(tokens === undefined ? {} : { tokens }) };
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
 * Merge sparse token updates with the saved look. HTML markup, slots and CSS change on a copy, then the scanner
 * validates the entire result once. Only the single-screen syntax remaps a refusal to the field named screen.
 */
export function editProjectDesignScreen(latest: ProjectDesignDocument, edit: ProjectDesignScreenEdit): ProjectDesignDocument {
  if (latest.format !== "html" && (edit.screen !== undefined || edit.screens || edit.cssEdits)) {
    throw new ProjectDesignError("DESIGN_EDIT_HTML_ONLY", "this design is written in blocks; write its screen whole with design_screen_write");
  }
  const screens = [...latest.screens];
  const changes = edit.screens ?? (edit.screen === undefined ? [] : [{ screen: edit.screen, edits: edit.edits ?? [] }]);
  let index = -1;
  for (const [position, change] of changes.entries()) {
    index = screens.findIndex(({ id }) => id === change.screen);
    const screen = screens[index];
    if (!screen) {
      throw new ProjectDesignError("DESIGN_SCREEN_UNKNOWN", `screen: this design has no screen ${change.screen}; its screens are `
        + latest.screens.map(({ id }) => id).join(", "));
    }
    const at = edit.screens ? `screens[${position}].edits` : "edits";
    const edited = applyTextEdits(screen.html ?? "", change.edits, at, `screen ${screen.id}`);
    screens[index] = { ...screen, html: edit.pictures === undefined ? edited : fillProjectDesignPictureSlots(edited, edit.pictures, screen.id) };
  }
  const tokens = edit.tokens === undefined ? latest.tokens : { ...latest.tokens, ...edit.tokens,
    colors: { ...latest.tokens.colors, ...edit.tokens.colors } };
  const css = edit.cssEdits === undefined ? latest.css : applyTextEdits(latest.css ?? "", edit.cssEdits, "cssEdits", "the stylesheet");
  try {
    return parseProjectDesignDocument({ ...latest, tokens, ...(css === undefined ? {} : { css }), screens });
  } catch (error) {
    if (!(error instanceof ProjectDesignError) || error.detail === undefined || edit.screens || index < 0) throw error;
    const prefix = `screens[${index}]`;
    throw new ProjectDesignError(error.code, error.detail.startsWith(prefix) ? `screen${error.detail.slice(prefix.length)}` : error.detail);
  }
}

/** What an edit changed, counted, for its reply. */
export function projectDesignEditCount(edit: ProjectDesignScreenEdit): ProjectDesignEditCount {
  const { colors, ...fields } = edit.tokens ?? {};
  return { ...(edit.screen === undefined ? {} : { screen: edit.screen }), ...(edit.screens && { screens: edit.screens.length }),
    ...(edit.tokens && { tokens: Object.keys(fields).length + Object.keys(colors ?? {}).length }),
    edits: edit.edits?.length ?? edit.screens?.reduce((n, change) => n + change.edits.length, 0) ?? 0, cssEdits: edit.cssEdits?.length ?? 0,
    pictures: edit.pictures?.length ?? 0 };
}
