/** Checks external-runtime policy functions for environment isolation, attribution, invocation limits, and reported usage. */

import assert from "node:assert/strict";
import {
  CHILD_ENV_ALLOWLIST,
  EXTERNAL_RUNTIME_PROBE_AREAS,
  admitInvocation,
  admitPerimeter,
  attributeRuntimeWork,
  budgetIsEnforceable,
  buildChildEnvironment,
  checkpointDurabilityFor,
  contributorLineageFor,
  disposePermissionPrompt,
  evaluateRuntimeTrust,
  externalRuntimeTargetPreimage,
  normalizeRuntimeUsage,
  orchestraHoldsRuntimeCredential,
  promoteToPlatform,
  shareCredentialHolder,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies the child environment map and pure policy decisions; actual child-process isolation is covered by runtime tests. */
export async function verifyContract() {

  const target = {
    runtimeKind: "claude-code",
    packageOrBinaryVersion: "2.4.1",
    configurationDigest: "sha256:cfg",
    configuredModel: "claude-opus-5",
    declaredProtocolVersion: "acp-1.0",
  };


  const SENTINELS = {
    ANTHROPIC_API_KEY: "sentinel-anthropic-must-not-leak",
    OPENAI_API_KEY: "sentinel-openai-must-not-leak",
    AWS_SECRET_ACCESS_KEY: "sentinel-aws-must-not-leak",
    GITHUB_TOKEN: "sentinel-gh-must-not-leak",
    ORCHESTRA_VAULT_KEY: "sentinel-vault-must-not-leak",
    SOME_FUTURE_PROVIDER_KEY: "sentinel-unanticipated-must-not-leak",
  };

  const parentEnv = {
    ...SENTINELS,
    PATH: "/usr/bin",
    HOME: "/home/dev",
    LANG: "en_US.UTF-8",
  };


  const attribution = attributeRuntimeWork({
    attemptId: "att-runtime-1",
    target,
    credentialHolderPrincipal: "human:test-owner",
    approvedByPrincipal: "human:test-owner",
  });


  const bounds = { wallClockMs: 300_000, maxTurns: 40, cancellable: true, interactive: false };

  await assertContractCase("ADR-052 §2 (F6): no ambient provider secret reaches the child", () => {
    const child = buildChildEnvironment(parentEnv);
    const serialized = JSON.stringify(child);
    for (const [name, value] of Object.entries(SENTINELS)) {
      assert.equal(name in child, false, `${name} leaked into the child environment`);
      assert.equal(serialized.includes(value), false, `${name}'s VALUE leaked`);
    }
  });

  await assertContractCase("ADR-052 §2: the child receives only allowlisted names", () => {
    const child = buildChildEnvironment(parentEnv);
    for (const name of Object.keys(child)) {
      assert.ok(CHILD_ENV_ALLOWLIST.includes(name), `${name} is not on the allowlist`);
    }
    assert.deepEqual(Object.keys(child).sort(), ["HOME", "LANG", "PATH"]);
  });

  await assertContractCase("ADR-052 section 2: Windows environment-name casing is canonicalized", () => {
    const child = buildChildEnvironment({
      Path: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\developer",
      SystemRoot: "C:\\Windows",
    });

    assert.equal(child.PATH, "C:\\Windows\\System32");
    assert.equal(child.USERPROFILE, "C:\\Users\\developer");
    assert.equal(child.SystemRoot, "C:\\Windows");
    assert.equal("Path" in child, false);
  });

  await assertContractCase("ADR-052 §2: it is an ALLOWLIST, so an unanticipated secret name is stopped too", () => {
    // Unknown names must be excluded even when they are absent from known provider lists.
    const child = buildChildEnvironment({
      ...parentEnv,
      A_PROVIDER_INVENTED_NEXT_YEAR_TOKEN: "sentinel-future",
    });
    assert.equal("A_PROVIDER_INVENTED_NEXT_YEAR_TOKEN" in child, false);
    assert.equal(JSON.stringify(child).includes("sentinel-future"), false);
  });

  await assertContractCase("ADR-052 §2: allowlisted platform coordinates may be injected", () => {
    const child = buildChildEnvironment(parentEnv, {
      ORCHESTRA_WORKTREE_ROOT: "/w/1",
      ORCHESTRA_ATTEMPT_ID: "att-1",
    });
    assert.equal(child.ORCHESTRA_WORKTREE_ROOT, "/w/1");
    assert.equal(child.ORCHESTRA_ATTEMPT_ID, "att-1");
  });

  await assertContractCase("ADR-052 §2: widening the allowlist is not a call-site decision", () => {
    assert.throws(
      () => buildChildEnvironment(parentEnv, { ANTHROPIC_API_KEY: "injected-anyway" }),
      /not on the child allowlist/,
    );
  });

  await assertContractCase("ADR-052 §2: Orchestra holds no runtime credential at all", () => {
    assert.equal(orchestraHoldsRuntimeCredential(), false);
    assert.equal(
      CHILD_ENV_ALLOWLIST.some((name) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)),
      false,
      "no allowlisted name is credential-shaped",
    );
  });


  await assertContractCase("ADR-052 §1: the runtime inherits nothing from the model beneath it", () => {
    const sameModelDifferentRuntime = { ...target, runtimeKind: "codex" };
    assert.notEqual(
      externalRuntimeTargetPreimage(target),
      externalRuntimeTargetPreimage(sameModelDifferentRuntime),
    );
  });

  await assertContractCase("ADR-052 §1: every target-key component discriminates", () => {
    const ids = new Set([externalRuntimeTargetPreimage(target)]);
    for (const field of Object.keys(target)) {
      const id = externalRuntimeTargetPreimage({ ...target, [field]: "changed" });
      assert.equal(ids.has(id), false, `${field} does not affect the target key`);
      ids.add(id);
    }
  });

  await assertContractCase("ADR-052 §3: the runtime is the author; the human is the credential-holder", () => {
    assert.equal(attribution.performedByAttemptId, "att-runtime-1");
    assert.equal(attribution.credentialHolderPrincipal, "human:test-owner");
    assert.deepEqual(contributorLineageFor(attribution), ["att-runtime-1"]);
  });

  await assertContractCase("ADR-052 §3 / ADR-041 §1: the human never enters contributor lineage", () => {
    // Credential custody must not make the human an implementation contributor.
    assert.equal(contributorLineageFor(attribution).includes("human:test-owner"), false);
  });

  await assertContractCase("ADR-052 §3: co-credentialled attempts stay distinct but the sharing is a visible fact", () => {
    const second = attributeRuntimeWork({
      attemptId: "att-runtime-2",
      target: { ...target, runtimeKind: "codex" },
      credentialHolderPrincipal: "human:test-owner",
      approvedByPrincipal: "human:test-owner",
    });
    assert.notDeepEqual(contributorLineageFor(attribution), contributorLineageFor(second));
    assert.equal(shareCredentialHolder(attribution, second), true);
    const unrelated = attributeRuntimeWork({
      attemptId: "att-runtime-3",
      target,
      credentialHolderPrincipal: "human:other",
      approvedByPrincipal: "human:other",
    });
    assert.equal(shareCredentialHolder(attribution, unrelated), false);
  });


  await assertContractCase("ADR-052 §4: no runtime capability is promotable to its platform equivalent", () => {
    for (const capability of [
      "session",
      "memory",
      "subagents",
      "skills",
      "mcpServers",
      "hooks",
      "worktreeHandling",
      "providerConfiguration",
    ]) {
      assert.deepEqual(promoteToPlatform(capability), { promoted: false, capability });
    }
  });

  await assertContractCase("ADR-052 §6: an interactive runtime is refused", () => {
    assert.deepEqual(admitInvocation({ ...bounds, interactive: true }), {
      admitted: false,
      refusal: "interactiveRefused",
    });
  });

  await assertContractCase("ADR-052 §6: every invocation is wall-clock bounded and cancellable", () => {
    assert.equal(admitInvocation({ ...bounds, wallClockMs: 0 }).refusal, "unbounded");
    assert.equal(admitInvocation({ ...bounds, wallClockMs: Infinity }).refusal, "unbounded");
    assert.equal(admitInvocation({ ...bounds, cancellable: false }).refusal, "notCancellable");
    assert.deepEqual(admitInvocation(bounds), { admitted: true });
  });

  await assertContractCase("ADR-052 §6: a runtime with no turn bound is still admissible if time-bounded", () => {
    assert.deepEqual(admitInvocation({ ...bounds, maxTurns: null }), { admitted: true });
  });

  await assertContractCase("ADR-052 §6: a permission prompt is denied or routed — never auto-approved", () => {
    assert.deepEqual(disposePermissionPrompt({ routeToApprovals: false, approvalRequestId: null }), {
      disposition: "denied",
    });
    assert.deepEqual(disposePermissionPrompt({ routeToApprovals: true, approvalRequestId: "apr-1" }), {
      disposition: "routedToApprovalAggregate",
      approvalRequestId: "apr-1",
    });
    // Requested routing grants no authority without a recorded approval request.
    assert.deepEqual(disposePermissionPrompt({ routeToApprovals: true, approvalRequestId: null }), {
      disposition: "denied",
    });
  });


  await assertContractCase("ADR-052 §5 / ADR-003: a runtime with no attested isolation profile does not run", () => {
    assert.deepEqual(
      admitPerimeter({
        worktreeLeaseId: "lease-1",
        isolationProfileId: null,
        networkPostureId: "posture-1",
        filesystemRoot: "/w/1",
      }),
      { admitted: false, refusal: "noAttestedIsolationProfile" },
    );
  });

  await assertContractCase("ADR-052 §5: the runtime executes inside a lease it does not own", () => {
    assert.deepEqual(
      admitPerimeter({
        worktreeLeaseId: "",
        isolationProfileId: "iso-1",
        networkPostureId: "posture-1",
        filesystemRoot: "/w/1",
      }),
      { admitted: false, refusal: "noWorktreeLease" },
    );
    assert.deepEqual(
      admitPerimeter({
        worktreeLeaseId: "lease-1",
        isolationProfileId: "iso-1",
        networkPostureId: "posture-1",
        filesystemRoot: "/w/1",
      }),
      { admitted: true },
    );
  });


  await assertContractCase("ADR-052 §7: an active runtime session grades provider_session_nonportable", () => {
    assert.equal(checkpointDurabilityFor(true), "provider_session_nonportable");
    // What IS portable is the work, once the session is closed at a safe point.
    assert.equal(checkpointDurabilityFor(false), "portable_workspace");
  });


  await assertContractCase("ADR-052 §8: unreported usage is `unknown`, never estimated or zeroed", () => {
    const usage = normalizeRuntimeUsage({ subscriptionAuthenticated: true });
    assert.deepEqual(usage, { kind: "unknown", reason: "subscriptionAuthenticated" });
    assert.equal("inputTokens" in usage, false, "no invented figure");
    assert.equal("outputTokens" in usage, false);
  });

  await assertContractCase("ADR-052 §8: reported usage is carried through unchanged", () => {
    assert.deepEqual(
      normalizeRuntimeUsage({ inputTokens: 120, outputTokens: 40, subscriptionAuthenticated: false }),
      { kind: "reported", inputTokens: 120, outputTokens: 40 },
    );
  });

  await assertContractCase("ADR-052 §8: a partial report is unknown, not half-counted", () => {
    const usage = normalizeRuntimeUsage({ inputTokens: 120, subscriptionAuthenticated: false });
    assert.equal(usage.kind, "unknown");
    assert.equal(usage.reason, "notReported");
  });

  await assertContractCase("ADR-052 §8: budgets are time/turn/concurrency-bounded, not token-bounded", () => {
    assert.equal(
      budgetIsEnforceable({ wallClockMs: 300_000, maxTurns: 40, maxConcurrency: 1 }),
      true,
    );
    assert.equal(budgetIsEnforceable({ wallClockMs: 0, maxTurns: null, maxConcurrency: 0 }), false);
    // Each dimension is independently required.
    assert.equal(budgetIsEnforceable({ wallClockMs: 0, maxTurns: 40, maxConcurrency: 1 }), false);
    assert.equal(budgetIsEnforceable({ wallClockMs: 300_000, maxTurns: 40, maxConcurrency: 0 }), false);
  });

  await assertContractCase("ADR-052 §8: enforceability does not depend on whether usage was reported", () => {
    // Enforceable limits must remain independent of optional provider usage reports.
    const budget = { wallClockMs: 300_000, maxTurns: 40, maxConcurrency: 1 };
    assert.equal(budgetIsEnforceable.length, 1, "usage must not be a parameter");
    assert.equal(budgetIsEnforceable(budget), true);
    for (const usage of [
      normalizeRuntimeUsage({ subscriptionAuthenticated: true }),
      normalizeRuntimeUsage({ inputTokens: 10, outputTokens: 2, subscriptionAuthenticated: false }),
    ]) {
      assert.ok(usage.kind === "unknown" || usage.kind === "reported");
      assert.equal(budgetIsEnforceable(budget), true);
    }
  });


  await assertContractCase("ADR-052 §9: familiarity confers nothing — probe coverage is the only input", () => {
    const outcome = evaluateRuntimeTrust({ coveredAreas: new Set(["protocolNegotiation"]) });
    assert.equal(outcome.trusted, false);
    assert.ok(outcome.missing.includes("staleSessionFencing"));
    assert.ok(outcome.missing.includes("workspaceOwnership"));
  });

  await assertContractCase("ADR-052 §9: provenance signals are not parameters, so they cannot appear to matter", () => {
    // Unrecognized provenance fields do not substitute for required probe coverage.
    const withNoise = evaluateRuntimeTrust({
      coveredAreas: new Set(EXTERNAL_RUNTIME_PROBE_AREAS),
      firstParty: true,
      locallyInstalled: true,
    });
    assert.deepEqual(withNoise, { trusted: true });
    const shortOfCoverage = evaluateRuntimeTrust({
      coveredAreas: new Set(["protocolNegotiation"]),
      firstParty: true,
      locallyInstalled: true,
    });
    assert.equal(shortOfCoverage.trusted, false, "provenance cannot substitute for coverage");
  });

  await assertContractCase("ADR-052 §9 / §22.5 item 23: every probe area is required", () => {
    const all = new Set(EXTERNAL_RUNTIME_PROBE_AREAS);
    assert.deepEqual(evaluateRuntimeTrust({ coveredAreas: all }), { trusted: true });
    for (const area of EXTERNAL_RUNTIME_PROBE_AREAS) {
      const partial = new Set([...all].filter((candidate) => candidate !== area));
      const outcome = evaluateRuntimeTrust({ coveredAreas: partial });
      assert.equal(outcome.trusted, false, area);
      assert.deepEqual(outcome.missing, [area]);
    }
  });
}
