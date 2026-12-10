/** FR-RUNTIME-005/008/009: bound provider advertisements while retaining native tool custody and discoverability. */
import assert from "node:assert/strict";
import test from "node:test";
import { createToolCatalogController, installToolCatalogDiscovery } from "../../integrations/acp/runtime-host/opencode-tool-catalog.js";

const DISCOVER = "orchestra_discover_tools";
const CORE = ["read", "shell", "orchestra_notify_completion", "commands_retry_work"];

/** Build native-shaped immutable definitions whose executors must never be reached by catalog preparation. */
function fixture(count = 160) {
  let calls = 0;
  const tool = (name, description = `Inspect fixture resource ${name}.`) => Object.freeze({
    description,
    input: Object.freeze({ type: "object", properties: Object.freeze({ path: Object.freeze({ type: "string" }) }),
      required: Object.freeze(["path"]), additionalProperties: false }),
    execute: () => { calls++; throw new Error("catalog preparation must not execute a tool"); },
  });
  const catalog = Object.fromEntries(CORE.slice(0, count).map(name => [name, tool(name)]));
  for (let index = CORE.length; index < count; index++) {
    const name = `mcp_fixture_action_${String(index - CORE.length).padStart(3, "0")}`;
    catalog[name] = tool(name);
  }
  catalog[DISCOVER] = tool(DISCOVER, "Discover the authorized tools available to this session.");
  return { catalog, get calls() { return calls; } };
}

/** Supply the newly assembled authorized inventory each time, as the native request hook does. */
function prepare(controller, sessionID, catalog) {
  const event = { sessionID, tools: { ...catalog } };
  controller.filter(event);
  return event.tools;
}

/** Read only discovery data; discovery itself never invokes a selected tool. */
async function discover(controller, sessionID, input) {
  const result = await controller.discover(input, { sessionID });
  assert.equal(typeof result.content, "string");
  const body = JSON.parse(result.content);
  assert.ok(Array.isArray(body.tools));
  return body;
}

/** Select one exact native tool identity without depending on fuzzy-search ranking. */
async function choose(controller, sessionID, name) {
  return discover(controller, sessionID, { query: name, names: [name] });
}

test("FR-RUNTIME-005: up to 128 real tools keep their definitions unchanged without a redundant discovery entry", () => {
  for (const count of [0, 1, 127, 128]) {
    const controller = createToolCatalogController();
    const source = fixture(count);
    const advertised = prepare(controller, `boundary-${count}`, source.catalog);
    assert.equal(Object.keys(advertised).length, count);
    assert.equal(DISCOVER in advertised, false);
    for (const [name, definition] of Object.entries(source.catalog)) {
      if (name !== DISCOVER) assert.equal(advertised[name], definition, "native executable definitions retain their identity");
    }
    assert.equal(source.calls, 0);
  }
});

test("FR-RUNTIME-005/008: overflowing catalogs preserve controls and never advertise more than the provider accepts", async () => {
  for (const count of [129, 260, 500]) {
    const controller = createToolCatalogController();
    const source = fixture(count);
    const advertised = prepare(controller, `overflow-${count}`, source.catalog);
    assert.ok(Object.keys(advertised).length <= 128);
    for (const name of [...CORE, DISCOVER]) assert.equal(advertised[name], source.catalog[name]);
    const selected = await discover(controller, `overflow-${count}`, { query: "fixture" });
    assert.ok(selected.tools.length > 0 && selected.tools.length <= 8);
    const next = prepare(controller, `overflow-${count}`, source.catalog);
    assert.ok(Object.keys(next).length <= 128);
    for (const { name, description, parameters } of selected.tools) {
      assert.equal(next[name], source.catalog[name], "discovery selects the original native executor for a later request");
      assert.equal(description, source.catalog[name].description);
      assert.deepEqual(parameters, source.catalog[name].input);
    }
    assert.equal(source.calls, 0, "neither request preparation nor discovery calls selected executors");
  }
});

