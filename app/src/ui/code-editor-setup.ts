/**
 * ADR-387: Code mode's editor configuration. Editing aids, keys and token classes are fixed here; the view supplies its
 * save and navigation hooks. Colors come from project-code-editor.css, and CodeMirror's own base rules from
 * code-editor-base.css, because the WebView policy refuses the inline rules CodeMirror writes (ADR-028).
 */
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView, crosshairCursor, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars,
  keymap, lineNumbers, rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { gotoLine, highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { tagHighlighter, tags } from "@lezer/highlight";

/** Token classes the stylesheet colors: @lezer/highlight's classHighlighter set, plus functions, tags and attributes. */
export const codeHighlighter = tagHighlighter([
  { tag: tags.link, class: "tok-link" },
  { tag: tags.heading, class: "tok-heading" },
  { tag: tags.emphasis, class: "tok-emphasis" },
  { tag: tags.strong, class: "tok-strong" },
  { tag: tags.keyword, class: "tok-keyword" },
  { tag: [tags.atom, tags.self, tags.null], class: "tok-atom" },
  { tag: tags.bool, class: "tok-bool" },
  { tag: tags.url, class: "tok-url" },
  { tag: tags.labelName, class: "tok-labelName" },
  { tag: tags.inserted, class: "tok-inserted" },
  { tag: tags.deleted, class: "tok-deleted" },
  { tag: tags.literal, class: "tok-literal" },
  { tag: tags.string, class: "tok-string" },
  { tag: tags.number, class: "tok-number" },
  { tag: [tags.regexp, tags.escape, tags.special(tags.string)], class: "tok-string2" },
  { tag: tags.variableName, class: "tok-variableName" },
  { tag: tags.local(tags.variableName), class: "tok-variableName tok-local" },
  { tag: tags.definition(tags.variableName), class: "tok-variableName tok-definition" },
  { tag: [tags.special(tags.variableName), tags.standard(tags.variableName), tags.constant(tags.variableName)], class: "tok-variableName2" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.function(tags.definition(tags.variableName))], class: "tok-function" },
  { tag: tags.definition(tags.propertyName), class: "tok-propertyName tok-definition" },
  { tag: tags.typeName, class: "tok-typeName" },
  { tag: tags.namespace, class: "tok-namespace" },
  { tag: tags.className, class: "tok-className" },
  { tag: tags.macroName, class: "tok-macroName" },
  { tag: tags.propertyName, class: "tok-propertyName" },
  { tag: tags.tagName, class: "tok-tagName" },
  { tag: tags.attributeName, class: "tok-attributeName" },
  { tag: tags.operator, class: "tok-operator" },
  { tag: tags.comment, class: "tok-comment" },
  { tag: tags.meta, class: "tok-meta" },
  { tag: tags.invalid, class: "tok-invalid" },
  { tag: tags.punctuation, class: "tok-punctuation" },
]);

/** What the view does for the keys and clicks it owns; each returns whether it handled the event. */
export interface CodeEditorHooks {
  readonly save: () => boolean;
  readonly definition: (view: EditorView, position?: number) => boolean;
  readonly references: (view: EditorView) => boolean;
  readonly toggleWrap: () => boolean;
}

/** The parts of an editor that change after it is created. */
export interface CodeEditorCompartments {
  readonly language: Compartment;
  readonly wrap: Compartment;
  readonly readOnly: Compartment;
}

/** Fresh compartments for one editor. */
export function codeEditorCompartments(): CodeEditorCompartments {
  return { language: new Compartment(), wrap: new Compartment(), readOnly: new Compartment() };
}

/** How a file is indented, from its own lines: tabs, or the smallest step of spaces (two when nothing says). */
export function detectIndentation(text: string): { readonly unit: string; readonly label: string } {
  let tabs = 0, spaces = 0, step = 0;
  for (const line of text.split(/\r?\n/u, 2_000)) {
    if (line.startsWith("\t")) { tabs += 1; continue; }
    const leading = /^ +(?=\S)/u.exec(line)?.[0].length ?? 0;
    if (leading === 0) continue;
    spaces += 1;
    if (leading >= 2 && (step === 0 || leading < step)) step = leading;
  }
  if (tabs > spaces) return { unit: "\t", label: "Tabs" };
  const width = step === 0 || step > 8 ? 2 : step;
  return { unit: " ".repeat(width), label: `Spaces: ${width}` };
}

