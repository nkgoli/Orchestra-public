/**
 * ADR-387: Code mode's grammars, each loaded only when a file needs it. A language comes from the release-owned language
 * registry's identifier for the file's name, never from its text, and selects only these fixed packaged loaders.
 */
import type { Extension } from "@codemirror/state";
import type { StreamParser } from "@codemirror/language";

/** Wrap a classic stream mode as a language. */
const stream = async <State>(parser: Promise<StreamParser<State>>): Promise<Extension> => {
  const { StreamLanguage } = await import("@codemirror/language");
  return StreamLanguage.define(await parser);
};

const javascript = async (options: { readonly typescript?: boolean; readonly jsx?: boolean }) =>
  (await import("@codemirror/lang-javascript")).javascript(options);

/** Registry identifiers (the Shiki grammar names) mapped to the grammars Code mode edits with. */
const LOADERS: Readonly<Record<string, () => Promise<Extension>>> = {
  javascript: () => javascript({ jsx: true }),
  jsx: () => javascript({ jsx: true }),
  typescript: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  json: async () => (await import("@codemirror/lang-json")).json(),
  jsonc: async () => (await import("@codemirror/lang-json")).json(),
  json5: async () => (await import("@codemirror/lang-json")).json(),
  jsonl: async () => (await import("@codemirror/lang-json")).json(),
  css: async () => (await import("@codemirror/lang-css")).css(),
  scss: () => stream(import("@codemirror/legacy-modes/mode/css").then((mode) => mode.sCSS)),
  less: () => stream(import("@codemirror/legacy-modes/mode/css").then((mode) => mode.less)),
  html: async () => (await import("@codemirror/lang-html")).html(),
  vue: async () => (await import("@codemirror/lang-html")).html(),
  svelte: async () => (await import("@codemirror/lang-html")).html(),
  xml: async () => (await import("@codemirror/lang-xml")).xml(),
  xsl: async () => (await import("@codemirror/lang-xml")).xml(),
  markdown: async () => (await import("@codemirror/lang-markdown")).markdown(),
  mdx: async () => (await import("@codemirror/lang-markdown")).markdown(),
  python: async () => (await import("@codemirror/lang-python")).python(),
  rust: async () => (await import("@codemirror/lang-rust")).rust(),
  c: async () => (await import("@codemirror/lang-cpp")).cpp(),
  cpp: async () => (await import("@codemirror/lang-cpp")).cpp(),
  "objective-c": () => stream(import("@codemirror/legacy-modes/mode/clike").then((mode) => mode.objectiveC)),
  "objective-cpp": () => stream(import("@codemirror/legacy-modes/mode/clike").then((mode) => mode.objectiveCpp)),
  java: async () => (await import("@codemirror/lang-java")).java(),
  go: async () => (await import("@codemirror/lang-go")).go(),
  php: async () => (await import("@codemirror/lang-php")).php(),
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  yaml: async () => (await import("@codemirror/lang-yaml")).yaml(),
  shellscript: () => stream(import("@codemirror/legacy-modes/mode/shell").then((mode) => mode.shell)),
  shellsession: () => stream(import("@codemirror/legacy-modes/mode/shell").then((mode) => mode.shell)),
  powershell: () => stream(import("@codemirror/legacy-modes/mode/powershell").then((mode) => mode.powerShell)),
  toml: () => stream(import("@codemirror/legacy-modes/mode/toml").then((mode) => mode.toml)),
  docker: () => stream(import("@codemirror/legacy-modes/mode/dockerfile").then((mode) => mode.dockerFile)),
  csharp: () => stream(import("@codemirror/legacy-modes/mode/clike").then((mode) => mode.csharp)),
  kotlin: () => stream(import("@codemirror/legacy-modes/mode/clike").then((mode) => mode.kotlin)),
  scala: () => stream(import("@codemirror/legacy-modes/mode/clike").then((mode) => mode.scala)),
  dart: () => stream(import("@codemirror/legacy-modes/mode/clike").then((mode) => mode.dart)),
  ruby: () => stream(import("@codemirror/legacy-modes/mode/ruby").then((mode) => mode.ruby)),
  swift: () => stream(import("@codemirror/legacy-modes/mode/swift").then((mode) => mode.swift)),
  lua: () => stream(import("@codemirror/legacy-modes/mode/lua").then((mode) => mode.lua)),
  perl: () => stream(import("@codemirror/legacy-modes/mode/perl").then((mode) => mode.perl)),
  r: () => stream(import("@codemirror/legacy-modes/mode/r").then((mode) => mode.r)),
  haskell: () => stream(import("@codemirror/legacy-modes/mode/haskell").then((mode) => mode.haskell)),
  erlang: () => stream(import("@codemirror/legacy-modes/mode/erlang").then((mode) => mode.erlang)),
  clojure: () => stream(import("@codemirror/legacy-modes/mode/clojure").then((mode) => mode.clojure)),
  groovy: () => stream(import("@codemirror/legacy-modes/mode/groovy").then((mode) => mode.groovy)),
  ini: () => stream(import("@codemirror/legacy-modes/mode/properties").then((mode) => mode.properties)),
  dotenv: () => stream(import("@codemirror/legacy-modes/mode/properties").then((mode) => mode.properties)),
  properties: () => stream(import("@codemirror/legacy-modes/mode/properties").then((mode) => mode.properties)),
  diff: () => stream(import("@codemirror/legacy-modes/mode/diff").then((mode) => mode.diff)),
  nginx: () => stream(import("@codemirror/legacy-modes/mode/nginx").then((mode) => mode.nginx)),
  proto: () => stream(import("@codemirror/legacy-modes/mode/protobuf").then((mode) => mode.protobuf)),
  julia: () => stream(import("@codemirror/legacy-modes/mode/julia").then((mode) => mode.julia)),
  fsharp: () => stream(import("@codemirror/legacy-modes/mode/mllike").then((mode) => mode.fSharp)),
  ocaml: () => stream(import("@codemirror/legacy-modes/mode/mllike").then((mode) => mode.oCaml)),
  latex: () => stream(import("@codemirror/legacy-modes/mode/stex").then((mode) => mode.stex)),
  cmake: () => stream(import("@codemirror/legacy-modes/mode/cmake").then((mode) => mode.cmake)),
  vb: () => stream(import("@codemirror/legacy-modes/mode/vb").then((mode) => mode.vb)),
  "common-lisp": () => stream(import("@codemirror/legacy-modes/mode/commonlisp").then((mode) => mode.commonLisp)),
  scheme: () => stream(import("@codemirror/legacy-modes/mode/scheme").then((mode) => mode.scheme)),
  fortran: () => stream(import("@codemirror/legacy-modes/mode/fortran").then((mode) => mode.fortran)),
  "fortran-free-form": () => stream(import("@codemirror/legacy-modes/mode/fortran").then((mode) => mode.fortran)),
  "fortran-fixed-form": () => stream(import("@codemirror/legacy-modes/mode/fortran").then((mode) => mode.fortran)),
  pascal: () => stream(import("@codemirror/legacy-modes/mode/pascal").then((mode) => mode.pascal)),
};

