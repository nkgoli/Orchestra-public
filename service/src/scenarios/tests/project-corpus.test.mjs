// Runs project corpus storage, search, retrieval, and authorization contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/project-corpus-service.checks.mjs";
import { verifyContract as verify1 } from "../../domain/tests/project-corpus.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/runtime/tests/project-corpus-mcp-tool.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/runtime/tests/project-corpus-source.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/project-corpus-workspace-source.checks.mjs";

test("REQ-106/112: project-local corpus and immutable citations", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("project-corpus-service", () => runContractModule(() => verify0()));
  await t.test("project-corpus", () => runContractModule(() => verify1()));
  await t.test("project-corpus-mcp-tool", () => runContractModule(() => verify2()));
  await t.test("project-corpus-source", () => runContractModule(() => verify3()));
  await t.test("project-corpus-workspace-source", () => runContractModule(() => verify4()));
});
