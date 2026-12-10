/** FR-TOOL-001, FR-RUNTIME-005/008, ADR-439: discover a large catalog without exceeding the Chat Completions tool contract. */
export const DISCOVER_TOOLS = "orchestra_discover_tools";
// This is the provider's wire contract, not an execution or user preference limit.
const MAX_PROVIDER_TOOLS = 128;
const SEARCH_PAGE_SIZE = 8;
const SESSION_CACHE_SIZE = 256;

const owns = (value, key) => Object.hasOwn(value, key);
const baseline = (name) => !name.includes("_") || name.startsWith("orchestra_") || name.startsWith("commands_");

/** Only the already authorized outgoing snapshot is searchable; never call or wrap another tool's executor. */
export function createToolCatalogController({ limit = MAX_PROVIDER_TOOLS } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 2 || limit > MAX_PROVIDER_TOOLS)
    throw new Error("OPENCODE_TOOL_CATALOG_LIMIT_INVALID");
  const sessions = new Map();
  return {
    filter(event) {
      if (!event.tools || typeof event.tools !== "object" || Array.isArray(event.tools)) return;
      const entries = Object.entries(event.tools).filter(([name]) => name !== DISCOVER_TOOLS);
      // Small catalogs retain their exact existing native surface and incur no discovery step.
      if (entries.length <= limit) {
        delete event.tools[DISCOVER_TOOLS];
        sessions.delete(event.sessionID);
        return;
      }
      if (typeof event.sessionID !== "string" || !owns(event.tools, DISCOVER_TOOLS)) return;
      const prior = sessions.get(event.sessionID);
      const catalog = new Map(entries.map(([name, tool]) => [name, {
        name, description: typeof tool.description === "string" ? tool.description : "", parameters: tool.input,
      }]));
      // Keep ordinary native and Orchestra lifecycle tools immediately available. Reserve a page
      // even for an unusually large control surface; its remaining tools can be discovered too.
      const pinned = new Set(entries.filter(([name]) => baseline(name))
        .sort(([a], [b]) => Number(b.startsWith("orchestra_")) - Number(a.startsWith("orchestra_")))
        .slice(0, limit - 1 - Math.min(SEARCH_PAGE_SIZE, Math.floor(limit / 2))).map(([name]) => name));
      const slots = limit - pinned.size - 1;
      const selected = (prior?.selected ?? []).filter(name => catalog.has(name) && !pinned.has(name)).slice(-slots);
      sessions.delete(event.sessionID);
      if (sessions.size >= SESSION_CACHE_SIZE) sessions.delete(sessions.keys().next().value);
      sessions.set(event.sessionID, { catalog, pinned, selected, slots });
      const visible = new Set([DISCOVER_TOOLS, ...pinned, ...selected]);
      for (const [name] of entries) if (!visible.has(name)) delete event.tools[name];
    },
    discover(input, context) {
      const state = sessions.get(context.sessionID);
      if (!state) return { content: JSON.stringify({ tools: [], totalMatches: 0,
        note: "There is no deferred tool catalog for this session. Use the tools already listed." }) };
      const query = typeof input?.query === "string" ? input.query.slice(0, 300).toLowerCase().trim() : "";
      const names = Array.isArray(input?.names) ? new Set(input.names.filter(name => typeof name === "string").slice(0, 8)) : undefined;
      const words = query.split(/\s+/u).filter(Boolean);
      const matches = [...state.catalog.values()].filter(tool =>
        names?.size ? names.has(tool.name) : words.every(word => (tool.name + " " + tool.description).toLowerCase().includes(word)));
      matches.sort((a, b) => Number(b.name.toLowerCase() === query) - Number(a.name.toLowerCase() === query) ||
        Number(b.name.toLowerCase().includes(query)) - Number(a.name.toLowerCase().includes(query)) || a.name.localeCompare(b.name));
      const tools = matches.slice(0, Math.min(SEARCH_PAGE_SIZE, state.slots));
      for (const tool of tools) {
        if (state.pinned.has(tool.name)) continue;
        state.selected = [...state.selected.filter(name => name !== tool.name), tool.name].slice(-state.slots);
      }
      return { content: JSON.stringify({ tools, totalMatches: matches.length,
        note: "These tools are selected for the next model request. Call them by their exact names. Narrow the query or supply exact names to find other tools." }) };
    },
    clear() { sessions.clear(); },
  };
}

/** Register native discovery and request projection; canonical execution, permissions and workspace hooks stay in OpenCode. */
export async function installToolCatalogDiscovery(context) {
  const controller = createToolCatalogController();
  await context.tool.transform(editor => editor.add({
    name: DISCOVER_TOOLS,
    description: "Find additional available tools by words in their names or descriptions, or by exact names. Large MCP catalogs are loaded on demand. This returns their input schemas and selects them for your next request; then call the tools normally by their exact names.",
    input: { type: "object", properties: {
      query: { type: "string", maxLength: 300, description: "Words describing the tool, such as playwright screenshot or serena symbol. An empty query lists the first page." },
      names: { type: "array", maxItems: 8, items: { type: "string", maxLength: 256 }, description: "Optional exact tool names to select." },
    }, required: ["query"], additionalProperties: false },
    options: { codemode: false },
    execute: async (input, invocation) => {
      invocation.signal?.throwIfAborted();
      return controller.discover(input, invocation);
    },
  }));
  for (const kind of ["context", "generate", "compaction"])
    await context.session.hook(kind, event => controller.filter(event));
  return () => controller.clear();
}
