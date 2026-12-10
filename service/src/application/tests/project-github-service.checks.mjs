// Verifies GitHub connection custody, scoped tool calls, and uncertain-write recovery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectGitHubService } from "../../../dist/application/index.js";
import { ProjectGitHubError, parseGitHubRepository, parseGitHubCredential, parseGitHubCliAccount, parseGitHubWriteOperations, validateGitHubToolCall } from "../../../dist/domain/index.js";
import { NativeProjectGitHubGateway } from "../../../dist/infrastructure/runtime/native-project-github.js";
import { FakeEventStore, FakeProjectGitHubGateway } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Hash command identities for durable idempotency receipts. */
const digest = (value) => createHash("sha256").update(value).digest("hex");
const repository = { owner: "example", name: "source" };
const credential = { credentialRef: "a1234567-1234-4123-8123-123456789abc", vaultVersion: 1 };
const human = { tenantId: "tenant", projectId: "project", actorId: "owner", correlationId: "github-test" };

/** Build the GitHub service around a fake gateway with revocable Task authority. */
function fixture() {
  const events = new FakeEventStore();
  const gateway = new FakeProjectGitHubGateway();
  let id = 0;
  let active = true;

  /** Recreate the service over shared adapters to exercise restart-safe behavior. */
  const service = () => new ProjectGitHubService({ events, gateway, clock: { now: () => "2026-09-10T00:00:00.000Z" }, ids: { nextId: () => `event:${++id}` }, digest });
  const authority = { ...human, actorId: "agent", workItemId: "task", attemptId: "attempt", fence: 1,
    readOnly: false, githubOperations: ["issuesWrite"], validate: async () => { if (!active) throw new ProjectGitHubError("GITHUB_AUTHORITY_CHANGED"); } };
  const connect = { ...credential, repository, expectedVersion: 0, idempotencyKey: "connect", idempotencyFingerprint: "connect-fingerprint" };
  const call = { name: "issue_write", arguments: { owner: "example", repo: "source", method: "create", title: "Task result" }, idempotencyKey: "write" };
  return { service, events, gateway, authority, connect, call, revoke: () => { active = false; } };
}

