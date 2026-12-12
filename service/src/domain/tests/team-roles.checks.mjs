/** ADR-499: the Designer and Code reviewer roles a human gives subagent profiles. */

import assert from "node:assert/strict";
import {
  PROJECT_TEAM_ROLES,
  ProjectRegistryInvariantError,
  applyProjectRegistryTransition,
  createRegisteredProject,
  isProjectTeamAddition,
  portableTeam,
} from "../../../dist/domain/index.js";
import { FakeProjectRegistryFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Role records, where they may sit, how they compare and how they travel. */
export async function verifyContract() {
  const factory = new FakeProjectRegistryFactory();
  const identity = { registryId: "projects:user:owner", tenantId: "tenant-1", subjectId: "user:owner" };
  const create = (team) => createRegisteredProject(undefined, { ...factory.project(), team, occurredAt: "2026-12-11T09:00:00.000Z" }, "projectCreated");

  await assertContractCase("ADR-499/STAFF-101: a subagent profile may be a Designer or a Code reviewer; the Agent and other values are refused", () => {
    assert.deepEqual(PROJECT_TEAM_ROLES, ["designer", "reviewer"]);
    // The Agent and three subagent profiles.
    const team = factory.teamOfSize(4);
    const roled = { ...team, consultants: team.consultants.map((agent, index) => index === 0 ? { ...agent, teamRole: "designer" }
      : index === 1 ? { ...agent, teamRole: "reviewer" } : agent) };
    const saved = applyProjectRegistryTransition(undefined, create(roled), identity).projects[0].team;
    assert.deepEqual(saved.consultants.map(({ teamRole }) => teamRole), ["designer", "reviewer", undefined], "roles replay exactly");
    // Two profiles may share a role.
    assert.doesNotThrow(() => create({ ...team, consultants: team.consultants.map((agent) => ({ ...agent, teamRole: "designer" })) }));
    assert.throws(() => create({ ...team, manager: { ...team.manager, teamRole: "reviewer" } }), ProjectRegistryInvariantError,
      "the Agent is the Manager, never a Designer or Code reviewer");
    for (const teamRole of ["manager", "Designer", "explorer", "", null, 1]) {
      assert.throws(() => create({ ...team, consultants: [{ ...team.consultants[0], teamRole }] }), ProjectRegistryInvariantError, String(teamRole));
    }
  });

  await assertContractCase("ADR-499: a role is part of the team: it travels in a project file and keeps a profile from counting as unchanged", () => {
    const team = factory.teamOfSize(2);
    const roled = { ...team, consultants: team.consultants.map((agent, index) => index === 0 ? { ...agent, teamRole: "designer" } : agent) };
    assert.equal(portableTeam(roled).team.consultants[0].teamRole, "designer", "the receiving person sees who designs");
    assert.equal(portableTeam(roled, () => false).team.consultants[0].teamRole, "designer", "an unrunnable profile keeps its role");
    const grown = factory.teamOfSize(3);
    assert.equal(isProjectTeamAddition(roled, { ...grown, consultants: grown.consultants.map((agent, index) => index === 0 ? { ...agent, teamRole: "designer" } : agent) }),
      true, "an added profile leaves the roled ones as they were");
    assert.equal(isProjectTeamAddition(roled, grown), false, "dropping a role is a change, not an addition");
  });
}
