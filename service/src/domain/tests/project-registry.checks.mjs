/** Checks project registry replay preserves explicit roster, runtime, and model choices. */

import assert from "node:assert/strict";
import {
  ProjectRegistryInvariantError,
  applyProjectRegistryTransition,
  createRegisteredProject,
  deleteRegisteredProject,
  replaceRegisteredProjectTeam,
  isProjectTeamAddition,
  isProjectSubagentRuntimeSelectionChange,
  isLaunchableRuntimeKind,
  PROJECT_RUNTIME_KINDS,
  RETIRED_RUNTIME_KINDS,
} from "../../../dist/domain/index.js";
import { FakeProjectRegistryFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies team replacement, optional preferences, deletion tombstones, and rejection of invalid identities or runtime settings. */
export async function verifyContract() {
  const factory = new FakeProjectRegistryFactory();
  const identity = {
    registryId: "projects:user:owner",
    tenantId: "tenant-1",
    subjectId: "user:owner",
  };

  await assertContractCase("P10TEAMADD-01/STAFF-101: only unchanged existing profiles retain execution authority", () => {
    const previous = factory.teamOfSize(2), added = factory.teamOfSize(3);
    assert.equal(isProjectTeamAddition(previous, added), true);
    assert.equal(isProjectTeamAddition(previous, previous), false);
    assert.equal(isProjectTeamAddition(added, previous), false);
    for (const field of ["name", "color", "runtimeKind", "configuredModel", "configuredReasoningEffort",
      "configuredSpeed", "experimentalContextManagement", "executionBackendId", "providerProfileId", "roleInstructions"]) {
      assert.equal(isProjectTeamAddition(previous, { ...added, manager: { ...added.manager, [field]: true } }), false, field);
      assert.equal(isProjectTeamAddition(previous, { ...added, consultants: [
        { ...added.consultants[0], [field]: true }, added.consultants[1],
      ] }), false, field);
    }
    // ADR-356: Conserve tokens is retired with delegate-only and Agent merges; none of them is authority.
    assert.equal(isProjectTeamAddition({ ...previous, manager: { ...previous.manager, delegateOnly: true, agentMerges: true, conserveTokens: true } },
      added), true, "retired flags drop on save");
    assert.equal(isProjectTeamAddition(previous, { ...added, manager: { ...added.manager, conserveTokens: true },
      consultants: [...added.consultants].reverse() }), true, "key/list order and a retired flag do not alter existing authority");
  });

  await assertContractCase("ADR-399/FR-RUNTIME-002: saved bindings to retired runtimes stay readable but never launch", () => {
    assert.deepEqual(RETIRED_RUNTIME_KINDS, ["gemini-cli", "qwen-code-cli", "grok-build-cli"]);
    assert.deepEqual(PROJECT_RUNTIME_KINDS.filter(isLaunchableRuntimeKind), ["codex-cli", "claude-code-cli", "github-copilot-cli",
      "muse-code-cli", "openrouter-api", "custom-api", "nvidia-kimi-api", "ollama-local"]);
    const original = factory.project();
    const manager = { ...original.team.manager, runtimeKind: "gemini-cli", configuredModel: "gemini-3-pro-preview" };
    const transition = createRegisteredProject(undefined, { ...original, team: { ...original.team, manager },
      occurredAt: "2026-10-13T09:00:00.000Z" }, "projectCreated");
    assert.equal(applyProjectRegistryTransition(undefined, transition, identity).projects[0].team.manager.runtimeKind, "gemini-cli",
      "the saved kind replays unchanged; nothing substitutes another runtime");
  });

  await assertContractCase("P10MODELS-01/FR-RUNTIME-006: provider-native context model ID survives project binding replay", () => {
    for (const [runtimeKind, configuredModel] of [["claude-code-cli", "claude-fable-5-1[1m]"], ["openrouter-api", "~deepseek/deepseek-pro-latest"], ["muse-code-cli", "announced-fixture-model"]]) {
      const original = factory.project();
      const manager = { ...original.team.manager, runtimeKind, configuredModel };
      const transition = createRegisteredProject(undefined, {
        ...original, team: { ...original.team, manager }, occurredAt: "2026-09-14T19:00:00.000Z",
      }, "projectCreated");
      // ADR-263 normalizes the Manager's role label.
      assert.deepEqual(applyProjectRegistryTransition(undefined, transition, identity).projects[0].team.manager, { ...manager, role: "Manager" });
    }
  });

  await assertContractCase("P10PROVIDERSWITCHSTOPFIX-01/STAFF-120/FR-RUNTIME-008: only isolated subagent runtime choices preserve execution revision", () => {
    const created = createRegisteredProject(undefined, { ...factory.project(),
      occurredAt: "2026-10-06T21:00:00.000Z", team: factory.teamOfSize(3) }, "projectCreated");
    const first = applyProjectRegistryTransition(undefined, created, identity);
    const previous = first.projects[0].team;
    const selection = { ...previous, consultants: previous.consultants.map((agent, index) => index === 0
      ? { ...agent, runtimeKind: "openrouter-api", configuredModel: "nvidia/nemotron-3-ultra:free",
        providerProfileId: "provider-profile:openrouter" } : agent) };
    assert.equal(isProjectSubagentRuntimeSelectionChange(previous, selection), true);
    const update = replaceRegisteredProjectTeam(first, "project-1", selection, "2026-10-06T21:01:00.000Z");
    const second = applyProjectRegistryTransition(first, update, identity);
    assert.equal(second.version, first.version + 1);
    assert.equal(second.projects[0].revision, first.projects[0].revision);
    assert.deepEqual(second.projects[0].team.manager, previous.manager);
    assert.equal(second.projects[0].team.consultants[0].configuredModel, "nvidia/nemotron-3-ultra:free");
    assert.equal(isProjectSubagentRuntimeSelectionChange(previous, { ...selection,
      consultants: [...selection.consultants].reverse() }), true, "roster order does not change identity");
    for (const field of ["runtimeKind", "configuredModel", "configuredReasoningEffort", "configuredSpeed",
      "experimentalContextManagement", "executionBackendId", "providerProfileId"]) {
      const changed = { ...previous, consultants: [{ ...previous.consultants[0], [field]: "changed" }, previous.consultants[1]] };
      assert.equal(isProjectSubagentRuntimeSelectionChange(previous, changed), true, field);
      assert.equal(isProjectSubagentRuntimeSelectionChange(previous, { ...changed,
        manager: { ...previous.manager, [field]: "changed" } }), false, `Manager ${field}`);
    }
    for (const changed of [previous,
      { ...selection, consultants: selection.consultants.slice(1) },
      { ...selection, consultants: [...selection.consultants, { ...selection.consultants[1], id: "agent-new" }] },
      { ...selection, consultants: [{ ...selection.consultants[0], id: "agent-replacement" }, selection.consultants[1]] },
      ...["name", "color", "roleInstructions"].map(field => ({ ...selection,
        consultants: [{ ...selection.consultants[0], [field]: field === "color" ? "#123456" : "Changed authority context" }, selection.consultants[1]] })),
      { ...selection, manager: { ...previous.manager, configuredModel: "gpt-6-astra", runtimeKind: "codex-cli" } },
    ]) {
      assert.equal(isProjectSubagentRuntimeSelectionChange(previous, changed), false);
      assert.equal(replaceRegisteredProjectTeam(first, "project-1", changed, "2026-10-06T21:02:00.000Z").project.revision, 2,
        "mixed, authority, Manager and no-op edits retain existing revision semantics");
    }
  });

  await assertContractCase("P10RT-08/FR-RUNTIME-006: context preference replays without mutating legacy teams", () => {
    for (const enabled of [undefined, false, true]) {
      const original = factory.project();
      const manager = {
        ...original.team.manager, runtimeKind: "codex-cli", configuredModel: "gpt-6-astra",
        ...(enabled === undefined ? {} : { experimentalContextManagement: enabled }),
      };
      const transition = createRegisteredProject(undefined, {
        ...original, team: { ...original.team, manager }, occurredAt: "2026-09-05T00:00:00.000Z",
      }, "projectCreated");
      const replayed = applyProjectRegistryTransition(undefined, transition, identity);
      assert.deepEqual(replayed.projects[0].team.manager, { ...manager, role: "Manager" });
      assert.equal(original.team.manager.experimentalContextManagement, undefined);
    }
    for (const invalid of [
      { experimentalContextManagement: "true" },
      { experimentalContextManagement: null },
      { experimentalContextManagement: true, configuredModel: "gpt-5.6-sol" },
      { experimentalContextManagement: true, runtimeKind: "claude-code-cli" },
    ]) {
      const original = factory.project();
      assert.throws(() => createRegisteredProject(undefined, {
        ...original,
        team: { ...original.team, manager: {
          ...original.team.manager, runtimeKind: "codex-cli", configuredModel: "gpt-6-astra", ...invalid,
        } },
        occurredAt: "2026-09-05T00:00:00.000Z",
      }, "projectCreated"), ProjectRegistryInvariantError);
    }
  });

  await assertContractCase("UI-101/STAFF-120: project creation and team replacement replay canonically", () => {
    const created = createRegisteredProject(
      undefined,
      {
        ...factory.project(),
        occurredAt: "2026-07-28T00:00:00.000Z",
      },
      "projectCreated",
    );
    const first = applyProjectRegistryTransition(
      undefined,
      created,
      identity,
    );
    const replacement = replaceRegisteredProjectTeam(
      first,
      "project-1",
      factory.team({
        consultants: [
          ...factory.team().consultants,
          {
            id: "agent:ren",
            name: "Ren",
            role: "Quality Engineer",
            color: "#f1b45f",
            runtimeKind: "claude-code-cli",
            configuredModel: "claude-sonnet-4-6",
            configuredReasoningEffort: "high",
            configuredSpeed: "fast",
            executionBackendId: "openclaw-gateway",
            providerProfileId: "provider-profile:claude-work",
          },
        ],
      }),
      "2026-07-28T00:01:00.000Z",
    );
    const second = applyProjectRegistryTransition(first, replacement, identity);

    assert.equal(second.version, 2);
    assert.equal(second.projects[0].revision, 1, "adding a profile preserves existing execution bindings");
    assert.deepEqual(
      second.projects[0].team.consultants.map(({ name }) => name),
      ["Eli", "Ren"],
    );
    assert.equal(
      second.projects[0].team.consultants[1].configuredModel,
      "claude-sonnet-4-6",
    );
    assert.equal(
      second.projects[0].team.consultants[1].executionBackendId,
      "openclaw-gateway",
    );
    assert.equal(
      second.projects[0].team.consultants[1].configuredReasoningEffort,
      "high",
    );
    assert.equal(second.projects[0].team.consultants[1].configuredSpeed, "fast");
    assert.equal(
      second.projects[0].team.consultants[1].providerProfileId,
      "provider-profile:claude-work",
    );
  });

  await assertContractCase("MEM-105: project deletion removes active state and retains only a tombstone", () => {
    const created = createRegisteredProject(
      undefined,
      { ...factory.project(), occurredAt: "2026-07-28T00:00:00.000Z" },
      "projectCreated",
    );
    const first = applyProjectRegistryTransition(undefined, created, identity);
    const deletion = deleteRegisteredProject(
      first,
      "project-1",
      1,
      "2026-07-28T00:02:00.000Z",
      "deletion-audit-fingerprint-0001",
    );
    const removed = applyProjectRegistryTransition(first, deletion, identity);

    assert.deepEqual(removed.projects, []);
    assert.deepEqual(removed.deletions, [deletion.deletion]);
    assert.equal("project" in deletion, false);
  });

  await assertContractCase("UI-106: duplicate identities and unsupported runtimes fail closed", () => {
    const old = factory.project();
    assert.throws(() => createRegisteredProject(undefined, { ...old,
      team: { ...old.team, manager: { ...old.team.manager, runtimeKind: "llamacpp-local" } },
      occurredAt: "2026-09-18T00:00:00.000Z",
    }, "projectCreated"), ProjectRegistryInvariantError);
    assert.throws(
      () =>
        createRegisteredProject(
          undefined,
          {
            ...factory.project({
              team: factory.team({
                consultants: [
                  {
                    id: "agent:maya",
                    name: "Alias",
                    role: "Engineer",
                    color: "#69d4a0",
                  },
                ],
              }),
            }),
            occurredAt: "2026-07-28T00:00:00.000Z",
          },
          "projectCreated",
        ),
      ProjectRegistryInvariantError,
    );
    assert.throws(
      () =>
        createRegisteredProject(
          undefined,
          {
            ...factory.project({
              team: factory.team({
                manager: {
                  ...factory.team().manager,
                  runtimeKind: "unknown-cli",
                },
              }),
            }),
            occurredAt: "2026-07-28T00:00:00.000Z",
          },
          "projectCreated",
        ),
      ProjectRegistryInvariantError,
    );
    assert.throws(
      () =>
        createRegisteredProject(
          undefined,
          {
            ...factory.project({
              team: factory.team({
                manager: {
                  ...factory.team().manager,
                  configuredModel: "model --danger",
                },
              }),
            }),
            occurredAt: "2026-07-28T00:00:00.000Z",
          },
          "projectCreated",
        ),
      ProjectRegistryInvariantError,
    );
    assert.throws(
      () =>
        createRegisteredProject(
          undefined,
          {
            ...factory.project({
              team: factory.team({
                manager: {
                  ...factory.team().manager,
                  runtimeKind: undefined,
                  configuredModel: "gpt-5.6-sol",
                },
              }),
            }),
            occurredAt: "2026-07-28T00:00:00.000Z",
          },
          "projectCreated",
        ),
      ProjectRegistryInvariantError,
    );
    assert.throws(
      () =>
        createRegisteredProject(
          undefined,
          {
            ...factory.project({
              team: factory.team({
                manager: {
                  ...factory.team().manager,
                  runtimeKind: "codex-cli",
                  configuredReasoningEffort: "impossible",
                },
              }),
            }),
            occurredAt: "2026-07-28T00:00:00.000Z",
          },
          "projectCreated",
        ),
      ProjectRegistryInvariantError,
    );
  });
}