/** Every language identifier Code mode has a grammar for. */
export const CODE_EDITOR_LANGUAGES: readonly string[] = Object.freeze(Object.keys(LOADERS));

/** The grammar for a registry identifier, or nothing: the file then shows as plain text. */
export async function loadCodeEditorLanguage(language: string): Promise<Extension | undefined> {
  return Object.hasOwn(LOADERS, language) ? LOADERS[language]!() : undefined;
}

/** A short display name for the status bar. */
export function codeEditorLanguageLabel(language: string): string {
  const labels: Readonly<Record<string, string>> = { javascript: "JavaScript", jsx: "JavaScript JSX", typescript: "TypeScript",
    tsx: "TypeScript JSX", json: "JSON", jsonc: "JSON with comments", css: "CSS", scss: "SCSS", less: "Less", html: "HTML",
    xml: "XML", markdown: "Markdown", python: "Python", rust: "Rust", c: "C", cpp: "C++", java: "Java", go: "Go", php: "PHP",
    sql: "SQL", yaml: "YAML", shellscript: "Shell", powershell: "PowerShell", toml: "TOML", docker: "Dockerfile", csharp: "C#",
    kotlin: "Kotlin", ruby: "Ruby", swift: "Swift", text: "Plain text" };
  return labels[language] ?? (language.length === 0 ? "Plain text" : language.charAt(0).toUpperCase() + language.slice(1));
}
