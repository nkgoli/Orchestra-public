// Verifies ADR-419's sign-in state machine and the agent cards' sign-in projection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AGENT_SIGN_IN_MS,
  AgentSignInConflictError,
  AgentSignInService,
  ProviderAccountDriverError,
  ProviderAccountService,
} from "../../../dist/application/index.js";
import {
  FakeAgentSignIn,
  FakeEventStore,
  FakeOperationalDiagnostics,
  FakeProviderAuthDriverRegistry,
  fakeProviderAuthDrivers,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run the sign-in service and its projection contracts. */
export async function verifyContract() {
  /** A schedule whose timers fire only when the test says so. */
  function manualSchedule() {
    const timers = [];
    return {
      timers,
      schedule(callback, delayMs) {
        const timer = { callback, delayMs, cancelled: false };
        timers.push(timer);
        return () => { timer.cancelled = true; };
      },
    };
  }

  /** Let settled promises run their continuations. */
  const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

  await assertContractCase("ADR-419/FR-EXT-004: a sign-in runs once per agent, refreshes readiness before it ends and records only codes", async () => {
    const port = new FakeAgentSignIn();
    const timers = manualSchedule();
    const diagnostics = new FakeOperationalDiagnostics();
    const service = new AgentSignInService({ port, schedule: timers.schedule, diagnostics });
    assert.equal(service.supports("codex-cli"), true);
    assert.equal(service.supports("claude-code-cli"), true);
    assert.equal(service.supports("github-copilot-cli"), false, "Copilot and Muse keep their own sign-in");
    assert.deepEqual(service.status("codex-cli"), { state: "idle" });

    const seen = [];
    const refresh = async () => { seen.push(service.status("codex-cli").state); };
    assert.deepEqual(service.begin("codex-cli", refresh), { state: "inProgress", operation: "signIn" });
    assert.equal(timers.timers[0].delayMs, AGENT_SIGN_IN_MS, "a sign-in waits fifteen minutes for the person");
    assert.equal(AGENT_SIGN_IN_MS, 15 * 60_000);
    assert.throws(() => service.begin("codex-cli", refresh), AgentSignInConflictError);
    await assert.rejects(service.signOut("codex-cli", refresh), AgentSignInConflictError);
    assert.deepEqual(service.status("claude-code-cli"), { state: "idle" }, "each agent signs in on its own");

    port.finish("codex-cli");
    await service.settled();
    assert.deepEqual(seen, ["inProgress"], "readiness refreshes before the card's state changes");
    assert.equal(timers.timers[0].cancelled, true, "the expiry stops with the sign-in");
    assert.deepEqual(service.status("codex-cli"), { state: "idle" });
    const finished = diagnostics.records.at(-1);
    assert.deepEqual({ code: finished.code, stage: finished.stage, outcome: finished.outcome, severity: finished.severity },
      { code: "AGENT_SIGN_IN_FINISHED", stage: "signIn:codex-cli", outcome: "succeeded", severity: "info" });
    assert.equal(finished.reasonCode, undefined);

    service.begin("claude-code-cli", async () => {});
    port.fail("claude-code-cli", "AGENT_CONNECTOR_FAILED");
    await service.settled();
    assert.deepEqual(service.status("claude-code-cli"), { state: "failed", reasonCode: "AGENT_CONNECTOR_FAILED" });
    const failed = diagnostics.records.at(-1);
    assert.deepEqual({ stage: failed.stage, outcome: failed.outcome, severity: failed.severity, reasonCode: failed.reasonCode },
      { stage: "signIn:claude-code-cli", outcome: "failed", severity: "warning", reasonCode: "AGENT_CONNECTOR_FAILED" });
    assert.deepEqual(Object.keys(failed).filter((key) => !["severity", "code", "subsystem", "stage", "outcome", "reasonCode", "diagnosticId"].includes(key)), [],
      "a sign-in record carries no address, path, account or output");

    service.begin("claude-code-cli", async () => {});
    assert.deepEqual(service.status("claude-code-cli"), { state: "inProgress", operation: "signIn" }, "a new sign-in clears the last failure");
    service.cancel("claude-code-cli");
    await service.settled();
    assert.deepEqual(service.status("claude-code-cli"), { state: "idle" }, "Cancel leaves no failure behind");
    assert.equal(diagnostics.records.at(-1).outcome, "cancelled");
    assert.equal(diagnostics.records.at(-1).severity, "info");

    service.begin("codex-cli", async () => {});
    timers.timers.at(-1).callback();
    await service.settled();
    assert.deepEqual(service.status("codex-cli"), { state: "failed", reasonCode: "AGENT_SIGN_IN_EXPIRED" });
    assert.equal(diagnostics.records.at(-1).outcome, "timedOut");
    assert.deepEqual(service.cancel("github-copilot-cli"), { state: "idle" }, "cancelling nothing changes nothing");
  });

  await assertContractCase("ADR-419/FR-EXT-004: sign-out waits for the connector, keeps its failure code and shutdown starts nothing", async () => {
    const port = new FakeAgentSignIn({ signOuts: [undefined, "AGENT_SIGN_OUT_UNAVAILABLE"] });
    const timers = manualSchedule();
    const service = new AgentSignInService({ port, schedule: timers.schedule });
    let refreshes = 0;
    const refresh = async () => { refreshes += 1; throw new Error("discovery failed"); };
    assert.deepEqual(await service.signOut("codex-cli", refresh), { state: "idle" }, "a failed refresh does not fail the sign-out");
    assert.deepEqual(await service.signOut("codex-cli", refresh), { state: "failed", reasonCode: "AGENT_SIGN_OUT_UNAVAILABLE" });
    assert.equal(refreshes, 2);
    assert.deepEqual(port.calls.map(({ operation }) => operation), ["signOut", "signOut"]);

    service.begin("claude-code-cli", refresh);
    await service.close();
    assert.equal(refreshes, 2, "shutdown ends sign-ins without starting readiness checks");
    assert.equal(port.running("claude-code-cli"), false);
    assert.throws(() => service.begin("codex-cli", refresh), AgentSignInConflictError);
    await assert.rejects(service.signOut("codex-cli", refresh), AgentSignInConflictError);
  });

  await assertContractCase("ADR-419/UI-157: Codex and Claude Code cards carry their sign-in state and the one action that fits", async () => {
    const authority = { tenantId: "tenant-1", subjectId: "user:owner", actorId: "user:owner",
      correlationId: "correlation-1", classification: ["internal"] };
    let observations = [
      { runtimeKind: "codex-cli", displayName: "Codex", state: "available", reason: "authenticated", version: "0.157.0" },
      { runtimeKind: "claude-code-cli", displayName: "Claude Code", state: "loginRequired", reason: "loginRequired", version: "2.3.4" },
      { runtimeKind: "github-copilot-cli", displayName: "GitHub Copilot", state: "loginRequired", reason: "loginRequired", version: "1.0.0" },
    ];
    let refreshCalls = 0;
    const readiness = {
      snapshot: () => structuredClone(observations),
      refresh: async () => { refreshCalls += 1; return structuredClone(observations); },
      refreshModels: async () => [],
    };
    // Production drivers: subscription sign-in through Orchestra's own driver is not qualified (ADR-419 removes it).
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [
      { ...fakeProviderAuthDrivers.codex, loginQualified: false, disconnectQualified: false },
      { ...fakeProviderAuthDrivers.claude, loginQualified: false, disconnectQualified: false },
    ] });
    const port = new FakeAgentSignIn({ signOuts: ["AGENT_SIGN_OUT_FAILED"] });
    const signIn = new AgentSignInService({ port, schedule: manualSchedule().schedule });
    let ids = 0;
    const create = (agentSignIn) => new ProviderAccountService({
      events: new FakeEventStore(), drivers, readiness, clock: { now: () => "2026-10-16T00:00:00.000Z" },
      eventIds: { nextId: () => `event:${++ids}` }, profileIds: { nextId: () => `profile:${++ids}` },
      sessionIds: { nextId: () => `session:${++ids}` }, referenceCount: async () => 0,
      digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
      ...(agentSignIn === undefined ? {} : { agentSignIn }),
    });
    const service = create(signIn);
    const card = async (kind) => (await service.projection(authority, { cachedOnly: true })).runtimes.find(({ runtimeKind }) => runtimeKind === kind);

    assert.deepEqual((await card("codex-cli")).signIn, { state: "idle", actions: ["signOut"] });
    assert.deepEqual((await card("claude-code-cli")).signIn, { state: "idle", actions: ["signIn"] });
    assert.equal((await card("github-copilot-cli")).signIn, undefined, "Copilot keeps its own sign-in");
    assert.equal((await create(undefined).projection(authority, { cachedOnly: true })).runtimes
      .find(({ runtimeKind }) => runtimeKind === "claude-code-cli").signIn, undefined, "without connector sign-in, no card offers it");

    service.beginAgentSignIn("claude-code-cli", authority);
    assert.deepEqual((await card("claude-code-cli")).signIn, { state: "inProgress", operation: "signIn", actions: ["cancel"] });
    observations = observations.map((entry) => entry.runtimeKind === "claude-code-cli" ? { ...entry, state: "available", reason: "authenticated" } : entry);
    const before = refreshCalls;
    port.finish("claude-code-cli");
    await signIn.settled();
    assert.ok(refreshCalls > before, "a finished sign-in refreshes readiness");
    const signedIn = await card("claude-code-cli");
    assert.equal(signedIn.state, "ready");
    assert.deepEqual(signedIn.signIn, { state: "idle", actions: ["signOut"] });

    await service.signOutAgent("codex-cli", authority);
    assert.deepEqual((await card("codex-cli")).signIn, { state: "failed", reasonCode: "AGENT_SIGN_OUT_FAILED", actions: ["signOut"] });
    assert.throws(() => service.beginAgentSignIn("github-copilot-cli", authority),
      (error) => error instanceof ProviderAccountDriverError && error.message === "AGENT_SIGN_IN_UNAVAILABLE");
    assert.throws(() => create(undefined).cancelAgentSignIn("codex-cli"), /AGENT_SIGN_IN_UNAVAILABLE/);
    service.beginAgentSignIn("codex-cli", authority);
    service.cancelAgentSignIn("codex-cli");
    await signIn.settled();
    assert.deepEqual((await card("codex-cli")).signIn, { state: "idle", actions: ["signOut"] });
  });
}