test("FR-RUNTIME-005: discovery searches names and descriptions with case-insensitive literal tokens and bounded results", async () => {
  const controller = createToolCatalogController();
  const source = fixture();
  const target = "mcp_fixture_action_099";
  source.catalog[target] = Object.freeze({ ...source.catalog[target], description: "Inspect ALPHA invoice receipts." });
  prepare(controller, "search", source.catalog);
  const exact = await discover(controller, "search", { query: "alpha RECEIPTS" });
  assert.deepEqual(exact.tools.map(tool => tool.name), [target]);
  assert.equal((await discover(controller, "search", { query: ".*" })).tools.length, 0, "search text is not executable regular-expression syntax");
  const broad = await discover(controller, "search", { query: "fixture" });
  assert.ok(broad.tools.length <= 8);
  assert.equal(new Set(broad.tools.map(tool => tool.name)).size, broad.tools.length);
  assert.equal(source.calls, 0);
});

test("FR-RUNTIME-008: exact-name selection cannot redirect to a prefix, case variant or unknown tool", async () => {
  const controller = createToolCatalogController();
  const source = fixture();
  const name = "mcp_fixture_action_099";
  prepare(controller, "exact", source.catalog);
  assert.deepEqual((await choose(controller, "exact", name)).tools.map(tool => tool.name), [name]);
  for (const wrong of [name + "_extra", name.toUpperCase(), "mcp_fixture_action_"]) {
    assert.deepEqual((await discover(controller, "exact", { query: "fixture", names: [wrong] })).tools, []);
  }
  assert.equal(source.calls, 0);
});

test("FR-RUNTIME-008: one session's selections never alter another session's native advertisement", async () => {
  const controller = createToolCatalogController();
  const source = fixture();
  const first = "mcp_fixture_action_010", second = "mcp_fixture_action_120";
  prepare(controller, "one", source.catalog); prepare(controller, "two", source.catalog);
  await choose(controller, "one", first); await choose(controller, "two", second);
  const one = prepare(controller, "one", source.catalog), two = prepare(controller, "two", source.catalog);
  assert.equal(one[first], source.catalog[first]); assert.equal(second in one, false);
  assert.equal(two[second], source.catalog[second]); assert.equal(first in two, false);
  assert.equal(source.calls, 0);
});

test("FR-RUNTIME-008: refreshed inventories remove disappeared or newly denied tools from both selection and discovery", async () => {
  const controller = createToolCatalogController();
  const source = fixture();
  const denied = "mcp_fixture_action_099";
  prepare(controller, "refresh", source.catalog);
  await choose(controller, "refresh", denied);
  assert.equal(prepare(controller, "refresh", source.catalog)[denied], source.catalog[denied]);
  const authorized = { ...source.catalog }; delete authorized[denied];
  const refreshed = prepare(controller, "refresh", authorized);
  assert.equal(denied in refreshed, false);
  assert.deepEqual((await choose(controller, "refresh", denied)).tools, []);
  assert.equal(denied in prepare(controller, "refresh", authorized), false);
  prepare(controller, "other-authority", authorized);
  assert.deepEqual((await choose(controller, "other-authority", denied)).tools, []);
  assert.equal(source.calls, 0);
});

