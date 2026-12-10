/** Contract case for GitHub identity binding and publication with a lost acknowledgement. */

import assert from "node:assert/strict";
import { FakeProjectGitHubGateway } from "../src/fake-project-github.mjs";
import { FakeProjectGitHubPublicationGateway } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks account changes, copied tool requests, and observation of a publication that applied before its acknowledgement was lost. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-006: GitHub gateway fake exposes deterministic metadata, catalog and one bounded call", async () => {
    const gateway = new FakeProjectGitHubGateway();
    assert.equal(await gateway.metadata({ credentialRef: "metadata-only", vaultVersion: 1 }), "available");
    gateway.availability = "credentialUnavailable";
    assert.equal(await gateway.metadata({}), "credentialUnavailable");
    const cli = { authentication: "githubCli", accountId: "123", accountLogin: "example" };
    const observation = await gateway.cliAccount(); observation.accountId = "mutated";
    assert.equal((await gateway.cliAccount()).accountId, "123");
    gateway.availability = "available";
    assert.equal(await gateway.metadata(cli), "available");
    gateway.cliAccountState = { status: "available", accountId: "999", accountLogin: "other" };
    assert.equal(await gateway.metadata(cli), "credentialUnavailable");
    await assert.rejects(gateway.verify(cli), /GITHUB_CLI_ACCOUNT_CHANGED/);
    gateway.calls.length = 0;
    const request = { name: "issue_read", arguments: { issue_number: 1 } };
    const result = await gateway.call(request);
    request.arguments.issue_number = 2;
    result.content[0].text = "mutated";
    assert.equal(gateway.calls[0].arguments.issue_number, 1);
    assert.equal(gateway.result.content[0].text, "upstream result");
    const publication = new FakeProjectGitHubPublicationGateway();
    const command = { action: "publish", operationId: "publish:one", commitSha: "a".repeat(40), branch: "task/change", expectedRemoteCommit: null };
    publication.outcome = "unknownAfterApply";
    await assert.rejects(publication.execute(command), /INJECTED_LOST_ACKNOWLEDGEMENT/u);
    assert.equal(publication.remote, command.commitSha);
    assert.equal((await publication.execute({ ...command, action: "observe" })).status, "alreadyApplied");
    assert.equal((await publication.execute({ ...command, commitSha: "b".repeat(40) })).status, "conflict");
    command.branch = "mutated";
    assert.equal(publication.calls[0].branch, "task/change");
  });
}
