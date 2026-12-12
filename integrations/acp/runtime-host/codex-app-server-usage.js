/**
 * ADR-256: stand-in for `codex` that codex-acp launches through CODEX_PATH. It
 * runs the person's installed Codex that the service admitted (ADR-416); for
 * `app-server` it adds MCP tool-call timeouts to thread requests (ADR-262) and keeps each
 * thread's latest running token totals from `thread/tokenUsage/updated` in a
 * host-private JSON file, written before the notification is forwarded so the
 * ACP shim always reads totals at least as new as the usage_update it sees.
 * Only counts are stored — never prompts, output or identifiers beyond the thread. ADR-346: it also switches the
 * project's blocked servers off for each thread, where Codex's own configuration names them; ADR-417 asks Codex's
 * server for that configuration on this same connection.
 */
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import process from "node:process";
import { nativeCodexModelCatalog } from "./model-controls.js";
import { codexSessionModels } from "./codex-session-models.js";
import { recordTokenUsage } from "./adapter-usage.js";
import { blockedMcpServers, codexServerBlocks, withCodexDeveloperInstructions, withCodexMcpToolTimeouts, withCodexWorkspaceAccess } from "./acp-adapter-profiles.js";

// ADR-416: the exact installed executable the service admitted; there is no bundled copy to fall back to.
const codexExecutable = process.env.ORCHESTRA_CODEX_EXECUTABLE;
if (typeof codexExecutable !== "string" || !isAbsolute(codexExecutable)) {
  process.stderr.write("ORCHESTRA_CODEX_EXECUTABLE_REQUIRED\n");
  process.exit(1);
}
const args = process.argv.slice(2);
const usageFile = process.env.ORCHESTRA_ACP_USAGE_FILE;
const appServer = args[0] === "app-server";
const models = codexSessionModels(selectedModel(), (catalog) => {
  const file = process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
  if (!appServer || !file) return;
  try {
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(nativeCodexModelCatalog(catalog)), { mode: 0o600 });
    renameSync(temporary, file);
  } catch { /* Discovery metadata never changes the native protocol stream. */ }
});
const recordUsage = appServer && typeof usageFile === "string" && usageFile.length > 0;
const blocks = codexServerBlocks({ blocked: appServer ? blockedMcpServers(process.env) : [],
  analysisOnly: process.env.ORCHESTRA_ACP_ANALYSIS_ONLY === "1" || process.env.ORCHESTRA_ACP_TASK_HELPER === "1",
  send: (line) => child.stdin.write(`${line}\n`) });
const observe = appServer;
const child = spawn(codexExecutable, args, {
  env: process.env,
  stdio: appServer ? ["pipe", observe ? "pipe" : "inherit", "inherit"] : "inherit",
  windowsHide: true,
});
if (appServer) {
  // ADR-262/329: add MCP timeouts and pin the admitted native workspace policy. ADR-400: carry the standing instructions.
  // ADR-417: a thread request may wait for Codex's answer about its folder; every later line waits behind it.
  let order = Promise.resolve();
  const forward = async (line) => {
    const prepared = withCodexDeveloperInstructions(withCodexWorkspaceAccess(withCodexMcpToolTimeouts(line)));
    let scoped;
    try { scoped = await blocks.toAppServer(prepared); }
    catch (error) {
      if (error.message !== "ACP_RUNTIME_ANALYSIS_MCP_UNAVAILABLE") throw error;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(line).id,
        error: { code: -32000, message: error.message } }) + "\n");
      return;
    }
    child.stdin.write(`${models.toAppServer(scoped)}\n`);
  };
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
    order = order.then(() => forward(line));
  }).on("close", () => { order = order.then(() => child.stdin.end()); });
  child.stdin.on("error", () => undefined);
}
if (observe) {
  const threads = {};
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (incoming) => {
    // ADR-346: a thread Codex refused over a blocked server starts again without the block. ADR-417: the answer to the
    // stand-in's own question stays here.
    const { forward, resend } = blocks.fromAppServer(incoming);
    if (resend !== undefined) { child.stdin.write(`${resend}\n`); return; }
    if (forward === undefined) return;
    const line = models.fromAppServer(forward);
    if (!recordUsage) { process.stdout.write(`${line}\n`); return; }
    const threadId = recordTokenUsage(threads, line);
    if (threadId !== undefined) {
      try {
        const temporary = `${usageFile}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify({ version: 1, threads }), { mode: 0o600 });
        renameSync(temporary, usageFile);
      } catch {
        // Usage evidence never affects the agent's own protocol stream.
      }
    }
    process.stdout.write(`${line}\n`);
  });
}
/** Read only the exact model bound by Orchestra; never infer it from a personal catalog. */
function selectedModel() {
  try { const model = JSON.parse(process.env.CODEX_CONFIG ?? "{}").model; return typeof model === "string" ? model : undefined; }
  catch { return undefined; }
}
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.once("error", () => process.exit(1));
child.once("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
