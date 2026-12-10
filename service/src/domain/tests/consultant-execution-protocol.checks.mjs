/** Check the actual agent instructions and the tools available to each runtime role. */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOrchestraMcpServer } from "../../../../integrations/acp/managed-runtime/public-commentary-server.mjs";
import { buildAgentRoleInstructions } from "../../../dist/domain/agent-role-instructions.js";
import { consultantExecutionInstructions } from "../../../dist/domain/consultant-execution-protocol.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

async function catalog(role) {
  const env = {
    ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
    ORCHESTRA_AGENT_BRIDGE_TOKEN: "test-token",
    ORCHESTRA_AGENT_BRIDGE_ROLE: role,
    ORCHESTRA_MANAGER_COMMANDS: "1",
    ORCHESTRA_MANAGER_SESSION_KIND: "human",
  };
  const saved = Object.keys(env).map(key => [key, process.env[key]]);
  let server;
  try {
    Object.assign(process.env, env);
    server = createOrchestraMcpServer();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const client = new Client({ name: "role-contract", version: "1" });
  const [local, peer] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(peer);
    await client.connect(local);
    return new Map((await client.listTools()).tools.map(tool => [tool.name, tool]));
  } finally {
    await client.close();
    await server.close();
  }
}

export async function verifyContract() {
  await assertContractCase("MCP discovery is read-only and execution is scoped to an execution session", async () => {
    for (const role of ["consultant", "reader", "manager"]) {
      const tools = await catalog(role);
      assert.equal(tools.get("mcp_connections")?.annotations.readOnlyHint, true);
      assert.equal(tools.get("mcp_tools")?.annotations.readOnlyHint, true);
      assert.deepEqual(tools.get("mcp_tools")?.inputSchema.required, ["connectionId"]);
      const call = tools.get("mcp_call");
      if (role === "consultant") {
        assert.equal(call?.annotations.readOnlyHint, false);
        assert.deepEqual(call?.inputSchema.required, ["connectionId", "revision", "name", "arguments"]);
        assert.equal(call.inputSchema.properties.revision.minimum, 1);
      } else {
        assert.equal(call, undefined);
      }
      for (const name of ["notify_completion", "notify_question", "notify_blocked"]) {
        assert.equal(tools.has(name), role === "consultant", name);
      }
    }
  });
  const input = { projectId: "p", agentId: "c", displayName: "Builder", assignedRole: "Engineer", responsibility: "consultant" };
  const lines = consultantExecutionInstructions();
  await assertContractCase("ADR-202/PM-121/125: consultant instructions retain execution obligations without Manager bookkeeping", () => {
    for (const managerName of [undefined, "Maya"]) {
      const settings = { ...input, managerName };
      const after = buildAgentRoleInstructions(settings);
      assert.ok(Buffer.byteLength(after) <= 2048, "the standard consultant role fits within 2 KiB");
      assert.ok(after.includes("Choose output filenames, file count and directory structure yourself"));
      for (const phrase of ["current assigned Task", "acceptance criteria", "artifact policy", "stop condition",
        "Do not create Tasks", "assign peers", "widen scope or close work", "Preserve existing work",
        "selected provider/model", "Stop on stale ownership", "observed checks and evidence",
        "notify_question", "notify_blocked", "Stop after an accepted completion or blocker",
        "@agent", "human-directed Task", "Routine progress needs no tool call"]) assert.ok(after.includes(phrase), phrase);
      assert.doesNotMatch(after, /administratively accepts|Iteration -> Feature|opening acknowledgment|required first action/);
    }
  });
  await assertContractCase("P10CTX-05/ADR-203/FR-RUNTIME-008: consultant instructions distinguish reports from commands", () => {
    const text = lines.join("\n");
    assert.match(text, /Use native tool schemas/u);
    assert.match(text, /Orchestra routes reports to @agent, or to the human/u);
    assert.match(text, /Prose alone does not submit a result/u);
  });
}