/** Run CLI-account, PAT-over-HTTP, repository-fence, and write-certainty contracts. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-006/ADR-167: existing CLI account binds explicitly without token or mandatory MCP", async () => {
    const f = fixture();
    const cli = { authentication: "githubCli", accountId: "123", accountLogin: "example" };
    assert.deepEqual(await f.service().cliAccount(), { status: "available", accountId: "123", accountLogin: "example" });
    assert.equal(f.events.events.length, 0, "account discovery neither connects nor grants work");
    const command = { ...cli, repository, expectedVersion: 0, idempotencyKey: "cli-connect", idempotencyFingerprint: "cli-connect" };
    const connected = await f.service().connect(command, human);
    assert.equal(connected.status, "connected");
    assert.equal(connected.authentication, "githubCli");
    assert.equal(connected.accountId, "123");
    assert.equal(connected.credentialRef, undefined);
    assert.equal(connected.vaultVersion, undefined);
    assert.equal((await f.service().connect(command, human)).version, 1);
    assert.equal(f.gateway.calls.filter(({ operation }) => operation === "verify").length, 1);
    await assert.rejects(f.service().call(f.call, { ...f.authority, githubOperations: [] }), /GITHUB_OPERATION_FORBIDDEN/);
    assert.deepEqual(await f.service().call(f.call, f.authority), f.gateway.result);
    f.gateway.cliAccountState = { status: "available", accountId: "456", accountLogin: "other" };
    assert.equal((await f.service().projection(human)).status, "credentialUnavailable");
    await assert.rejects(f.service().call({ ...f.call, idempotencyKey: "different-call" }, f.authority), /GITHUB_CREDENTIAL_UNAVAILABLE/);
    assert.equal(f.gateway.calls.filter(({ operation }) => operation === "call").length, 1);
    for (const invalid of [{ ...cli, ...credential }, { ...cli, accountId: "0" }, { ...cli, accountId: "1e3" },
      { ...cli, accountLogin: "../other" }, { ...credential, authentication: "unknown" }]) assert.throws(() => parseGitHubCredential(invalid));
    for (const invalid of [{ status: "available" }, { status: "loginRequired", accountId: "123" }, { status: "unavailable", token: "forbidden" }]) {
      assert.throws(() => parseGitHubCliAccount(invalid));
    }
    assert.equal(JSON.stringify(f.events.events).includes("credentialRef"), false);
  });
  await assertContractCase("FR-GIT-006/ADR-167: native CLI dispatch does not inspect MCP files and strips auth method from native variants", async () => {
    const cli = { authentication: "githubCli", accountId: "123", accountLogin: "example" };
    const requests = [];
    let account = { status: "available", accountId: "123", accountLogin: "example" };
    const gateway = new NativeProjectGitHubGateway({ runtimeRoot: "/missing-optional-mcp", broker: { port: 49152, token: "a".repeat(64) },
      request: async (payload) => {
        requests.push(payload.github);
        const operation = payload.github.operation;
        return { status: "ok", githubResult: operation === "cliStatus" ? account : operation === "cliVerify" ? { defaultBranch: "main" }
          : operation === "cliListTools" ? { tools: [] } : { content: [] } };
      } });
    assert.equal(await gateway.metadata(cli), "available");
    assert.deepEqual(await gateway.verify({ ...cli, repository }), { defaultBranch: "main" });
    assert.deepEqual(await gateway.listTools({ ...cli, repository, readOnly: true }), []);
    assert.deepEqual(await gateway.call({ ...cli, repository, readOnly: true, defaultBranch: "main", name: "list_branches", arguments: repository }), { content: [] });
    assert.deepEqual(requests.map(({ operation }) => operation), ["cliStatus", "cliVerify", "cliListTools", "cliCall"]);
    for (const request of requests) for (const key of ["authentication", "credentialRef", "vaultVersion", "executable", "token"]) assert.equal(request[key], undefined);
    account = { status: "available", accountId: "999", accountLogin: "example" };
    assert.equal(await gateway.metadata(cli), "credentialUnavailable");
    account = { status: "loginRequired" };
    assert.equal(await gateway.metadata(cli), "credentialUnavailable");
    account = { status: "unavailable" };
    assert.equal(await gateway.metadata(cli), "unavailable");
  });
  await assertContractCase("FR-GIT-006/ADR-239: PAT tools use the shared HTTP client and retain repository fencing", async () => {
    const calls = [], closed = [], credential = { credentialRef: "11111111-1111-4111-8111-111111111111", vaultVersion: 1 };
    const gateway = new NativeProjectGitHubGateway({ runtimeRoot: "/no-external-binary", broker: { port: 49152, token: "a".repeat(64) }, request: async () => { throw new Error("MCP must not spawn a native stdio binary"); }, mcp: {
      request: async (connection, context, method, params) => { calls.push({ connection, context, method, params }); return method === "tools/list" ? { tools: [{ name: "list_branches", description: "List", inputSchema: {} }, { name: "unrelated_tool" }] } : { content: [] }; },
      closeSession: async id => { closed.push(id); },
    } });
    const input = { ...credential, repository, readOnly: true, mcpContext: { projectId: "project:one", attemptId: "attempt:one", correlationId: "correlation:one", configurationVersion: 2 } };
    assert.deepEqual((await gateway.listTools(input)).map(tool => tool.name), ["list_branches"]);
    await gateway.call({ ...input, defaultBranch: "main", name: "list_branches", arguments: { owner: repository.owner, repo: repository.name } });
    assert.equal(calls.length, 2); assert.equal(closed.length, 2);
    assert.equal(calls[0].connection.url, "https://api.githubcopilot.com/mcp/"); assert.deepEqual(calls[0].connection.credential, credential);
    assert.equal(calls[1].context.correlationId, "correlation:one"); assert.equal(calls[1].context.attemptId, "attempt:one");
    await assert.rejects(gateway.call({ ...input, defaultBranch: "main", name: "list_branches", arguments: { owner: "foreign", repo: repository.name } }), /GITHUB_REPOSITORY_SCOPE_MISMATCH/);
    assert.equal(calls.length, 2, "foreign repository never reaches upstream");
  });
  await assertContractCase("FR-GIT-006/NFR-REL-001: uncertain CLI write remains unknown and is not re-executed", async () => {
    const f = fixture();
    await f.service().connect({ authentication: "githubCli", accountId: "123", accountLogin: "example", repository,
      expectedVersion: 0, idempotencyKey: "cli-connect", idempotencyFingerprint: "cli-connect" }, human);
    f.gateway.onCall = () => { throw new ProjectGitHubError("GITHUB_CLI_WRITE_OUTCOME_UNKNOWN"); };
    await assert.rejects(f.service().call(f.call, f.authority), /GITHUB_CLI_WRITE_OUTCOME_UNKNOWN/);
    assert.equal(f.events.events.at(-1).payload.phase, "outcomeUnknown");
    await assert.rejects(f.service().call(f.call, f.authority), /GITHUB_OPERATION_OUTCOME_UNKNOWN/);
    assert.equal(f.gateway.calls.filter(({ operation }) => operation === "call").length, 1);
  });
  await assertContractCase("FR-GIT-006: connection is exact-version, tenant-scoped, replay-safe and secret-free", async () => {
    const f = fixture();
    assert.equal((await f.service().projection(human)).status, "disconnected");
    assert.equal((await f.service().connect(f.connect, human)).version, 1);
    assert.equal((await f.service().connect(f.connect, human)).version, 1);
    assert.equal(f.gateway.calls.filter((entry) => entry.operation === "verify").length, 1);
    await assert.rejects(f.service().connect({ ...f.connect, idempotencyFingerprint: "different" }, human), /GITHUB_IDEMPOTENCY_CONFLICT/);
    await assert.rejects(f.service().connect({ ...f.connect, idempotencyKey: "other" }, human), /GITHUB_VERSION_CONFLICT/);
    assert.equal((await f.service().projection({ ...human, tenantId: "foreign" })).status, "disconnected");
    f.gateway.availability = "credentialUnavailable";
    assert.deepEqual((await f.service().projection(human)).operations, []);
    assert.equal((await f.service().projection(human)).status, "credentialUnavailable");
    await f.service().disconnect({ expectedVersion: 1, idempotencyKey: "disconnect", idempotencyFingerprint: "disconnect" }, human);
    assert.equal((await f.service().projection(human)).version, 2);
    assert.equal((await f.service().connect(f.connect, human)).status, "disconnected", "old replay must not resurrect a connection");
    assert.equal(JSON.stringify(f.events.events).includes("github_pat_"), false);
  });
  await assertContractCase("FR-GIT-006: explicit per-Task grants and repository scope fence every external write", async () => {
    const f = fixture();
    await f.service().connect(f.connect, human);
    await assert.rejects(f.service().call(f.call, { ...f.authority, githubOperations: [] }), /GITHUB_OPERATION_FORBIDDEN/);
    await assert.rejects(f.service().call({ ...f.call, arguments: { ...f.call.arguments, owner: "foreign" } }, f.authority), /GITHUB_REPOSITORY_SCOPE_MISMATCH/);
    await assert.rejects(f.service().call({ ...f.call, name: "create_pull_request" }, f.authority), /GITHUB_OPERATION_FORBIDDEN/);
    f.gateway.catalog = ["issue_read", "issue_write", "create_pull_request"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));
    assert.deepEqual((await f.service().tools(f.authority)).map(({ name }) => name), ["issue_read", "issue_write"]);
    const result = await f.service().call(f.call, f.authority);
    assert.deepEqual(await f.service().call(f.call, f.authority), result);
    assert.equal(f.gateway.calls.filter((entry) => entry.operation === "call").length, 1);
    await assert.rejects(f.service().call({ ...f.call, arguments: { ...f.call.arguments, title: "changed" } }, f.authority), /GITHUB_IDEMPOTENCY_CONFLICT/);
    f.revoke();
    await assert.rejects(f.service().call(f.call, f.authority), /GITHUB_AUTHORITY_CHANGED/);
  });
  await assertContractCase("FR-GIT-006/NFR-REL-001: unknown and late effects are durable and never blindly redispatched", async () => {
    for (const mode of ["disconnect", "staleAttempt", "lostReceipt", "timeout"]) {
      const f = fixture();
      await f.service().connect(f.connect, human);
      if (mode === "lostReceipt") {
        const append = f.events.append.bind(f.events);
        f.events.append = async (input) => { if (input.event.payload.phase === "completed") throw new Error("INJECTED_RECEIPT_LOSS"); return append(input); };
      }
      f.gateway.onCall = async () => {
        if (mode === "disconnect") await f.service().disconnect({ expectedVersion: 1, idempotencyKey: "disconnect", idempotencyFingerprint: "disconnect" }, human);
        if (mode === "staleAttempt") f.revoke();
        if (mode === "timeout") throw new Error("INJECTED_TIMEOUT_AFTER_EFFECT");
      };
      await assert.rejects(f.service().call(f.call, f.authority));
      await assert.rejects(f.service().call(f.call, f.authority));
      assert.equal(f.gateway.calls.filter((entry) => entry.operation === "call").length, 1, mode);
      assert.ok(f.events.events.some(({ payload }) => payload.phase === "started"));
      if (mode === "staleAttempt" || mode === "disconnect") assert.ok(f.events.events.some(({ payload }) => payload.phase === "quarantined"));
    }
  });
  await assertContractCase("FR-GIT-006: closed tools reject destructive operations, default branches and credential-shaped data", () => {
    assert.deepEqual(parseGitHubRepository({ owner: "Example", name: "Source" }), repository);
    for (const repo of [{ owner: "../x", name: "source" }, { owner: "example", name: "source.git" }, { owner: "example", name: "source", token: "no" }]) assert.throws(() => parseGitHubRepository(repo));
    for (const operations of [["issuesWrite", "issuesWrite"], ["merge"], "issuesWrite"]) assert.throws(() => parseGitHubWriteOperations(operations));
    assert.deepEqual(parseGitHubWriteOperations(["repositoryPublish"]), ["repositoryPublish"]);

    const validate = (name, args) => validateGitHubToolCall({ name, arguments: { owner: "example", repo: "source", ...args }, repository, defaultBranch: "stable", readOnly: false });
    for (const name of ["push_files", "merge_pull_request", "create_repository", "run_workflow"]) assert.throws(() => validate(name, {}));
    assert.throws(() => validate("issue_write", { method: "update", issue_number: 1, state: "closed" }));
    for (const head of ["main", "master", "stable", "other:branch", "../unsafe"]) assert.throws(() => validate("create_pull_request", { head, base: "main", title: "change" }));
    assert.throws(() => validate("add_issue_comment", { issue_number: 1, body: ["github_", "pat_", "a".repeat(32)].join("") }));
  });
}
