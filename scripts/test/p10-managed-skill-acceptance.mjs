/** FR-RUNTIME-004/009: pinned OpenCode skill discovery, deterministic provider, no live inference. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { createOpenCodeConfig, configureIsolatedOpenCode } from "../../integrations/acp/runtime-host/open-code-config.js";
import { installOrchestraAgentSkills, ORCHESTRA_AGENT_SKILLS } from "../../service/dist/infrastructure/runtime/orchestra-agent-skills.js";

const executable = resolve(process.argv[2] ?? "missing-executable");
const root = await mkdtemp(join(tmpdir(), "orchestra-skill-acceptance-")), task = join(root, "task");
await mkdir(task);
await installOrchestraAgentSkills(task);
const ambient = join(task, ".opencode", "skills", "ambient-sentinel");
await mkdir(ambient, { recursive: true });
await writeFile(join(ambient, "SKILL.md"), "---\nname: ambient-sentinel\ndescription: Must not load automatically\n---\nUNEXPECTED_AMBIENT_SKILL\n");
let count = 0;
const histories = [], toolDescriptions = [];
const provider = createServer(async (request, response) => {
  if (request.url !== "/v1/chat/completions") { response.writeHead(404); response.end(); return; }
  let body = ""; for await (const chunk of request) body += chunk;
  const input = JSON.parse(body); histories.push(input.messages); toolDescriptions.push(input.tools);
  const first = count++ === 0;
  const delta = first ? { role: "assistant", tool_calls: [{ index: 0, id: "call-skill", type: "function",
    function: { name: "skill", arguments: JSON.stringify({ name: "windows-mcp" }) } }] }
    : { role: "assistant", content: "DONE" };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1,
    model: "skill-fixture", choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
});
try {
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const config = createOpenCodeConfig({ provider: "ollama", model: "skill-fixture", contextWindowTokens: 32768,
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1` });
  config.agent = { title: { disable: true }, summary: { disable: true } };
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|LANG)$/iu.test(key)));
  Object.assign(environment, { OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_CONFIG_DIR: join(root, "config", "opencode"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_DISABLE_MODELS_FETCH: "true",
    ORCHESTRA_ACP_SKILL_PATHS: JSON.stringify(ORCHESTRA_AGENT_SKILLS.map(s => join(task, ".agents", "skills", s.name))) });
  configureIsolatedOpenCode(environment, task);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(executable, ["run", "--format", "json", "Load the Windows MCP skill"], {
      cwd: task, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: environment });
    let output = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("skill fixture timed out")); }, 60000);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-12000); });
    child.on("close", code => { clearTimeout(timer); resolve({ code, output }); });
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(count, 2, result.output);
  assert.ok(toolDescriptions[0].some(t => t.function?.name === "skill"));
  const catalog = JSON.stringify(histories[0].filter(m => m.role === "system"));
  assert.match(catalog, /windows-mcp/);
  assert.doesNotMatch(catalog, /ambient-sentinel/);
  const loaded = JSON.stringify(histories[1].filter(m => m.role === "tool"));
  assert.match(loaded, /# Windows MCP/);
  assert.doesNotMatch(loaded, /not found|UNEXPECTED_AMBIENT_SKILL/);
  console.log("Passed: pinned OpenCode discovers and loads the managed windows-mcp skill; ambient skills remain disabled.");
} finally {
  provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
  assert.ok(!isAbsolute(suffix) && /^orchestra-skill-acceptance-[^\\/]+$/u.test(suffix));
  await rm(actual, { recursive: true, force: true });
}
