/** Lazily load packaged syntax grammars into one shared highlighter; source text and file paths never select arbitrary imports. */
import { createHighlighterCore } from "@shikijs/core";
import type { LanguageRegistration } from "@shikijs/core";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import githubDarkDefault from "@shikijs/themes/github-dark-default";
import { resolveSourceLanguage } from "../core/source-language-registry.js";

const THEME = "github-dark-default";

// Fixed at build time from the pinned dependency. Only a registry-recognized ID
// selects a local lazy loader; project paths and text never become import URLs.
const languageModules = import.meta.glob<LanguageRegistration[] | string>(
  ["../../../node_modules/@shikijs/langs/dist/*.mjs", "!../../../node_modules/@shikijs/langs/dist/index.mjs"],
  { import: "default" },
);

/** Only the production asset plugin returns a URL. Retry failed reads through the ordinary language cache. */
async function readGrammar(entry: LanguageRegistration[] | string): Promise<LanguageRegistration[]> {
  if (typeof entry !== "string") return entry;
  const response = await fetch(entry, { mode: "same-origin", credentials: "omit", redirect: "error" });
  if (!response.ok || !response.body) throw new Error("SOURCE_HIGHLIGHT_GRAMMAR_UNAVAILABLE");
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
}

const highlighter = createHighlighterCore({
  engine: createJavaScriptRegexEngine(),
  langs: [],
  themes: [githubDarkDefault],
});
const languageLoads = new Map<string, Promise<void>>();

/** Text and restricted style fields consumed by React rendering rather than generated HTML. */
export interface HighlightedSourceToken {
  readonly content: string;
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly fontStyle?: number;
}

export type HighlightedSource = readonly (readonly HighlightedSourceToken[])[];

/** Resolve a supported grammar, share concurrent loads and evict failed loads for retry before returning styled text tokens. */
export async function highlightSource(
  content: string,
  language: string,
): Promise<HighlightedSource> {
  const canonical = resolveSourceLanguage(language);
  const loader = canonical === undefined ? undefined :
    languageModules[`../../../node_modules/@shikijs/langs/dist/${canonical}.mjs`];
  if (canonical === undefined || loader === undefined) {
    throw new Error("SOURCE_HIGHLIGHT_LANGUAGE_UNSUPPORTED");
  }

  const instance = await highlighter;
  let loaded = languageLoads.get(canonical);
  if (loaded === undefined) {
    loaded = loader()
      .then(readGrammar)
      .then((registration) => instance.loadLanguage(registration))
      .catch((error: unknown) => {
        languageLoads.delete(canonical);
        throw error;
      });
    languageLoads.set(canonical, loaded);
  }
  await loaded;
  return instance.codeToTokensBase(content, {
    lang: canonical,
    theme: THEME,
  }).map((line) => line.map((token) => ({
    content: token.content,
    ...(token.color === undefined ? {} : { color: token.color }),
    ...(token.bgColor === undefined ? {} : { backgroundColor: token.bgColor }),
    ...(token.fontStyle === undefined ? {} : { fontStyle: token.fontStyle }),
  })));
}
