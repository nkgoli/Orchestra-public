/** Verifies simple Manager/Consultant teams through the fully composed sidecar runtime. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProjectRegistryFactory } from "../../../../../testkit/src/fake-project-registry.mjs";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("P10TEAMADD-01/P10PROVIDERSWITCHSTOPFIX-01/STAFF-101: adding or selecting a subagent runtime during an Agent turn preserves its authority and starts no work", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-live-team-add-"));
    const factory = new FakeProjectRegistryFactory(), prepared = [], turns = [];
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let runtime, context, session, activeTurn;
    const request = async (path, method = "GET", body, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken,
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    };
    try {
      runtime = await startSidecar({ dataRoot: root, codingAgentReadiness: {
        snapshot: () => [{ runtimeKind: "codex-cli", displayName: "Fixture Codex", state: "available", reason: "authenticated" }],
        async refresh() { return this.snapshot(); },
        async refreshModels(kind) { return kind === "codex-cli" ? [{ id: "gpt-6-sol", label: "Sol" }] : []; },
      }, workExecutorFactory: async input => {
        context = input;
        return { executor: { async execute() { assert.fail("An addition does not authorize a Task"); } },
          managerTurns: {
            /** Keep the exact active bridge across profile additions. */
            async prepare(projectId) {
              const project = await input.loadProject(projectId);
              prepared.push(project.team.consultants.map(agent => agent.id));
              session ??= input.managerContextBridge.provision({ projectId, projectRevision: project.revision,
                agentId: project.team.manager.id, workspaceRoot: root, runtimeKind: "codex-cli" });
            },
            /** Suspend one real sidecar turn while its team is saved through HTTP. */
            async decide(turn) {
              turns.push(turn);
              activeTurn = { ...turn, attemptId: `manager-turn:${turn.sourceMessageId}` };
              await input.managerContextBridge.activate(session.subjectId, activeTurn);
              started.resolve();
              try {
                await release.promise;
                return { kind: "conversation", reply: "The active turn survived." };
              } finally { input.managerContextBridge.deactivate(session.subjectId, activeTurn.attemptId); }
            },
          } };
      } });
      const accounts = await request("/settings/provider-accounts");
      await request("/settings/provider-accounts/model-preferences", "POST", { expectedVersion: accounts.version,
        idempotencyKey: "enable-future-fixture-model", runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-sol"], defaultModelId: "" });
      let registry = (await request("/projects")).registry;
      const team = factory.teamOfSize(2);
      team.manager.runtimeKind = "codex-cli";
      registry = (await request("/projects", "POST", { project: factory.project({ id: "live-add", team }),
        expectedVersion: registry.version, idempotencyKey: "create-live-add" }, 201)).registry;
      await request("/projects/live-add/activate", "POST");
      const { projection } = await request("/client/cockpit?projectId=live-add&views=");
      await request(`/phase3/channels/${projection.selectedChannelId}/messages`, "POST", {
        projectId: "live-add", expectedVersion: projection.selectedChannelVersion,
        content: "Keep working while I add another profile.", idempotencyKey: "start-live-turn",
      }, 202);
      await started.promise;
      const before = await context.managerContextBridge.gitUpstreamAuthority(session.subjectId);
      const expanded = { ...team, consultants: factory.teamOfSize(3).consultants };
      const save = { team: expanded, expectedVersion: registry.version, expectedProjectRevision: 1, idempotencyKey: "add-live-profile" };
      const result = await request("/projects/live-add/team", "PUT", save);
      assert.equal(result.project.revision, 1);
      assert.deepEqual(prepared, [["agent-2"], ["agent-2", "agent-3"]]);
      await before.validate();
      const after = await context.managerContextBridge.gitUpstreamAuthority(session.subjectId);
      assert.equal(after.turnId, before.turnId, "the same turn retains its valid bridge");
      assert.equal(turns.length, 1, "saving does not replay the Agent turn");
      assert.equal((await request("/client/cockpit?projectId=live-add&views=")).projection.workspaceTeam.consultants.length, 2);
      const selected = { ...expanded, consultants: expanded.consultants.map((agent, index) => index === 0
        ? { ...agent, runtimeKind: "codex-cli", configuredModel: "gpt-6-sol" } : agent) };
      const selectionSave = { team: selected, expectedVersion: result.registry.version, expectedProjectRevision: 1,
        idempotencyKey: "select-live-profile" };
      const selectionResult = await request("/projects/live-add/team", "PUT", selectionSave);
      assert.equal(selectionResult.project.revision, 1);
      assert.equal(selectionResult.registry.version, result.registry.version + 1);
      assert.equal(selectionResult.project.team.consultants[0].configuredModel, "gpt-6-sol");
      assert.equal(turns.length, 1);
      assert.equal(prepared.length, 3, "the changed selection refreshes readiness on the existing authority revision");
      await before.validate();
      assert.equal((await context.managerContextBridge.gitUpstreamAuthority(session.subjectId)).turnId, before.turnId);
      const replay = await request("/projects/live-add/team", "PUT", selectionSave);
      assert.equal(replay.registry.version, selectionResult.registry.version, "an exact save replay does not alter revision or restart the Agent");
      assert.equal(prepared.length, 4, "replaying a save may refresh readiness but never redispatches the held Agent turn");
      assert.equal(turns.length, 1);
      await request("/projects/live-add/team", "PUT", { ...save, team,
        expectedVersion: selectionResult.registry.version, idempotencyKey: "remove-while-busy" }, 409);
      await before.validate();
    } finally {
      release.resolve();
      await runtime?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  await assertContractCase("PM-121/UI-120: a fresh client can restore the project's type and current mode after service restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-journey-"));
    let runtime, isMediaProject;
    const turns = [], release = Promise.withResolvers();
    const boot = () => startSidecar({
      dataRoot: root,
      workExecutorFactory: async context => {
        isMediaProject = context.isMediaProject;
        return {
          executor: { async execute() { assert.fail("No Task was authorized"); } },
          managerTurns: { supportsConcurrentSessions: true, async prepare() {}, async decide(turn) {
            if (turn.projectId === "direct") {
              turns.push(turn.sessionKind);
              await release.promise;
            }
            return { kind: "conversation", reply: "Recorded." };
          } },
        };
      },
    });
    const load = async (projectId = "welcome") => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/client/cockpit?projectId=${projectId}&views=`,
        { headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(response.status, 200);
      return (await response.json()).projection;
    };
    const post = async (state, content, selection, projectId = "welcome") => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/phase3/channels/${state.selectedChannelId}/messages`, {
        method: "POST", headers: { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" },
        body: JSON.stringify({ projectId, expectedVersion: state.selectedChannelVersion, content,
          idempotencyKey: "select-" + projectId + "-" + selection.journeyMode + "-" + state.selectedChannelVersion, ...selection }),
      });
      assert.equal(response.status, 202, await response.text());
    };
    try {
      runtime = await boot();
      const initial = await load();
      assert.equal("journeyMode" in initial || "journeyKind" in initial, false);
      assert.equal(await isMediaProject("welcome"), false);
      await post(initial, "Start a game.", { journeyMode: "oneShot", journeyKind: "game" });
      const running = await load();
      assert.deepEqual([running.journeyMode, running.journeyKind], ["oneShot", "game"]);
      await post(running, "Wait for my review.", { journeyMode: "guided" });
      await runtime.close();
      runtime = await boot();
      const restored = await load();
      assert.deepEqual([restored.journeyMode, restored.journeyKind], ["guided", "game"]);
      assert.equal(await isMediaProject("welcome"), true);
      for (const kind of ["app", "model", "research", "video", "website"]) {
        await post(await load(), "A video game with images.", { journeyMode: "guided", journeyKind: kind });
        assert.equal(await isMediaProject("welcome"), ["model", "video"].includes(kind), kind);
      }
      // The welcome room has no assigned team. Exercise both real lanes on a staffed project.
      const factory = new FakeProjectRegistryFactory(), base = "http://127.0.0.1:" + runtime.port + "/projects";
      const headers = { "x-orchestra-session": runtime.sessionToken };
      const { registry } = await (await fetch(base, { headers })).json();
      const created = await fetch(base, { method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ project: factory.project({ id: "direct", team: factory.teamOfSize(2) }),
          expectedVersion: registry.version, idempotencyKey: "direct-create" }) });
      assert.equal(created.status, 201, await created.text());
      assert.equal((await fetch(base + "/direct/activate", { method: "POST", headers })).status, 200);
      for (const [index, content] of ["Start a game.", "Keep it private."].entries()) {
        await post(await load("direct"), content, { journeyMode: "oneShot", journeyKind: "game" }, "direct");
        const until = Date.now() + 8000;
        while (turns.length <= index && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
        assert.deepEqual(turns, ["project", "human"].slice(0, index + 1));
      }
    } finally {
      release.resolve();
      await runtime?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  await assertContractCase("STAFF-130: each team size survives HTTP/SQLite/restart without implicit activation", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-simple-teams-"));
    const factory = new FakeProjectRegistryFactory();
    const cases = [
      { id: "team-1", team: factory.teamOfSize(1) },
      { id: "team-3", team: factory.teamOfSize(3) },
    ];
    const prepared = [];

    const boot = () => startSidecar({
      dataRoot: root,
      workExecutorFactory: async () => ({
        executor: {
          // Fails if passive team inspection starts executable work.
          async execute() { assert.fail("No task was authorized"); },
        },
        managerTurns: {

          // Records runtime preparation caused by explicit activation.
          async prepare(projectId) { prepared.push(projectId); },

          // Fails if configuration or inspection invents a Manager objective.
          async decide() { assert.fail("No objective was submitted"); },
        },
      }),
    });
    let runtime;

    const request = async (path, method = "GET", body, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
        method,
        headers: { "x-orchestra-session": runtime.sessionToken,
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(response.status, status, await response.clone().text());
      return response.json();
    };
    try {
      runtime = await boot();

      let registry = (await request("/projects")).registry;
      for (const { id, team } of cases) {
        registry = (await request("/projects", "POST", {
          project: factory.project({ id, team }), expectedVersion: registry.version, idempotencyKey: `create-${id}`,
        }, 201)).registry;
        const { projection } = await request(`/client/cockpit?projectId=${id}`);
        assert.deepEqual(projection.workspaceTeam, team);
      }
      const imported = { id: "imported", team: factory.teamOfSize(3) };
      await request("/projects/import", "POST", {
        projectId: imported.id,
        team: imported.team,
        definition: JSON.stringify({ schemaVersion: 1, projectName: "Imported team", agents: [], workflows: [], policyRefs: [], providerRefs: [], channels: [] }),
        expectedVersion: registry.version, idempotencyKey: "import-team",
      }, 201);
      cases.push(imported);
      assert.deepEqual((await request("/client/cockpit?projectId=imported")).projection.workspaceTeam, imported.team);
      assert.deepEqual(prepared, [], "Creating and viewing teams must not prepare runtimes");
      await request("/projects/team-1/activate", "POST");
      assert.deepEqual(prepared, ["team-1"], "Only explicit Resume prepares the selected team");
      await runtime.close();
      runtime = undefined;
      runtime = await boot();
      for (const { id, team } of cases) {
        const { projection } = await request(`/client/cockpit?projectId=${id}`);
        assert.deepEqual(projection.workspaceTeam, team, `${id} persisted without losing membership`);
      }
      assert.deepEqual(prepared, ["team-1"], "Restart and inspection must not reactivate any team");

      registry = (await request("/projects")).registry;
      const project = registry.projects.find(({ id }) => id === "team-3");
      const replacement = {
        manager: project.team.consultants[0],
        consultants: [project.team.manager, project.team.consultants[1]],
      };
      await request("/projects/team-3/team", "PUT", {
        team: replacement, expectedVersion: registry.version, expectedProjectRevision: project.revision,
        idempotencyKey: "replace-manager",
      });
      assert.deepEqual((await request("/client/cockpit?projectId=team-3")).projection.workspaceTeam, {
        manager: { ...replacement.manager, role: "Manager" },
        consultants: replacement.consultants.map((agent) => ({ ...agent, role: "Consultant" })),
      });
      assert.deepEqual(prepared, ["team-1"], "A paused team change does not prepare a replacement runtime");
    } finally {
      await runtime?.close();
      // SQLite can retain the unique test DB briefly on Windows after close; never hide a different cleanup failure.
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch((error) => {
        if (error.code !== "EBUSY") throw error;
      });
    }
  });
}
