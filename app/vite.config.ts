/** Configure the loopback development app, packaged PDF and grammar assets and DOM-based UI tests. */

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export default defineConfig({
  plugins: [react(), {
    name: "packaged-emacs-lisp-grammar",
    apply: "build",
    enforce: "pre",
    // The pinned, self-contained grammar is a large JSON string in a JS module.
    // Keep the lazy import, but ship the tables as compressed data for WebView2.
    async load(id) {
      if (!id.endsWith("/@shikijs/langs/dist/emacs-lisp.mjs")) return;
      const { default: grammar } = await import("@shikijs/langs/emacs-lisp");
      const ref = this.emitFile({ type: "asset", name: "emacs-lisp.json.gz", source: gzipSync(JSON.stringify(grammar)) });
      return `export default import.meta.ROLLUP_FILE_URL_${ref};`;
    },
  }, {
    name: "packaged-pdf-support-assets",

    /** Serve only enumerated local PDF.js support files under the development asset prefix. */
    async configureServer(server) {
      const assets = new Map<string, URL>();
      for (const directory of ["cmaps", "standard_fonts", "wasm"]) {
        const root = new URL(`../node_modules/pdfjs-dist/${directory}/`, import.meta.url);
        for (const name of await readdir(root)) assets.set(`/${directory}/${name}`, new URL(name, root));
      }
      server.middlewares.use("/pdfjs/", (request, response, next) => {
        const file = assets.get((request.url ?? "").split("?")[0]!);
        if (file === undefined) { next(); return; }
        void readFile(file).then((bytes) => {
          response.setHeader("Content-Type", file.pathname.endsWith(".js") ? "text/javascript" : "application/octet-stream");
          response.end(bytes);
        }, next);
      });
    },
    // UI-160: ship PDF font/decoder data locally, never fetch a CDN from a project file.
    /** Emit PDF.js maps, fonts and decoder assets into the built app so previews need no CDN. */
    async generateBundle() {
      for (const directory of ["cmaps", "standard_fonts", "wasm"]) {
        const root = new URL(`../node_modules/pdfjs-dist/${directory}/`, import.meta.url);
        for (const name of await readdir(root)) {
          this.emitFile({ type: "asset", fileName: `pdfjs/${directory}/${name}`, source: await readFile(new URL(name, root)) });
        }
      }
    },
  }],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    rolldownOptions: {
      input: {
        app: fileURLToPath(new URL("./index.html", import.meta.url)),
        chat: fileURLToPath(new URL("./chat.html", import.meta.url)),
      },
    },
    target: ["es2023", "chrome120", "safari14"],
    sourcemap: false,
    manifest: true,
    // Keep the named UI-155 character portraits as inspectable image files instead of
    // paying their bytes in every main-bundle load.
    assetsInlineLimit: 0,
  },
  test: {
    environment: "jsdom",
    // UI-167/168 and UI-159/161: layout regressions must inspect authored CSS, not empty import stubs.
    // UI-175: the canvas test reads Design mode's drag rules, and ADR-403's ink on gradients, as written; the canvas's own import stays a stub.
    // ADR-387: the code editor case compares the committed CodeMirror rules as written.
    // ADR-492: the journey case checks that reduced motion stops every looping part of its waiting pictures.
    css: { include: [/(?:chatroom-participants|orchestra|git-diff-view|workspace-appearance|project-folder-selector|remote-chat|chat-image-gallery)\.css(?:\?|$)/u, /design-dnd\.css\?raw$/u, /design-canvas\.css\?raw$/u, /code-editor-base\.css\?raw$/u, /(?:project-journey|journey-overview)\.css\?raw$/u] },
    setupFiles: ["./src/tests/setup-dom.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
