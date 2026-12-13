// Runs isolated workspace, project output, and file-access contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifyProjectOutput } from "../../application/tests/project-output-service.checks.mjs";
import { verifyContract as verifyArtifactReviews } from "../../transport/tests/artifact-review-routes.checks.mjs";
import { verifyContract as verifyOutputSubmissions } from "../../infrastructure/runtime/tests/project-output-submission.checks.mjs";
import { verifyContract as verify0 } from "../../infrastructure/artifacts/tests/encrypted-file-blob-store.checks.mjs";
import { verifyContract as verify1 } from "../../infrastructure/project-input-attachments/tests/file-project-input-attachment-store.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/runner/tests/client.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/runtime/tests/hardened-git.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/project-input-materializer.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/runtime/tests/project-output-file-reader.checks.mjs";
import { verifyContract as verify6 } from "../../infrastructure/runtime/tests/workspace-snapshot-evidence.checks.mjs";
import { verifyContract as verify7 } from "../../transport/tests/project-input-attachment-routes.checks.mjs";
import { verifyContract as verify8 } from "../../transport/tests/project-output-routes.checks.mjs";
import { verifyContract as verify9 } from "../../infrastructure/runtime/tests/local-project-git-workspace.checks.mjs";
import { verifyContract as verifyCheckoutArchive } from "../../infrastructure/runtime/tests/task-checkout-archive.checks.mjs";
import { verifyContract as verifyBackgroundCheckoutArchive } from "../../infrastructure/runtime/tests/background-task-checkout-archive.checks.mjs";
import { verifyContract as verifyNativeCheckoutIdle } from "../../infrastructure/runtime/tests/native-task-checkout-idle.checks.mjs";
import { verifyContract as verifyCheckoutMaintenance } from "../../application/tests/task-checkout-maintenance.checks.mjs";
import { verifyContract as verifyCheckoutEligibility } from "../../application/tests/task-checkout-eligibility.checks.mjs";
import { verifyContract as verifyImages } from "../../infrastructure/runtime/tests/generated-chat-image-store.checks.mjs";
import { verifyContract as verifyEvidenceStore } from "../../infrastructure/project-input-attachments/tests/file-project-evidence-store.checks.mjs";
import { verifyContract as verifyBrowserEvidence } from "../../infrastructure/runtime/tests/browser-check-evidence.checks.mjs";
import { verifyContract as verifyEvidenceRoutes } from "../../transport/tests/project-evidence-routes.checks.mjs";

test("FR-GIT-001/FR-RUNTIME-004/UI-163: isolated workspace, inputs and output", async (t) => {
  await t.test("generated-chat-image-store", () => runContractModule(() => verifyImages()));
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("project-output-service", () => runContractModule(() => verifyProjectOutput()));
  await t.test("artifact-review-routes", () => runContractModule(() => verifyArtifactReviews()));
  await t.test("project-output-submission", () => runContractModule(() => verifyOutputSubmissions()));
  await t.test("encrypted-file-blob-store", () => runContractModule(() => verify0()));
  await t.test("file-project-input-attachment-store", () => runContractModule(() => verify1()));
  await t.test("client", () => runContractModule(() => verify2()));
  await t.test("hardened-git", () => runContractModule(() => verify3()));
  await t.test("project-input-materializer", () => runContractModule(() => verify4()));
  await t.test("project-output-file-reader", () => runContractModule(() => verify5()));
  await t.test("workspace-snapshot-evidence", () => runContractModule(() => verify6()));
  await t.test("project-input-attachment-routes", () => runContractModule(() => verify7()));
  await t.test("project-output-routes", () => runContractModule(() => verify8()));
  await t.test("local-project-git-workspace", () => runContractModule(() => verify9()));
  await t.test("task-checkout-archive", () => runContractModule(() => verifyCheckoutArchive()));
  await t.test("background-task-checkout-archive", () => runContractModule(() => verifyBackgroundCheckoutArchive()));
  await t.test("native-task-checkout-idle", () => runContractModule(() => verifyNativeCheckoutIdle()));
  await t.test("task-checkout-maintenance", () => runContractModule(() => verifyCheckoutMaintenance()));
  await t.test("task-checkout-eligibility", () => runContractModule(() => verifyCheckoutEligibility()));
  // ADR-350: screenshots kept from the agents' browser tests.
  await t.test("file-project-evidence-store", () => runContractModule(() => verifyEvidenceStore()));
  await t.test("browser-check-evidence", () => runContractModule(() => verifyBrowserEvidence()));
  await t.test("project-evidence-routes", () => runContractModule(() => verifyEvidenceRoutes()));
});
