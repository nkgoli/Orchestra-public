// Verifies durable project identity, workspace selection, team replacement, and deletion.
import assert from "node:assert/strict";
import {
  ProjectRegistryConflictError,
  ProjectRegistryService,
  ProjectWorkspaceService,
} from "../../../dist/application/index.js";
import {
  FakeEventStore,
  FakeProjectRegistryFactory,
  FakeProjectWorkspaceSelections,
  FakeProjectGitWorkspace,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  const authority = {
    tenantId: "tenant-1",
    subjectId: "user:owner",
    actorId: "user:owner",
    correlationId: "correlation-1",
    classification: ["internal"],
  };

  /** Produces deterministic event IDs for exact persistence assertions. */
  class SequentialIds {
    #value = 0;
    /** Return the next deterministic registry event identifier. */
    nextId() {
      return `event-${++this.#value}`;
    }
  }

  /** Build the registry with deterministic time and caller-controlled storage. */
  function service(events = new FakeEventStore()) {
    return new ProjectRegistryService({
      events,
      clock: { now: () => "2026-07-28T00:00:00.000Z" },
      eventIds: new SequentialIds(),
    });
  }

  /** Wrap a project in the versioned, idempotent create command. */
  function command(project, overrides = {}) {
    return {
      project,
      expectedVersion: 0,
      idempotencyKey: "project-create-1",
      idempotencyFingerprint: "project-create-1-fingerprint",
      ...overrides,
    };
  }

  await assertContractCase("FR-GIT-001/UI-106: opening folders reuses project identity and serializes concurrent creation", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    const ids = new SequentialIds(), clock = { now: () => "2026-09-18T00:00:00.000Z" };
    const workspaces = new ProjectWorkspaceService({ events, git, selections, ids, clock, digest: value => `digest:${value}`,
      candidateAccepted: async () => false });
    const dependencies = { events, clock, eventIds: ids,
      findSelectedProject: (id, projects, auth) => workspaces.findSelectedProject(id, projects, auth),
      prepareWorkspace: (id, selection, auth) => workspaces.configure(id, selection, auth) };
    const registry = new ProjectRegistryService(dependencies), factory = new FakeProjectRegistryFactory();
    const choose = async path => (await selections.select({ ...authority, mode: "useFolder", selectedPath: path })).selectionId;
    const open = async (service, id, path, version) => service.openFolder(command(factory.project({ id }), {
      workspace: { selectionId: await choose(path) }, expectedVersion: version,
      idempotencyKey: `open:${id}`, idempotencyFingerprint: `open:${id}` }), authority);
    const first = await open(registry, "first", "/code/one", 0);
    assert.equal(first.created, true);
    const before = await registry.load(authority);
    const again = await open(new ProjectRegistryService(dependencies), "unused", "/code/one", 0);
    assert.equal(again.created, false); assert.equal(again.project.id, "first");
    assert.deepEqual(await registry.load(authority), before, "opening preserves team, history and registry version");
    assert.equal(await workspaces.findSelectedProject(await choose("/code/one"), [], authority), undefined, "only permitted projects participate");
    assert.deepEqual(await workspaces.folder("first", authority.tenantId), { label: "one" });
    const outcomes = await Promise.all([open(registry, "second", "/code/two", 1), open(registry, "duplicate", "/code/two", 1)]);
    assert.deepEqual(outcomes.map(result => result.created), [true, false]);
    assert.deepEqual(outcomes.map(result => result.project.id), ["second", "second"]);
    assert.equal((await registry.load(authority)).projects.length, 2);
    const grant = await choose("/code/three");
    const create = command(factory.project({ id: "third" }), { workspace: { selectionId: grant }, expectedVersion: 2,
      idempotencyKey: "open:third", idempotencyFingerprint: "open:third" });
    await assert.rejects(registry.openFolder(create, { ...authority, subjectId: "other" }), /PROJECT_WORKSPACE_SELECTION_INVALID/u);
    const committed = await registry.openFolder(create, authority);
    selections.selections.delete(grant);
    assert.equal((await new ProjectRegistryService(dependencies).openFolder(create, authority)).project.id, committed.project.id,
      "durable receipt survives restart and expired selection");
    await assert.rejects(registry.openFolder({ ...create, idempotencyFingerprint: "changed" }, authority), /idempotency conflict/u);
    assert.equal(git.observations.filter(entry => entry.operation === "readFolderTree").length, 0, "folder lookup never scans source");
  });

  await assertContractCase("P10PA-05/STAFF-101: new disabled model bindings fail, unchanged existing bindings survive preferences changes", async () => {
    const events = new FakeEventStore();
    let allowed = true;
    const registry = new ProjectRegistryService({
      events, clock: { now: () => "2026-09-05T00:00:00.000Z" }, eventIds: new SequentialIds(),
      modelSelectionAllowed: async () => allowed,
    });
    const factory = new FakeProjectRegistryFactory();
    const project = factory.project();
    project.team.manager.configuredModel = "gpt-6-astra";
    await registry.create(command(project), authority);
    allowed = false;
    // A preference update is not staffing/revocation authority.
    const replace = { projectId: project.id, expectedProjectRevision: 1, expectedVersion: 1,
      idempotencyKey: "replace:one", idempotencyFingerprint: "replace:one", team: project.team };
    await registry.replaceTeam(replace, authority);
    assert.equal(events.events.length, 2);
    const changed = structuredClone(project.team);
    changed.manager.configuredModel = "gpt-5.6-terra";
    await assert.rejects(registry.replaceTeam({ ...replace, expectedProjectRevision: 2, expectedVersion: 2,
      idempotencyKey: "replace:two", idempotencyFingerprint: "replace:two", team: changed }, authority), /PROVIDER_MODEL_NOT_ENABLED/);
    await assert.rejects(registry.create(command({ ...project, id: "project-2" }, { expectedVersion: 2,
      idempotencyKey: "create:two", idempotencyFingerprint: "create:two" }), authority), /PROVIDER_MODEL_NOT_ENABLED/);
    assert.equal(events.events.length, 2);
    // Retrying a previously committed exact command still returns its receipt.
    const recovered = await registry.create(command(project), authority);
    assert.equal(recovered.append.status, "deduplicated");
  });

  await assertContractCase("UI-101/103: registry is durable and reconstructs after service restart", async () => {
    const events = new FakeEventStore();
    const factory = new FakeProjectRegistryFactory();
    const created = await service(events).create(
      command(factory.project()),
      authority,
    );
    const restored = await service(events).load(authority);

    assert.equal(created.append.status, "appended");
    assert.equal(restored.version, 1);
    assert.equal(restored.projects[0].name, "Project One");
    assert.equal(restored.projects[0].team.manager.name, "Maya");
  });

  await assertContractCase("P10TEAMADD-01/STAFF-120: additions persist with stable execution revision and exact replay", async () => {
    const events = new FakeEventStore(), factory = new FakeProjectRegistryFactory();
    const registry = service(events), team = factory.teamOfSize(2);
    await registry.create(command(factory.project({ team })), authority);
    const add = { projectId: "project-1", team: factory.teamOfSize(3), expectedVersion: 1, expectedProjectRevision: 1,
      idempotencyKey: "add-profile", idempotencyFingerprint: "add-profile" };
    const saved = await registry.replaceTeam(add, authority);
    assert.equal(saved.registry.version, 2);
    assert.equal(saved.project.revision, 1);
    const restored = service(events);
    assert.deepEqual(await restored.load(authority), saved.registry);
    assert.equal((await restored.replaceTeam(add, authority)).append.status, "deduplicated");
    await assert.rejects(restored.replaceTeam({ ...add, team: factory.teamOfSize(4),
      idempotencyKey: "concurrent-add", idempotencyFingerprint: "concurrent-add" }, authority), /registry version conflict/u);
    const removed = await restored.replaceTeam({ ...add, team, expectedVersion: 2,
      idempotencyKey: "remove-profile", idempotencyFingerprint: "remove-profile" }, authority);
    assert.equal(removed.project.revision, 2, "removing a profile still invalidates the prior project binding");
    assert.equal((await restored.replaceTeam(add, authority)).registry.version, 3, "replay never rolls the team back");
  });

  await assertContractCase("ADR-328/UI-106: rename keeps the project revision, replays, deduplicates and is version fenced", async () => {
    const events = new FakeEventStore(), factory = new FakeProjectRegistryFactory();
    const registry = service(events);
    const created = await registry.create(command(factory.project()), authority);
    const rename = { projectId: "project-1", name: "  Recipe finder  ", expectedVersion: 1,
      idempotencyKey: "rename-1", idempotencyFingerprint: "rename-1" };
    const renamed = await registry.rename(rename, authority);
    assert.equal(renamed.registry.version, 2);
    assert.equal(renamed.project.name, "Recipe finder");
    assert.equal(renamed.project.definition.projectName, "Recipe finder", "the portable definition follows the name");
    assert.equal(renamed.project.revision, 1, "agent sessions keyed by revision carry on");
    assert.deepEqual(renamed.project.team, created.project.team);
    const restored = service(events);
    assert.deepEqual(await restored.load(authority), renamed.registry);
    assert.equal((await restored.rename(rename, authority)).append.status, "deduplicated");
    await assert.rejects(restored.rename({ ...rename, idempotencyFingerprint: "changed" }, authority), ProjectRegistryConflictError);
    await assert.rejects(restored.rename({ ...rename, name: "Later", idempotencyKey: "rename-stale", idempotencyFingerprint: "rename-stale" },
      authority), /registry version conflict/u);
    await assert.rejects(restored.rename({ ...rename, projectId: "missing", expectedVersion: 2, idempotencyKey: "rename-missing",
      idempotencyFingerprint: "rename-missing" }, authority), /project not found/u);
    await assert.rejects(restored.rename({ ...rename, name: "   ", expectedVersion: 2, idempotencyKey: "rename-blank",
      idempotencyFingerprint: "rename-blank" }, authority), /project name is invalid/u);
    assert.equal(events.events.length, 2, "rejected renames append nothing");
  });

  await assertContractCase("UI-106: exact retry deduplicates but changed payload conflicts", async () => {
    const events = new FakeEventStore();
    const factory = new FakeProjectRegistryFactory();
    const firstService = service(events);
    const input = command(factory.project());
    await firstService.create(input, authority);
    const duplicate = await service(events).create(input, authority);

    assert.equal(duplicate.append.status, "deduplicated");
    assert.equal(events.events.length, 1);
    await assert.rejects(
      service(events).create(
        { ...input, idempotencyFingerprint: "changed-fingerprint" },
        authority,
      ),
      ProjectRegistryConflictError,
    );
  });
  await assertContractCase("STAFF-120: team replacement is revision and registry-version fenced", async () => {
    const factory = new FakeProjectRegistryFactory();
    const registry = service();
    await registry.create(command(factory.project()), authority);
    const replaced = await registry.replaceTeam(
      {
        projectId: "project-1",
        expectedProjectRevision: 1,
        team: factory.team({ manager: undefined }),
        expectedVersion: 1,
        idempotencyKey: "team-replace-1",
        idempotencyFingerprint: "team-replace-1-fingerprint",
      },
      authority,
    );

    assert.equal(replaced.registry.version, 2);
    assert.equal(replaced.project.revision, 2);
    assert.equal(replaced.project.team.manager, undefined);
    await assert.rejects(
      registry.replaceTeam(
        {
          projectId: "project-1",
          expectedProjectRevision: 1,
          team: factory.team(),
          expectedVersion: 2,
          idempotencyKey: "team-replace-2",
          idempotencyFingerprint: "team-replace-2-fingerprint",
        },
        authority,
      ),
      ProjectRegistryConflictError,
    );
  });

  await assertContractCase("MEM-105/UI-101: deletion commits a content-free tombstone and deduplicates", async () => {
    const events = new FakeEventStore();
    const factory = new FakeProjectRegistryFactory();
    const registry = service(events);
    await registry.create(command(factory.project()), authority);
    const deletion = {
      projectId: "project-1",
      expectedProjectRevision: 1,
      expectedVersion: 1,
      idempotencyKey: "delete-project-1",
      idempotencyFingerprint: "deletion-audit-fingerprint-0001",
    };
    const removed = await registry.delete(deletion, authority);
    const duplicate = await service(events).delete(deletion, authority);

    assert.deepEqual(removed.registry.projects, []);
    assert.equal(removed.deletion.projectId, "project-1");
    assert.equal(duplicate.append.status, "deduplicated");
    assert.equal(events.events.length, 2);
    assert.equal(events.events[1].payload.project, undefined);
  });
}
