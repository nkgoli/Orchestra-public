/** ADR-273: subagents are spawned per Task from human-set profiles and resolve to that profile's configuration. */
import assert from "node:assert/strict";
import {
  activeTasksByProfile, agentAssignableProfileIds, agentModelFailed, agentRescue, agentRestarts, subagentModel, taskRecoveryProfiles, taskRecoveryRepeatsModel, taskRecoveryStep, triedModels, untriedModelProfileIds, waitsForReview, subagentsDoTheWork, createRegisteredProject, localModelEndpointKey, customEndpointLocation, isAgentAssignableProfile, isChannelMember, isSubagentId, isTeamAgent, resolveSubagent, resolveTeamAgent,
  spawnSubagentId, subagentProfileId, subagentShortLabel, teamAgentName, TASK_RESTART_REASON_PREFIX,
} from "../../../dist/domain/index.js";
import { FakeProjectRegistryFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

export async function verifyContract() {
  const team = {
    manager: { id: "agent-lead", name: "Lead", role: "Manager", color: "#112233", runtimeKind: "codex-cli", configuredModel: "gpt-6-astra" },
    consultants: [{ id: "agent-dev", name: "Dev", role: "Consultant", color: "#445566", runtimeKind: "claude-code-cli" }],
  };

  await assertContractCase("ADR-273: spawning is deterministic per coordinates and distinct per Task", () => {
    const first = spawnSubagentId("agent-dev", "delegation", "source-1", "task-a");
    assert.match(first, /^agent-dev\.sub-[0-9a-f]{12}$/u);
    assert.equal(spawnSubagentId("agent-dev", "delegation", "source-1", "task-a"), first);
    assert.notEqual(spawnSubagentId("agent-dev", "delegation", "source-1", "task-b"), first);
    assert.notEqual(spawnSubagentId("agent-dev", "delegation", "source-2", "task-a"), first);
    // Coordinates are joined unambiguously.
    assert.notEqual(spawnSubagentId("agent-dev", "ab", "c"), spawnSubagentId("agent-dev", "a", "bc"));
    // Spawning from a subagent uses its profile, never nesting suffixes.
    assert.match(spawnSubagentId(first, "x"), /^agent-dev\.sub-[0-9a-f]{12}$/u);
    assert.equal(isSubagentId(first), true);
    assert.equal(isSubagentId("agent-dev"), false);
    assert.equal(subagentProfileId(first), "agent-dev");
    assert.equal(subagentProfileId("agent-dev"), "agent-dev");
    assert.equal(subagentShortLabel(first), `sub-${first.slice(-12, -8)}`);
  });

  await assertContractCase("ADR-273: subagents resolve through their profile and keep their own ID", () => {
    const dev = spawnSubagentId("agent-dev", "t");
    const self = spawnSubagentId("agent-lead", "t");
    assert.deepEqual(resolveTeamAgent(team, dev), { ...team.consultants[0], id: dev });
    assert.equal(resolveTeamAgent(team, "agent-lead"), team.manager);
    assert.equal(resolveTeamAgent(team, self).configuredModel, "gpt-6-astra");
    // The Agent itself is not a subagent, but a subagent spawned from its profile is.
    assert.equal(resolveSubagent(team, "agent-lead"), undefined);
    assert.equal(resolveSubagent(team, self).id, self);
    assert.equal(resolveTeamAgent(team, spawnSubagentId("agent-gone", "t")), undefined);
    assert.equal(isTeamAgent(team, dev), true);
    assert.equal(isTeamAgent(team, "agent-gone"), false);
    assert.equal(teamAgentName(team, dev), `Dev · ${subagentShortLabel(dev)}`);
    assert.equal(teamAgentName(team, "agent-dev"), "Dev");
  });

  await assertContractCase("ADR-273: subagents share their profile's channel membership", () => {
    const dev = spawnSubagentId("agent-dev", "t");
    assert.equal(isChannelMember(["user-1", "agent-dev"], dev), true);
    assert.equal(isChannelMember(["user-1"], dev), false);
    assert.equal(isChannelMember(["user-1", "agent-dev"], "agent-dev"), true);
  });

  await assertContractCase("ADR-273: profile IDs cannot take the subagent form", () => {
    const factory = new FakeProjectRegistryFactory();
    const reserved = { ...team, consultants: [{ ...team.consultants[0], id: spawnSubagentId("agent-dev", "t") }] };
    assert.throws(() => createRegisteredProject(undefined, { ...factory.project({ team: reserved }), occurredAt: "2026-09-24T00:00:00.000Z" }, "projectCreated"),
      /reserved for subagents/u);
  });

  await assertContractCase("ADR-293: model servers on this machine or the local network share one turn lock per host and port", () => {
    assert.equal(localModelEndpointKey("http://127.0.0.1:11434/v1"), "local-model:loopback:11434");
    assert.equal(localModelEndpointKey("http://localhost:11434"), "local-model:loopback:11434", "loopback spellings are one server");
    assert.equal(localModelEndpointKey("http://[::1]:1234/v1"), "local-model:loopback:1234");
    assert.equal(localModelEndpointKey("http://192.168.1.20:8000/v1"), "local-model:192.168.1.20:8000");
    assert.equal(localModelEndpointKey("http://10.0.0.5/v1"), "local-model:10.0.0.5:80");
    assert.equal(localModelEndpointKey("http://172.20.1.1:8080"), "local-model:172.20.1.1:8080");
    assert.equal(localModelEndpointKey("http://gpu-box.local:8080"), "local-model:gpu-box.local:8080");
    assert.equal(localModelEndpointKey("http://[fd00::2]:8000"), "local-model:fd00::2:8000");
    for (const remote of ["https://api.openai.com/v1", "https://openrouter.ai/api/v1", "http://172.32.0.1:8000", "https://fcbarcelona.com/v1",
      "https://fd-models.example.com", "not a url", "file:///tmp/model"]) {
      assert.equal(localModelEndpointKey(remote), undefined, remote);
    }
  });

  await assertContractCase("ADR-415: an endpoint runs on this machine, the local network or elsewhere, by ADR-293's host rule", () => {
    for (const [url, location] of [
      ["http://127.0.0.1:11434/v1", "thisMachine"], ["http://localhost:8080", "thisMachine"], ["http://[::1]:1234/v1", "thisMachine"],
      ["http://models.localhost:8080", "thisMachine"], ["http://192.168.1.20:8000/v1", "localNetwork"], ["http://10.0.0.5/v1", "localNetwork"],
      ["http://172.20.1.1:8080", "localNetwork"], ["http://169.254.10.2", "localNetwork"], ["http://gpu-box.local:8080", "localNetwork"],
      ["http://[fd00::2]:8000", "localNetwork"], ["http://[fe80::1]:8000", "localNetwork"], ["https://api.openai.com/v1", "remote"],
      ["http://172.32.0.1:8000", "remote"], ["https://fd-models.example.com", "remote"], ["https://fcbarcelona.com/v1", "remote"],
    ]) {
      assert.equal(customEndpointLocation(url), location, url);
      // The turn lock holds exactly the endpoints that do not run elsewhere.
      assert.equal(localModelEndpointKey(url) === undefined, location === "remote", url);
    }
    for (const invalid of ["not a url", "file:///tmp/model", "ftp://models.example"]) assert.equal(customEndpointLocation(invalid), undefined, invalid);
  });

  await assertContractCase("ADR-356: one way of working: subagents do the work while the team has a subagent profile; stored settings load and change nothing", () => {
    const factory = new FakeProjectRegistryFactory();
    const create = (value) => createRegisteredProject(undefined, { ...factory.project({ team: value }), occurredAt: "2026-09-25T00:00:00.000Z" }, "projectCreated");
    assert.equal(subagentsDoTheWork(team), true);
    assert.equal(isAgentAssignableProfile(team, "agent-lead"), false);
    assert.equal(isAgentAssignableProfile(team, "agent-dev"), true);
    assert.deepEqual([...agentAssignableProfileIds(team)], ["agent-dev"]);
    const solo = { ...team, consultants: [] };
    assert.equal(subagentsDoTheWork(solo), false);
    assert.deepEqual([...agentAssignableProfileIds(solo)], ["agent-lead"], "a team with only the Agent runs Tasks through subagents of its profile");
    // Stored Conserve tokens, delegate-only and Agent-merge values still load, with or without a subagent profile, and change nothing.
    for (const manager of [{ ...team.manager, conserveTokens: false }, { ...team.manager, conserveTokens: true },
      { ...team.manager, delegateOnly: true }, { ...team.manager, agentMerges: true }]) {
      assert.equal(create({ ...team, manager }).project.team.manager.id, "agent-lead");
      assert.equal(create({ ...solo, manager }).project.team.manager.id, "agent-lead");
      assert.equal(subagentsDoTheWork({ ...team, manager }), true);
      assert.equal(subagentsDoTheWork({ ...solo, manager }), false);
    }
    assert.throws(() => create({ ...team, consultants: [{ ...team.consultants[0], conserveTokens: false }] }), /Agent profile only/u);
  });

  await assertContractCase("ADR-356: a takeover changes model; the Agent's own profile rescues a Task only once no subagent model is left to try, and only once", () => {
    const profile = (id, configuredModel) => ({ ...team.consultants[0], id, name: id, configuredModel });
    // Dev and Ops run Qwen 3.8, QA runs Sol 6.1 and the Agent runs gpt-6-astra.
    const qwen = { ...team, consultants: [profile("agent-dev", "qwen-3.8"), profile("agent-ops", "Qwen-3.8")] };
    const mixed = { ...team, consultants: [...qwen.consultants, profile("agent-qa", "sol-6.1")] };
    const at = (minute) => `2026-10-05T12:${String(minute).padStart(2, "0")}:00.000Z`;
    const task = (owners, submittedAt) => ({ submissions: submittedAt === undefined ? [] : [{ submittedAt }],
      assignments: owners.map((id, index) => ({ owner: { kind: "agent", id }, assignedAt: at(index), active: index === owners.length - 1 })) });
    // A profile's model is its configured model, case aside, or else its runtime's default.
    assert.equal(subagentModel(qwen.consultants[0]), subagentModel(qwen.consultants[1]));
    assert.notEqual(subagentModel(team.consultants[0]), subagentModel({ ...team.consultants[0], runtimeKind: "codex-cli" }));
    assert.deepEqual([...triedModels(mixed, task(["agent-dev.sub-000000000001"]))], ["qwen-3.8"]);
    assert.deepEqual(untriedModelProfileIds(mixed, task(["agent-dev.sub-000000000001"])), ["agent-qa"], "another Qwen profile is no takeover");
    assert.equal(agentRescue(mixed, task(["agent-dev.sub-000000000001"]), 0, 2), "notYet", "a profile of another model is left to try");
    assert.equal(agentRescue(qwen, task(["agent-dev.sub-000000000001"]), 0, 2), "available", "once one Qwen fails, the other Qwen profile is not worth trying");
    assert.equal(agentRescue(mixed, task(["agent-dev.sub-000000000001", "agent-qa.sub-000000000002"]), 1, 2), "available", "every subagent model has owned it");
    assert.equal(agentRescue(team, task(["agent-dev.sub-000000000001"]), 0, 2), "available", "with one subagent profile, its failure is enough");
    assert.equal(agentRescue(mixed, task(["agent-dev.sub-000000000001", "agent-ops.sub-000000000002", "agent-dev.sub-000000000003"]), 2, 2), "available",
      "fresh subagents used the takeover limit, though a model is untried");
    // A submission starts over: only owners since it count, the current one always.
    assert.equal(agentRescue(mixed, task(["agent-qa.sub-000000000001", "agent-dev.sub-000000000002"], "2026-10-05T12:00:30.000Z"), 0, 2), "notYet");
    assert.equal(agentRescue(mixed, task(["agent-qa.sub-000000000001", "agent-dev.sub-000000000002"], "2026-10-05T12:05:00.000Z"), 0, 2), "notYet");
    assert.deepEqual(untriedModelProfileIds(mixed, task(["agent-qa.sub-000000000001", "agent-dev.sub-000000000002"], "2026-10-05T12:00:30.000Z")), ["agent-qa"]);
    assert.equal(agentRescue(mixed, task(["agent-dev.sub-000000000001", "agent-qa.sub-000000000002", "agent-lead.sub-000000000003"]), 2, 2), "used", "the rescue happens once");
    // ADR-374: a subagent profile of the Agent's own model already failed it. The rescue would repeat that model, which is a
    // warning on the request, not a refusal: Orchestra's own bookkeeping never blocks a recovery step.
    const astra = { ...mixed, consultants: [...mixed.consultants, profile("agent-astra", "GPT-6-astra")] };
    const astraFailed = task(["agent-dev.sub-000000000001", "agent-qa.sub-000000000002", "agent-astra.sub-000000000003"]);
    assert.equal(agentRescue(astra, astraFailed, 2, 3), "available");
    assert.equal(agentModelFailed(astra, astraFailed), true);
    assert.equal(agentModelFailed(mixed, task(["agent-dev.sub-000000000001"])), false);
    assert.equal(agentRescue(mixed, task(["agent-dev.sub-000000000001", "agent-qa.sub-000000000002"]), 1, 0), "off", "no rescue while takeovers are switched off");
  });

  await assertContractCase("ADR-374: a stalled Task always has a concrete next step, and the human decides only once every step is used up", () => {
    const profile = (id, configuredModel) => ({ ...team.consultants[0], id, name: id, configuredModel });
    // The live bind: the Agent and two subagent profiles run gpt-6-sol, and one profile runs another model.
    const sol = { ...team, manager: { ...team.manager, configuredModel: "gpt-6-sol" },
      consultants: [profile("agent-mischief", "gpt-6-sol"), profile("agent-marauder", "GPT-6-sol"), profile("agent-padfoot", "qwen-3.8")] };
    const owned = (...owners) => ({ submissions: [], assignments: owners.map((id, index) =>
      ({ owner: { kind: "agent", id }, assignedAt: `2026-10-07T12:0${index}:00.000Z`, active: index === owners.length - 1 })) });
    const limits = { retries: 2, takeovers: 2, restarts: 1 };
    const step = (task, retries, takeovers, restarts = 0, team = sol, activeTasks) =>
      taskRecoveryStep({ team, task, retries, takeovers, restarts, limits, activeTasks });
    const failed = owned("agent-mischief.sub-000000000001");
    assert.deepEqual(step(failed, 0, 0), { next: "retry", retriesLeft: 2 });
    assert.deepEqual(step(failed, 1, 0), { next: "retry", retriesLeft: 1 });
    // The untried model comes first; the profiles of the model that failed stay on the list, the one that just failed last, so a
    // takeover never dead-ends.
    assert.deepEqual(step(failed, 2, 0), { next: "handover", profiles: ["agent-padfoot", "agent-marauder", "agent-mischief"], takeoversLeft: 2 });
    const otherModel = owned("agent-padfoot.sub-000000000001");
    assert.deepEqual(taskRecoveryProfiles(sol, otherModel, new Map([["agent-mischief", 3]])), ["agent-marauder", "agent-mischief", "agent-padfoot"],
      "within a model, the profile with the fewest active Tasks first");
    assert.equal(taskRecoveryRepeatsModel(sol, failed, "agent-marauder"), true, "another gpt-6-sol profile repeats the model: a warning");
    assert.equal(taskRecoveryRepeatsModel(sol, failed, "agent-padfoot"), false);
    // A team whose every profile runs one model still has a next step.
    const single = { ...sol, consultants: sol.consultants.slice(0, 2) };
    assert.deepEqual(step(failed, 2, 0, 0, single), { next: "handover", profiles: ["agent-marauder", "agent-mischief"], takeoversLeft: 2 });
    // Takeovers used: the Agent's rescue, once, with the human's Allow, though its model already failed the Task.
    const handedOver = owned("agent-mischief.sub-000000000001", "agent-padfoot.sub-000000000002", "agent-marauder.sub-000000000003");
    assert.deepEqual(step(handedOver, 2, 2), { next: "agentRescue" });
    assert.equal(agentModelFailed(sol, handedOver), true);
    // The rescue used: the restart, whose copy starts every step over; then the human.
    const rescued = owned("agent-mischief.sub-000000000001", "agent-padfoot.sub-000000000002", "agent-lead.sub-000000000003");
    assert.deepEqual(step(rescued, 2, 2), { next: "restart", profiles: ["agent-mischief", "agent-marauder", "agent-padfoot"], restartsLeft: 1 });
    assert.deepEqual(step(rescued, 2, 2, 1), { next: "human" });
    assert.deepEqual(step(owned("agent-mischief.sub-000000000009"), 0, 0, 1), { next: "retry", retriesLeft: 2 }, "a copy retries afresh");
    // Takeovers switched off: no handover or rescue, straight to the restart.
    assert.deepEqual(taskRecoveryStep({ team: sol, task: failed, retries: 2, takeovers: 0, restarts: 0, limits: { ...limits, takeovers: 0 } }),
      { next: "restart", profiles: ["agent-padfoot", "agent-marauder", "agent-mischief"], restartsLeft: 1 });
    // A team with only the Agent hands over to a fresh subagent of its profile, and has no rescue.
    const solo = { ...sol, consultants: [] };
    assert.deepEqual(step(owned("agent-lead.sub-000000000001"), 2, 0, 0, solo), { next: "handover", profiles: ["agent-lead"], takeoversLeft: 2 });
    assert.deepEqual(step(owned("agent-lead.sub-000000000001", "agent-lead.sub-000000000002"), 2, 2, 0, solo),
      { next: "restart", profiles: ["agent-lead"], restartsLeft: 1 });

    // The Agent's restarts of a Task's line, back along its supersedes links, until the human reset it.
    const tombstone = (id, kind, supersedes) => ({ id, links: supersedes === undefined ? [] : [{ kind: "supersedes", sourceId: id, targetId: supersedes, hard: false }],
      resolutions: kind === undefined ? [] : [{ summaryRef: kind === "authored" ? "Replaced with a narrower Task." : `${TASK_RESTART_REASON_PREFIX}source-${id}:stuck`,
        verifiedBy: { kind: kind === "human" ? "user" : "agent", id: kind === "human" ? "user-1" : "agent-lead" } }] });
    const line = new Map([["t1", tombstone("t1", "human")], ["t2", tombstone("t2", "agent", "t1")], ["t3", tombstone("t3", "agent", "t2")],
      ["t5", tombstone("t5", "authored")], ["t6", tombstone("t6", "agent", "t5")]]);
    const read = (id) => line.get(id);
    assert.equal(agentRestarts({ id: "t4", links: [{ kind: "supersedes", sourceId: "t4", targetId: "t3", hard: false }] }, read), 2,
      "two restarts by the Agent since the human's Reset");
    assert.equal(agentRestarts({ id: "t2b", links: [{ kind: "supersedes", sourceId: "t2b", targetId: "t1", hard: false }] }, read), 0,
      "the human's Reset starts the count over");
    assert.equal(agentRestarts({ id: "t7", links: [{ kind: "supersedes", sourceId: "t7", targetId: "t6", hard: false }] }, read), 1,
      "a replacement the Agent wrote with its own contract starts the count over");
    assert.equal(agentRestarts({ id: "t0", links: [] }, read), 0, "a Task that replaces none was never restarted");
    const loop = new Map([["a", tombstone("a", "agent", "b")], ["b", tombstone("b", "agent", "a")]]);
    assert.equal(agentRestarts({ id: "c", links: [{ kind: "supersedes", sourceId: "c", targetId: "a", hard: false }] }, (id) => loop.get(id)), 2,
      "a malformed loop of links is counted once each");
  });

  await assertContractCase("ADR-356: a Task that cannot start until a result under review is accepted is waiting, not working", () => {
    const result = (sharedCheckout) => ({ lifecycle: "VERIFYING", resolutions: [], executionContract: sharedCheckout === undefined ? {} : { git: { sharedCheckout } } });
    const dependent = (lifecycle = "CLAIMED", hard = true) => ({ lifecycle, links: [{ kind: "depends_on", hard, targetId: "task:a" }] });
    const read = (state) => (id) => id === "task:a" ? state : undefined;
    assert.equal(waitsForReview(team, dependent(), read(result())), true, "outside a shared checkout the dependent waits for the review");
    const inCheckout = (sharedCheckout) => ({ ...dependent(), executionContract: { git: { sharedCheckout } } });
    assert.equal(waitsForReview(team, inCheckout("request-1"), read(result("request-1"))), false, "the same shared checkout lets it start on submission");
    assert.equal(waitsForReview(team, inCheckout("request-2"), read(result("request-1"))), true, "a separate checkout waits for settlement");
    assert.equal(waitsForReview(team, dependent(), read(result("request-1"))), true, "unknown request membership cannot establish access to the submitted result");
    assert.equal(waitsForReview(team, dependent("IN_PROGRESS"), read(result())), false, "a started Task is working");
    assert.equal(waitsForReview(team, dependent("CLAIMED", false), read(result())), false, "a soft link holds nothing back");
    assert.equal(waitsForReview(team, dependent(), read({ lifecycle: "IN_PROGRESS", resolutions: [] })), false, "a running dependency is no review");
    assert.equal(waitsForReview({ ...team, consultants: [] }, dependent(), read(result())), false, "a team with only the Agent has no batched review");
  });

  await assertContractCase("ADR-357: a profile's active Tasks are the unsubmitted Tasks its subagents hold", () => {
    const task = (state, id, extra = {}) => ({ level: "task", state, assignedTo: id === null ? null : { kind: "agent", id }, ...extra });
    const dev = (ref) => spawnSubagentId("agent-dev", "delegation", "source-1", ref);
    const load = activeTasksByProfile([
      task("BACKLOG", dev("a")), task("READY", dev("b")), task("CLAIMED", dev("c")), task("IN_PROGRESS", "agent-ops"),
      task("VERIFYING", dev("d")), task("RESOLVED", dev("e")), task("CLOSED", dev("f")), task("CANCELLED", dev("g")),
      task("IN_PROGRESS", null), task("IN_PROGRESS", "human-1", { assignedTo: { kind: "human", id: "human-1" } }),
      task("IN_PROGRESS", dev("h"), { level: "feature" }),
    ]);
    assert.deepEqual(Object.fromEntries(load), { "agent-dev": 3, "agent-ops": 1 });
  });

  await assertContractCase("ADR-280/290: a profile carries bounded instructions; a stored role still loads", () => {
    const factory = new FakeProjectRegistryFactory();
    const create = (value) => createRegisteredProject(undefined, { ...factory.project({ team: value }), occurredAt: "2026-09-24T00:00:00.000Z" }, "projectCreated");
    const instructed = { ...team.consultants[0], subagentRole: "explorer", roleInstructions: "Cite file paths." };
    const created = create({ ...team, consultants: [instructed] }).project.team;
    assert.equal(resolveSubagent(created, spawnSubagentId(instructed.id, "delegation", "m", "a")).roleInstructions, "Cite file paths.");
    assert.throws(() => create({ ...team, consultants: [{ ...instructed, roleInstructions: " " }] }), /role instructions are invalid/u);
    assert.throws(() => create({ ...team, consultants: [{ ...instructed, roleInstructions: "x".repeat(2001) }] }), /role instructions are invalid/u);
  });
}
