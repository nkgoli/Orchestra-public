/** Checks capability discovery against reviewed runtime policy using scripted host observations. */

import assert from "node:assert/strict";
import { FakeAcpRuntimeHostClient } from "../../../../../testkit/src/index.mjs";
import {
  AcpRuntimeHostDiscovery,
  createLocalModelAgentAdmission,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies policy intersection, local-model admission metadata, malformed observations, and retired runtime rejection. */
export async function verifyContract() {
  const observedAt = "2026-08-20T08:00:00.000Z";
  const policy = {
    version: "claude-policy-1",
    agent: "claude",
    quality: "experimental",
    tools: ["workspace"],
    permissions: ["workspaceRead"],
    approvalModes: ["never"],
    workspace: { access: "readOnly", isolatedWorktree: true },
  };

  /** Scripts health and capability responses, rejecting any unexpected host request. */
  function clientFor(overrides = {}) {
    return new FakeAcpRuntimeHostClient(async ({ method }) => {
      if (method === "health") return { ready: true };
      if (method === "capabilities") {
        return {
          agent: "claude",
          adapterVersion: "0.70.0",
          transport: "acp-jsonrpc-stdio",
          protocolVersion: "orchestra.acp-runtime-host.v1",
          ...overrides,
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
  }

  /** Builds deterministic admission evidence for a selected provider, model, and policy version. */
  function localModelAdmission({
    provider = "ollama",
    modelId = "qwen3.6:35b-a3b",
    policyVersion = "opencode-ollama-policy-1",
  } = {}) {
    return createLocalModelAgentAdmission({
      provider,
      modelId,
      harnessId: "opencode-acp",
      harnessVersion: "2.0.30",
      policyVersion,
      evidenceId: "p8-34-qwen3.6-opencode-16k",
      evaluatedAt: "2026-08-22T18:00:00.000Z",
      expiresAt: "2026-09-22T18:00:00.000Z",
      model: {
        artifactDigest: `sha256:${"b".repeat(64)}`,
        configurationDigest: `sha256:${"c".repeat(64)}`,
      },
      quality: {
        suiteId: "orchestra.local-coding.smoke.v1",
        rating: "experimental",
        score: 0.75,
        minimumScore: 0.75,
      },
      toolUse: {
        requiredTools: ["workspace"],
        verifiedTools: ["workspace"],
      },
      context: { requiredTokens: 16_384, verifiedTokens: 16_384 },
      hardware: {
        profileId: "p8-34-windows-x64",
        evidenceDigest: `sha256:${"d".repeat(64)}`,
        requirements: {
          memoryBytes: 32_000_000_000,
          acceleratorMemoryBytes: null,
        },
        observed: {
          platform: "win32",
          architecture: "x64",
          logicalProcessors: 24,
          memoryBytes: 33_752_997_888,
          acceleratorModel: null,
          acceleratorMemoryBytes: null,
        },
      },
    });
  }

  await assertContractCase("P8-33/FR-RUNTIME-002/005: ACP observation intersects reviewed policy", async () => {
    const client = clientFor();
    const discovery = new AcpRuntimeHostDiscovery({
      client,
      policy,
      clock: { now: () => observedAt },
    });

    assert.equal((await discovery.health()).status, "ready");
    const [capability] = await discovery.capabilities();
    assert.equal(capability.backendId, "acp-runtime");
    assert.equal(capability.runtime.family, "externalHarness");
    assert.equal(capability.runtime.runtimeId, "claude");
    assert.equal(capability.runtime.version, "0.70.0");
    assert.deepEqual(capability.permissions, ["workspaceRead"]);
    assert.match(capability.capabilityId, /^acp:[a-f0-9]{64}$/u);
  });

  await assertContractCase("ADR-330: configured context is available without local-model qualification", async () => {
    for (const agent of ["claude", "codex", "openrouter", "custom"]) {
      const discovery = new AcpRuntimeHostDiscovery({ client: clientFor({ agent }),
        policy: { ...policy, agent, contextWindowTokens: 128_000 }, clock: { now: () => observedAt } });
      const [capability] = await discovery.capabilities();
      assert.equal(capability.contextWindowTokens, 128_000, agent);
    }
    assert.throws(() => new AcpRuntimeHostDiscovery({ client: clientFor(),
      policy: { ...policy, contextWindowTokens: 0 }, clock: { now: () => observedAt } }));
  });

  await assertContractCase("P8-33/FR-RUNTIME-002/005: malformed ACP observations fail content-free", async () => {
    const client = clientFor({ adapterVersion: null });
    const discovery = new AcpRuntimeHostDiscovery({
      client,
      policy,
      clock: { now: () => observedAt },
    });
    await assert.rejects(discovery.capabilities(), (error) => {
      assert.equal(error.name, "AgentBackendError");
      assert.equal(error.code, "PROTOCOL_FAILURE");
      assert.equal(error.message.includes("claude"), false);
      return true;
    });
  });

  await assertContractCase("P8-34/FR-RUNTIME-002/005: one reviewed ACP harness accepts Ollama model routes", async () => {
    const ollamaPolicy = {
      ...policy,
      version: "opencode-ollama-policy-1",
      agent: "ollama",
      configuredModel: "qwen3.6:35b-a3b",
      localModel: {
        contextWindowTokens: 16_384,
      admission: localModelAdmission(),
      },
    };
    const discovery = new AcpRuntimeHostDiscovery({
      client: clientFor({
        agent: "ollama",
        adapterVersion: "2.0.30",
      }),
      policy: ollamaPolicy,
      clock: { now: () => observedAt },
    });

    const [capability] = await discovery.capabilities();
    assert.equal(capability.runtime.runtimeId, "ollama");
    assert.equal(capability.runtime.family, "localModel");
    assert.equal(capability.runtime.version, "2.0.30");
    assert.equal(capability.modelId, "qwen3.6:35b-a3b");
    assert.equal(capability.contextWindowTokens, 16_384);
    assert.equal(capability.admission?.quality.rating, "experimental");
    const unbenchmarked = new AcpRuntimeHostDiscovery({
      client: clientFor({ agent: "ollama", adapterVersion: "2.0.30" }),
      policy: { ...ollamaPolicy, configuredModel: "gpt-oss:120b-cloud", quality: "unverified", localModel: { contextWindowTokens: null } },
      clock: { now: () => observedAt },
    });
    const [cloud] = await unbenchmarked.capabilities();
    assert.equal(cloud.modelId, "gpt-oss:120b-cloud");
    assert.equal(cloud.readiness, "ready");
    assert.equal(cloud.quality, "unverified");
    assert.equal(cloud.admission, undefined);
    assert.equal(cloud.contextWindowTokens, null);
  });

  await assertContractCase("P10RETIRELLAMA-01/FR-RUNTIME-002: retired managed llama.cpp cannot advertise capabilities", () => {
    assert.throws(() => new AcpRuntimeHostDiscovery({ client: clientFor({agent: "llamacpp"}),
      policy: {...policy, agent: "llamacpp"}, clock: {now: () => observedAt} }), /unsupported/);
  });
}
