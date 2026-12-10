/** Checks GitHub binding, publication, and journal schemas retain exact identity without exposing credentials or repository paths. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Exercises credential-reference and CLI-account bindings, operation grants, and bounded publication journal states. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-006/NFR-COMP-001: project GitHub state excludes usable credentials and requires exact binding", () => {
    const schema = JSON.parse(readFileSync(new URL("../project-github/project-github.v1.schema.json", import.meta.url), "utf8"));
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(schema);
    const state = { connection: { projectId: "project", version: 1, status: "connected", repository: { owner: "example", name: "source" },
      credentialRef: "a1234567-1234-4123-8123-123456789abc", vaultVersion: 1, defaultBranch: "main" } };
    assert.equal(validate(state), true, JSON.stringify(validate.errors));
    assert.equal(validate({ connection: { projectId: "project", version: 2, status: "disconnected" } }), true);
    assert.equal(validate({ connection: { ...state.connection, token: "not-an-admitted-field" } }), false);
    assert.equal(validate({ connection: { ...state.connection, status: "disconnected" } }), false);
    assert.equal(validate({ connection: { projectId: "project", version: 1, status: "connected" } }), false);
    const cli = { projectId: "project", version: 2, status: "connected", repository: state.connection.repository,
      defaultBranch: "main", authentication: "githubCli", accountId: "123", accountLogin: "example" };
    assert.equal(validate({ connection: cli }), true, JSON.stringify(validate.errors));
    for (const extra of [{ credentialRef: state.connection.credentialRef, vaultVersion: 1 }, { accountId: "0" },
      { accountId: "1e3" }, { accountLogin: "../other" }, { authentication: "unknown" }, { status: "disconnected" }, { token: "forbidden" }]) {
      assert.equal(validate({ connection: { ...cli, ...extra } }), false);
    }
    const { accountId: _accountId, ...missingAccount } = cli;
    assert.equal(validate({ connection: missingAccount }), false);
    assert.equal(validate({ phase: "started", fingerprint: "a".repeat(64), tool: "issue_write", connectionVersion: 1, workItemId: "task", attemptId: "attempt", fence: 1 }), true);
    assert.equal(validate({ phase: "completed", fingerprint: "a".repeat(64), result: { content: [] } }), true);
    assert.equal(validate({ phase: "completed", fingerprint: "a".repeat(64) }), false);
    const grants = ajv.compile({ ...schema.$defs.githubOperations });
    assert.equal(grants(["repositoryPublish", "issuesWrite"]), true);
    assert.equal(grants(["merge"]), false);
    assert.equal(grants(["issuesWrite", "issuesWrite"]), false);
    const publicationSchema = JSON.parse(readFileSync(new URL("../project-github/project-github-publication.v1.schema.json", import.meta.url), "utf8"));
    const publication = ajv.compile(publicationSchema);
    const command = { operationId: "publish:one", expectedConnectionVersion: 1, repositoryId: "repository:one", repositoryGeneration: 1,
      source: { kind: "integrated", commitSha: "a".repeat(40) }, branch: "task/change", expectedRemoteCommit: null };
    assert.equal(publication(command), true, JSON.stringify(publication.errors));
    assert.equal(publication({ command, expectedJournalVersion: 2, idempotencyKey: "reconcile:one" }), true);
    assert.equal(publication({ ...command, repositoryPath: "not-an-agent-field" }), false);
    assert.equal(publication({ ...command, branch: "../escape" }), false);
    const journal = { fingerprint: "a".repeat(64), invocationFingerprint: "b".repeat(64), invocationKey: `github-publication:${"c".repeat(64)}:start`,
      action: "publish", command, origin: { workItemId: "task", attemptId: "attempt", fence: 1, actorId: "agent" }, phase: "started", settleAfter: "2026-09-10T00:03:30.000Z" };
    assert.equal(publication(journal), true, JSON.stringify(publication.errors));
    assert.equal(publication({ ...journal, phase: "completed" }), false);
    const { settleAfter: _settleAfter, ...unbounded } = journal;
    assert.equal(publication(unbounded), false);
  });
}
