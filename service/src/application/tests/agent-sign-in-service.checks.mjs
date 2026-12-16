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
    const signedIn = [];
    const service = new AgentSignInService({ port, schedule: timers.schedule, diagnostics,
      onSignedIn: (kind, account) => signedIn.push([kind, account, service.status(kind).state]) });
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
    assert.deepEqual(signedIn, [["codex-cli", undefined, "idle"]], "only a completed sign-in releases recovery after refresh");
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

  await assertContractCase("ADR-496/FR-RUNTIME-002: Claude Code's Anthropic API account signs in apart from its usual sign-in", async () => {
    const port = new FakeAgentSignIn({ accountStatuses: ["signedIn", "unreadable", "signedOut"] });
    const timers = manualSchedule();
    const diagnostics = new FakeOperationalDiagnostics();
    const signedIn = [];
    const service = new AgentSignInService({ port, schedule: timers.schedule, diagnostics,
      onSignedIn: (kind, account) => signedIn.push([kind, account]) });
    assert.equal(service.supportsAccount("claude-code-cli", "anthropicApi"), true);
    assert.equal(service.supportsAccount("codex-cli", "anthropicApi"), false, "only Claude Code has the API account");
    assert.equal(service.supportsAccount("claude-code-cli", "bedrock"), false, "only named accounts exist");
    assert.equal(service.accountState("claude-code-cli", "anthropicApi"), "unknown", "nothing is assumed before a read");

    const order = [];
    service.begin("claude-code-cli", async () => { order.push(`refresh:${service.accountState("claude-code-cli", "anthropicApi")}`); }, "anthropicApi");
    assert.deepEqual(service.status("claude-code-cli", "anthropicApi"), { state: "inProgress", operation: "signIn" });
    assert.deepEqual(service.status("claude-code-cli"), { state: "idle" }, "the usual sign-in is untouched");
    service.begin("claude-code-cli", async () => {});
    assert.deepEqual(service.status("claude-code-cli"), { state: "inProgress", operation: "signIn" }, "both may run side by side");
    assert.throws(() => service.begin("claude-code-cli", async () => {}, "anthropicApi"), AgentSignInConflictError);
    assert.deepEqual(port.calls.slice(0, 2), [
      { operation: "signIn", runtimeKind: "claude-code-cli", account: "anthropicApi" },
      { operation: "signIn", runtimeKind: "claude-code-cli" },
    ]);

    service.cancel("claude-code-cli");
    port.finish("claude-code-cli", "anthropicApi");
    await service.settled();
    assert.deepEqual(order, ["refresh:signedIn"], "the account is read again before readiness refreshes");
    assert.equal(service.accountState("claude-code-cli", "anthropicApi"), "signedIn");
    assert.deepEqual(service.status("claude-code-cli", "anthropicApi"), { state: "idle" });
    assert.equal(diagnostics.records.at(-1).stage, "signIn:claude-code-cli:anthropicApi", "records name the account, nothing more");

    assert.equal(await service.refreshAccount("claude-code-cli", "anthropicApi"), "unknown", "an unreadable answer is unknown");
    assert.deepEqual(await service.signOut("claude-code-cli", async () => {}, "anthropicApi"), { state: "idle" });
    assert.equal(service.accountState("claude-code-cli", "anthropicApi"), "signedOut");
    assert.deepEqual(port.calls.filter(({ operation }) => operation === "signOut"),
      [{ operation: "signOut", runtimeKind: "claude-code-cli", account: "anthropicApi" }]);
    assert.deepEqual(service.status("claude-code-cli"), { state: "idle" }, "the cancelled usual sign-in left no failure");
    assert.deepEqual(signedIn, [["claude-code-cli", "anthropicApi"]]);
  });

  await assertContractCase("ADR-496/UI-157: the Claude Code card carries its API account and the plan windows its account reported", async () => {
    const authority = { tenantId: "tenant-1", subjectId: "user:owner", actorId: "user:owner",
      correlationId: "correlation-1", classification: ["internal"] };
    const codexPlan = { observedAt: "2026-12-11T09:00:00.000Z", windows: [{ kind: "weekly", usedPercent: 40 }] };
    let claudeState = "available";
    const readiness = {
      snapshot: () => [
        { runtimeKind: "codex-cli", displayName: "Codex", state: "available", reason: "authenticated", version: "0.157.0", planUsage: codexPlan },
        { runtimeKind: "claude-code-cli", displayName: "Claude Code", state: claudeState, reason: "authenticated", version: "2.3.4" },
      ],
      refresh: async () => readiness.snapshot(),
      refreshModels: async () => [],
    };
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [
      { ...fakeProviderAuthDrivers.codex, loginQualified: false, disconnectQualified: false },
      { ...fakeProviderAuthDrivers.claude, loginQualified: false, disconnectQualified: false },
    ] });
    const port = new FakeAgentSignIn({ accountStatuses: ["signedIn"] });
    const signIn = new AgentSignInService({ port, schedule: manualSchedule().schedule });
    const claudePlan = { observedAt: "2026-12-11T10:00:00.000Z", windows: [{ kind: "fiveHour", usedPercent: 82, state: "warning" }],
      extraUsageInUse: false };
    let ids = 0;
    const service = new ProviderAccountService({
      events: new FakeEventStore(), drivers, readiness, clock: { now: () => "2026-12-11T10:05:00.000Z" },
      eventIds: { nextId: () => `event:${++ids}` }, profileIds: { nextId: () => `profile:${++ids}` },
      sessionIds: { nextId: () => `session:${++ids}` }, referenceCount: async () => 0,
      digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
      agentSignIn: signIn,
      planUsage: { read: (kind) => kind === "claude-code-cli" ? structuredClone(claudePlan) : undefined },
    });
    const card = async (kind) => (await service.projection(authority, { cachedOnly: true })).runtimes.find(({ runtimeKind }) => runtimeKind === kind);

    assert.deepEqual((await card("claude-code-cli")).apiAccount, { state: "unknown", signIn: { state: "idle", actions: ["signIn"] } });
    assert.equal((await card("codex-cli")).apiAccount, undefined, "only Claude Code has the API account");
    assert.deepEqual((await card("claude-code-cli")).planUsage, claudePlan, "Claude's windows come from its turns");
    assert.deepEqual((await card("codex-cli")).planUsage, codexPlan, "Codex's come from reading its sign-in");

    await service.refreshProjection(authority);
    assert.deepEqual((await card("claude-code-cli")).apiAccount, { state: "signedIn", signIn: { state: "idle", actions: ["signOut"] } },
      "a refresh reads the account with Claude Code's own status command");

    service.beginAgentSignIn("claude-code-cli", authority, "anthropicApi");
    assert.deepEqual((await card("claude-code-cli")).apiAccount.signIn, { state: "inProgress", operation: "signIn", actions: ["cancel"] });
    assert.deepEqual((await card("claude-code-cli")).signIn.actions, ["signOut"], "the usual sign-in keeps its own action");
    service.cancelAgentSignIn("claude-code-cli", "anthropicApi");
    await signIn.settled();
    assert.throws(() => service.beginAgentSignIn("codex-cli", authority, "anthropicApi"), /AGENT_SIGN_IN_UNAVAILABLE/);
    assert.throws(() => service.beginAgentSignIn("claude-code-cli", authority, "vertex"), /AGENT_SIGN_IN_UNAVAILABLE/);

    claudeState = "notInstalled";
    await service.refreshProjection(authority);
    const missing = await card("claude-code-cli");
    assert.equal(missing.apiAccount, undefined, "no account offer without Claude Code");
    assert.equal(missing.planUsage, undefined);
  });
}
