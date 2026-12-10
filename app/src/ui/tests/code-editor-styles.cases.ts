/**
 * ADR-387: CodeMirror writes its base rules into <style> elements, which the WebView policy refuses (ADR-028), so the app
 * ships them from code-editor-base.css. This case mounts Code mode's editor with every extension and grammar in a fresh
 * document, reads the rules CodeMirror wrote, maps its generated scope classes to stable selectors and compares them
 * with the committed file. UPDATE_CODE_EDITOR_STYLES=1 with Vitest's update flag writes the file instead
 * (scripts/generate-code-editor-styles.mjs); the case reads it as a raw import, so renderer sources keep no file access.
 */
import committedStylesheet from "../code-editor-base.css?raw";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { gotoLine, openSearchPanel } from "@codemirror/search";
import { foldAll } from "@codemirror/language";
import { expect } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { codeEditorCompartments, codeEditorExtensions } from "../code-editor-setup.js";
import { CODE_EDITOR_LANGUAGES, loadCodeEditorLanguage } from "../code-editor-languages.js";

const HEADER = `/*
 * ADR-387: CodeMirror's base rules for Code mode's editor, generated from the installed @codemirror packages by
 * scripts/generate-code-editor-styles.mjs. Do not edit by hand. CodeMirror writes them into <style> elements, which the
 * WebView policy refuses (ADR-028), so the app ships them here. Its generated scope classes become .cm-editor, :where()
 * keeps each rule's specificity, and its light and dark rules follow the app theme. code-editor-styles.cases.ts fails
 * when the installed library writes other rules.
 */
`;
const SAMPLE = "function render(items) {\n  return items.map((item) => `<li>${item}</li>`);\n}\n";

/** The editor root's generated scope classes. */
function scopeClasses(view: EditorView): string[] {
  return [...view.dom.classList].filter((name) => name.startsWith("ͼ"));
}

/** The one class that tells two editors apart, or a failure that says the library changed how it themes. */
function onlyDifference(from: readonly string[], other: readonly string[], theme: string): string {
  const difference = from.filter((name) => !other.includes(name));
  if (difference.length !== 1) throw new Error(`CodeMirror no longer marks the ${theme} theme with one class; see how it themes now and update this generator`);
  return difference[0]!;
}

/** CodeMirror's base rules as the app ships them, from editors mounted with every extension and grammar Code mode uses. */
export async function generatedCodeEditorStyles(): Promise<string> {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const host = frame.contentDocument!;
  // The test DOM's layout shim (setup-dom.ts) covers the main window; the frame has its own Range.
  const frameRange = (frame.contentWindow as unknown as { readonly Range: typeof Range }).Range.prototype;
  if (typeof frameRange.getClientRects !== "function") {
    frameRange.getClientRects = Range.prototype.getClientRects;
    frameRange.getBoundingClientRect = Range.prototype.getBoundingClientRect;
  }
  const editor = (dark: boolean) => {
    const compartments = codeEditorCompartments();
    const parent = host.body.appendChild(host.createElement("div"));
    const view = new EditorView({ parent, state: EditorState.create({ doc: SAMPLE, extensions: [
      codeEditorExtensions({ compartments, readOnly: false, indentUnit: "  ", wrapLines: false }), EditorView.darkTheme.of(dark),
    ] }) });
    return { compartments, view };
  };
  const light = editor(false), dark = editor(true);
  try {
    const lightId = onlyDifference(scopeClasses(light.view), scopeClasses(dark.view), "light");
    const darkId = onlyDifference(scopeClasses(dark.view), scopeClasses(light.view), "dark");
    for (const language of CODE_EDITOR_LANGUAGES) {
      const extension = await loadCodeEditorLanguage(language);
      if (extension !== undefined) light.view.dispatch({ effects: light.compartments.language.reconfigure(extension) });
    }
    light.view.dispatch({ effects: [light.compartments.wrap.reconfigure(EditorView.lineWrapping),
      light.compartments.readOnly.reconfigure(EditorState.readOnly.of(true))] });
    openSearchPanel(light.view);
    gotoLine(light.view);
    foldAll(light.view);
    // Every other scope class themes the editor root itself, so it reads as the editor.
    const editorIds = new Set([...scopeClasses(light.view), ...scopeClasses(dark.view)].filter((name) => name !== lightId && name !== darkId));
    const written = [...host.head.querySelectorAll("style")].map((style) => style.textContent ?? "").join("\n");
    if (/\.ͼ[0-9a-z]+\.ͼ/u.test(written)) throw new Error("CodeMirror now combines two scope classes in one selector; update this generator");
    const unknown = new Set<string>();
    const rules = written.replace(/\.(ͼ[0-9a-z]+)/gu, (_, name: string) => {
      if (name === lightId) return ':where(:root:not([data-theme="dark"])) .cm-editor';
      if (name === darkId) return ':where(:root[data-theme="dark"]) .cm-editor';
      if (!editorIds.has(name)) unknown.add(name);
      return ".cm-editor";
    });
    if (unknown.size > 0) throw new Error(`CodeMirror styles elements inside the editor with generated classes (${[...unknown].join(", ")}); see where and update this generator`);
    return `${HEADER}${rules.split("\n").map((line) => line.trimEnd()).filter((line) => line.length > 0).join("\n")}\n`;
  } finally {
    light.view.destroy();
    dark.view.destroy();
    frame.remove();
  }
}

/** Runs the generated-rules case: the committed stylesheet is the installed library's, or the update writes it. */
export async function verifyCodeEditorStylesContract(): Promise<void> {
  await assertUICase("ADR-387/UI-176: code-editor-base.css holds the rules the installed CodeMirror writes, mapped to stable selectors", async () => {
    const generated = await generatedCodeEditorStyles();
    expect(generated).toContain(".cm-editor .cm-scroller");
    expect(generated).toContain(':where(:root[data-theme="dark"]) .cm-editor');
    expect(generated).not.toMatch(/ͼ/u);
    if (process.env["UPDATE_CODE_EDITOR_STYLES"] === "1") {
      await expect(generated).toMatchFileSnapshot("../code-editor-base.css");
      return;
    }
    expect(committedStylesheet.replace(/\r\n/gu, "\n"), "code-editor-base.css differs from the installed CodeMirror's rules: run npm run generate:code-editor-styles")
      .toBe(generated);
  }, { before: [], after: [] }, 30_000);
}
