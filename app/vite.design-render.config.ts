/**
 * ADR-366: the render page, built on its own with relative asset URLs so the service can serve it
 * under any capability path. It is not part of the desktop app's pages or bundle budget. ADR-404: the
 * bundled fonts also build as a stylesheet of their own, `assets/design-fonts.css`, which HTML designs link.
 */

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react()],
  base: "./",
  clearScreen: false,
  build: {
    outDir: "dist-design-render",
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        "design-render": fileURLToPath(new URL("./design-render.html", import.meta.url)),
        "design-fonts": fileURLToPath(new URL("./src/ui/design-fonts.css", import.meta.url)),
      },
      // ADR-404: the fonts' stylesheet keeps one name, so an HTML design's document can link it.
      output: { assetFileNames: (asset) => asset.names.includes("design-fonts.css") ? "assets/design-fonts.css" : "assets/[name]-[hash][extname]" },
    },
    target: ["es2023", "chrome120"],
    sourcemap: false,
    assetsInlineLimit: 0,
    // React, Puck and Design mode's blocks in one module, read once from the machine itself.
    chunkSizeWarningLimit: 900,
  },
});
