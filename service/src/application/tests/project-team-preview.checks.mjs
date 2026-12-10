/** Project team-preview contracts shared by navigation, the cold shell and enriched cockpit projections. */

import assert from "node:assert/strict";
import { projectTeamPreview, projectRegistryNavigationProjection } from "../../../dist/application/project-team-preview.js";
import { enrichWithProjectRegistry, projectShellProjection } from "../../../dist/composition/sidecar/project-registry-projection.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify roster order, overflow counts and removal of private runtime configuration from compact previews. */
export async function verifyContract() {

  /** Create one roster fixture carrying configuration that previews must omit. */
  const agent = (id) => ({ id, name: id, role: "Developer", color: "#7ea8ee", configuredModel: "private-config" });
  await assertContractCase("UI-106/155/157: navigation projects bounded actual roster order and exact overflow without runtime configuration", () => {
    for (const count of [0, 1, 2, 3, 4, 5, 33]) {
      const roster = Array.from({ length: count }, (_, i) => agent(`agent-${i}`));
      const team = count === 0 ? { consultants: [] } : { manager: roster[0], consultants: roster.slice(1) };
      const preview = projectTeamPreview(team);
      assert.equal(preview.agents.length, Math.min(count, 3));
      assert.equal(preview.remainingAgentCount, Math.max(0, count - 3));
      assert.deepEqual(preview.agents.map(({ id }) => id), roster.slice(0, 3).map(({ id }) => id));
      assert.ok(preview.agents.every((entry) => !("configuredModel" in entry)));
    }
  });
  await assertContractCase("UI-106/155: catalog, cold shell and enriched cockpit expose the same project-specific team preview", () => {
    const projects = [
      { id: "alpha", name: "Alpha", team: { manager: agent("m1"), consultants: [agent("c1"), agent("c2"), agent("c3")] } },
      { id: "beta", name: "Beta", team: { consultants: [agent("b1")] } },
    ];
    const registry = { projects, version: 3 };
    const catalog = projectRegistryNavigationProjection(registry);
    const cockpit = enrichWithProjectRegistry({ projects: [{ id: "alpha", attentionCount: 2 }] }, registry, "alpha");
    for (let i = 0; i < projects.length; i++) {
      const expected = projectTeamPreview(projects[i].team);
      assert.deepEqual(catalog.projects[i].teamPreview, expected);
      assert.deepEqual(cockpit.projects[i].teamPreview, expected);
      assert.deepEqual(projectShellProjection("tenant", projects[i], "2026-09-07T00:00:00Z").projects[0].teamPreview, expected);
    }
    assert.equal(cockpit.projects[0].attentionCount, 2);
    assert.equal("teamPreview" in registry.projects[0], false);
  });
}
