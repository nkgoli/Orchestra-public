// Verifies ADR-419's adapter: the sign-in entry runs with the installed program and only bounded codes come back.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcpRuntimeHostClientError,
  ManagedAcpAgentSignIn,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run the connector sign-in adapter contracts against a scripted host client. */
export async function verifyContract() {
  const root = await mkdtemp(join(tmpdir(), "orchestra-agent-sign-in-"));
  try {
    const runtimeRoot = join(root, "runtime");
    await mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true });
    await writeFile(join(runtimeRoot, "orchestra-runtime-host", "sign-in.js"), "");
    for (const connector of ["codex-acp", "claude-agent-acp"]) {
      await mkdir(join(runtimeRoot, "node_modules", "@agentclientprotocol", connector, "dist"), { recursive: true });
      await writeFile(join(runtimeRoot, "node_modules", "@agentclientprotocol", connector, "dist", "index.js"), "");
    }
    const program = join(root, "installed-agent");
    await writeFile(program, "");

    /** A host client whose answers the case scripts; requests made while it is closed fail as transport failures. */
    function scripted(answer) {
      const made = [];
      const create = (options) => {
        let closed = false;
        const waiting = new Set();
        const client = {
          options,
          closes: 0,
          requests: [],
          async request(method) {
            client.requests.push(method);
            const result = answer(method);
            if (result !== "wait") return await result;
            return await new Promise((_resolve, reject) => {
              if (closed) { reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true)); return; }
              waiting.add(reject);
            });
          },
          async close() {
            client.closes += 1;
            closed = true;
            for (const reject of waiting) reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true));
            waiting.clear();
          },
          async *events() {},
        };
        made.push(client);
        return client;
      };
      return { made, create };
    }

    /** An adapter over the scripted client with the parent environment a sidecar has. */
    function adapter(createClient, executable = () => program, runStatus) {
      return new ManagedAcpAgentSignIn({
        runtimeRoot, nodeExecutable: process.execPath, dataRoot: join(root, "data"), executable, createClient,
        parentEnvironment: { PATH: "/usr/bin", HOME: root, ORCHESTRA_AGENT_BRIDGE_TOKEN: "bridge-secret", OPENAI_API_KEY: "sk-secret",
          ANTHROPIC_API_KEY: "sk-ant-secret" },
        ...(runStatus === undefined ? {} : { runStatus }),
      });
    }
    const ok = (method) => method === "health" ? { ready: true } : { state: "done" };

    await assertContractCase("ADR-419/ADR-416: Codex signs in through its connector with the installed program and nothing else", async () => {
      const host = scripted(ok);
      await adapter(host.create).signIn("codex-cli", new AbortController().signal);
      const [client] = host.made;
      assert.deepEqual(client.requests, ["health", "auth.signIn"]);
      assert.equal(client.closes, 1, "the entry and its connector stop when the sign-in ends");
      assert.equal(client.options.runtimeEntry, join(runtimeRoot, "orchestra-runtime-host", "sign-in.js"));
      assert.equal(client.options.agent, "codex");
      assert.equal(client.options.supervision, undefined,
        "no kill-on-close job: a browser the connector starts must outlive the sign-in");
      assert.equal(client.options.environment.ORCHESTRA_CODEX_EXECUTABLE, program);
      assert.equal(client.options.environment.ORCHESTRA_ACP_ADAPTER_ENTRY,
        join(runtimeRoot, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"));
      assert.equal(client.options.environment.ORCHESTRA_AGENT_BRIDGE_TOKEN, undefined, "no Orchestra authority reaches the connector");
      assert.equal(client.options.environment.OPENAI_API_KEY, undefined, "no unrelated secret reaches the connector");

      const claude = scripted(ok);
      await adapter(claude.create).signOut("claude-code-cli");
      assert.deepEqual(claude.made[0].requests, ["health", "auth.signOut"]);
      assert.equal(claude.made[0].options.agent, "claude");
      assert.equal(claude.made[0].options.environment.CLAUDE_CODE_EXECUTABLE, program);
      assert.equal(claude.made[0].options.environment.ORCHESTRA_CODEX_EXECUTABLE, undefined);
    });

    await assertContractCase("ADR-419: a missing program or pack, a refusing entry and a stopped sign-in report bounded codes", async () => {
      const unused = scripted(ok);
      await assert.rejects(adapter(unused.create, () => undefined).signIn("codex-cli", new AbortController().signal),
        { name: "AgentSignInError", code: "AGENT_NOT_INSTALLED" });
      await assert.rejects(adapter(unused.create, async () => "relative/agent").signOut("codex-cli"), { code: "AGENT_NOT_INSTALLED" });
      await assert.rejects(adapter(unused.create, async () => { throw new Error("discovery failed"); }).signOut("codex-cli"),
        { code: "AGENT_NOT_INSTALLED" });
      await assert.rejects(adapter(unused.create, () => join(root, "missing-agent")).signOut("codex-cli"), { code: "AGENT_CONNECTOR_FAILED" });
      await assert.rejects(adapter(unused.create).signOut("github-copilot-cli"), { code: "AGENT_SIGN_OUT_UNAVAILABLE" });
      assert.equal(unused.made.length, 0, "nothing starts without the installed program and the pack");

      const cases = [
        [(method) => method === "health" ? { ready: false } : {}, "signIn", "AGENT_CONNECTOR_FAILED"],
        [(method) => method === "health" ? Promise.reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true, "ACP_RUNTIME_HOST_START_TIMEOUT")) : {}, "signIn", "AGENT_CONNECTOR_TIMEOUT"],
        [(method) => method === "health" ? { ready: true } : Promise.reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "AGENT_SIGN_IN_UNAVAILABLE")), "signIn", "AGENT_SIGN_IN_UNAVAILABLE"],
        [(method) => method === "health" ? { ready: true } : Promise.reject(new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false, "METHOD_UNSUPPORTED")), "signIn", "AGENT_CONNECTOR_FAILED"],
        [(method) => method === "health" ? { ready: true } : Promise.reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "AGENT_SIGN_IN_BUSY")), "signIn", "AGENT_SIGN_IN_FAILED"],
        [(method) => method === "health" ? { ready: true } : Promise.reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "AGENT_SIGN_IN_BUSY")), "signOut", "AGENT_SIGN_OUT_FAILED"],
        [(method) => method === "health" ? { ready: true } : Promise.reject(new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true)), "signOut", "AGENT_CONNECTOR_FAILED"],
      ];
      for (const [answer, operation, code] of cases) {
        const host = scripted(answer);
        const run = operation === "signIn" ? adapter(host.create).signIn("codex-cli", new AbortController().signal)
          : adapter(host.create).signOut("codex-cli");
        await assert.rejects(run, { code }, `${operation} reports ${code}`);
        assert.equal(host.made[0].closes > 0, true, "the entry is stopped after every failure");
      }

      for (const [reason, code] of [["cancelled", "AGENT_SIGN_IN_CANCELLED"], ["expired", "AGENT_SIGN_IN_EXPIRED"]]) {
        const host = scripted((method) => method === "health" ? { ready: true } : "wait");
        const controller = new AbortController();
        const run = adapter(host.create).signIn("claude-code-cli", controller.signal);
        while (host.made[0]?.requests.length !== 2) await new Promise((resolve) => setImmediate(resolve));
        controller.abort(reason);
        await assert.rejects(run, { code });
        assert.ok(host.made[0].closes >= 1, "stopping a sign-in stops its entry");
      }
      const early = new AbortController();
      early.abort("cancelled");
      const host = scripted(ok);
      await assert.rejects(adapter(host.create).signIn("codex-cli", early.signal), { code: "AGENT_SIGN_IN_CANCELLED" });
      assert.equal(host.made.length, 0, "a sign-in cancelled before it starts starts nothing");
      assert.throws(() => new ManagedAcpAgentSignIn({ runtimeRoot: "relative", nodeExecutable: process.execPath, dataRoot: root,
        executable: () => program, parentEnvironment: {} }), /AGENT_SIGN_IN_CONFIGURATION_INVALID/);
    });

    await assertContractCase("ADR-496: the Anthropic API account signs in with Claude Code's own Console sign-in in a folder of its own", async () => {
      const apiFolder = join(root, "data", "claude-accounts", "anthropic-api");
      const statuses = [];
      const runStatus = async (executable, environment) => { statuses.push({ executable, environment }); return statuses.length === 1 ? 0 : 1; };
      assert.equal(await adapter(scripted(ok).create, () => program, runStatus).accountStatus("claude-code-cli", "anthropicApi"), "signedOut",
        "an account never signed in on this computer is signed out without running anything");
      assert.equal(statuses.length, 0);

      const host = scripted(ok);
      await adapter(host.create).signIn("claude-code-cli", new AbortController().signal, "anthropicApi");
      const [client] = host.made;
      assert.deepEqual(client.requests, ["health", "auth.signIn"]);
      assert.equal(client.options.agent, "claude");
      assert.equal(client.options.environment.CLAUDE_CONFIG_DIR, apiFolder, "the separate account keeps its own Claude Code folder");
      assert.equal(client.options.environment.ORCHESTRA_ACP_SIGN_IN_ACCOUNT, "anthropicApi");
      assert.equal(client.options.environment.CLAUDE_CODE_EXECUTABLE, program);
      assert.equal(client.options.environment.ANTHROPIC_API_KEY, undefined, "no key reaches Claude Code from Orchestra");
      assert.equal(client.options.stateDir, join(root, "data", "acp-runtime", "sign-in", "claude-api", "state"));

      const status = adapter(scripted(ok).create, () => program, runStatus);
      assert.equal(await status.accountStatus("claude-code-cli", "anthropicApi"), "signedIn", "exit 0 is signed in");
      assert.equal(await status.accountStatus("claude-code-cli", "anthropicApi"), "signedOut", "exit 1 is signed out");
      assert.equal(statuses[0].executable, program);
      assert.equal(statuses[0].environment.CLAUDE_CONFIG_DIR, apiFolder);
      assert.equal(statuses[0].environment.ANTHROPIC_API_KEY, undefined);
      assert.equal(statuses[0].environment.ORCHESTRA_AGENT_BRIDGE_TOKEN, undefined);
      assert.equal(await adapter(scripted(ok).create, () => program, async () => null).accountStatus("claude-code-cli", "anthropicApi"),
        undefined, "an unreadable answer is unknown");
      assert.equal(await adapter(scripted(ok).create, () => program, async () => 0).accountStatus("codex-cli", "anthropicApi"), undefined);

      const unused = scripted(ok);
      await assert.rejects(adapter(unused.create).signIn("codex-cli", new AbortController().signal, "anthropicApi"),
        { code: "AGENT_SIGN_IN_UNAVAILABLE" });
      await assert.rejects(adapter(unused.create).signOut("codex-cli", "anthropicApi"), { code: "AGENT_SIGN_OUT_UNAVAILABLE" });
      assert.equal(unused.made.length, 0, "Codex has no Anthropic account");

      const out = scripted(ok);
      await adapter(out.create).signOut("claude-code-cli", "anthropicApi");
      assert.deepEqual(out.made[0].requests, ["health", "auth.signOut"]);
      assert.equal(out.made[0].options.environment.CLAUDE_CONFIG_DIR, apiFolder, "sign-out reaches only the separate account");
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
