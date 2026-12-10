// Runs backup, lifecycle, upgrade, and crash-recovery contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/sidecar-lifecycle-helper.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/sidecar-upgrade-kill-battery.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/sidecar-upgrade-service.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/artifacts/tests/mode-a-backup.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/sidecar-upgrade/tests/file-helper-authority.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/sidecar-upgrade/tests/file-upgrade-journal.checks.mjs";
import { verifyContract as verify6 } from "../../infrastructure/sidecar-upgrade/tests/mode-a-upgrade-backend.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/project-archive/tests/archive-container.checks.mjs";
import { verifyContract as verify8 } from "../../composition/sidecar/tests/project-archive.checks.mjs";
import { verifyContract as verify9 } from "../../infrastructure/project-archive/tests/archive-adapters.checks.mjs";
import { verifyContract as verify10 } from "../../infrastructure/project-archive/tests/project-archive-service.checks.mjs";

test("NFR-REL-001/NFR-COMP-001: backup, crash-safe sidecar upgrade and project moves", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("sidecar-lifecycle-helper", () => runContractModule(() => verify0()));
  await t.test("sidecar-upgrade-kill-battery", () => runContractModule(() => verify1()));
  await t.test("sidecar-upgrade-service", () => runContractModule(() => verify2()));
  await t.test("mode-a-backup", () => runContractModule(() => verify3()));
  await t.test("file-helper-authority", () => runContractModule(() => verify4()));
  await t.test("file-upgrade-journal", () => runContractModule(() => verify5()));
  await t.test("mode-a-upgrade-backend", () => runContractModule(() => verify6()));
  await t.test("archive-container", () => runContractModule(() => verify7()));
  await t.test("project-archive", () => runContractModule(() => verify8()));
  await t.test("archive-adapters", () => runContractModule(() => verify9()));
  await t.test("project-archive-service", () => runContractModule(() => verify10()));
});
