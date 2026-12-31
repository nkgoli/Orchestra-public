// Runs bounded diagnostic records, support bundles, and trace-route contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../composition/sidecar/tests/diagnostic-trace-route.checks.mjs";
import { verifyContract as verify1 } from "../../infrastructure/diagnostics/tests/diagnostic-record.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/diagnostics/tests/diagnostic-segment-store.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/diagnostics/tests/diagnostic-trace-reader.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/diagnostics/tests/file-operational-diagnostics.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/diagnostics/tests/support-bundle.checks.mjs";
import { verifyContract as verifyProcessFailures } from "../../composition/sidecar/tests/process-failures.checks.mjs";
import { verifyContract as verifyWorkPressure } from "../../composition/sidecar/tests/work-pressure.checks.mjs";
import { verifyContract as verifyProcessHealth } from "../../composition/sidecar/tests/process-health.checks.mjs";

test("NFR-SUP-001/NFR-SEC-001: bounded diagnostics and support evidence", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("diagnostic-trace-route", () => runContractModule(() => verify0()));
  await t.test("diagnostic-record", () => runContractModule(() => verify1()));
  await t.test("diagnostic-segment-store", () => runContractModule(() => verify2()));
  await t.test("diagnostic-trace-reader", () => runContractModule(() => verify3()));
  await t.test("file-operational-diagnostics", () => runContractModule(() => verify4()));
  await t.test("support-bundle", () => runContractModule(() => verify5()));
  await t.test("process-failures", () => runContractModule(() => verifyProcessFailures()));
  await t.test("process-health", () => runContractModule(() => verifyProcessHealth()));
  await t.test("work-pressure", () => runContractModule(() => verifyWorkPressure()));
});
