/** Share the exact managed MCP adapter entry list between source digesting and runtime staging. */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

// PM-131: digest and staging use the same sibling files. A new module must not
// accidentally become another path component or an fs.cp options argument.
export const MANAGED_RUNTIME_ENTRY_FILES = Object.freeze([
  "public-commentary-server.mjs",
  "manager-commands.mjs",
  "terminal-notification.mjs",
  "working-set-checkpoint.mjs",
  "project-corpus.mjs",
  "project-memory.mjs",
  "project-trace.mjs",
  "current-task-context.mjs",
  "project-git-upstream.mjs",
  "project-deliberation.mjs",
  "technical-collaboration.mjs",
  "image-generation.mjs",
  "project-diagrams.mjs",
  "project-designs.mjs",
  "engineering-guide.mjs",
  "project-artifacts.mjs",
  "research-run.mjs",
  "desktop-control.mjs",
  "mcp-connections.mjs",
]);

/** Resolve every configured adapter as a sibling under the supplied source directory. */
export function managedRuntimeEntryPaths(source) {
  return MANAGED_RUNTIME_ENTRY_FILES.map((name) => join(source, name));
}

/** Relocate maintained host imports when adapters move from the source sibling to the installed root. */
export async function stageManagedRuntimeEntries(source, target) {
  for (const name of MANAGED_RUNTIME_ENTRY_FILES) {
    const text = await readFile(join(source, name), "utf8");
    const staged = text.replace(/(from\s+["'])\.\.\/runtime-host\//gu, "$1./orchestra-runtime-host/");
    await writeFile(join(target, name), staged, "utf8");
  }
}

/** Import the staged catalog in its installed layout and verify Manager controls without calling a tool. */
export function verifyStagedManagerCatalog(target) {
  const entry = pathToFileURL(join(target, "public-commentary-server.mjs")).href;
  const client = pathToFileURL(join(target, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "client", "index.js")).href;
  const transport = pathToFileURL(join(target, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "inMemory.js")).href;
  const script = `
    const { createOrchestraMcpServer } = await import(process.argv[1]);
    const { Client } = await import(process.argv[2]);
    const { InMemoryTransport } = await import(process.argv[3]);
    const server = createOrchestraMcpServer();
    const client = new Client({ name: "staged-manager-catalog", version: "1" });
    const [upstream, downstream] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(upstream);
      await client.connect(downstream);
      const names = new Set((await client.listTools()).tools.map(tool => tool.name));
      for (const name of ["get_work", "delegate_work", "repair_work", "retry_work", "engineering_guide"]) {
        if (!names.has(name)) throw new Error("MANAGER_CATALOG_TOOL_MISSING");
      }
    } finally { await client.close(); await server.close(); }
  `;
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", script, entry, client, transport], {
      env: { ...process.env, ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "staging-catalog-no-authority",
        ORCHESTRA_AGENT_BRIDGE_ROLE: "manager", ORCHESTRA_MANAGER_COMMANDS: "1" },
      stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
    });
  } catch {
    // Build output must not relay child output or inherited credentials.
    throw new Error("MCP_STAGED_MANAGER_CATALOG_INVALID");
  }
}
