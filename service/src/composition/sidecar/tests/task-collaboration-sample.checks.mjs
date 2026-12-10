// Verifies the composed sidecar's Task collaboration sample journey.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { technicalCollaborationSample, createTechnicalSampleProject } from "./technical-collaboration-sample.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  for (const escalate of [false, true]) await assertContractCase(`PM-131: real sidecar ${escalate ? "escalates disagreement" : "delivers exact peer answer"}, with restart and no implicit startup`, async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-technical-sample-"));
    const sample = technicalCollaborationSample({ escalate });
    const runtime = await startSidecar({ dataRoot, workExecutorFactory: sample.factory });
    try {
      const { base, headers, projectId } = await createTechnicalSampleProject(runtime);

      const cockpit = async () => (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
      const initial = await cockpit();
      assert.equal(sample.observations.starts, 0);
      const posted = await fetch(`${base}/phase3/channels/${initial.selectedChannelId}/messages`, { method: "POST", headers,
        body: JSON.stringify({ projectId, expectedVersion: initial.selectedChannelVersion,
          content: "Run the bounded API/frontend collaboration sample.", idempotencyKey: "run-sample" }) });
      assert.equal(posted.status, 202, await posted.clone().text());
      const deadline = Date.now() + 20_000;
      let projection;
      while (Date.now() < deadline) {
        projection = await cockpit();
        if (sample.observations.errors.length || (escalate
          ? sample.observations.leadSawEscalation && projection.memoryInspector?.technicalCollaboration?.escalated === 1
          : projection.memoryInspector?.technicalCollaboration?.acknowledged === 1 &&
            projection.workHierarchy.items.filter((item) => item.level === "task" && item.state === "CLOSED").length === 2)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(sample.observations.errors, []);
      assert.equal(projection.memoryInspector.technicalCollaboration[escalate ? "escalated" : "acknowledged"], 1, JSON.stringify(sample.observations));
      assert.equal(sample.observations.starts, 2);
      assert.equal(sample.observations.managerRelays, 0);
      assert.equal(projection.workHierarchy.items.filter((item) => item.level === "task" && item.state === "CLOSED").length, escalate ? 0 : 2);
      if (escalate) {
        assert.equal(sample.observations.leadSawEscalation, true);
        assert.doesNotMatch(JSON.stringify(projection.committed), /@agent @agent/);
      }
      await runtime.close();
      const restoredSample = technicalCollaborationSample();
      const restored = await startSidecar({ dataRoot, workExecutorFactory: restoredSample.factory });
      try {
        const recovered = await (await fetch(`http://127.0.0.1:${restored.port}/client/cockpit?projectId=${projectId}`, {
          headers: { "x-orchestra-session": restored.sessionToken },
        })).json();
        assert.equal(recovered.projection.memoryInspector.technicalCollaboration[escalate ? "escalated" : "acknowledged"], 1);
        assert.equal(restoredSample.observations.starts, 0, "Restart/inspection must never wake peers");
      } finally { await restored.close(); }
    } finally { await runtime.close(); await rm(dataRoot, { recursive: true, force: true }); }
  });
}