test("FR-RUNTIME-005/008: bounded LRU selection evicts old advertisements but every current tool remains discoverable", async () => {
  const controller = createToolCatalogController({ limit: 12 });
  const source = fixture(24);
  const names = Array.from({ length: 8 }, (_, index) => `mcp_fixture_action_${String(index).padStart(3, "0")}`);
  prepare(controller, "lru", source.catalog);
  for (const name of names.slice(0, 7)) await choose(controller, "lru", name);
  let advertised = prepare(controller, "lru", source.catalog);
  assert.equal(Object.keys(advertised).length, 12);
  for (const name of names.slice(0, 7)) assert.equal(advertised[name], source.catalog[name]);
  await choose(controller, "lru", names[0]); await choose(controller, "lru", names[7]);
  advertised = prepare(controller, "lru", source.catalog);
  assert.equal(names[1] in advertised, false, "the least recently selected tool leaves the advertisement");
  for (const name of [names[0], ...names.slice(2)]) assert.equal(advertised[name], source.catalog[name]);
  assert.deepEqual((await choose(controller, "lru", names[1])).tools.map(tool => tool.name), [names[1]]);
  advertised = prepare(controller, "lru", source.catalog);
  assert.equal(advertised[names[1]], source.catalog[names[1]], "an evicted tool can be selected again without a new executor");
  assert.ok(Object.keys(advertised).length <= 12);
  assert.equal(source.calls, 0);
});

test("FR-RUNTIME-008: an unprepared or empty session exposes no inventory and cleanup retires every saved selection", async () => {
  const controller = createToolCatalogController();
  const source = fixture();
  const name = "mcp_fixture_action_010";
  assert.deepEqual((await choose(controller, "unknown", name)).tools, []);
  assert.deepEqual((await discover(controller, undefined, { query: "fixture" })).tools, []);
  prepare(controller, "empty", fixture(0).catalog);
  assert.deepEqual((await choose(controller, "empty", name)).tools, []);
  prepare(controller, "known", source.catalog); await choose(controller, "known", name);
  controller.clear();
  assert.deepEqual((await choose(controller, "known", name)).tools, []);
  const after = prepare(controller, "known", source.catalog);
  assert.equal(name in after, false);
  for (const control of [...CORE, DISCOVER]) assert.equal(after[control], source.catalog[control]);
  assert.equal(source.calls, 0);
});


test("FR-RUNTIME-008/009: native registration covers request kinds, respects Stop and clears session data on cleanup", async () => {
  const hooks = new Map();
  let registration;
  const cleanup = await installToolCatalogDiscovery({
    tool: { transform: async transform => transform({ add: definition => { registration = definition; } }) },
    session: { hook: async (kind, handler) => { assert.equal(hooks.has(kind), false); hooks.set(kind, handler); } },
  });
  assert.equal(registration.name, DISCOVER);
  assert.equal(registration.options.codemode, false, "discovery is an ordinary native tool, never JavaScript execution");
  assert.equal(registration.input.additionalProperties, false);
  assert.deepEqual(registration.input.required, ["query"]);
  assert.deepEqual([...hooks.keys()].sort(), ["compaction", "context", "generate"]);
  const source = fixture();
  source.catalog[DISCOVER] = registration;
  const name = "mcp_fixture_action_010";
  for (const [kind, hook] of hooks) {
    const sessionID = `native-${kind}`;
    const first = { sessionID, tools: { ...source.catalog } };
    await hook(first);
    assert.ok(Object.keys(first.tools).length <= 128);
    assert.equal(name in first.tools, false);
    const stopped = new AbortController(); stopped.abort(new Error("fixture-stop"));
    await assert.rejects(registration.execute({ query: name, names: [name] }, { sessionID, signal: stopped.signal }), /fixture-stop/);
    const afterStop = { sessionID, tools: { ...source.catalog } }; await hook(afterStop);
    assert.equal(name in afterStop.tools, false, "a cancelled discovery cannot change the next request's tools");
    const result = await registration.execute({ query: name, names: [name] }, { sessionID, signal: new AbortController().signal });
    assert.deepEqual(JSON.parse(result.content).tools.map(tool => tool.name), [name]);
    const next = { sessionID, tools: { ...source.catalog } }; await hook(next);
    assert.equal(next.tools[name], source.catalog[name]);
  }
  cleanup();
  const retired = await registration.execute({ query: name, names: [name] }, { sessionID: "native-context" });
  assert.deepEqual(JSON.parse(retired.content).tools, [], "plugin cleanup forgets every native session's catalog and selections");
  assert.equal(source.calls, 0);
});
