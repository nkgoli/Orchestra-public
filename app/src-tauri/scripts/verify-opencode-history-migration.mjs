/** FR-RUNTIME-005/008: provider-free native acceptance of retained V1→V2 ACP history.
 * Usage: node verify-opencode-history-migration.mjs <v1-executable> <v2-executable> [runtime-host-directory]
 * Creates only an isolated temporary database/workspace and loopback fixture provider. No production records are read.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const [v1Argument, v2Argument, hostArgument] = process.argv.slice(2);
assert.ok(v1Argument && v2Argument && process.argv.length <= 5,
  "Usage: node verify-opencode-history-migration.mjs <v1-executable> <v2-executable> [runtime-host-directory]");
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const host = hostArgument ? resolve(hostArgument) : join(repository, "integrations", "acp", "runtime-host");
const { createOpenCodeConfig } = await import(pathToFileURL(join(host, "open-code-config.js")).href);
const { openCodeMigrationRequired } = await import(pathToFileURL(join(host, "open-code-migration.js")).href);
const root = await mkdtemp(join(tmpdir(), "orchestra-native-history-"));
const cwd = join(root, "workspace");
await mkdir(cwd);
execFileSync("git", ["init", "--quiet", cwd], { windowsHide: true });
const marker = "ORCHESTRA_NATIVE_HISTORY_FIXTURE_A017";
const records = [], children = [];
let providerCalls = 0, resumed = false, nextPromptRetained = false;
const server = createServer(async (request, response) => {
  let text = "";
  for await (const part of request) {
    text += part;
    if (Buffer.byteLength(text) > 4 * 1024 * 1024) { response.writeHead(413).end(); return; }
  }
  if (request.url?.includes("models")) {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
    return;
  }
  const input = text ? JSON.parse(text) : {};
  providerCalls++;
  if (resumed) nextPromptRetained = JSON.stringify(input.messages ?? []).includes(marker);
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const base = { id: `fixture-${providerCalls}`, object: "chat.completion.chunk", created: 1, model: "fixture-model" };
  for (const chunk of [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Fixture history retained." }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } },
  ]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
const hostVariables = ["APPDATA", "COMSPEC", "HOME", "LOCALAPPDATA", "PATH", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES",
  "PROGRAMFILES(X86)", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR"];
const environment = {
  ...Object.fromEntries(hostVariables.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
  XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_CONFIG_HOME: join(root, "config"),
  XDG_STATE_HOME: join(root, "state"), OPENCODE_CONFIG_DIR: join(root, "config", "opencode"),
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true", OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
  OPENCODE_DISABLE_CLAUDE_CODE: "true", OPENCODE_MODELS_URL: baseURL + "/models", OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
};
const dbFile = join(root, "data", "opencode", "opencode.db");
const legacyConfig = { $schema: "https://opencode.ai/config.json", autoupdate: false, share: "disabled",
  model: "custom/fixture-model", small_model: "custom/fixture-model", plugin: [],
  provider: { custom: { npm: "@ai-sdk/openai-compatible", name: "Fixture", options: { baseURL, apiKey: "fixture-local-only" },
    models: { "fixture-model": { name: "fixture-model", limit: { context: 32000, output: 1024 } } } } } };

function native(executable, config, viaShim = false) {
  const child = spawn(viaShim ? process.execPath : executable,
    viaShim ? [join(host, "acp-adapter-shim.js"), "opencode", executable, "acp"] : ["acp"],
    { cwd, env: { ...environment, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  children.push(child);
  const waits = new Map(), updates = [];
  let sequence = 0;
  child.stderr.resume();
  const closed = new Promise(resolve => child.once("close", resolve));
  child.on("error", () => { for (const pending of waits.values()) pending.reject(new Error("NATIVE_FIXTURE_START_FAILED")); });
  createInterface({ input: child.stdout }).on("line", line => {
    let frame; try { frame = JSON.parse(line); } catch { return; }
    if (frame.method === "session/update") updates.push(frame.params?.update);
    if (frame.method && frame.id !== undefined) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\n");
    if (!waits.has(frame.id)) return;
    const pending = waits.get(frame.id); waits.delete(frame.id); clearTimeout(pending.timer);
    frame.error ? pending.reject(new Error("NATIVE_FIXTURE_RPC_FAILED")) : pending.resolve(frame.result);
  });
  return { updates,
    request(method, params) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waits.delete(id); reject(new Error("NATIVE_FIXTURE_RPC_TIMEOUT")); }, 40_000);
        waits.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async close() {
      child.stdin.end();
      if (child.exitCode !== null) return;
      let timer;
      const expired = new Promise(resolve => { timer = setTimeout(() => resolve(true), 2500); });
      if (await Promise.race([closed.then(() => false), expired])) { child.kill(); await closed; }
      clearTimeout(timer);
    },
  };
}
function stats() {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','message','part','session_v2','session_message','kv')").all().map(row => row.name);
    const counts = Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n]));
    const proof = tables.includes("kv") ? JSON.parse(db.prepare("SELECT value FROM kv WHERE key='migration.v1-v2'").get()?.value ?? "null") : undefined;
    return { counts, migrationCompleted: proof?.phase === "completed" };
  } finally { db.close(); }
}
function seedHistory(sessionId) {
  const db = new DatabaseSync(dbFile);
  try {
    const tables = ["session", "message", "part"];
    const originals = Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
    const inserts = Object.fromEntries(tables.map(table => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
      return [table, { columns, insert: db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`) }];
    }));
    db.exec("BEGIN");
    for (let index = 0; index < 500; index++) {
      const suffix = `-fixture-${index}`;
      const ids = new Map([[sessionId, `ses_zzzz-fixture-${String(index).padStart(6, "0")}`],
        ...originals.message.map(row => [row.id, row.id + suffix]), ...originals.part.map(row => [row.id, row.id + suffix])]);
      for (const table of tables) for (const row of originals[table]) inserts[table].insert.run(...inserts[table].columns.map(column => {
        let value = row[column];
        if (typeof value === "string") { for (const [before, after] of ids) value = value.replaceAll(before, after); if (column === "slug") value += suffix; }
        return value;
      }));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}
const initialize = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true, session: { compaction: {} } },
  clientInfo: { name: "orchestra-native-history-fixture", version: "1" } };
try {
  const legacy = native(resolve(v1Argument), legacyConfig);
  const v1 = await legacy.request("initialize", initialize);
  const session = await legacy.request("session/new", { cwd, mcpServers: [] });
  await legacy.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: `Remember this fixture marker: ${marker}. Reply briefly.` }] });
  await legacy.close();
  seedHistory(session.sessionId);
  const before = stats();
  assert.equal(before.counts.session, 501);
  records.push({ phase: "v1-history", version: v1.agentInfo?.version, ...before });
  assert.equal(await openCodeMigrationRequired(environment), true);
  const config = createOpenCodeConfig({ provider: "custom", model: "fixture-model", baseUrl: baseURL,
    contextWindowTokens: 32000, maxOutputTokens: 1024, routeToken: "provider-adapter-11111111-1111-4111-8111-111111111111" });
  config.plugins = [];
  resumed = true;
  const fresh = native(resolve(v2Argument), config, true), started = performance.now();
  const v2 = await fresh.request("initialize", initialize);
  await fresh.request("session/load", { sessionId: session.sessionId, cwd, mcpServers: [] });
  assert.equal(JSON.stringify(fresh.updates).includes(marker), true, "the first retained load replays original history");
  const after = stats();
  assert.equal(after.migrationCompleted, true);
  assert.equal(after.counts.session_v2, before.counts.session);
  for (const table of ["session", "message", "part"]) assert.equal(after.counts[table], before.counts[table], `legacy ${table} is retained`);
  records.push({ phase: "first-v2-load", version: v2.agentInfo?.version, elapsedMs: Math.round(performance.now() - started), historyRetained: true, ...after });
  await fresh.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Reply briefly using the retained fixture history." }] });
  assert.equal(nextPromptRetained, true, "the actual provider request retains the V1 history");
  await fresh.close();
  assert.equal(await openCodeMigrationRequired(environment), false, "the native completion proof avoids another preflight coldstart");
  const warm = native(resolve(v2Argument), config, true);
  await warm.request("initialize", initialize);
  await warm.request("session/load", { sessionId: session.sessionId, cwd, mcpServers: [] });
  assert.equal(JSON.stringify(warm.updates).includes(marker), true);
  assert.equal(stats().counts.session_v2, 501, "warm startup does not duplicate sessions");
  await warm.close();
  records.push({ phase: "warm-v2-load", historyRetained: true, skipsMigrationPreflight: true, providerCalls });
  console.log(JSON.stringify({ status: "passed", records }));
} finally {
  for (const child of children) if (child.exitCode === null) { child.stdin.end(); child.kill(); }
  await new Promise(resolve => server.close(resolve));
  await writeFile(join(root, "qualification.json"), JSON.stringify({ records, nextPromptRetained, providerCalls }, null, 2));
}
