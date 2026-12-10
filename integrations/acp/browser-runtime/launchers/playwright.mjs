/** Launch packaged Playwright MCP with private browser state and no inherited provider credentials. */

import { takeBearerToken, installHttpAuthentication } from "./http-auth.mjs";
import { mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const WINDOWS_ENVIRONMENT = [
  "COMSPEC",
  "PATHEXT",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "WINDIR",
];

/** Retain only OS essentials and direct browser state/download lookup into owned directories. */
export function scrubEnvironment(stateRoot, runtimeRoot) {
  if (!path.isAbsolute(stateRoot) || !path.isAbsolute(runtimeRoot)) {
    throw new Error("PLAYWRIGHT_RUNTIME_PATH_INVALID");
  }
  const inherited = new Map(
    Object.entries(process.env).map(([name, value]) => [name.toUpperCase(), value]),
  );
  for (const name of Object.keys(process.env)) delete process.env[name];
  for (const name of WINDOWS_ENVIRONMENT) {
    const value = inherited.get(name);
    if (value !== undefined) process.env[name] = value;
  }
  const temporaryRoot = path.join(stateRoot, "temp");
  const appDataRoot = path.join(stateRoot, "app-data");
  const localAppDataRoot = path.join(stateRoot, "local-app-data");
  for (const directory of [stateRoot, temporaryRoot, appDataRoot, localAppDataRoot]) {
    mkdirSync(directory, { recursive: true });
  }
  process.env.APPDATA = appDataRoot;
  process.env.HOME = stateRoot;
  process.env.LOCALAPPDATA = localAppDataRoot;
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(
    runtimeRoot,
    "browser-runtime",
    "browsers",
  );
  process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
  process.env.TEMP = temporaryRoot;
  process.env.TMP = temporaryRoot;
  process.env.USERPROFILE = stateRoot;
}

/** Consume the private state argument, then pass the remaining flags unchanged to the bundled CLI. */
export async function main() {
  const token = takeBearerToken();
  installHttpAuthentication(token);
  const stateRoot = path.resolve(requiredArgument(2));
  const runtimeRoot = path.resolve(import.meta.dirname, "..", "..");
  const cliPath = path.join(
    runtimeRoot,
    "node_modules",
    "@playwright",
    "mcp",
    "cli.js",
  );
  scrubEnvironment(stateRoot, runtimeRoot);
  process.argv = [process.execPath, cliPath, ...process.argv.slice(3)];
  await import(pathToFileURL(cliPath).href);
}

/** Reject missing or NUL-bearing launch coordinates before path resolution. */
function requiredArgument(index) {
  const value = process.argv[index];
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error("PLAYWRIGHT_RUNTIME_ARGUMENT_MISSING");
  }
  return value;
}

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  await main();
}
