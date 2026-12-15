/** Project registry route contracts using the production registry service over a fake event store. */

import assert from "node:assert/strict";
import { PROJECT_RUNTIME_KINDS } from "../../../dist/domain/index.js";
import {
  ProjectRegistryService,
  ProjectCreationProgressTracker,
} from "../../../dist/application/index.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerProjectRegistryRoutes,
} from "../../../dist/transport/index.js";
import { FakeEventStore, FakeProjectRegistryFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify authenticated creation, folder selection, team/provider binding, progress, lifecycle commands, deletion and portable import without launching agents. */
export async function verifyContract() {
  const TOKEN = "project-registry-token-with-thirty-two-bytes";

  /** Share a deterministic ID sequence across events, requests and correlations in each fixture. */
  class SequentialIds {
    #value = 0;
    /** Return the next fixture identifier. */
    nextId() {
      return `id-${++this.#value}`;
    }
  }

  /** Create an authenticated registry server with injectable workspace, lifecycle and diagnostic behavior. */
  async function fixture(options = {}) {
    const events = new FakeEventStore();
    const ids = new SequentialIds();
    const registry = new ProjectRegistryService({
      events,
      clock: { now: () => "2026-07-28T00:00:00.000Z" },
      eventIds: ids,
      prepareWorkspace: options.prepareWorkspace,
      findSelectedProject: options.findSelectedProject,
    });
    const reconciled = [];
    const activated = [];
    const managerRetries = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: ids,
      correlationIds: ids,

      /** Bind registry routes to the real service and recording lifecycle callbacks. */
      registerRoutes(instance) {
        registerProjectRegistryRoutes(instance, {
          ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
          now: () => 1000,
          registry,
          authorizer: {
            /** Grant the fixture user registry authority unless the case explicitly revokes it. */
            async authorize({ tenantId, subjectId }) {
              if (options.authorized?.() === false) return { status: "denied" };
              return {
                status: "authorized",
                authority: {
                  tenantId,
                  subjectId,
                  actorId: subjectId,
                  correlationId: "registry-test",
                  classification: ["local"],
                },
              };
            },
          },
          fingerprint: (preimage) => `fingerprint:${preimage}`,
          reconcile: async (state) => {
            reconciled.push(state.version);
            await options.reconcile?.(state);
          },
          activate: async (projectId) => activated.push(projectId),
          resetProject: options.resetProject,
          retryManager: async (projectId) => {
            managerRetries.push(projectId);
            if (options.retryManager) return options.retryManager(projectId);
            return { retried: 2, status: "completed" };
          },
          assertDeletable: options.assertDeletable ?? (async () => undefined),
          assertTeamEditable: options.assertTeamEditable ?? (async () => undefined),
        });
      },
    });
    return { server, registry, events, reconciled, activated, managerRetries };
  }

  /** Return a minimal portable project definition with no assigned agents. */
  function project() {
    return {
      id: "project-one",
      name: "Project One",
      organization: "Local",
      environment: "Development",
      dataClassification: "local",
      definitionSchemaVersion: 1,
      team: { manager: { id: "manager-one", name: "Manager", role: "Manager", color: "#7ea8ee" }, consultants: [] },
    };
  }

  await assertContractCase("UI-157: a provider retry is scoped to one exact Task, version and owner", async () => {
    const requests = [];
    const context = await fixture({ resetProject: async (projectId, command) => {
      requests.push({ projectId, command });
      return { status: "reset", restarted: [], failed: [{ workItemId: "task:1", reasonCode: "TASK_RETRY_NOT_CURRENT" }] };
    } });
    const headers = { "x-orchestra-session": TOKEN };
    const retry = { idempotencyKey: "retry-one", workItemIds: ["task:1"],
      providerRetry: { expectedVersion: 6, expectedAgentId: "worker.sub-0123456789ab" } };
    const submit = payload => context.server.inject({ method: "POST", url: "/projects/project-one/reset", headers, payload });
    try {
      await context.server.inject({ method: "POST", url: "/projects", headers,
        payload: { project: project(), expectedVersion: 0, idempotencyKey: "create-project-one" } });
      for (const invalid of [{ workItemIds: undefined }, { workItemIds: ["task:1", "task:2"] },
        { providerRetry: { expectedVersion: 6 } }, { providerRetry: { ...retry.providerRetry, expectedVersion: 0 } }]) {
        assert.equal((await submit({ ...retry, ...invalid })).statusCode, 400);
      }
      assert.equal(requests.length, 0);
      assert.equal((await submit(retry)).json().failed[0].reasonCode, "TASK_RETRY_NOT_CURRENT");
      assert.deepEqual(requests, [{ projectId: "project-one", command: retry }]);
    } finally { await context.server.close(); }
  });

  await assertContractCase("FR-GIT-001/UI-106: folder open authenticates, returns the actual project and leaves activation explicit", async () => {
    let registered;
    // Folder selection is represented by an opaque ID; no host picker or real user folder is opened.
    const context = await fixture({ findSelectedProject: async (selection, ids) => {
      if (selection === "selection:duplicate") throw Object.assign(new Error("PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS"), {
        name: "ProjectGitWorkspaceError", reasonCode: "PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS" });
      return ids.includes(registered) ? registered : undefined;
    },
      prepareWorkspace: async id => { registered = id; } });
    const payload = { project: project(), workspace: { selectionId: "selection:one" }, expectedVersion: 0, idempotencyKey: "folder:one" };
    try {
      assert.equal((await context.server.inject({ method: "POST", url: "/projects/open-folder", payload })).statusCode, 401);
      /** Submit a folder-open command through the authenticated registry route. */
      const request = body => context.server.inject({ method: "POST", url: "/projects/open-folder", headers: { "x-orchestra-session": TOKEN }, payload: body });
      const first = await request(payload);
      assert.equal(first.statusCode, 201); assert.equal(first.json().created, true);
      const existing = await request({ ...payload, project: { ...project(), id: "unused-id", name: "Ignored rename" }, idempotencyKey: "folder:two" });
      assert.equal(existing.statusCode, 200); assert.equal(existing.json().projectId, "project-one");
      assert.equal(existing.json().created, false); assert.equal(existing.json().registry.projects.length, 1);
      assert.equal(existing.json().registry.projects[0].name, "Project One");
      assert.deepEqual(context.activated, []);
      assert.equal((await request({ ...payload, workspace: {} })).statusCode, 400);
      assert.equal((await request({ ...payload, workspace: { selectedPath: "/arbitrary" } })).statusCode, 400);
      const ambiguous = await request({ ...payload, workspace: { selectionId: "selection:duplicate" }, idempotencyKey: "folder:duplicate" });
      assert.equal(ambiguous.statusCode, 409);
      assert.equal(ambiguous.json().code, "PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS");
    } finally { await context.server.close(); }
  });

  await assertContractCase("P10MODELS-01/FR-RUNTIME-006: native context model ID crosses authenticated project creation", async () => {
    const context = await fixture();
    try {
      const response = await context.server.inject({ method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN }, payload: {
        project: { ...project(), team: { consultants: [], manager: { id: "agent-claude", name: "Claude", role: "Project Manager", color: "#7ea8ee",
          runtimeKind: "claude-code-cli", configuredModel: "claude-fable-5-1[1m]", executionBackendId: "acp-runtime" } } },
        expectedVersion: 0, idempotencyKey: "native-model-project",
      } });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(response.json().registry.projects[0].team.manager.configuredModel, "claude-fable-5-1[1m]");
    } finally { await context.server.close(); }
  });

  await assertContractCase("P10PROVIDERFLOW-01/UI-157: every supported provider binds through authenticated team creation and replacement", async () => {
    // Registry acceptance proves configuration transport only; no provider runtime starts.
    for (const runtimeKind of PROJECT_RUNTIME_KINDS) {
      const context = await fixture();
      const model = runtimeKind === "openrouter-api" ? "~deepseek/deepseek-pro-latest"
        : runtimeKind === "ollama-local" ? "deepseek-v4.1-flash:cloud" : "provider-model";
      const agent = { id: "selected-agent", name: "Selected agent", role: "Project Manager", color: "#7ea8ee",
        runtimeKind, configuredModel: model, executionBackendId: "acp-runtime",
        ...(runtimeKind === "openrouter-api" ? { providerProfileId: "profile:openrouter" } : {}) };
      try {
        const headers = { "x-orchestra-session": TOKEN };
        const created = await context.server.inject({ method: "POST", url: "/projects", headers, payload: {
          project: { ...project(), team: { manager: agent, consultants: [] } }, expectedVersion: 0, idempotencyKey: "provider-create",
        } });
        assert.equal(created.statusCode, 201, `${runtimeKind}: ${created.body}`);
        assert.deepEqual(created.json().registry.projects[0].team.manager, { ...agent, role: "Manager" });
        const payload = { team: { manager: project().team.manager, consultants: [agent] }, expectedProjectRevision: 1, expectedVersion: 1, idempotencyKey: "provider-bind" };
        assert.equal((await context.server.inject({ method: "PUT", url: "/projects/project-one/team", payload })).statusCode, 401);
        assert.equal((await context.server.inject({ method: "PUT", url: "/projects/project-one/team", headers,
          payload: { ...payload, team: { manager: project().team.manager,
            consultants: [{ ...agent, runtimeKind: "unknown-provider" }] } } })).statusCode, 400);
        const replaced = await context.server.inject({ method: "PUT", url: "/projects/project-one/team", headers, payload });
        assert.equal(replaced.statusCode, 200, `${runtimeKind}: ${replaced.body}`);
        assert.deepEqual(replaced.json().registry.projects[0].team.consultants[0], { ...agent, role: "Consultant" });
      } finally { await context.server.close(); }
    }
  });

  await assertContractCase("UI-106/120/NFR-SEC-001: creation progress is authenticated, scoped and observable before creation commits", async () => {
    let report, release, started, opening, finishOpening;
    let authorized = true;
    // Gates expose each progress stage before registry commit and reconciliation complete.
    const pending = new Promise((resolve) => { release = resolve; });
    const preparing = new Promise((resolve) => { started = resolve; });
    const reconciling = new Promise((resolve) => { opening = resolve; });
    const holdOpening = new Promise((resolve) => { finishOpening = resolve; });
    const context = await fixture({ authorized: () => authorized,
      prepareWorkspace: async (_project, _selection, _authority, observe) => {
        report = observe; observe({ stage: "inspecting" }); started(); await pending;
      }, reconcile: async () => { opening(); await holdOpening; } });
    const headers = { "x-orchestra-session": TOKEN };
    const url = "/projects/project-one/creation-progress/create-progress";
    const post = { method: "POST", url: "/projects", headers, payload: {
      project: project(), expectedVersion: 0, idempotencyKey: "create-progress",
    } };
    let creating;
    try {
      creating = context.server.inject(post).then((result) => result);
      await preparing;
      assert.equal((await context.server.inject({ url })).statusCode, 401);
      authorized = false;
      assert.equal((await context.server.inject({ url, headers })).statusCode, 404);
      authorized = true;
      const inspected = await context.server.inject({ url, headers });
      assert.deepEqual(inspected.json(), { progress: { stage: "inspecting" } });
      assert.equal(inspected.headers["cache-control"], "no-store");
      assert.equal(await context.registry.load({ tenantId: "tenant-local", subjectId: "user-local" }), undefined);
      for (const other of ["/projects/other/creation-progress/create-progress", "/projects/project-one/creation-progress/other"]) {
        assert.deepEqual((await context.server.inject({ url: other, headers })).json(), { progress: null });
      }
      report({ stage: "checking", completedFiles: 2, totalFiles: 5 });
      assert.deepEqual((await context.server.inject({ url, headers })).json(), {
        progress: { stage: "checking", completedFiles: 2, totalFiles: 5 },
      });
      release(); await reconciling;
      assert.equal((await context.server.inject({ url, headers })).json().progress.stage, "opening");
      finishOpening();
      assert.equal((await creating).statusCode, 201);
      assert.equal((await context.server.inject({ url, headers })).json().progress.stage, "complete");
      assert.equal((await context.server.inject(post)).json().registry.version, 1);
      assert.deepEqual(context.activated, []);
    } finally { release(); finishOpening(); await creating; await context.server.close(); }
  });

  await assertContractCase("UI-106/120: failed preparation keeps the typed command failure and only a closed progress stage", async () => {
    const context = await fixture({ prepareWorkspace: async (_p, _s, _a, observe) => {
      observe({ stage: "checking", completedFiles: 0, totalFiles: 1 });
      throw Object.assign(new Error("private failure detail"), { statusCode: 409, orchestraReasonCode: "PROJECT_GIT_SECRET_MATERIAL" });
    } });
    const headers = { "x-orchestra-session": TOKEN };
    try {
      const result = await context.server.inject({ method: "POST", url: "/projects", headers,
        payload: { project: project(), expectedVersion: 0, idempotencyKey: "failed-create" } });
      assert.equal(result.statusCode, 409);
      assert.equal(result.json().code, "PROJECT_GIT_SECRET_MATERIAL");
      assert.deepEqual((await context.server.inject({ url: "/projects/project-one/creation-progress/failed-create", headers })).json(),
        { progress: { stage: "failed" } });
      assert.equal(await context.registry.load({ tenantId: "tenant-local", subjectId: "user-local" }), undefined);
      assert.deepEqual(context.reconciled, []);
    } finally { await context.server.close(); }
  });

  await assertContractCase("UI-106/NFR-SEC-001: bounded progress observations cannot cross authority or be overwritten by duplicates", () => {
    // Exercise the bounded tracker directly, independent of HTTP timing.
    const tracker = new ProjectCreationProgressTracker();
    const observe = tracker.begin("tenant", "owner", "project", "key");
    observe({ stage: "checking", completedFiles: 1, totalFiles: 2 });
    tracker.begin("tenant", "owner", "project", "key")({ stage: "failed" });
    assert.equal(tracker.read("tenant", "owner", "project", "key").stage, "checking");
    for (const coordinate of [["other", "owner", "project", "key"], ["tenant", "other", "project", "key"]]) {
      assert.equal(tracker.read(...coordinate), null);
    }
    assert.equal(new ProjectCreationProgressTracker().read("tenant", "owner", "project", "key"), null);
    for (let index = 0; index < 128; index++) tracker.begin("tenant", "owner", "project", `key-${index}`)({ stage: "complete" });
    observe({ stage: "complete" });
    assert.equal(tracker.read("tenant", "owner", "project", "key"), null);
    assert.equal(tracker.read("tenant", "owner", "project", "key-127").stage, "complete");
  });

  /** Serialize a portable import definition with controlled overrides. */
  function definition(overrides = {}) {
    return JSON.stringify({
      schemaVersion: 1,
      projectName: "Imported Project",
      agents: [{ id: "agent-eli", roleRef: "engineer" }],
      workflows: [{ id: "build-html", version: "v1" }],
      policyRefs: [],
      providerRefs: ["connection-openai"],
      channels: [{ id: "project-room", name: "Project Chat" }],
      ...overrides,
    });
  }

  await assertContractCase("STAFF-130: omitted team creates one stable unconnected Manager", async () => {
    const context = await fixture();
    const headers = { "x-orchestra-session": TOKEN };
    try {
      const withoutTeam = project();
      delete withoutTeam.team;
      const payload = { project: withoutTeam, expectedVersion: 0, idempotencyKey: "default-manager" };
      const created = await context.server.inject({ method: "POST", url: "/projects", headers, payload });
      assert.equal(created.statusCode, 201, created.body);
      const team = created.json().registry.projects[0].team;
      assert.equal(team.manager.role, "Manager");
      assert.equal(team.manager.name, "Manager");
      assert.equal(team.manager.runtimeKind, undefined);
      assert.deepEqual(team.consultants, []);
      const replay = await context.server.inject({ method: "POST", url: "/projects", headers, payload });
      assert.equal(replay.statusCode, 201, replay.body);
      assert.equal(replay.json().registry.projects[0].team.manager.id, team.manager.id);

      const imported = await context.server.inject({ method: "POST", url: "/projects/import", headers,
        payload: { projectId: "imported-default", definition: definition(), expectedVersion: 1,
          idempotencyKey: "default-import" } });
      assert.equal(imported.statusCode, 201, imported.body);
      const importedTeam = imported.json().registry.projects.find(({ id }) => id === "imported-default").team;
      assert.equal(importedTeam.manager.role, "Manager");
      assert.deepEqual(importedTeam.consultants, []);
    } finally { await context.server.close(); }
  });

  await assertContractCase("STAFF-130: every custom size crosses the registry API without activation", async () => {
    const context = await fixture();
    // Generated teams are schema fixtures; activation remains explicitly absent.
    const factory = new FakeProjectRegistryFactory();
    try {
      for (let size = 1; size <= 33; size++) {
        const team = factory.teamOfSize(size);
        const response = await context.server.inject({ method: "POST", url: "/projects",
          headers: { "x-orchestra-session": TOKEN }, payload: {
            project: { ...project(), id: `size-${size}`, team }, expectedVersion: size - 1,
            idempotencyKey: `create-size-${size}`,
          } });
        assert.equal(response.statusCode, 201, response.body);
        assert.deepEqual(response.json().registry.projects.find(({ id }) => id === `size-${size}`).team, team);
      }
      const read = await context.server.inject({ method: "GET", url: "/projects", headers: { "x-orchestra-session": TOKEN } });
      assert.equal(read.json().registry.projects.length, 33);
      assert.deepEqual(context.activated, []);
      assert.deepEqual(context.managerRetries, []);
    } finally { await context.server.close(); }
  });

  await assertContractCase("STAFF-130: Manager changes are authorized and idempotent", async () => {
    let editable = true;
    const context = await fixture({ assertTeamEditable: async () => {
      if (!editable) throw Object.assign(new Error("open work"), { statusCode: 409, orchestraReasonCode: "PROJECT_TEAM_WORK_ACTIVE" });
    } });
    const team = new FakeProjectRegistryFactory().teamOfSize(3);
    try {
      await context.server.inject({ method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN },
        payload: { project: { ...project(), team }, expectedVersion: 0, idempotencyKey: "create-team" } });
      const fallback = { manager: team.consultants[0], consultants: [team.manager, team.consultants[1]] };
      /** Submit a folder-open command through the authenticated registry route. */
      const request = { method: "PUT", url: "/projects/project-one/team", headers: { "x-orchestra-session": TOKEN },
        payload: { team: fallback, expectedVersion: 1, expectedProjectRevision: 1, idempotencyKey: "remove-manager" } };
      const denied = await context.server.inject({ ...request, headers: {} });
      assert.equal(denied.statusCode, 401);
      editable = false;
      const blocked = await context.server.inject(request);
      assert.equal(blocked.statusCode, 409);
      assert.equal(blocked.json().code, "PROJECT_TEAM_WORK_ACTIVE");
      editable = true;
      const changed = await context.server.inject(request);
      assert.equal(changed.statusCode, 200, changed.body);
      assert.deepEqual(changed.json().registry.projects[0].team, {
        manager: { ...fallback.manager, role: "Manager" },
        consultants: fallback.consultants.map((agent) => ({ ...agent, role: "Consultant" })),
      });
      editable = false;
      const retried = await context.server.inject(request);
      assert.equal(retried.statusCode, 200, retried.body);
      assert.equal(retried.json().registry.version, 2);
      editable = true;
      for (const invalidTeam of [
        { consultants: fallback.consultants },
        { manager: fallback.manager, consultants: [fallback.manager, ...fallback.consultants] },
        { ...fallback, configuration: { preset: "solo", productManagerId: "agent-1" } },
        { ...fallback, consultants: Array.from({ length: 33 }, (_, index) => ({ ...fallback.manager, id: `overflow-${index}` })) },
      ]) {
        const refused = await context.server.inject({ ...request, payload: { team: invalidTeam,
          expectedVersion: 2, expectedProjectRevision: 2, idempotencyKey: "invalid-edit" } });
        assert.equal(refused.statusCode, 400, refused.body);
      }
      assert.deepEqual(context.activated, []);
    } finally { await context.server.close(); }
  });

  await assertContractCase("ADR-328/UI-106/NFR-SEC-001: rename is authenticated, deny-by-default, version fenced and idempotent", async () => {
    let authorized = true;
    const context = await fixture({ authorized: () => authorized });
    try {
      await context.server.inject({ method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN },
        payload: { project: project(), expectedVersion: 0, idempotencyKey: "create-rename" } });
      const request = { method: "PUT", url: "/projects/project-one/name", headers: { "x-orchestra-session": TOKEN },
        payload: { name: "Recipe finder", expectedVersion: 1, idempotencyKey: "rename-one" } };
      assert.equal((await context.server.inject({ ...request, headers: {} })).statusCode, 401);
      authorized = false;
      const denied = await context.server.inject(request);
      assert.equal(denied.statusCode, 404, "a denied subject learns nothing about the project");
      authorized = true;
      assert.equal(context.events.events.length, 1, "refused requests append nothing");
      const renamed = await context.server.inject(request);
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal(renamed.json().registry.version, 2);
      assert.equal(renamed.json().registry.projects[0].name, "Recipe finder");
      assert.equal(renamed.json().registry.projects[0].revision, 1);
      const retried = await context.server.inject(request);
      assert.equal(retried.statusCode, 200, retried.body);
      assert.equal(retried.json().registry.version, 2, "an exact retry deduplicates");
      const stale = await context.server.inject({ ...request, payload: { ...request.payload, name: "Later", idempotencyKey: "rename-stale" } });
      assert.equal(stale.statusCode, 409, stale.body);
      for (const payload of [
        { ...request.payload, name: "   ", idempotencyKey: "rename-blank" },
        { ...request.payload, name: "x".repeat(257), idempotencyKey: "rename-long" },
        { ...request.payload, idempotencyKey: "rename-extra", team: project().team },
        { name: "Recipe finder", idempotencyKey: "rename-unversioned" },
      ]) {
        assert.equal((await context.server.inject({ ...request, payload })).statusCode, 400, JSON.stringify(payload));
      }
      const missing = await context.server.inject({ ...request, url: "/projects/project-missing/name",
        payload: { name: "Nope", expectedVersion: 2, idempotencyKey: "rename-missing" } });
      assert.equal(missing.statusCode, 404, missing.body);
      assert.deepEqual(context.activated, [], "renaming never activates a project");
    } finally { await context.server.close(); }
  });

  await assertContractCase("P10TEAMADD-01/STAFF-101: active work permits additions but fences removal, replacement and mixed edits", async () => {
    let guardCalls = 0;
    const context = await fixture({ assertTeamEditable: async () => {
      guardCalls += 1;
      throw Object.assign(new Error("open work"), { statusCode: 409, orchestraReasonCode: "PROJECT_TEAM_WORK_ACTIVE" });
    } });
    const factory = new FakeProjectRegistryFactory();
    const team = factory.teamOfSize(2), expanded = factory.teamOfSize(3);
    try {
      await context.server.inject({ method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN },
        payload: { project: { ...project(), team }, expectedVersion: 0, idempotencyKey: "create-additive" } });
      const request = { method: "PUT", url: "/projects/project-one/team", headers: { "x-orchestra-session": TOKEN },
        payload: { team: expanded, expectedVersion: 1, expectedProjectRevision: 1, idempotencyKey: "add-profile" } };
      assert.equal((await context.server.inject({ ...request, headers: {} })).statusCode, 401);
      const added = await context.server.inject(request);
      assert.equal(added.statusCode, 200, added.body);
      assert.equal(guardCalls, 0);
      assert.equal(added.json().registry.version, 2);
      assert.equal(added.json().registry.projects[0].revision, 1);
      assert.deepEqual(added.json().registry.projects[0].team, expanded);
      assert.equal((await context.server.inject(request)).statusCode, 200, "exact save replay is idempotent");
      assert.equal(context.events.events.length, 2);
      const stale = await context.server.inject({ ...request, payload: { ...request.payload,
        team: factory.teamOfSize(4), idempotencyKey: "stale-add" } });
      assert.equal(stale.statusCode, 409, "registry version fences concurrent additions");
      for (const changed of [team,
        { manager: expanded.consultants[0], consultants: [expanded.manager, expanded.consultants[1]] },
        { ...factory.teamOfSize(4), manager: { ...expanded.manager, roleInstructions: "Changed existing authority context" } },
      ]) {
        const blocked = await context.server.inject({ ...request, payload: { team: changed,
          expectedVersion: 2, expectedProjectRevision: 1, idempotencyKey: `blocked-${guardCalls}` } });
        assert.equal(blocked.statusCode, 409);
        assert.equal(blocked.json().code, "PROJECT_TEAM_WORK_ACTIVE");
      }
      assert.equal(guardCalls, 3);
      assert.deepEqual(context.activated, []);
      assert.deepEqual(context.managerRetries, []);
      assert.equal(context.events.events.length, 2);
    } finally { await context.server.close(); }
  });

  await assertContractCase("ADR-499/STAFF-101: a subagent profile's role saves even while work is active; other values and a role on the Agent are refused", async () => {
    let guardCalls = 0;
    const context = await fixture({ assertTeamEditable: async () => {
      guardCalls += 1;
      throw Object.assign(new Error("open work"), { statusCode: 409, orchestraReasonCode: "PROJECT_TEAM_WORK_ACTIVE" });
    } });
    const factory = new FakeProjectRegistryFactory();
    const team = factory.teamOfSize(2);
    try {
      await context.server.inject({ method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN },
        payload: { project: { ...project(), team }, expectedVersion: 0, idempotencyKey: "create-roles" } });
      const save = (next, key, expectedVersion = 1) => context.server.inject({ method: "PUT", url: "/projects/project-one/team",
        headers: { "x-orchestra-session": TOKEN }, payload: { team: next, expectedVersion, expectedProjectRevision: 1, idempotencyKey: key } });
      const roled = { ...team, consultants: team.consultants.map((agent) => ({ ...agent, teamRole: "designer" })) };
      const saved = await save(roled, "role-designer");
      assert.equal(saved.statusCode, 200, saved.body);
      assert.deepEqual(saved.json().registry.projects[0].team.consultants.map(({ teamRole }) => teamRole), team.consultants.map(() => "designer"));
      assert.equal(guardCalls, 0, "a role changes no membership, so active work never fences it");
      for (const [index, changed] of [
        { ...team, consultants: team.consultants.map((agent) => ({ ...agent, teamRole: "manager" })) },
        { ...team, consultants: team.consultants.map((agent) => ({ ...agent, teamRole: "Designer" })) },
        { ...team, manager: { ...team.manager, teamRole: "reviewer" } },
      ].entries()) {
        const refused = await save(changed, `role-refused-${index}`, 2);
        assert.equal(refused.statusCode >= 400 && refused.statusCode < 500, true, refused.body);
      }
      assert.equal(context.events.events.length, 2, "only the valid role was saved");
    } finally { await context.server.close(); }
  });

  await assertContractCase("UI-101/103/STAFF-120: project catalog and team mutations cross authenticated version-fenced routes", async () => {
    const context = await fixture();
    try {
      const denied = await context.server.inject({
        method: "GET",
        url: "/projects",
      });
      assert.equal(denied.statusCode, 401);

      const created = await context.server.inject({
        method: "POST",
        url: "/projects",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          project: project(),
          expectedVersion: 0,
          idempotencyKey: "create-project-one",
        },
      });
      assert.equal(created.statusCode, 201);
      assert.equal(created.json().registry.version, 1);

      const activated = await context.server.inject({
        method: "POST",
        url: "/projects/project-one/activate",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(activated.statusCode, 200);
      assert.deepEqual(context.activated, ["project-one"]);

      const retried = await context.server.inject({
        method: "POST",
        url: "/projects/project-one/manager/retry",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(retried.statusCode, 200);
      assert.deepEqual(retried.json(), { retried: 2, status: "completed" });
      assert.deepEqual(context.managerRetries, ["project-one"]);

      const replaced = await context.server.inject({
        method: "PUT",
        url: "/projects/project-one/team",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          team: {
            manager: {
              id: "agent-maya",
              name: "Maya",
              role: "Project Manager",
              color: "#7ea8ee",
              runtimeKind: "codex-cli",
              configuredModel: "gpt-5.6-terra",
              configuredReasoningEffort: "xhigh",
              configuredSpeed: "fast",
              executionBackendId: "openclaw-gateway",
            },
            consultants: [],
          },
          expectedProjectRevision: 1,
          expectedVersion: 1,
          idempotencyKey: "replace-project-team",
        },
      });
      assert.equal(replaced.statusCode, 200);
      assert.equal(replaced.json().registry.projects[0].team.manager.name, "Maya");
      assert.equal(
        replaced.json().registry.projects[0].team.manager.configuredModel,
        "gpt-5.6-terra",
      );
      assert.equal(
        replaced.json().registry.projects[0].team.manager.executionBackendId,
        "openclaw-gateway",
      );
      assert.equal(
        replaced.json().registry.projects[0].team.manager.configuredReasoningEffort,
        "xhigh",
      );
      assert.equal(
        replaced.json().registry.projects[0].team.manager.configuredSpeed,
        "fast",
      );

      const stale = await context.server.inject({
        method: "PUT",
        url: "/projects/project-one/team",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          team: project().team,
          expectedProjectRevision: 1,
          expectedVersion: 1,
          idempotencyKey: "stale-team-replace",
        },
      });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().code, "STATE_CONFLICT");

      const catalog = await context.server.inject({
        method: "GET",
        url: "/projects",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(catalog.statusCode, 200);
      assert.equal(catalog.json().registry.projects[0].revision, 2);
      assert.deepEqual(context.reconciled, [1, 2, 2]);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("NFR-SUP-001: HTTP 200 retry failures keep their diagnostic receipt and never log exception contents", async () => {
    for (const mode of ["failed", "throws", "sinkFails"]) {
      const records = [];
      const context = await fixture({
        diagnostics: { /** Capture retry diagnostics, or simulate failure of the diagnostic sink for that case. */
        record(event) { if (mode === "sinkFails") throw new Error("sink unavailable"); records.push(event); return Promise.resolve({ diagnosticId: `diagnostic-${records.length}` }); } },
        retryManager: async () => { if (mode === "throws") throw new Error("nvapi-credential-canary"); return { retried: 0, status: "failed", reasonCode: "PERSISTENT_BACKEND_NATIVE_CREDENTIAL_BROKER_UNAVAILABLE" }; },
      });
      try {
        await context.server.inject({ method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN },
          payload: { project: project(), expectedVersion: 0, idempotencyKey: "create-project-one" } });
        const retry = await context.server.inject({ method: "POST", url: "/projects/project-one/manager/retry", headers: { "x-orchestra-session": TOKEN } });
        assert.equal(retry.statusCode, mode === "throws" ? 500 : 200);
        if (mode === "sinkFails") { assert.equal(records.length, 0); assert.equal(retry.json().status, "failed"); }
        else {
          assert.equal(records.length, 2); assert.equal(records[1].outcome, "failed");
          assert.equal(records[0].correlationId, records[1].correlationId);
          assert.equal(records[0].requestId, records[1].requestId);
          assert.equal(records[1].durationMs, 0);
          assert.equal(JSON.stringify(records).includes("nvapi-credential-canary"), false);
          if (mode === "failed") { assert.equal(retry.json().diagnosticId, "diagnostic-2"); assert.equal(records[1].reasonCode, retry.json().reasonCode); }
        }
      } finally { await context.server.close(); }
    }
  });

  await assertContractCase("P10RT-08/FR-RUNTIME-006: context selection is authenticated and strictly validated", async () => {
    const context = await fixture();
    try {
      const agent = {
        id: "agent-test", name: "Test", role: "Project Manager", color: "#7ea8ee",
        runtimeKind: "codex-cli", configuredModel: "gpt-6-astra",
        executionBackendId: "acp-runtime", experimentalContextManagement: true,
      };
      for (const invalid of [
        { experimentalContextManagement: "true" },
        { experimentalContextManagement: null },
        { runtimeKind: "claude-code-cli" },
        { configuredModel: "gpt-5.6-sol" },
        { executionBackendId: "remote:node:codex" },
      ]) {
        const rejected = await context.server.inject({
          method: "POST", url: "/projects", headers: { "x-orchestra-session": TOKEN },
          payload: { project: { ...project(), team: { manager: { ...agent, ...invalid }, consultants: [] } },
            expectedVersion: 0, idempotencyKey: "invalid-context" },
        });
        assert.equal(rejected.statusCode, 400);
      }
      const command = {
        method: "POST", url: "/projects",
        payload: { project: { ...project(), team: { manager: agent, consultants: [] } },
          expectedVersion: 0, idempotencyKey: "context-opt-in" },
      };
      const denied = await context.server.inject(command);
      assert.ok([401, 403].includes(denied.statusCode));
      const created = await context.server.inject({ ...command, headers: { "x-orchestra-session": TOKEN } });
      assert.equal(created.statusCode, 201);
      assert.equal(created.json().registry.projects[0].team.manager.experimentalContextManagement, true);
      const loaded = await context.server.inject({
        method: "GET", url: "/projects", headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(loaded.json().registry.projects[0].team.manager.experimentalContextManagement, true);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-101/MEM-105: deletion is authenticated and revision/version fenced", async () => {
    const context = await fixture();
    try {
      await context.server.inject({
        method: "POST",
        url: "/projects",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          project: project(),
          expectedVersion: 0,
          idempotencyKey: "create-project-one",
        },
      });
      const removed = await context.server.inject({
        method: "DELETE",
        url: "/projects/project-one",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          expectedProjectRevision: 1,
          expectedVersion: 1,
          idempotencyKey: "delete-project-one",
        },
      });
      assert.equal(removed.statusCode, 200);
      assert.deepEqual(removed.json().registry.projects, []);
      assert.equal(removed.json().deletion.projectId, "project-one");
      assert.equal(context.reconciled.at(-1), 2);

      const missingActivation = await context.server.inject({
        method: "POST",
        url: "/projects/project-one/activate",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(missingActivation.statusCode, 404);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("MEM-105: active project execution blocks deletion before a tombstone commits", async () => {
    const context = await fixture({
      assertDeletable: async () => {
        throw Object.assign(new Error("project is active"), { statusCode: 409 });
      },
    });
    try {
      await context.server.inject({
        method: "POST",
        url: "/projects",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          project: project(),
          expectedVersion: 0,
          idempotencyKey: "create-project-one",
        },
      });
      const rejected = await context.server.inject({
        method: "DELETE",
        url: "/projects/project-one",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          expectedProjectRevision: 1,
          expectedVersion: 1,
          idempotencyKey: "delete-active-project",
        },
      });
      assert.equal(rejected.statusCode, 409);
      assert.equal(context.events.events.length, 1);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-105/ADR-027: import retains portable configuration but rejects authority, secrets, and remote references", async () => {
    const context = await fixture();
    try {
      const imported = await context.server.inject({
        method: "POST",
        url: "/projects/import",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          projectId: "imported-project",
          definition: definition(),
          expectedVersion: 0,
          idempotencyKey: "import-project-one",
        },
      });
      assert.equal(imported.statusCode, 201);
      const stored = imported.json().registry.projects[0];
      assert.equal(stored.definition.workflows[0].id, "build-html");
      assert.deepEqual(stored.definition.providerRefs, ["connection-openai"]);
      assert.equal(stored.team.manager.role, "Manager");
      assert.deepEqual(stored.team.consultants, []);

      for (const hostile of [
        definition({ permissions: ["admin"] }),
        definition({ providerRefs: ["https://attacker.invalid/config"] }),
        definition({ providerRefs: ["sk-abcdefghijklmnop"] }),
        definition({ policyRefs: ["self-selected-policy"] }),
      ]) {
        const rejected = await context.server.inject({
          method: "POST",
          url: "/projects/import",
          headers: { "x-orchestra-session": TOKEN },
          payload: {
            projectId: `rejected-${hostile.length}`,
            definition: hostile,
            expectedVersion: 1,
            idempotencyKey: `reject-${hostile.length}`,
          },
        });
        assert.equal(rejected.statusCode, 400);
      }
      assert.equal(context.events.events.length, 1);
    } finally {
      await context.server.close();
    }
  });
}
