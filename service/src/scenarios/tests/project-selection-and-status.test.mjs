// Runs project selection, registry, cockpit read-model, and status contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifyReadModels } from "../../application/tests/cockpit-read-models.checks.mjs";
import { verifyContract as verify0 } from "../../application/tests/project-registry-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/project-status-answer.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/project-team-preview.checks.mjs";
import { verifyContract as verify3 } from "../../domain/tests/project-registry.checks.mjs";
import { verifyContract as verify4 } from "../../transport/tests/project-registry-routes.checks.mjs";
import { verifyContract as verify5 } from "../../application/tests/project-workspace-service.checks.mjs";
import { verifyContract as verify6 } from "../../transport/tests/project-workspace-routes.checks.mjs";
import { verifyContract as verify7 } from "../../application/tests/project-github-service.checks.mjs";
import { verifyContract as verify8 } from "../../transport/tests/project-github-routes.checks.mjs";
import { verifyContract as verify9 } from "../../application/tests/task-git-upstream-authority.checks.mjs";
import { verifyContract as verify10 } from "../../application/tests/request-undo.checks.mjs";
import { verifyContract as verify11 } from "../../transport/tests/request-undo-routes.checks.mjs";
import { verifyContract as verify12 } from "../../application/tests/project-checks.checks.mjs";
import { verifyContract as verify13 } from "../../transport/tests/project-check-routes.checks.mjs";
import { verifyContract as verify14 } from "../../application/tests/project-quick-status.checks.mjs";
import { verifyContract as verify15 } from "../../transport/tests/status-answer-routes.checks.mjs";
import { verifyContract as verifyParallelChecks } from "../../infrastructure/runtime/tests/parallel-checks.checks.mjs";

test("UI-106/140/PM-107: project selection and authoritative status", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("cockpit-read-models", () => runContractModule(() => verifyReadModels()));
  await t.test("project-registry-service", () => runContractModule(() => verify0()));
  await t.test("project-status-answer", () => runContractModule(() => verify1()));
  await t.test("project-team-preview", () => runContractModule(() => verify2()));
  await t.test("project-registry", () => runContractModule(() => verify3()));
  await t.test("project-registry-routes", () => runContractModule(() => verify4()));
  await t.test("project-workspace-service", () => runContractModule(() => verify5()));
  await t.test("project-workspace-routes", () => runContractModule(() => verify6()));
  await t.test("project-github-service", () => runContractModule(() => verify7()));
  await t.test("project-github-routes", () => runContractModule(() => verify8()));
  await t.test("task-git-upstream-authority", () => runContractModule(() => verify9()));
  await t.test("request-undo", () => runContractModule(() => verify10()));
  await t.test("request-undo-routes", () => runContractModule(() => verify11()));
  await t.test("project-checks", () => runContractModule(() => verify12()));
  await t.test("project-check-routes", () => runContractModule(() => verify13()));
  await t.test("project-quick-status", () => runContractModule(() => verify14()));
  await t.test("status-answer-routes", () => runContractModule(() => verify15()));
  await t.test("parallel-checks", () => runContractModule(() => verifyParallelChecks()));
});
