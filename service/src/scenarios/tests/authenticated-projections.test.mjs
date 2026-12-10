// Runs authenticated cockpit, activity, and project-room projection contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/agent-public-activity-service.checks.mjs";
import { verifyContract as verify1 } from "../../composition/sidecar/tests/active-agent-work-projection.checks.mjs";
import { verifyContract as verify2 } from "../../composition/sidecar/tests/project-canvas-projection.checks.mjs";
import { verifyContract as verify3 } from "../../composition/sidecar/tests/project-dashboard-projection.checks.mjs";
import { verifyContract as verify4 } from "../../composition/sidecar/tests/project-delivery-summary.checks.mjs";
import { verifyContract as verify5 } from "../../composition/sidecar/tests/project-room.checks.mjs";
import { verifyContract as verify6 } from "../../domain/tests/canvas.checks.mjs";
import { verifyContract as verify7 } from "../../transport/tests/agent-attempt-control-routes.checks.mjs";
import { verifyContract as verify8 } from "../../transport/tests/cockpit-routes.checks.mjs";
import { verifyContract as verify9 } from "../../transport/tests/handshake-routes.checks.mjs";
import { verifyContract as verify10 } from "../../transport/tests/server.checks.mjs";
import { verifyContract as verify11 } from "../../application/tests/usage-dashboard.checks.mjs";
import { verifyContract as verify12 } from "../../transport/tests/usage-dashboard-routes.checks.mjs";
import { verifyContract as verify13 } from "../../transport/tests/shutdown-streams.checks.mjs";
import { verifyContract as verify14 } from "../../domain/tests/adjustable-limits.checks.mjs";
import { verifyContract as verify15 } from "../../application/tests/limit-settings-service.checks.mjs";
import { verifyContract as verify16 } from "../../transport/tests/limit-settings-routes.checks.mjs";
import { verifyContract as verify17 } from "../../composition/sidecar/tests/limit-settings-sidecar.checks.mjs";
import { verifyContract as verify18 } from "../../application/tests/project-agent-tools.checks.mjs";
import { verifyContract as verify19 } from "../../transport/tests/project-agent-tool-routes.checks.mjs";

test("UI-152/157/NFR-SEC-001: authenticated HTTP and truthful projections", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("agent-public-activity-service", () => runContractModule(() => verify0()));
  await t.test("active-agent-work-projection", () => runContractModule(() => verify1()));
  await t.test("project-canvas-projection", () => runContractModule(() => verify2()));
  await t.test("project-dashboard-projection", () => runContractModule(() => verify3()));
  await t.test("project-delivery-summary", () => runContractModule(() => verify4()));
  await t.test("project-room", () => runContractModule(() => verify5()));
  await t.test("canvas", () => runContractModule(() => verify6()));
  await t.test("agent-attempt-control-routes", () => runContractModule(() => verify7()));
  await t.test("cockpit-routes", () => runContractModule(() => verify8()));
  await t.test("handshake-routes", () => runContractModule(() => verify9()));
  await t.test("server", () => runContractModule(() => verify10()));
  await t.test("usage-dashboard", () => runContractModule(() => verify11()));
  await t.test("usage-dashboard-routes", () => runContractModule(() => verify12()));
  await t.test("shutdown-streams", () => runContractModule(() => verify13()));
  await t.test("adjustable-limits", () => runContractModule(() => verify14()));
  await t.test("limit-settings-service", () => runContractModule(() => verify15()));
  await t.test("limit-settings-routes", () => runContractModule(() => verify16()));
  await t.test("limit-settings-sidecar", () => runContractModule(() => verify17()));
  await t.test("project-agent-tools", () => runContractModule(() => verify18()));
  await t.test("project-agent-tool-routes", () => runContractModule(() => verify19()));
});
