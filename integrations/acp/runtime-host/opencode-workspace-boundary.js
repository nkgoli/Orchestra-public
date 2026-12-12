/** Install the admitted-directory guard as an OpenCode pre-tool hook, independent of ACP permission prompts. */
import { createWorkspaceBoundary } from "./workspace-boundary.js";
import { runtimeLimits } from "./runtime-limits.js";
import { installToolCatalogDiscovery } from "./opencode-tool-catalog.js";
import { open } from "node:fs/promises";

/** Read only the host's bounded content-free discovery record, never native credentials or project configuration. */
export async function readMcpToolCounts(file) {
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead === bytes.length) throw new Error("OPENCODE_MCP_COUNTS_INVALID");
    const value = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
    if (value === null || typeof value !== "object" || typeof value.pending !== "boolean" ||
        value.counts === null || typeof value.counts !== "object" || Array.isArray(value.counts) ||
        Object.entries(value.counts).some(([name, count]) => name.length === 0 || !Number.isSafeInteger(count) || count < 0))
      throw new Error("OPENCODE_MCP_COUNTS_INVALID");
    return value;
  } finally { await handle.close(); }
}

/**
 * Connected MCP resources precede V2's debounced tool-registry refresh. Before the first
 * prompt, wait for the positive inventory the host already discovered to reach that
 * registry. Zero-tool and unknown servers impose no guess about what they should expose.
 * This only reads public native state; a degraded server never refuses a turn (ADR-254).
 */
export function createMcpCatalogReady(context, expectedCounts, {
  timeoutMs = runtimeLimits().runtimeStartMs,
  signal,
  warn = () => process.stderr.write("ORCHESTRA_OPENCODE_MCP_CATALOG_DEGRADED\n"),
} = {}) {
  const positive = (counts) => Object.entries(counts).filter(([name, count]) =>
    name.length > 0 && Number.isSafeInteger(count) && count > 0);
  const readExpected = typeof expectedCounts === "function" ? expectedCounts : undefined;
  let expected = readExpected ? undefined : positive(expectedCounts);
  let pending;
  return () => pending ??= expected?.length === 0 || signal?.aborted ? Promise.resolve() : new Promise((resolve) => {
    let ended = false, poll, resume;
    const finish = (degraded = false) => {
      if (ended) return;
      ended = true;
      clearTimeout(deadline);
      clearTimeout(poll);
      signal?.removeEventListener("abort", abort);
      resume?.();
      if (degraded) { try { warn(); } catch { /* A diagnostic cannot gate native tools. */ } }
      resolve();
    };
    const abort = () => finish();
    const deadline = setTimeout(() => finish(true), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    void (async () => {
      while (!ended) {
        if (expected === undefined) {
          const record = await readExpected();
          if (ended) return;
          if (!record.pending) expected = positive(record.counts);
        }
        if (expected !== undefined) {
          if (expected.length === 0) { finish(); return; }
          const [{ data: servers }, tools] = await Promise.all([context.mcp.list(), context.tool.list()]);
          if (ended) return;
          const statuses = new Map(servers.map(({ name, status }) => [name, status.status]));
          const counts = new Map();
          for (const tool of tools) {
            const namespace = tool.options?.namespace;
            if (typeof namespace === "string") counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
          }
          if (expected.every(([name, count]) =>
            ["failed", "disabled", "needs_auth"].includes(statuses.get(name)) ||
            statuses.get(name) === "connected" && counts.get(name.replace(/[^a-zA-Z0-9_-]/gu, "_")) >= count)) {
            finish();
            return;
          }
        }
        // A scheduling interval for state reads, not a readiness delay: every pass
        // checks the actual registry and the existing activation deadline bounds all passes.
        await new Promise((next) => { resume = next; poll = setTimeout(next, 25); });
        resume = undefined;
      }
    })().catch(() => finish(true));
  });
}

/** Register the V2 hooks before tools or shell launches that need no ACP approval. */
export default {
  id: "orchestra.workspace-boundary",
  async setup(context) {
    if (process.env.ORCHESTRA_ACP_ANALYSIS_ONLY === "1") {
      // Guard native tool execution independently of which tools the selected model advertises.
      const deny = async () => { throw new Error("ACP_RUNTIME_ANALYSIS_TOOLS_DISABLED"); };
      await context.tool.hook("execute.before", deny);
      await context.shell.hook("create.before", deny);
      for (const kind of ["context", "generate", "compaction"])
        await context.session.hook(kind, event => {
          for (const name of Object.keys(event.tools ?? {})) delete event.tools[name];
        });
      return;
    }
    const check = createWorkspaceBoundary(
      context.location.directory,
      JSON.parse(
        process.env.ORCHESTRA_ACP_ADDITIONAL_WRITABLE_DIRECTORIES ?? "[]",
      ),
      JSON.parse(
        process.env.ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES ?? "[]",
      ),
      process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS ?? "readOnly",
    );
    if (process.env.ORCHESTRA_ACP_TASK_HELPER === "1") {
      const allowed = new Set(["read", "glob", "grep", "list", ...(process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readWrite"
        ? ["write", "edit", "apply_patch", "multiedit"] : [])]);
      const deny = () => { throw new Error("ACP_RUNTIME_HELPER_OUTSIDE_SCOPE"); };
      await context.tool.hook("execute.before", async event => {
        if (!allowed.has(event.tool)) deny();
        await check(event.tool, event.input);
      });
      await context.shell.hook("create.before", deny);
      for (const kind of ["context", "generate", "compaction"])
        await context.session.hook(kind, event => {
          for (const name of Object.keys(event.tools ?? {})) if (!allowed.has(name)) delete event.tools[name];
        });
      return;
    }
    // V2 defaults MCP to Code Mode. Keep tools directly exposed as in V1;
    // arbitrary JavaScript execution remains denied by the managed configuration.
    // Transforms replay for servers added later through session/new as well.
    await context.mcp.transform((editor) => {
      for (const [name] of editor.list()) {
        editor.update(name, (server) => { server.codemode = false; });
      }
    });
    const clearToolCatalog = await installToolCatalogDiscovery(context);
    const lifetime = new AbortController();
    let expectedCounts = {};
    try {
      const counts = JSON.parse(process.env.ORCHESTRA_OPENCODE_MCP_TOOL_COUNTS ?? "{}");
      if (counts !== null && typeof counts === "object" && !Array.isArray(counts)) expectedCounts = counts;
    } catch { /* An unavailable discovery record leaves native tools usable on their own. */ }
    const countsFile = process.env.ORCHESTRA_OPENCODE_MCP_TOOL_COUNTS_FILE;
    const ready = createMcpCatalogReady(context, countsFile ? () => readMcpToolCounts(countsFile) : expectedCounts,
      { signal: lifetime.signal });
    await context.session.hook("prompt", ready);
    await context.tool.hook("execute.before", async (event) => {
      await check(event.tool, event.input);
      // V2's shell default is no longer set by the former environment flag.
      // Fill only omitted native timeouts so the ACP activity and shell agree;
      // an explicitly requested longer command retains its full allowance.
      if (event.tool === "shell" && event.input !== null && typeof event.input === "object" &&
          !Array.isArray(event.input) && event.input.timeout === undefined) {
        event.input.timeout = runtimeLimits().shellCommandMs;
      }
    });
    // V2's shell hook also runs for launches outside the native bash tool.
    // Check its final working directory before any process starts.
    await context.shell.hook("create.before", async (event) =>
      check("bash", { cwd: event.cwd, command: event.command }));
    return () => { lifetime.abort(); clearToolCatalog(); };
  },
};
