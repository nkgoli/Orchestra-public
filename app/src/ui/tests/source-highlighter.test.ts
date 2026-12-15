/** Checks bundled grammar and alias coverage with exact source preservation and rejects arbitrary module identifiers. */

import { it, expect, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { highlightSource } from "../source-highlighter.js";
import { languageNames, languageAliasNames } from "@shikijs/langs";
import type { LanguageRegistration } from "@shikijs/core";
import {
  resolveSourceLanguage, sourceLanguageForPath, sourceLanguageAliases,
  sourceLanguageFilenames, sourceLanguageExtensions,
} from "../../core/source-language-registry.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

const packageGrammars = import.meta.glob<LanguageRegistration[]>(
  ["../../../../node_modules/@shikijs/langs/dist/*.mjs", "!../../../../node_modules/@shikijs/langs/dist/index.mjs"],
  { import: "default" },
);

const samples = [
  ["css", ".card { color: #fff; }"],
  ["html", "<h1>Orchestra</h1>"],
  ["javascript", "const answer = 42;"],
  ["json", '{"answer":42}'],
  ["jsx", "const card = <Card title=\"Orchestra\" />;"],
  ["markdown", "# Orchestra\n\n**Ready**"],
  ["tsx", "const card: JSX.Element = <Card />;"],
  ["typescript", "const answer: number = 42;"],
  ["xml", "<project ready=\"true\" />"],
  ["rust", 'pub fn main() { let answer: u32 = 42; println!("ready"); }'],
  ["powershell", '$answer = 42; Write-Output "ready" # comment'],
  ["toml", '[package]\nname = "orchestra"\nversion = "1.0"'],
  ["python", 'def answer():\n    return "ready" # comment'],
  ["cpp", '#include <string>\nint main() { return 42; }'],
  ["shellscript", '#!/bin/sh\necho "ready" # comment'],
  ["yaml", 'project:\n  name: "Orchestra"\n  ready: true'],
  ["sql", "SELECT name FROM projects WHERE id = 42;"],
  ["vue", '<script setup>const ready = true</script><template><h1>{{ ready }}</h1></template>'],
] as const;

it("UI-157/NFR-MNT-001: source-highlighter scenario", async () => {
  {
    await assertUICases(samples, "preserves every character while tokenizing %s", async (language, source) => {
        const lines = await highlightSource(source, language);
        const reconstructed = lines
          .map((line) => line.map(({ content }) => content).join(""))
          .join("\n");

        expect(reconstructed).toBe(source);
        expect(new Set(lines.flat().map(({ color }) => color)).size).toBeGreaterThan(1);
      }, { before: [], after: [] });

    await assertUICase("UI-159/160: the packaged Emacs grammar loads locally on demand, retries and shares one alias cache", async () => {
      const { default: grammar } = await import("@shikijs/langs/emacs-lisp");
      const asset = new URL("/assets/emacs-lisp.json-fixture.gz", location.href).href;
      const packed = Uint8Array.from(gzipSync(JSON.stringify(grammar)));
      const read = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(packed));
      // Vite's production plugin replaces this specific grammar module with the asset URL.
      vi.doMock("@shikijs/langs/emacs-lisp", () => ({ default: asset }));
      vi.stubGlobal("fetch", read);
      try {
        expect(sourceLanguageForPath("sample.el")).toBe("emacs-lisp");
        expect(read).not.toHaveBeenCalled();
        const source = "(defun answer () 42)";
        await expect(highlightSource(source, "elisp")).rejects.toThrow("SOURCE_HIGHLIGHT_GRAMMAR_UNAVAILABLE");
        const [first, second] = await Promise.all([highlightSource(source, "emacs-lisp"), highlightSource(source, "elisp")]);
        // Token boundaries can vary on cold regex compilation. Both calls must preserve and color the source.
        for (const lines of [first, second]) {
          expect(lines.flat().map(token => token.content).join("")).toBe(source);
          expect(new Set(lines.flat().map(token => token.color)).size).toBeGreaterThan(1);
        }
        expect(read).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledWith(asset, { mode: "same-origin", credentials: "omit", redirect: "error" });
      } finally {
        vi.unstubAllGlobals();
        vi.doUnmock("@shikijs/langs/emacs-lisp");
      }
    }, { before: [], after: [] });

    await assertUICase("UI-159/160: every bundled grammar and alias is reachable with exact source preservation", async () => {
      expect(languageNames).toHaveLength(253);
      expect(Object.keys(sourceLanguageAliases).sort()).toEqual([...languageAliasNames].sort());
      const source = "orchestra = 42;\n";
      for (const language of [...languageNames, ...languageAliasNames]) {
        const canonical = resolveSourceLanguage(language);
        expect(canonical, language).toBeDefined();
        expect(languageNames, language).toContain(canonical);
        const lines = await highlightSource(source, language);

        expect(lines.map((line) => line.map(({ content }) => content).join("")).join("\n"), language).toBe(source);
      }
      for (const language of languageNames) {
        expect(sourceLanguageForPath(`src/file.${language}`), language).toBe(language);
      }
      for (const [alias, canonical] of Object.entries(sourceLanguageAliases)) {
        const registration = await packageGrammars[`../../../../node_modules/@shikijs/langs/dist/${alias}.mjs`]!();
        expect(registration.at(-1)?.name, alias).toBe(canonical);
      }
      for (const [filename, language] of Object.entries(sourceLanguageFilenames)) {
        expect(sourceLanguageForPath(`src/${filename}`), filename).toBe(language);
        expect(resolveSourceLanguage(language), filename).toBe(language);
      }
      for (const [extension, language] of Object.entries(sourceLanguageExtensions)) {
        expect(sourceLanguageForPath(`src/file.${extension}`), extension).toBe(language);
        expect(resolveSourceLanguage(language), extension).toBe(language);
      }
      for (const path of [".gitignore", ".gitattributes", "README", "file.unknown", "file.constructor", "file.__proto__", "src.rs/file.txt"]) {
        expect(sourceLanguageForPath(path), path).toBe("text");
      }
    }, { before: [], after: [] }, 30_000);

    await assertUICase("UI-159/160: unknown language identifiers cannot select a module or URL", async () => {
      for (const language of ["unknown", "constructor", "__proto__", "../rust", "rust.mjs", "https://example.test/rust", "text"]) {
        expect(resolveSourceLanguage(language)).toBeUndefined();
        await expect(highlightSource("echo unsafe", language)).rejects.toThrow("SOURCE_HIGHLIGHT_LANGUAGE_UNSUPPORTED");
      }
      }, { before: [], after: [] });
  }
}, 120_000);
