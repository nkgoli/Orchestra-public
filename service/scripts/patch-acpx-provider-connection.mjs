/** Apply the version-pinned ACP provider-connection patch while preparing the runtime payload. */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const IMPORT = 'import { providerConnectionEvent as orchestraProviderConnectionEvent } from "../../../orchestra-runtime-host/provider-connection.js";\n';
const ANCHOR = "function statusUpdateEvent(tag, payload) {";
const REPLACEMENT = `${ANCHOR}
\tconst connection = orchestraProviderConnectionEvent(tag, payload);
\tif (connection) return connection;`;

/** One exact, fail-closed packaging patch; installed payloads are never edited. */
export function patchAcpxProviderConnection(source, version) {
  if (version !== "0.13.1") throw new Error("ACPX_CONNECTION_PATCH_VERSION_UNSUPPORTED");
  if (source.split(ANCHOR).length !== 2) throw new Error("ACPX_CONNECTION_PATCH_SOURCE_MISMATCH");
  if (source.startsWith(IMPORT) && source.includes(REPLACEMENT) &&
    source.split("orchestraProviderConnectionEvent").length === 3) return source;
  if (source.includes("orchestraProviderConnectionEvent")) {
    throw new Error("ACPX_CONNECTION_PATCH_SOURCE_MISMATCH");
  }
  return IMPORT + source.replace(ANCHOR, REPLACEMENT);
}

/** Read the staged acpx version and replace its entry only after the exact source patch checks succeed. */
export async function stageAcpxProviderConnectionPatch(runtimeRoot) {
  const packageRoot = join(runtimeRoot, "node_modules", "acpx");
  const { version } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const entry = join(packageRoot, "dist", "runtime.js");
  await writeFile(entry, patchAcpxProviderConnection(await readFile(entry, "utf8"), version), "utf8");
}
