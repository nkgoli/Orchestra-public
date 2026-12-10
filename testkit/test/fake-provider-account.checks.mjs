/** Contract cases for model discovery, adapter leases, and mutable account observations. */

import assert from "node:assert/strict";
import { FakeAgentSignIn } from "../src/fake-agent-sign-in.mjs";
import { FakeCustomModelDiscovery } from "../src/fake-custom-model-discovery.mjs";
import { FakeProviderAdapterLauncher } from "../src/fake-provider-adapter.mjs";
import {
  FakeProviderAccountFactory,
  FakeProviderAuthDriverRegistry,
  fakeProviderAuthDrivers,
} from "../src/fake-provider-account.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks copied requests/results, scripted discovery failure and exhaustion, lease cleanup, and independent auth observations. */
export async function verifyContract() {
  await assertContractCase("ADR-236/FR-RUNTIME-009: custom discovery and native proxy fakes preserve exact inputs, failures and cleanup", async () => {
    const source = [{ id: "custom-fixture", label: "Served", upstreamId: "served.gguf" }];
    const failure = new Error("CUSTOM_MODEL_HTTP_503");
    // ADR-411: a scripted result may also carry how many listed models discovery left out.
    const discovery = new FakeCustomModelDiscovery([source, failure, source, { models: source, omittedModels: 3 }]);
    const input = { baseUrl: "http://127.0.0.1:8080/v1", profileId: "profile:1" };
    const first = await discovery.discover(input); first.models[0].label = "caller mutation";
    input.profileId = "caller mutation";
    assert.equal(discovery.calls[0].profileId, "profile:1");
    await assert.rejects(discovery.discover(input), error => error === failure);
    assert.deepEqual(await discovery.discover(input), { models: source });
    assert.deepEqual(await discovery.discover(input), { models: source, omittedModels: 3 });
    await assert.rejects(discovery.discover(input), /SCRIPT_EXHAUSTED/);
    const launcher = new FakeProviderAdapterLauncher();
    const request = { provider: "custom", baseUrl: "http://127.0.0.1:8080/v1", modelId: "opaque", upstreamModelId: "served.gguf" };
    const lease = await launcher.launch(request);
    request.upstreamModelId = "changed";
    assert.equal(launcher.launchCalls[0].upstreamModelId, "served.gguf");
    await lease.close(); assert.equal(launcher.closeCalls, 1);
  });
  await assertContractCase("ADR-419: agent sign-in fake waits for the person, fails by code and stops on abort", async () => {
    const signIn = new FakeAgentSignIn({ signOuts: [undefined, "AGENT_SIGN_OUT_FAILED"] });
    const first = signIn.signIn("codex-cli", new AbortController().signal);
    assert.equal(signIn.running("codex-cli"), true);
    await assert.rejects(signIn.signIn("codex-cli", new AbortController().signal), { code: "AGENT_SIGN_IN_FAILED" });
    signIn.finish("codex-cli");
    await first;
    assert.equal(signIn.running("codex-cli"), false);
    const failed = signIn.signIn("claude-code-cli", new AbortController().signal);
    signIn.fail("claude-code-cli", "AGENT_CONNECTOR_FAILED");
    await assert.rejects(failed, { name: "AgentSignInError", code: "AGENT_CONNECTOR_FAILED" });
    const expiry = new AbortController();
    const waiting = signIn.signIn("codex-cli", expiry.signal);
    expiry.abort("expired");
    await assert.rejects(waiting, { code: "AGENT_SIGN_IN_EXPIRED" });
    const cancelled = new AbortController();
    cancelled.abort("cancelled");
    await assert.rejects(signIn.signIn("codex-cli", cancelled.signal), { code: "AGENT_SIGN_IN_CANCELLED" });
    await signIn.signOut("codex-cli");
    await assert.rejects(signIn.signOut("codex-cli"), { code: "AGENT_SIGN_OUT_FAILED" });
    await signIn.signOut("claude-code-cli");
    assert.throws(() => signIn.finish("codex-cli"), /NOT_RUNNING/);
    assert.deepEqual(signIn.calls.map(({ operation }) => operation),
      ["signIn", "signIn", "signIn", "signIn", "signIn", "signOut", "signOut", "signOut"]);
  });
  await assertContractCase("ADR-119: provider-account fake is deterministic and independently mutable", async () => {
    const factory = new FakeProviderAccountFactory();
    assert.deepEqual(factory.profile(), factory.profile());

    const drivers = new FakeProviderAuthDriverRegistry();
    const first = await drivers.observe("codex.subscription");
    drivers.setObservation("codex.subscription", {
      installationState: "installed",
      authenticationState: "ready",
      reason: "authenticated",
      runtimeVersion: "1.2.3",
    });
    const second = await drivers.observe("codex.subscription");
    assert.equal(first.authenticationState, "signedOut");
    assert.equal(second.authenticationState, "ready");
    const muse = new FakeProviderAuthDriverRegistry({ drivers: [fakeProviderAuthDrivers.muse], observations: {
      "muse.subscription": { installationState: "installed", authenticationState: "ready", reason: "authenticated" },
    } });
    const museDriver = (await muse.listDrivers())[0];
    assert.equal(museDriver.runtimeKind, "muse-code-cli");
    assert.equal(museDriver.providerKind, "muse");
    assert.equal(museDriver.loginQualified, false);
    museDriver.providerKind = "caller mutation";
    assert.equal((await muse.listDrivers())[0].providerKind, "muse");
    assert.equal((await muse.observe("muse.subscription")).authenticationState, "ready");
  });
}
