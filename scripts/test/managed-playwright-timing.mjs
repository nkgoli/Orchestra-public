/** Opt-in local comparison of authenticated headless Playwright before and after tuning post-action settle.
 * Build the service and prepare its managed runtime first. Generated pages, no agents or provider calls. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launchManagedMcp } from "../../integrations/acp/runtime-host/managed-mcp-launch.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount } from "../../service/dist/domain/index.js";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";

const root = resolve(import.meta.dirname, "../..");
const id = "bundled:playwright";
const temp = await mkdtemp(join(tmpdir(), "orchestra-playwright-timing-"));
const server = createServer((req, res) => {
  if (req.url === "/read") return setTimeout(() => res.end("response-ready"), 420);
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><main>Idle</main><script>
    const state = document.querySelector("main");
    let count = 0;
    addEventListener("keydown", ({key}) => {
      if (key !== "Enter") return;
      state.textContent = "Working";
      state.id = "";
      setTimeout(() => {
        state.id = "ready-" + (++count);
        state.textContent = "Complete-" + count;
      }, 350);
    });
  </script>`);
});

/** Stage the installed modules in the regular package layout and use the prepared Chromium binary. */
async function stage() {
  const manifest = JSON.parse(await readFile(join(root, "app/src-tauri/mcp/launch-manifest.json"), "utf8"));
  const descriptor = manifest.servers[id];
  descriptor.arguments = descriptor.arguments.map(arg => arg.endsWith("/chrome.exe")
    ? arg.replace("$" + "{ROOT}/browser-runtime", join(root, "integrations/acp/browser-runtime/.prepared")) : arg);
  descriptor.arguments.push("--config", join(temp, "config.json"));
  await writeFile(join(temp, "config.json"), JSON.stringify({ browser: { launchOptions: {
    args: ["--disable-gpu", "--disable-webgl", "--disable-accelerated-2d-canvas", "--disable-background-networking"],
  } } }));
  await mkdir(join(temp, "managed-mcp"));
  await writeFile(join(temp, "managed-mcp/launch-manifest.json"), JSON.stringify(manifest));
  for (const file of ["playwright.mjs", "http-auth.mjs"]) {
    const entry = join("browser-runtime", "launchers", file);
    await cp(join(root, "integrations/acp", entry), join(temp, entry));
  }
  for (const module of ["playwright-core", "playwright", "@playwright/mcp"]) {
    const entry = join("node_modules", module);
    await cp(join(root, "integrations/acp/managed-runtime", entry), join(temp, entry), { recursive: true });
  }
}

/** Warm the browser, then time identical calls. Include explicit waits in the whole interaction measurement. */
async function measure(run, settings, probe) {
  const bearerToken = randomBytes(32).toString("hex");
  const session = join(temp, String(run)), workspaceRoot = join(session, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const { child, url } = await launchManagedMcp({ id, bearerToken, runtimeRoot: temp,
    stateRoot: join(session, "state"), temporaryRoot: join(session, "scratch"), hasWorkspaceRoot: true,
    workspaceRoot, ...settings });
  const client = new HttpMcpClient();
  const results = [];
  try {
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    const context = { runtimeSessionId: "fixture", projectId: "test", correlationId: "timing", configurationVersion: 1 };
    const binding = { id, url, runtimeAuthorization: "Bearer " + bearerToken };
    const discovery = await client.discover(binding, context, 1);
    const connection = { ...binding, discovery, enabled: true, revision: 1 };
    async function call(name, args) {
      const result = await client.request(connection, context, "tools/call", { name, arguments: args });
      assert.ok(!result.isError, name);
      return result.content.map(block => block.text).join("\n");
    }
    const evaluate = fn => call("browser_evaluate", { function: fn });
    await call("browser_navigate", { url: "http://127.0.0.1:" + server.address().port + "/" });
    // An immediate request outlives the shorter settle delay. Its response should still arrive before return.
    await evaluate("() => { fetch('/read').then(r=>r.text()).then(value=>window.done=value); }");
    assert.match(await evaluate("() => window.done"), /response-ready/u);
    for (let i = 1; i <= 4; i++) {
      const start = performance.now();
      await call("browser_press_key", { key: "Enter" });
      const afterPress = performance.now();
      if (!probe) await call("browser_wait_for", { text: "Complete-" + i });
      const afterWait = performance.now();
      if (probe) {
        const options = { expected: ["main", "#ready-" + i], waitForMs: 1500 };
        const result = await evaluate("() => orchestraCheck(" + JSON.stringify(options) + ")");
        assert.match(result, /"issueCount":\s*0/u);
      } else {
        assert.match(await evaluate("() => document.querySelector('main').textContent"), new RegExp("Complete-" + i, "u"));
      }
      const end = performance.now();
      results.push({ pressMs: afterPress - start, evaluationMs: end - afterWait, wholeFlowMs: end - start });
    }
    await call("browser_close", {});
    return results;
  } finally {
    await client.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
}

try {
  await stage();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const playwrightSettleMs = limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "playwrightSettleMs");
  const samples = { previous: [], current: [], boundedProbe: [] };
  for (const [i, key] of ["previous", "current", "boundedProbe", "boundedProbe", "current", "previous"].entries()) {
    samples[key].push(...await measure(i, key === "previous" ? {} : { playwrightSettleMs }, key === "boundedProbe"));
  }
  for (const [group, rows] of Object.entries(samples)) {
    const medians = Object.fromEntries(Object.keys(rows[0]).map(key => {
      const sorted = rows.map(r => r[key]).sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return [key, Math.round((sorted[mid - 1] + sorted[mid]) / 2)];
    }));
    process.stdout.write(JSON.stringify({ group, samples: rows.length, medians }) + "\n");
  }
} finally {
  server.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