/** How the keyboard leaves the editor, where Tab indents. */
export const EDITOR_KEYBOARD_EXIT = "Tab indents. Press Escape, then Tab, to leave the editor.";

/**
 * Code mode's extensions: line numbers, the active line, folding, bracket matching and closing, indentation, several
 * cursors (Alt+click, as in other code editors), undo, find and replace, go to line (Ctrl+G), comment toggling (Ctrl+/),
 * word wrap (Alt+Z), save (Ctrl+S), go to definition (F12 or Ctrl+click) and references (Shift+F12).
 */
export function codeEditorExtensions(options: {
  readonly compartments: CodeEditorCompartments;
  readonly readOnly: boolean;
  readonly indentUnit: string;
  readonly wrapLines: boolean;
  readonly hooks?: () => CodeEditorHooks | undefined;
}): Extension[] {
  const hook = (run: (hooks: CodeEditorHooks, view: EditorView) => boolean) => (view: EditorView): boolean => {
    const hooks = options.hooks?.();
    return hooks === undefined ? false : run(hooks, view);
  };
  return [
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(), drawSelection(), dropCursor(),
    EditorState.allowMultipleSelections.of(true), indentOnInput(), syntaxHighlighting(codeHighlighter), bracketMatching(),
    closeBrackets(), rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(), search({ top: true }),
    EditorView.clickAddsSelectionRange.of((event) => event.altKey),
    EditorState.tabSize.of(4),
    indentUnit.of(options.indentUnit),
    // Tab indents (indentWithTab below); CodeMirror lets Escape, then Tab, move focus on, and the editor says so (WCAG 2.1.2).
    EditorView.contentAttributes.of({ "aria-description": EDITOR_KEYBOARD_EXIT }),
    options.compartments.wrap.of(options.wrapLines ? EditorView.lineWrapping : []),
    options.compartments.language.of([]),
    options.compartments.readOnly.of(readOnlyExtension(options.readOnly)),
    EditorView.domEventHandlers({
      mousedown: (event, view) => {
        if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return false;
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (position === null) return false;
        const handled = options.hooks?.()?.definition(view, position) === true;
        if (handled) event.preventDefault();
        return handled;
      },
    }),
    keymap.of([
      { key: "Mod-s", run: hook((hooks) => hooks.save()), preventDefault: true },
      { key: "F12", run: hook((hooks, view) => hooks.definition(view)) },
      { key: "Shift-F12", run: hook((hooks, view) => hooks.references(view)) },
      { key: "Alt-z", run: hook((hooks) => hooks.toggleWrap()) },
      { key: "Mod-g", run: gotoLine, preventDefault: true },
      ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab,
    ]),
  ];
}

/** Whether the text can change, with the matching accessibility attribute; a reload may switch it. */
export function readOnlyExtension(readOnly: boolean): Extension {
  return [EditorState.readOnly.of(readOnly), EditorView.contentAttributes.of({ "aria-readonly": String(readOnly) })];
}

/** The identifier at a position, or under the main cursor, with its one-based line and the column where it starts. */
export function identifierAt(state: EditorState, position?: number):
  { readonly text: string; readonly line: number; readonly column: number } | undefined {
  const word = state.wordAt(position ?? state.selection.main.head);
  if (word === null) return undefined;
  const text = state.sliceDoc(word.from, word.to);
  if (!/^[\p{L}_$][\p{L}\p{N}_$]{0,127}$/u.test(text)) return undefined;
  const line = state.doc.lineAt(word.from);
  return { text, line: line.number, column: word.from - line.from + 1 };
}

/** What to list references of: a short one-line selection, or the identifier under the main cursor. */
export function referenceQueryAt(state: EditorState): string | undefined {
  const selection = state.selection.main;
  if (selection.empty) return identifierAt(state)?.text;
  const selected = state.sliceDoc(selection.from, selection.to).trim();
  return /^[\p{L}\p{N}_$][\p{L}\p{N}_$.-]{0,127}$/u.test(selected) ? selected : undefined;
}
