/** Registry transitions retain the Manager/Consultant roster without role presets. */
import assert from "node:assert/strict";
import { applyProjectRegistryTransition, createRegisteredProject, replaceRegisteredProjectTeam } from "../../../dist/domain/index.js";
import { FakeProjectRegistryFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

export async function verifyContract() {
  const factory = new FakeProjectRegistryFactory();
  const time = "2026-09-04T00:00:00.000Z";
  const identity = { registryId: "projects:user-1", tenantId: "tenant-1", subjectId: "user-1" };
  const create = (team) => createRegisteredProject(undefined, { ...factory.project({ team }), occurredAt: time }, "projectCreated");
  for (let size = 1; size <= 33; size++) {
    await assertContractCase(`STAFF-130: ${size}-agent team replays without selecting a model`, () => {
      const team = factory.teamOfSize(size);
      const state = applyProjectRegistryTransition(undefined, JSON.parse(JSON.stringify(create(team))), identity);
      assert.deepEqual(state.projects[0].team, team);
      assert.equal(state.projects[0].team.manager.id, "agent-1");
      if (size > 1) {
        const next = { manager: team.consultants[0], consultants: [team.manager, ...team.consultants.slice(1)] };
        const changed = replaceRegisteredProjectTeam(state, "project-1", next, time);
        assert.deepEqual(changed.project.team, {
          manager: { ...next.manager, role: "Manager" },
          consultants: next.consultants.map((agent) => ({ ...agent, role: "Consultant" })),
        });
      }
    });
  }
  await assertContractCase("STAFF-130: oversized teams and duplicate identities fail closed", () => {
    const valid = factory.teamOfSize(3);
    assert.throws(() => create(factory.teamOfSize(34)));
    assert.throws(() => create({ ...valid, consultants: [valid.manager, ...valid.consultants] }));
    assert.doesNotThrow(() => create(factory.team()));
  });
  await assertContractCase("STAFF-130: saved positions replace obsolete display roles", () => {
    const team = factory.teamOfSize(2);
    const created = create({ manager: { ...team.manager, role: "Product Manager" },
      consultants: [{ ...team.consultants[0], role: "Integrator" }] });
    assert.equal(created.project.team.manager.role, "Manager");
    assert.equal(created.project.team.consultants[0].role, "Consultant");
  });
}
