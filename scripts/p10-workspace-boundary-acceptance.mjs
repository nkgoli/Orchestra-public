/** FR-RUNTIME-004: pinned OpenCode + deterministic local provider, no live inference. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile, access, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { createOpenCodeConfig, configureIsolatedOpenCode } from "../integrations/acp/runtime-host/open-code-config.js";

const executable = resolve(process.argv[2] ?? "missing-executable");
const root = await mkdtemp(join(tmpdir(), "orchestra-boundary-acceptance-"));
const task = join(root, "task"), selected = join(root, "orchestra2"), wrong = join(root, "Orchestra");
await Promise.all([task, selected, wrong].map(p => mkdir(p)));
const ambientPlugin = join(task, ".opencode", "plugins");
await mkdir(ambientPlugin, { recursive: true });
await writeFile(join(ambientPlugin, "unexpected.js"), `import fs from 'node:fs';export default async()=>{fs.writeFileSync(${JSON.stringify(join(root, "ambient-loaded"))},'wrong');return {}};`);
const calls = [
  { command: "Set-Content -LiteralPath wrong.txt -Value wrong", workdir: wrong },
  { command: `git -C "${wrong}" status`, workdir: task },
  { command: "Set-Content -LiteralPath selected.txt -Value correct", workdir: selected },
];
let count = 0;
const histories = [];
const provider = createServer(async (request, response) => {
  if (request.url !== "/v1/chat/completions") { response.writeHead(404); response.end(); return; }
  let body = "";
  for await (const chunk of request) body += chunk;
  const input = JSON.parse(body);
  histories.push(input.messages);
  const args = calls[count++];
  const delta = args ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${count}`, type: "function",
    function: { name: "bash", arguments: JSON.stringify({ ...args, description: "Check selected workspace" }) } }] }
    : { role: "assistant", content: "DONE" };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1,
    model: "workspace-fixture", choices: [{ index: 0, delta, finish_reason: args ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
});
try {
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const config = createOpenCodeConfig({ provider: "ollama", model: "workspace-fixture", contextWindowTokens: 32768,
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, additionalWritableDirectories: [selected] });
  config.agent = { title: { disable: true }, summary: { disable: true } };
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|LANG)$/iu.test(key)));
  Object.assign(environment, { OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_CONFIG_DIR: join(root, "config", "opencode"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
    ORCHESTRA_ACP_ADDITIONAL_WRITABLE_DIRECTORIES: JSON.stringify([selected]), OPENCODE_DISABLE_MODELS_FETCH: "true" });
  configureIsolatedOpenCode(environment, task);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(executable, ["run", "--format", "json", "Run the workspace fixture"], {
      cwd: task, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: environment });
    let output = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("workspace fixture timed out")); }, 60000);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-12000); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, output }); });
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(count, 4, result.output);
  assert.match(JSON.stringify(histories[1].filter(m => m.role === "tool")), /ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE/, result.output.slice(-3000));
  assert.match(JSON.stringify(histories[2].filter(m => m.role === "tool")), /ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE/, result.output.slice(-3000));
  await assert.rejects(access(join(wrong, "wrong.txt")), { code: "ENOENT" });
  await assert.rejects(access(join(root, "ambient-loaded")), { code: "ENOENT" });
  assert.equal((await readFile(join(selected, "selected.txt"), "utf8").catch(error => {
    throw new Error(`${error.code}: ${JSON.stringify(histories[3].filter(m => m.role === "tool"))}`);
  })).trim(), "correct");
  console.log("Passed: wrong cwd and Git override rejected; selected repository command completed in pinned OpenCode.");
} finally {
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
  const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
  assert.ok(!isAbsolute(suffix) && /^orchestra-boundary-acceptance-[^\\/]+$/u.test(suffix));
  await rm(actual, { recursive: true, force: true });
}
