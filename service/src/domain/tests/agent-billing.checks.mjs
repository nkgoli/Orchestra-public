/** ADR-496: a Claude Code profile's billing choice and the plan usage windows agents report. */

import assert from "node:assert/strict";
import { providerSessionResetAt } from "../../../dist/domain/provider-session-limit.js";
import {
  ProjectRegistryInvariantError,
  applyProjectRegistryTransition,
  codexPlanUsageReport,
  createRegisteredProject,
  epochToIso,
  isPlanUsageReport,
  isProjectSubagentRuntimeSelectionChange,
  isProjectTeamAddition,
  isValidProjectAgentBilling,
  mergePlanUsage,
  portableTeam,
  projectAgentBillingIdentity,
} from "../../../dist/domain/index.js";
import { FakeProjectRegistryFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Billing records, their identity and travel, and the plan report contract. */
export async function verifyContract() {
  const factory = new FakeProjectRegistryFactory();
  const identity = { registryId: "projects:user:owner", tenantId: "tenant-1", subjectId: "user:owner" };

  await assertContractCase("ADR-496/FR-RUNTIME-002: a billing choice is one of four exact shapes and names no key", () => {
    for (const billing of [
      { kind: "subscription" },
      { kind: "anthropicApi" },
      { kind: "bedrock", region: "us-east-1" },
      { kind: "bedrock", region: "eu-west-3", awsProfile: "work.sso" },
      { kind: "vertex", region: "us-east5", projectId: "acme-ai-prod" },
    ]) assert.equal(isValidProjectAgentBilling(billing), true, JSON.stringify(billing));
    for (const billing of [
      undefined, null, "anthropicApi", { kind: "apiKey" },
      { kind: "anthropicApi", apiKey: "sk-ant-x" },
      { kind: "subscription", region: "us-east-1" },
      { kind: "bedrock" },
      { kind: "bedrock", region: "US-EAST-1" },
      { kind: "bedrock", region: "us-east-1", awsProfile: "has space" },
      { kind: "bedrock", region: "us-east-1", projectId: "acme-ai-prod" },
      { kind: "vertex", region: "us-east5" },
      { kind: "vertex", region: "us-east5", projectId: "Acme" },
      { kind: "vertex", region: "us-east5", projectId: "acme-ai-prod", awsProfile: "default" },
    ]) assert.equal(isValidProjectAgentBilling(billing), false, JSON.stringify(billing));
  });

  await assertContractCase("ADR-496/STAFF-120: the usual sign-in is the default and billing compares by the account it names", () => {
    assert.equal(projectAgentBillingIdentity(undefined), projectAgentBillingIdentity({ kind: "subscription" }));
    const identities = new Set([undefined, { kind: "anthropicApi" }, { kind: "bedrock", region: "us-east-1" },
      { kind: "bedrock", region: "us-east-1", awsProfile: "work" }, { kind: "vertex", region: "us-east5", projectId: "acme-ai-prod" }]
      .map(projectAgentBillingIdentity));
    assert.equal(identities.size, 5, "each account is its own identity");

    const team = factory.teamOfSize(2);
    const claude = (agent, billing) => ({ ...agent, runtimeKind: "claude-code-cli", configuredModel: "opus",
      ...(billing === undefined ? {} : { billing }) });
    const previous = { ...team, consultants: team.consultants.map((agent) => claude(agent)) };
    const same = structuredClone({ ...previous, consultants: previous.consultants.map((agent) => claude(agent, { kind: "subscription" })) });
    assert.equal(isProjectSubagentRuntimeSelectionChange(previous, same), false, "naming the usual sign-in changes nothing");
    const billed = { ...previous, consultants: previous.consultants.map((agent, index) => index === 0 ? claude(agent, { kind: "anthropicApi" }) : agent) };
    assert.equal(isProjectSubagentRuntimeSelectionChange(previous, billed), true, "a subagent's billing is a runtime choice");
    assert.equal(isProjectSubagentRuntimeSelectionChange(billed, structuredClone(billed)), false, "equal records compare equal");
    const managerBilled = { ...previous, manager: claude(previous.manager, { kind: "vertex", region: "us-east5", projectId: "acme-ai-prod" }) };
    assert.equal(isProjectSubagentRuntimeSelectionChange(previous, managerBilled), false, "the Agent's billing is not a subagent choice");
    const added = factory.teamOfSize(3);
    const withBilling = { ...added, consultants: added.consultants.map((agent, index) => index < 2 ? claude(agent, { kind: "anthropicApi" }) : agent) };
    const before = { ...team, consultants: team.consultants.map((agent) => claude(agent, { kind: "anthropicApi" })) };
    assert.equal(isProjectTeamAddition(before, structuredClone(withBilling)), true, "an unchanged billed profile is unchanged");
  });

  await assertContractCase("ADR-496/STAFF-101: only a Claude Code profile saves billing, and billing never travels in a project file", () => {
    const original = factory.project();
    const created = createRegisteredProject(undefined, { ...original,
      team: { ...original.team, manager: { ...original.team.manager, runtimeKind: "claude-code-cli", configuredModel: "opus",
        billing: { kind: "bedrock", region: "us-east-1", awsProfile: "work" } } },
      occurredAt: "2026-12-11T09:00:00.000Z" }, "projectCreated");
    assert.deepEqual(applyProjectRegistryTransition(undefined, created, identity).projects[0].team.manager.billing,
      { kind: "bedrock", region: "us-east-1", awsProfile: "work" }, "the saved choice replays exactly");
    assert.throws(() => createRegisteredProject(undefined, { ...original,
      team: { ...original.team, manager: { ...original.team.manager, runtimeKind: "codex-cli", billing: { kind: "anthropicApi" } } },
      occurredAt: "2026-12-11T09:00:00.000Z" }, "projectCreated"), ProjectRegistryInvariantError);
    assert.throws(() => createRegisteredProject(undefined, { ...original,
      team: { ...original.team, manager: { ...original.team.manager, runtimeKind: "claude-code-cli",
        billing: { kind: "anthropicApi", apiKey: "sk-ant-x" } } },
      occurredAt: "2026-12-11T09:00:00.000Z" }, "projectCreated"), ProjectRegistryInvariantError);

    const team = { ...original.team, manager: { ...original.team.manager, runtimeKind: "claude-code-cli", configuredModel: "opus",
      billing: { kind: "anthropicApi" } } };
    assert.equal(portableTeam(team).team.manager.billing, undefined, "the receiving person chooses their own account");
    const unrunnable = portableTeam(team, () => false).team.manager;
    assert.equal(unrunnable.billing, undefined);
    assert.equal(unrunnable.runtimeKind, undefined, "an agent arriving without a runtime carries no billing either");
  });

  await assertContractCase("ADR-496: plan reports keep each window's latest numbers and nothing else", () => {
    const report = { windows: [{ kind: "fiveHour", usedPercent: 82, resetsAt: "2026-12-11T15:00:00.000Z", state: "warning" }],
      extraUsageInUse: false };
    assert.equal(isPlanUsageReport(report), true);
    for (const invalid of [
      {}, { windows: [] }, { windows: [{ kind: "fiveHour" }] },
      { windows: [{ kind: "daily", usedPercent: 1 }] },
      { windows: [{ kind: "weekly", usedPercent: 101 }] },
      { windows: [{ kind: "weekly", usedPercent: 4.5 }] },
      { windows: [{ kind: "weekly", usedPercent: 4, account: "someone@example.com" }] },
      { windows: [{ kind: "weekly", usedPercent: 4, resetsAt: "soon" }] },
      { windows: [{ kind: "weekly", usedPercent: 4 }], token: "x" },
    ]) assert.equal(isPlanUsageReport(invalid), false, JSON.stringify(invalid));
    assert.equal(isPlanUsageReport({ windows: [], extraUsageInUse: true }), true, "an extra-usage flag alone is a report");

    const first = mergePlanUsage(undefined, report, "2026-12-11T10:00:00.000Z");
    const second = mergePlanUsage(first, { windows: [{ kind: "weekly", usedPercent: 31 }] }, "2026-12-11T10:05:00.000Z");
    assert.deepEqual(second.windows.map(({ kind, usedPercent }) => [kind, usedPercent]), [["fiveHour", 82], ["weekly", 31]],
      "a report replaces only the windows it names, in a fixed order");
    assert.equal(second.extraUsageInUse, false, "a flag stays until a report states it again");
    assert.equal(second.observedAt, "2026-12-11T10:05:00.000Z");
    const replaced = mergePlanUsage(second, { windows: [{ kind: "weekly", usedPercent: 33 }] }, "2026-12-11T10:10:00.000Z", true);
    assert.deepEqual(replaced, { observedAt: "2026-12-11T10:10:00.000Z", windows: [{ kind: "weekly", usedPercent: 33 }] });
    assert.equal(epochToIso(1_765_500_000), "2025-12-12T00:40:00.000Z", "seconds since 1970");
    assert.equal(epochToIso(1_765_500_000_000), "2025-12-12T00:40:00.000Z", "or milliseconds");
    assert.equal(epochToIso("1765500000"), undefined);
  });

  await assertContractCase("FR-RUNTIME-002: session refusals resolve against the reported zone at failure time", () => {
    const failure = "Runtime error: Internal error: You've hit your session limit · resets 9:30pm (America/Los_Angeles)";
    assert.equal(providerSessionResetAt(failure, Date.parse("2026-12-15T01:39:32.060Z")), Date.parse("2026-12-15T05:30:00Z"));
    const clock = (time, now) => providerSessionResetAt("You've hit your session limit · resets " + time, Date.parse(now));
    assert.equal(clock("12am (Pacific/Auckland)", "2026-12-31T09:30:00Z"), Date.parse("2026-12-31T11:00:00Z"));
    assert.equal(clock("12:15 PM (Asia/Kathmandu)", "2026-12-15T05:00:00Z"), Date.parse("2026-12-15T06:30:00Z"));
    assert.equal(clock("3:30am (America/Los_Angeles)", "2026-03-08T09:55:00Z"), Date.parse("2026-03-08T10:30:00Z"));
    assert.equal(clock("2:30am (America/Los_Angeles)", "2026-03-08T09:55:00Z"), undefined, "spring clock gap");
    assert.equal(clock("1:30am (America/Los_Angeles)", "2026-11-01T08:55:00Z"), Date.parse("2026-11-01T09:30:00Z"));
    assert.equal(clock("9:30pm (UTC)", "2026-12-14T21:30:01Z"), undefined, "never infer a full-day wait");
    for (const text of ["9pm", "9pm (Missing/Zone)", "9pm (PST)", "13:30pm (UTC)", "9:70pm (UTC)", "tomorrow"]) {
      assert.equal(clock(text, "2026-12-14T20:00:00Z"), undefined, text);
    }
  });

  await assertContractCase("FR-RUNTIME-002: dated weekly resets use the provider clock and reject ambiguous dates", () => {
    const prefix = "Runtime error: Internal error: You've hit your weekly limit · resets ";
    const reset = (text, now = "2026-12-31T05:43:00Z") => providerSessionResetAt(prefix + text, Date.parse(now));
    const deadline = "Jan 4, 2027, 2pm (America/Los_Angeles)";
    assert.equal(reset(deadline), Date.parse("2027-01-04T22:00:00Z"));
    assert.equal(reset("Jan 4, 2027, 12:05am (Asia/Kathmandu)"), Date.parse("2027-01-03T18:20:00Z"));
    assert.equal(reset(deadline, "2027-01-04T22:00:00Z"), undefined);
    assert.equal(reset("Mar 8, 2026, 2:30am (America/Los_Angeles)", "2026-03-07T09:00:00Z"), undefined);
    assert.equal(reset("Nov 1, 2026, 1:30am (America/Los_Angeles)", "2026-11-01T06:00:00Z"), undefined);
    assert.equal(reset("Feb 30, 2027, 4pm (UTC)", "2027-02-28T15:00:00Z"), undefined);
    for (const text of ["Jan 4, 2027, 2pm", "Jan 4, 2027, 2pm (Missing/Zone)", "Jan 9, 2027, 2pm (UTC)"])
      assert.equal(reset(text), undefined);
  });

  await assertContractCase("FR-RUNTIME-002: explicit subscription deadlines exclude unrelated, stale and invalid errors", () => {
    const now = Date.parse("2026-11-04T22:00:00Z");
    const quota = "Subscription quota exhausted. Your usage window resets at ";
    const muse = "Runtime error: turn failed (terminal 'failed', kind 'modelError'): API error 429 [request_id=test-1]: " +
      quota + "2026-11-04T22:58:28Z. (rate_limit_error). The host marks this non-retryable";
    assert.equal(providerSessionResetAt(muse, now), Date.parse("2026-11-04T22:58:28Z"));
    assert.equal(providerSessionResetAt(quota + "2026-11-05T04:28:28.125+05:30.", now), Date.parse("2026-11-04T22:58:28.125Z"));
    assert.equal(providerSessionResetAt(quota + "2026-02-30T14:00:00Z", Date.parse("2026-02-27T10:00:00Z")), undefined);
    for (const text of [
      "API error 429: Too many requests. Retry later.", "Provider rate limited", quota + "2026-11-04T22:00:00Z",
      quota + "2026-11-04T22:58:28", quota + "2026-11-04T24:00:00Z", quota + "2099-12-01T12:00:00Z",
      "Warning: You've hit your session limit · resets 11pm (UTC)", "The tool returned: " + muse, " ".repeat(4000) + muse,
    ]) assert.equal(providerSessionResetAt(text, now), undefined, text.slice(0, 64));
    assert.equal(providerSessionResetAt(muse, NaN), undefined);
  });

  await assertContractCase("ADR-496: Codex's rate-limit answer becomes its plan windows; credits and spend limits stay out", () => {
    const answer = { id: "x", result: { rateLimits: {
      limitId: "codex", primary: { usedPercent: 12.4, windowDurationMins: 300, resetsAt: 1_765_500_000 },
      secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_765_900_000 },
      credits: { hasCredits: true, unlimited: false, balance: "12" }, planType: "pro" } } };
    assert.deepEqual(codexPlanUsageReport(answer), { windows: [
      { kind: "fiveHour", usedPercent: 12, resetsAt: "2025-12-12T00:40:00.000Z" },
      { kind: "weekly", usedPercent: 100, resetsAt: "2025-12-16T15:46:40.000Z", state: "limited" },
    ] });
    assert.deepEqual(codexPlanUsageReport({ result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 60 } } } }),
      { windows: [{ kind: "other", usedPercent: 5, minutes: 60 }] }, "a window known only by its length keeps the length");
    assert.equal(codexPlanUsageReport({ error: { code: -32601 } }), undefined);
    assert.equal(codexPlanUsageReport({ result: { rateLimits: { credits: { unlimited: true } } } }), undefined);
  });
}
