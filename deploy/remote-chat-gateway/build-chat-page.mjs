/** ADR-368: build only the phone chat page for the gateway image; the desktop page and its assets stay out of it. */
import { join, resolve } from "node:path";
import process from "node:process";
import { build, loadConfigFromFile } from "vite";
import { pageInputs, singlePageConfig } from "../../scripts/check-app-bundle-budget.mjs";

const root = resolve(import.meta.dirname, "..", "..", "app");
const outDir = resolve(process.argv[2] ?? join(root, "dist-remote-chat"));
const config = (await loadConfigFromFile({ command: "build", mode: "production" }, join(root, "vite.config.ts"), root))?.config;
// The gateway serves chat.html and its assets alone (ADR-345), so the page is built as the budget check builds it.
const page = pageInputs(config).find(([name]) => name === "chat");
if (page === undefined) throw new Error("REMOTE_CHAT_PAGE_MISSING");
await build(singlePageConfig(config, root, page, outDir));
process.stdout.write("Remote chat page built\n");
