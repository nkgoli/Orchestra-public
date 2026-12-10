/** Contract case for a scripted web-preview session; no server or sandbox is launched. */

import assert from "node:assert/strict";
import { FakeNodeWebPreviewRuntime } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks exact start recording and preservation of the supplied session port, isolation claim, and exit promise. */
export async function verifyContract() {
  await assertContractCase("FakeNodeWebPreviewRuntime records exact typed starts", async () => {
    const session = {
      port: 49152,
      effectiveIsolationProfile: "containerStrong",
      isolationMechanism: "fakeStrongSandbox",
      exited: new Promise(() => undefined),

      /** Stops the fake Preview runtime at the tested lifecycle boundary. */ async stop() {},
    };
    const runtime = new FakeNodeWebPreviewRuntime([session]);
    const input = {
      projectId: "project:one",
      sessionGeneration: 1,
      outputRoot: "C:\\output",
      packageRoot: "C:\\output",
      packageScript: "preview",
      readinessPath: "/health",
    };
    const started = await runtime.start(input);
    assert.equal(started.port, session.port);
    assert.equal(started.effectiveIsolationProfile, "containerStrong");
    assert.equal(started.exited, session.exited);
    assert.deepEqual(runtime.calls, [["start", input]]);
  });
}
