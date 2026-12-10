/** Contract cases for preview lifecycle projections and static publication metadata. */

import assert from "node:assert/strict";
import { FakeDeliveryPreviewSupervisor } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks recorded lifecycle calls and preservation of the declared HTML entry point across restart. */
export async function verifyContract() {
  await assertContractCase("fake delivery preview records lifecycle commands and retains projection state", async () => {
    const supervisor = new FakeDeliveryPreviewSupervisor();
    assert.equal(supervisor.observe("project:one").state, "absent");
    assert.equal((await supervisor.start("project:one")).state, "ready");
    assert.equal((await supervisor.restart("project:one")).state, "ready");
    assert.equal((await supervisor.stop("project:one")).state, "stopped");
    await supervisor.close();
    assert.deepEqual(supervisor.calls, [
      ["observe", "project:one"],
      ["start", "project:one"],
      ["restart", "project:one"],
      ["stop", "project:one"],
      ["close"],
    ]);
  });

  await assertContractCase("UI-159: fake static publication preserves the declared HTML entry point", async () => {
    const supervisor = new FakeDeliveryPreviewSupervisor();
    const declaration = {
      kind: "staticWeb", outputRoot: ".", entryPoint: "market-outlook-2026.html",
    };
    const ready = await supervisor.publishStaticWeb("project:report", declaration);
    assert.equal(ready.descriptor.entryPoint, declaration.entryPoint);
    assert.equal(supervisor.observe("project:report").descriptor.entryPoint, declaration.entryPoint);
    assert.equal((await supervisor.restart("project:report")).descriptor.entryPoint, declaration.entryPoint);
  });

  await assertContractCase("ADR-482: a fake Task Preview stays beside the project's and ends with its attempt", async () => {
    const supervisor = new FakeDeliveryPreviewSupervisor();
    const declaration = { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" };
    const task = { workItemId: "task:one", attemptId: "attempt:one" };
    await supervisor.publishStaticWeb("project:one", declaration, "/attempt/output", task);
    assert.equal(supervisor.observe("project:one", task).state, "ready");
    assert.equal(supervisor.observe("project:one").state, "absent", "the project's Preview is untouched");
    await supervisor.stopAttempt("attempt:one");
    assert.equal(supervisor.observe("project:one", task).state, "absent");
    await supervisor.publishStaticWeb("project:one", declaration, "/attempt/output", task);
    await supervisor.stopProjectTasks("project:one");
    assert.equal(supervisor.observe("project:one", task).state, "absent");
    assert.deepEqual(supervisor.calls.map(([operation, ...rest]) => [operation, rest.length]), [
      ["publishStaticWeb", 3], ["observe", 2], ["observe", 1], ["stopAttempt", 1], ["observe", 2],
      ["publishStaticWeb", 3], ["stopProjectTasks", 1], ["observe", 2],
    ]);
  });
}
