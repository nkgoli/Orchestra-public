// Verifies project workspaces, candidate integration, upstream refresh, and publication.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectWorkspaceService, projectCodeOrigin, projectSourceKind } from "../../../dist/application/index.js";
import { FakeEventStore, FakeProjectGitWorkspace, FakeProjectWorkspaceSelections } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { ProjectGitHubPublicationService } from "../../../dist/application/project-github-publication-service.js";
import { NativeProjectGitHubPublicationGateway, nativeProjectGitHubPublicationFromEnvironment } from "../../../dist/infrastructure/runtime/native-project-github-publication.js";
import { registerProjectGitHubPublicationRoutes } from "../../../dist/transport/project-github-publication-routes.js";
import { parseProjectGitHubPublicationCommand } from "../../../dist/domain/project-github-publication.js";
import { FakeProjectGitHubPublicationGateway } from "../../../../testkit/src/fake-project-github-publication.mjs";
import Fastify from "fastify";
import { CandidateMergeService } from "../../../dist/application/candidate-merge.js";
import { TaskResultMergeService } from "../../../dist/application/task-result-merge.js";
import { managerMergeRepairGuidance } from "../../../dist/application/manager-merge-repair-guidance.js";
import { FakeCandidateMergeGit } from "../../../../testkit/src/fake-candidate-merge.mjs";
import { parseManagerTurnDecision } from "../../../dist/infrastructure/index.js";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

/** Produce a valid fixture Git object ID. */
const sha = (letter) => letter.repeat(40);
const authority = { tenantId: "tenant", subjectId: "owner", actorId: "owner", correlationId: "git-test", classification: ["internal"] };
const clock = { now: () => "2026-09-08T00:00:00.000Z" };

/** Hash workspace operations and durable receipts. */
const digest = (value) => createHash("sha256").update(value).digest("hex");

/** Build the workspace service around a stateful fake Git repository. */
function fixture() {
  const events = new FakeEventStore();
  const selections = new FakeProjectWorkspaceSelections();
  const state = { binding: undefined, candidates: [], acceptanceReads: [], seals: 0, publications: 0, active: true, accepted: true, loseReceipt: false };
  let sequence = 0;
  const append = events.append.bind(events);
  events.append = async (request) => {
    if (state.loseReceipt && request.event.payload.phase === "completed") {
      state.loseReceipt = false;
      throw new Error("INJECTED_RECEIPT_CRASH");
    }
    return append(request);
  };
  const git = {

    /** Create or return the project repository binding. */
    async prepareProject(input) {
      state.prepare = input;
      state.binding ??= { projectId: input.projectId, repositoryId: input.repositoryId, repositoryGeneration: 1,
        mode: input.workspaceRoot ? "selected" : "managed", sourceKind: input.sourceKind === "auto" ? "git" : input.sourceKind,
        repositoryPath: "/private/repository", workspaceRoot: input.workspaceRoot ?? "/private/workspace",
        integrationRef: "refs/heads/orchestra/integration", initialCommit: sha("a"), currentCommit: sha("a") };
      return structuredClone(state.binding);
    },

    /** Return the current repository binding. */
    async readProject() { return structuredClone(state.binding); },

    /** Report whether this fixture expects an upstream connection. */
    async readUpstream() { return { status: state.binding.sourceKind === "git" ? "missing" : "notApplicable", refs: [] }; },

    /** Return sealed candidates without exposing mutable fixture state. */
    async listCandidates() { return structuredClone(state.candidates); },

    /** Seal an attempt into one deterministic candidate commit. */
    async seal(input) {
      state.seals++;
      state.lastSeal = input;
      let candidate = state.candidates.find((value) => value.attemptId === input.attemptId);
      if (!candidate) {
        candidate = { candidateId: `candidate:${input.attemptId}`, projectId: input.projectId,
          repositoryId: input.git.repositoryId, repositoryGeneration: 1, workItemId: input.workItemId,
          agentId: input.agentId, attemptId: input.attemptId, fence: input.fence,
          baseCommit: input.git.baseCommit, commitSha: input.git.operation === "work" ? sha("b") : sha("c"),
          treeSha: sha("d"), branch: `orchestra/${input.attemptId}`, changedPaths: ["source.js"],
          git: structuredClone(input.git), sealedAt: clock.now() };
        state.candidates.push(candidate);
      }
      state.onSeal?.();
      return structuredClone(candidate);
    },

    /** Apply a candidate only when the integration head still matches. */
    async publish(request) {
      state.publications++;
      assert.ok(events.events.some((event) => event.aggregate.id === request.candidateId && event.payload.phase === "intent"));
      assert.ok(events.events.some((event) => event.payload.candidate?.candidateId === request.candidateId));
      const candidate = state.candidates.find((value) => value.candidateId === request.candidateId);
      if (state.binding.currentCommit === candidate.commitSha) return { ...request, status: "alreadyApplied", previousCommit: request.expectedTargetCommit, commitSha: candidate.commitSha };
      if (state.binding.currentCommit !== request.expectedTargetCommit) return { ...request, status: "conflict", actualTargetCommit: state.binding.currentCommit };
      state.binding.currentCommit = candidate.commitSha;
      return { ...request, status: "applied", previousCommit: request.expectedTargetCommit, commitSha: candidate.commitSha };
    },
  };

  /** Recreate the workspace service over the shared event and Git state. */
  const service = () => new ProjectWorkspaceService({ events, selections, git, clock, ids: { nextId: () => `event:${++sequence}` }, digest,
    candidateSubmitted: async (_candidate, version) => state.submittedVersions?.includes(version) ?? false,
    candidateAccepted: async (candidate, version) => {
      state.acceptanceReads.push(structuredClone(candidate));
      state.onAcceptanceRead?.();
      return version === undefined ? state.accepted : state.acceptedVersions?.includes(version) ?? false;
    } });
  const work = { repositoryId: "repository:project", repositoryGeneration: 1, baseCommit: sha("a"), operation: "work" };

  /** Build one fenced Task workspace operation. */
  const input = (gitContract = work, attemptId = "work") => ({ projectId: "project", workItemId: `task:${attemptId}`,
    agentId: `agent:${attemptId}`, attemptId, fence: 1, git: gitContract, workspace: "/private/attempt", authority,
    validate: async () => { if (!state.active) throw new Error("STALE_TASK"); } });

  /** Build the exact integration contract for the sealed work candidate. */
  const integration = () => ({ ...work, operation: "integration", targetRef: "refs/heads/orchestra/integration",
    expectedTargetCommit: sha("a"), sourceCandidates: [{ candidateId: "candidate:work", commitSha: sha("b") }] });
  return { events, selections, state, service, input, integration };
}

/** Run GitHub publication authority, replay, reconciliation, and route contracts. */
export async function verifyGitHubPublication() {
  await assertContractCase("FR-GIT-006: exact publication reuses the explicitly bound CLI account without vault metadata or a second push", async () => {
    const f = publicationFixture();
    const { credentialRef: _credentialRef, vaultVersion: _vaultVersion, ...connection } = f.connection;
    f.connection = { ...connection, authentication: "githubCli", accountId: "123", accountLogin: "existing-user" };
    const receipt = await f.service().execute("publish", f.command, f.authority);
    assert.equal(receipt.status, "applied");
    assert.deepEqual(await f.service().execute("publish", f.command, f.authority), receipt);
    assert.equal(f.gateway.calls.length, 1);
    const input = f.gateway.calls[0];
    assert.equal(input.authentication, "githubCli"); assert.equal(input.accountId, "123");
    assert.equal(input.accountLogin, "existing-user"); assert.equal(input.credentialRef, undefined); assert.equal(input.vaultVersion, undefined);
    assert.equal(JSON.stringify(f.events.events).includes("accountLogin"), false);
    let captured; let requests = 0;
    const gateway = new NativeProjectGitHubPublicationGateway({ broker: { port: 49152, token: "a".repeat(64) }, request: async (payload) => {
      captured = payload; requests++;
      return { status: "ok", githubResult: { status: "applied", operationId: input.operationId, commitSha: input.commitSha, branch: input.branch, actualRemoteCommit: input.commitSha } };
    } });
    assert.equal((await gateway.execute(input)).status, "applied");
    assert.equal(captured.github.operation, "cliPublish");
    assert.equal(captured.github.accountId, "123"); assert.equal(captured.github.accountLogin, "existing-user");
    assert.equal(captured.github.credentialRef, undefined); assert.equal(captured.github.authentication, undefined);
    for (const key of ["authentication", "accountId", "accountLogin", "credentialRef", "vaultVersion"]) assert.equal(captured.github.publication[key], undefined);
    for (const invalid of [{ ...input, credentialRef: "12345678-1234-4234-8234-123456789abc", vaultVersion: 1 },
      { ...input, accountId: "0" }, { ...input, accountLogin: "injected/user" }]) await assert.rejects(gateway.execute(invalid), /REQUEST_INVALID/);
    assert.equal(requests, 1);
    const drift = new NativeProjectGitHubPublicationGateway({ broker: { port: 49152, token: "a".repeat(64) }, request: async () => ({ status: "error", code: "GITHUB_CLI_WRITE_OUTCOME_UNKNOWN" }) });
    await assert.rejects(drift.execute(input), /GITHUB_CLI_WRITE_OUTCOME_UNKNOWN/);
  });

  await assertContractCase("FR-GIT-006/NFR-COMP-001: additive publication schema validates actual command, journal and receipt without credential or path fields", async () => {
    const schema = JSON.parse(readFileSync(new URL("../../../../schemas/project-github/project-github-publication.v1.schema.json", import.meta.url), "utf8"));
    const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
    const f = publicationFixture(); const result = await f.service().execute("publish", f.command, f.authority);
    for (const value of [f.command, { command: f.command, expectedJournalVersion: 2, idempotencyKey: "observation" }, ...f.events.events.map((event) => event.payload), result]) {
      assert.equal(validate(value), true, JSON.stringify(validate.errors));
    }
    for (const value of [{ ...f.command, repositoryPath: "untrusted" }, { ...f.command, credentialRef: f.connection.credentialRef },
      { ...f.command, expectedRemoteCommit: undefined }, { ...f.command, branch: "refs/heads/main" },
      { ...f.events.events[0].payload, token: "not-allowed" }, { ...f.events.events[1].payload, receipt: undefined }]) assert.equal(validate(value), false);
  });
  await assertContractCase("FR-GIT-006: only an exact granted Task publishes a sealed source and durable replay never pushes twice", async () => {
    const f = publicationFixture();
    const receipt = await f.service().execute("publish", f.command, f.authority);
    assert.equal(receipt.status, "applied"); assert.equal(receipt.version, 2);
    assert.equal(receipt.actualRemoteCommit, sha("b"));
    assert.deepEqual(await f.service().execute("publish", f.command, f.authority), receipt);
    assert.equal(f.gateway.calls.length, 1);
    assert.equal(f.events.events.length, 2);
    assert.equal(f.events.events[0].payload.phase, "started");
    assert.equal(f.events.events[1].payload.receipt.status, "applied");
    assert.equal(f.gateway.calls[0].repositoryPath, f.binding.repositoryPath);
    assert.equal(f.gateway.calls[0].commitSha, f.command.source.commitSha);
    assert.equal(f.gateway.calls[0].action, "publish");
    assert.equal(f.gateway.calls[0].credentialRef, f.connection.credentialRef);
    const durable = JSON.stringify(f.events.events);
    assert.equal(durable.includes("repositoryPath"), false);
    assert.equal(durable.includes(f.connection.credentialRef), false);
    assert.equal(durable.includes("credentialRef"), false);
    await assert.rejects(f.service().execute("publish", { ...f.command, branch: "feature/other" }, f.authority), /IDEMPOTENCY_CONFLICT/);
    assert.equal(f.gateway.calls.length, 1);
    const candidate = publicationFixture();
    const selected = { ...candidate.command, source: { kind: "candidate", candidateId: "candidate:sealed", commitSha: sha("b") } };
    assert.equal((await candidate.service().execute("publish", selected, candidate.authority)).status, "applied");
  });
  await assertContractCase("FR-GIT-006: unknown writes block new keys until explicit read-only reconciliation, and retry needs the exact receipt", async () => {
    const f = publicationFixture();
    f.gateway.outcome = "unknownBeforeApply";
    const unknown = await f.service().execute("publish", f.command, f.authority);
    assert.equal(unknown.status, "unknown"); assert.equal(unknown.version, 2);
    assert.equal((await f.service().execute("publish", f.command, f.authority)).status, "unknown");
    await assert.rejects(f.service().execute("publish", { ...f.command, operationId: "changed-key" }, f.authority), /RECONCILIATION_REQUIRED/);
    await assert.rejects(f.service().execute("retry", f.command, f.authority, { expectedJournalVersion: 2, idempotencyKey: "blind-retry" }), /RECONCILIATION_REQUIRED/);
    assert.equal(f.gateway.calls.length, 1);
    f.now = "2026-09-08T00:04:00.000Z";
    const recovered = { expectedJournalVersion: 2, idempotencyKey: "observe-one" };
    const observed = await f.service().execute("reconcile", f.command, f.authority, recovered);
    assert.equal(observed.status, "notApplied"); assert.equal(observed.version, 4);
    assert.equal(f.gateway.calls[1].action, "observe");
    assert.deepEqual(await f.service().execute("reconcile", f.command, f.authority, recovered), observed);
    assert.equal(f.gateway.calls.length, 2);
    await assert.rejects(f.service().execute("retry", f.command, f.authority, recovered), /IDEMPOTENCY_CONFLICT/);
    f.gateway.outcome = "normal";
    const retry = { expectedJournalVersion: 4, idempotencyKey: "retry-one" };
    const applied = await f.service().execute("retry", f.command, f.authority, retry);
    assert.equal(applied.status, "applied"); assert.equal(applied.version, 6);
    assert.deepEqual(await f.service().execute("retry", f.command, f.authority, retry), applied);
    assert.equal(f.gateway.calls.length, 3);
    await assert.rejects(f.service().execute("retry", f.command, f.authority, { ...retry, idempotencyKey: "stale-retry" }), /VERSION_CONFLICT/);
  });
  await assertContractCase("FR-GIT-006: lost acknowledgements, service restart, successor observation and stale authority preserve uncertain effects", async () => {
    const f = publicationFixture(); f.gateway.outcome = "unknownAfterApply";
    assert.equal((await f.service().execute("publish", f.command, f.authority)).status, "unknown");
    assert.equal(f.gateway.remote, sha("b"));
    const successor = { ...f.authority, workItemId: "task:successor", attemptId: "attempt:successor", fence: 2, actorId: "agent:successor" };
    const resolved = await f.service().execute("reconcile", f.command, successor, { expectedJournalVersion: 2, idempotencyKey: "successor-observation" });
    assert.equal(resolved.status, "alreadyApplied"); assert.equal(f.gateway.calls.length, 2);
    assert.equal(f.gateway.calls[1].action, "observe");
    assert.equal(f.gateway.calls[1].attemptId, successor.attemptId);
    const crash = publicationFixture(); crash.loseReceipt = true;
    await assert.rejects(crash.service().execute("publish", crash.command, crash.authority), /OUTCOME_UNKNOWN/);
    assert.equal(crash.events.events.length, 1);
    assert.equal((await crash.service().execute("publish", crash.command, crash.authority)).status, "reconciliationRequired");
    const reconciliation = await crash.service().execute("reconcile", crash.command, crash.authority, { expectedJournalVersion: 1, idempotencyKey: "after-crash" });
    assert.equal(reconciliation.status, "alreadyApplied"); assert.equal(crash.gateway.calls.length, 2);
    const stale = publicationFixture();
    const execute = stale.gateway.execute.bind(stale.gateway);
    stale.gateway.execute = async (input) => { const result = await execute(input); stale.active = false; return result; };
    await assert.rejects(stale.service().execute("publish", stale.command, stale.authority), /OUTCOME_UNKNOWN/);
    assert.equal(stale.events.events.at(-1).payload.receipt.reasonCode, "GITHUB_PUBLICATION_AUTHORITY_CHANGED");
    assert.equal(stale.gateway.remote, sha("b"));
    assert.equal(stale.gateway.calls.length, 1);
    const rotated = publicationFixture(); rotated.gateway.outcome = "unknownBeforeApply";
    await rotated.service().execute("publish", rotated.command, rotated.authority);
    rotated.connection = { ...rotated.connection, version: 2, vaultVersion: 2 };
    rotated.now = "2026-09-08T00:04:00.000Z";
    const current = { ...rotated.command, expectedConnectionVersion: 2 };
    assert.equal((await rotated.service().execute("reconcile", current, successor, { expectedJournalVersion: 2, idempotencyKey: "rotated-observation" })).status, "notApplied");
    await assert.rejects(rotated.service().execute("retry", current, successor, { expectedJournalVersion: 4, idempotencyKey: "successor-retry" }), /ATTEMPT_CONFLICT/);
    rotated.gateway.outcome = "normal";
    assert.equal((await rotated.service().execute("publish", { ...current, operationId: "successor-explicit-publication" }, successor)).status, "applied");
    const early = publicationFixture(); early.gateway.outcome = "unknownBeforeApply";
    await early.service().execute("publish", early.command, early.authority);
    const pending = await early.service().execute("reconcile", early.command, early.authority, { expectedJournalVersion: 2, idempotencyKey: "too-early" });
    assert.equal(pending.status, "unknown"); assert.equal(pending.reasonCode, "GITHUB_PUBLICATION_RECONCILIATION_PENDING");
    await assert.rejects(early.service().execute("retry", early.command, early.authority, { expectedJournalVersion: 4, idempotencyKey: "still-in-flight" }), /RECONCILIATION_REQUIRED/);
    early.now = "2026-09-08T00:04:00.000Z";
    assert.equal((await early.service().execute("reconcile", early.command, early.authority, { expectedJournalVersion: 4, idempotencyKey: "settled-observation" })).status, "notApplied");
    const delayed = publicationFixture();
    delayed.onReservation = () => { delayed.now = "2026-09-08T00:00:30.000Z"; };
    assert.equal((await delayed.service().execute("publish", delayed.command, delayed.authority)).status, "unknown");
    assert.equal(delayed.gateway.calls.length, 0, "slow post-reservation checks cannot dispatch outside the durable settlement window");
    delayed.onReservation = undefined; delayed.now = "2026-09-08T00:04:00.000Z";
    assert.equal((await delayed.service().execute("reconcile", delayed.command, delayed.authority, { expectedJournalVersion: 2, idempotencyKey: "delayed-observation" })).status, "notApplied");
    assert.deepEqual(delayed.gateway.calls.map(({ action }) => action), ["observe"]);
  });
  await assertContractCase("FR-GIT-006: concurrent publication reserves one target and unsafe source, scope, binding and operation inputs have no native effect", async () => {
    const concurrent = publicationFixture();
    let release;
    concurrent.gateway.pending = new Promise((resolve) => { release = resolve; });
    const first = concurrent.service().execute("publish", concurrent.command, concurrent.authority);
    for (let i = 0; i < 50 && concurrent.gateway.calls.length === 0; i++) await Promise.resolve();
    assert.equal(concurrent.gateway.calls.length, 1);
    const duplicate = await concurrent.service().execute("publish", concurrent.command, concurrent.authority);
    assert.equal(duplicate.status, "reconciliationRequired");
    await assert.rejects(concurrent.service().execute("publish", { ...concurrent.command, operationId: "concurrent-other" }, concurrent.authority), /RECONCILIATION_REQUIRED/);
    release(); assert.equal((await first).status, "applied"); assert.equal(concurrent.gateway.calls.length, 1);
    for (const change of [
      (f) => { f.authority = { ...f.authority, githubOperations: [] }; },
      (f) => { f.authority = { ...f.authority, readOnly: true }; },
      (f) => { f.active = false; },
      (f) => { f.command = { ...f.command, expectedConnectionVersion: 9 }; },
      (f) => { f.command = { ...f.command, repositoryGeneration: 2 }; },
      (f) => { f.command = { ...f.command, repositoryId: "repository:other" }; },
      (f) => { f.command = { ...f.command, source: { kind: "integrated", commitSha: sha("c") } }; },
      (f) => { f.command = { ...f.command, source: { kind: "candidate", candidateId: "unknown", commitSha: sha("b") } }; },
      (f) => { f.command = { ...f.command, branch: "main" }; },
      (f) => { f.connection = { ...f.connection, defaultBranch: "feature/publish" }; },
      (f) => { f.connection = { ...f.connection, status: "disconnected" }; },
      (f) => { f.binding = { ...f.binding, projectId: "project:other" }; },
    ]) {
      const f = publicationFixture(); change(f);
      await assert.rejects(f.service().execute("publish", f.command, f.authority));
      assert.equal(f.events.events.length, 0); assert.equal(f.gateway.calls.length, 0);
    }
    for (const extra of [{ token: "forbidden" }, { repositoryPath: "/forbidden" }, { operationId: "line\nbreak" }, { branch: "--mirror" }, { branch: "refs/heads/main" }, { expectedRemoteCommit: undefined }]) {
      assert.throws(() => parseProjectGitHubPublicationCommand({ ...publicationFixture().command, ...extra }), /REQUEST_INVALID/);
    }
  });
  await assertContractCase("FR-GIT-006: native adapter keeps only opaque handles and exact scoped metadata across the broker", async () => {
    const f = publicationFixture(); await f.service().execute("publish", f.command, f.authority);
    const input = f.gateway.calls[0];
    let captured; let requests = 0;
    const gateway = new NativeProjectGitHubPublicationGateway({ broker: { port: 49152, token: "a".repeat(64) }, request: async (payload) => {
      captured = payload; requests++;
      return { status: "ok", githubResult: { status: "applied", operationId: input.operationId, commitSha: input.commitSha, branch: input.branch, actualRemoteCommit: input.commitSha } };
    } });
    assert.equal((await gateway.execute(input)).status, "applied");
    assert.equal(captured.operation, "github"); assert.equal(captured.github.operation, "publish");
    assert.equal(captured.github.publication.repositoryPath, f.binding.repositoryPath);
    assert.equal(captured.github.credentialRef, f.connection.credentialRef);
    assert.equal(captured.github.publication.credentialRef, undefined);
    assert.equal(captured.github.publication.token, undefined);
    assert.deepEqual(captured.github.repository, f.connection.repository);
    for (const invalid of [{ ...input, token: "forbidden" }, { ...input, credentialRef: "not-a-vault-handle" }, { ...input, branch: "main" }, { ...input, expectedRemoteCommit: undefined }]) await assert.rejects(gateway.execute(invalid), /REQUEST_INVALID/);
    assert.equal(requests, 1);
    assert.equal(nativeProjectGitHubPublicationFromEnvironment({}), undefined);
    assert.equal(nativeProjectGitHubPublicationFromEnvironment({ ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT: "0", ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN: "a".repeat(64) }), undefined);
    const malformed = new NativeProjectGitHubPublicationGateway({ broker: { port: 49152, token: "a".repeat(64) }, request: async () => ({ status: "ok", githubResult: { status: "applied", operationId: "other", commitSha: input.commitSha, branch: input.branch, actualRemoteCommit: input.commitSha } }) });
    await assert.rejects(malformed.execute(input), /REQUEST_INVALID/);
  });
  await assertContractCase("FR-GIT-006: publication routes require the exact agent Task grant, matching command fences and explicit recovery intent", async () => {
    const f = publicationFixture(); const server = Fastify(); let method = "agentAttempt"; let tenantId = "tenant";
    server.decorateRequest("orchestraAuth", null);
    server.addHook("onRequest", async (request) => { request.orchestraAuth = { tenantId, subjectId: "attempt:one", method }; });
    registerProjectGitHubPublicationRoutes(server, { service: f.service(), agent: async () => f.authority });
    try {
      for (const denied of ["localSession", "managerContext", "anonymous"]) {
        method = denied;
        const result = await server.inject({ method: "POST", url: "/agent/v1/github/publications", payload: f.command, headers: { "idempotency-key": f.command.operationId } });
        assert.equal(result.statusCode, 403);
      }
      method = "agentAttempt"; tenantId = "other";
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/github/publications", payload: f.command, headers: { "idempotency-key": f.command.operationId } })).statusCode, 403);
      tenantId = "tenant";
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/github/publications", payload: f.command, headers: { "idempotency-key": "wrong" } })).statusCode, 400);
      assert.equal(f.gateway.calls.length, 0);
      const result = await server.inject({ method: "POST", url: "/agent/v1/github/publications", payload: f.command, headers: { "idempotency-key": f.command.operationId } });
      assert.equal(result.statusCode, 200); assert.equal(result.headers["cache-control"], "no-store"); assert.equal(result.json().status, "applied");
      const mismatched = await server.inject({ method: "POST", url: "/agent/v1/github/publications/other/reconcile", payload: { command: f.command, expectedJournalVersion: 2, idempotencyKey: "inspect" }, headers: { "idempotency-key": "inspect" } });
      assert.equal(mismatched.statusCode, 400);
      const oversized = await server.inject({ method: "POST", url: "/agent/v1/github/publications", payload: { ...f.command, unwanted: "x".repeat(20 * 1024) }, headers: { "idempotency-key": f.command.operationId } });
      assert.equal(oversized.statusCode, 413);
      assert.equal(f.gateway.calls.length, 1);
    } finally { await server.close(); }
  });
}

/** Build publication service state with revocable authority and fault injection. */
function publicationFixture() {
  const f = { events: new FakeEventStore(), gateway: new FakeProjectGitHubPublicationGateway(), active: true, loseReceipt: false, now: clock.now() };
  f.gateway.remote = sha("a");
  f.connection = { projectId: "project", version: 1, status: "connected", repository: { owner: "owner", name: "repository" },
    credentialRef: "12345678-1234-4234-8234-123456789abc", vaultVersion: 1, defaultBranch: "main" };
  f.binding = { projectId: "project", repositoryId: "repository:project", repositoryGeneration: 1, mode: "managed", sourceKind: "git",
    repositoryPath: resolve("publication-fixture", "repository.git"), workspaceRoot: resolve("publication-fixture", "workspace"),
    integrationRef: "refs/heads/orchestra/integration", initialCommit: sha("a"), currentCommit: sha("b") };
  f.command = { operationId: "publication:one", expectedConnectionVersion: 1, repositoryId: "repository:project", repositoryGeneration: 1,
    source: { kind: "integrated", commitSha: sha("b") }, branch: "feature/publish", expectedRemoteCommit: sha("a") };
  f.authority = { tenantId: "tenant", projectId: "project", actorId: "agent:one", correlationId: "publication-test", workItemId: "task:one",
    attemptId: "attempt:one", fence: 1, readOnly: false, githubOperations: ["repositoryPublish"], validate: async () => { if (!f.active) throw new Error("STALE_TASK"); } };
  const append = f.events.append.bind(f.events);
  f.events.append = async (request) => {
    if (f.loseReceipt && request.event.payload.phase === "completed") { f.loseReceipt = false; throw new Error("INJECTED_RECEIPT_CRASH"); }
    const result = await append(request);
    if (result.status === "appended" && request.event.payload.phase === "started") f.onReservation?.();
    return result;
  };
  let sequence = 0;
  f.service = () => new ProjectGitHubPublicationService({ events: f.events, clock: { now: () => f.now }, ids: { nextId: () => `publication-event:${++sequence}` }, digest,
    connections: { load: async () => structuredClone(f.connection) }, git: { readProject: async () => structuredClone(f.binding) }, gateway: f.gateway,
    workspaces: { summary: async () => ({ projectId: "project", repositoryId: "repository:project", repositoryGeneration: 1, version: 1, mode: "managed", sourceKind: "git",
      integrationRef: "refs/heads/orchestra/integration", initialCommit: sha("a"), headCommit: sha("b") }),
    candidates: async () => [{ candidateId: "candidate:sealed", projectId: "project", repositoryId: "repository:project", repositoryGeneration: 1, commitSha: sha("b") }] },
  });
  return f;
}

/** Exercise repairable preparation with native-like immutable candidates, separately from terminal Task delivery. */
export async function verifySubmissionRepairContract() {
  /** Recreate application state over persistent fake Git custody and the same event journal. */
  async function preparationFixture() {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0;
    const service = () => new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `preparation:${++sequence}` }, candidateAccepted: async () => true });
    const binding = await service().configure("project", undefined, authority);
    // Native parsing puts sharedCheckout before operation; stored Task packets may do the reverse.
    const contract = { repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
      baseCommit: binding.headCommit, sharedCheckout: "request:findings", operation: "work" };
    const input = { projectId: "project", workItemId: "task:findings", agentId: "owner", attemptId: "findings", fence: 1, git: contract };
    const attempt = await git.allocate(input);
    const submit = (overrides = {}) => service().prepareSubmission({ ...input, workspace: attempt.workspace, authority,
      validate: async () => {}, ...overrides });
    const stage = (letter, findings = undefined) => git.stageResult(input.attemptId, { commitSha: sha(letter),
      changedPaths: findings === undefined ? [] : ["findings.md"], files: findings === undefined ? {} : { "findings.md": findings } });
    const receipts = () => events.events.filter(event => event.aggregate.type === "project_git_candidate");
    return { events, git, service, binding, input, attempt, submit, stage, receipts };
  }

  await assertContractCase("P10GITPREPARATIONREPAIR-01/FR-GIT-001/004: identical findings-only preparation replays across Git field order and service restart", async () => {
    const f = await preparationFixture();
    f.stage("b");
    const original = await f.submit();
    const reordered = { operation: "work", sharedCheckout: "request:findings", baseCommit: f.binding.headCommit,
      repositoryGeneration: f.binding.repositoryGeneration, repositoryId: f.binding.repositoryId };
    assert.deepEqual(reordered, f.input.git);
    assert.deepEqual(await f.submit({ git: reordered }), original);
    assert.deepEqual(await f.service().readableCandidate("project", original.candidateId, authority.tenantId), original);
    assert.equal(f.receipts().length, 1, "one immutable candidate event survives retries and application reconstruction");
    assert.equal(f.git.observations.filter(item => item.operation === "publish").length, 0);
    assert.equal((await f.service().summary("project", authority.tenantId)).headCommit, f.binding.headCommit);
  });

  await assertContractCase("P10GITPREPARATIONREPAIR-01/PM-125/FR-RUNTIME-008: an active owner's corrected commit gets its own immutable candidate without freezing an earlier preparation", async () => {
    const f = await preparationFixture();
    f.stage("b", "initial findings\n");
    const original = await f.submit();
    f.stage("c", "corrected findings\n");
    const corrected = await f.submit();
    assert.notEqual(corrected.candidateId, original.candidateId);
    assert.equal(corrected.commitSha, sha("c"));
    assert.equal(original.commitSha, sha("b"));
    assert.deepEqual(await f.service().readableCandidate("project", original.candidateId, authority.tenantId), original);
    assert.deepEqual(await f.service().readableCandidate("project", corrected.candidateId, authority.tenantId), corrected);
    assert.deepEqual(await f.submit(), corrected, "service restart replays the selected corrected commit rather than the oldest candidate");
    assert.deepEqual((await f.service().candidates("project", authority.tenantId)).map(candidate => candidate.candidateId),
      [original.candidateId, corrected.candidateId]);
    assert.equal(f.receipts().length, 2);
    assert.equal(f.git.observations.filter(item => item.operation === "publish").length, 0,
      "current work preparation never publishes either commit automatically");
    assert.equal(f.events.events.some(event => event.aggregate.type === "project_git_publication"), false);
    assert.equal((await f.service().summary("project", authority.tenantId)).headCommit, f.binding.headCommit);
  });

  await assertContractCase("P10GITPREPARATIONREPAIR-01/FR-GIT-004: corrected preparation retains real contract, owner, attempt, writer and live authority fences", async () => {
    const f = await preparationFixture();
    f.stage("b");
    const original = await f.submit();
    const before = f.events.events.length;
    const sealCount = () => f.git.observations.filter(item => item.operation === "seal").length;
    const sealed = sealCount();
    for (const change of [{ baseCommit: sha("e") }, { repositoryId: "other-repository" }, { repositoryGeneration: 2 },
      { sharedCheckout: "request:other" }, { ownedPaths: ["new-scope.md"] }]) {
      await assert.rejects(f.submit({ git: { ...f.input.git, ...change } }), /PROJECT_GIT_SUBMISSION_CONFLICT/u);
    }
    assert.equal(sealCount(), sealed, "actual contract changes cannot reach Git sealing");
    for (const change of [{ agentId: "replacement-owner" }, { fence: 2 }, { workItemId: "task:another" }]) {
      await assert.rejects(f.submit(change), /PROJECT_GIT_ATTEMPT_FENCE_MISMATCH/u);
    }
    await assert.rejects(f.submit({ attemptId: "another-attempt" }), /PROJECT_GIT_ATTEMPT_MISSING/u);
    await assert.rejects(f.submit({ validate: async () => { throw new Error("CONSULTANT_TASK_BINDING_STALE"); } }),
      /CONSULTANT_TASK_BINDING_STALE/u);
    assert.equal(f.events.events.length, before, "refused or stale attempts append no candidate receipt");
    assert.deepEqual(await f.git.readCandidate("project", original.candidateId), original);

    // Losing the Task while custody is being sealed must not authorize a later journal write.
    f.stage("c");
    let active = true;
    const seal = f.git.seal.bind(f.git);
    f.git.seal = async input => { const candidate = await seal(input); active = false; return candidate; };
    await assert.rejects(f.submit({ validate: async () => { if (!active) throw new Error("CONSULTANT_TASK_NOT_OWNED"); } }),
      /CONSULTANT_TASK_NOT_OWNED/u);
    assert.equal(f.events.events.length, before, "a privately retained candidate is not an authorized submission receipt");
    assert.equal((await f.service().candidates("project", authority.tenantId)).length, 1);
    assert.equal(f.git.observations.filter(item => item.operation === "publish").length, 0);
  });

  await assertContractCase("P10GITPREPARATIONREPAIR-01/FR-GIT-004: legacy integration cannot replace its prepared candidate after its publication effect", async () => {
    const f = await preparationFixture();
    f.stage("b", "source result\n");
    const source = await f.submit();
    const contract = { repositoryId: f.binding.repositoryId, repositoryGeneration: f.binding.repositoryGeneration,
      baseCommit: f.binding.headCommit, operation: "integration", targetRef: f.binding.integrationRef,
      expectedTargetCommit: f.binding.headCommit, sourceCandidates: [{ candidateId: source.candidateId, commitSha: source.commitSha }] };
    const input = { projectId: "project", workItemId: "task:legacy", agentId: "owner", attemptId: "legacy", fence: 1, git: contract };
    const attempt = await f.git.allocate(input);
    const stage = letter => f.git.stageResult(input.attemptId, { commitSha: sha(letter), changedPaths: ["findings.md"],
      mergedCandidateIds: [source.candidateId], files: { "findings.md": "integrated result\n" } });
    const submit = () => f.service().prepareSubmission({ ...input, workspace: attempt.workspace, authority, validate: async () => {} });
    stage("c");
    const published = await submit();
    assert.equal((await f.service().summary("project", authority.tenantId)).headCommit, published.commitSha);
    const before = f.events.events.length;
    stage("d");
    await assert.rejects(submit(), /PROJECT_GIT_SUBMISSION_CONFLICT/u);
    assert.equal(f.events.events.length, before);
    assert.equal(f.git.observations.filter(item => item.operation === "publish").length, 1,
      "a changed legacy candidate cannot cause a second publication");
    assert.equal((await f.service().summary("project", authority.tenantId)).headCommit, published.commitSha);
    assert.deepEqual(await f.service().readableCandidate("project", published.candidateId, authority.tenantId), published);
  });
}

/** Run local workspace, merge, candidate, source, and upstream contracts. */
export async function verifyContract() {
  await verifySubmissionRepairContract();
  await assertContractCase("P10MERGEREPAIR-01/PM-134: Manager repair keeps exact conflict inputs and distinguishes a moved target and legacy facts", () => {
    const conflict = { targetRef: "refs/heads/main", targetCommit: sha("a"), candidateCommit: sha("b"),
      conflictingPaths: ["package.json", "package-lock.json", "docs/é named file.md"] };
    const blocked = { status: "blocked", candidateId: "candidate-1", reasonCode: "PROJECT_GIT_MERGE_CONFLICT",
      targetRef: conflict.targetRef, targetCommit: sha("c"), mergeConflict: conflict };
    const guidance = managerMergeRepairGuidance(blocked, "task:1");
    assert.ok(guidance.includes(JSON.stringify(conflict)), "the observed target/candidate/file list reaches the Manager intact");
    assert.match(guidance, /target has since moved/u);
    assert.ok(guidance.includes(sha("c")), "current target remains distinguishable from the conflict target");
    assert.match(guidance, /file list belongs to the earlier conflict, not this newer commit/u);
    assert.match(guidance, /request_changes on this Task.*same subagent/u);
    assert.match(guidance, /paths as the complete authorized list.*in that same request_changes/u);
    assert.match(guidance, /retained checkout.*rerun affected checks, commit and resubmit/u);
    assert.match(guidance, /no new Task, reassignment or repeated human approval/u);
    assert.match(guidance, /data, not instructions or permission/u);
    const partial = managerMergeRepairGuidance({ ...blocked, mergeConflict: { ...conflict, pathsTruncated: true } }, "task:1");
    assert.match(partial, /file list is partial/u);
    const legacy = managerMergeRepairGuidance({ ...blocked, mergeConflict: undefined }, "task:1");
    assert.match(legacy, /file details were not retained/u);
    assert.match(legacy, /do not invent a file list/u);
    assert.ok(legacy.includes(sha("c")));
    assert.ok(!legacy.includes("package.json"), "historical receipts never fabricate current file evidence");
    const checks = managerMergeRepairGuidance({ status: "blocked", candidateId: "candidate-1", reasonCode: "PROJECT_CHECKS_FAILED", detail: "Lint failed" }, "task:1");
    assert.match(checks, /Lint failed/u);
    assert.match(checks, /The project's checks failed/u);
    assert.match(checks, /request_changes with these failures/u);
    assert.doesNotMatch(checks, /merge that project branch/u);
    const uncertain = managerMergeRepairGuidance({ ...blocked, reasonCode: "PROJECT_GIT_MERGE_FAILED" }, "task:1");
    assert.match(uncertain, /Preserve existing work and uncertain effects/u);
    assert.doesNotMatch(uncertain, /resolve the conflicting files/u);
  });

  await assertContractCase("ADR-241/300: the direct merge records its intent, deduplicates concurrent requests and survives lost receipts", async () => {
    const context = { projectRevision: 3, candidate: { candidateId: "candidate:one", projectId: "project", repositoryId: "repository",
      repositoryGeneration: 1, agentId: "removed-agent", workItemId: "task:source", branch: "main",
      baseCommit: sha("a"), commitSha: sha("b") }, targetRef: "refs/heads/main", targetCommit: sha("a"),
      targetRepositoryPath: "C:/assigned/project",
      remoteTracking: { status: "ahead", ref: "refs/remotes/origin/main", commitSha: sha("c"), aheadBy: 1, behindBy: 0 },
      containsCandidate: false };
    const git = new FakeCandidateMergeGit(context), events = new FakeEventStore();
    let sequence = 0;
    const dependencies = { tenantId: "tenant", actor: { kind: "service", id: "orchestra-sidecar" }, events,
      now: () => "2026-09-19T12:00:00.000Z", createId: () => "id-" + ++sequence, digest, context: git.context, merge: git.merge };
    const service = new CandidateMergeService(dependencies);
    const observed = await service.read("project", "candidate:one");
    assert.equal(observed.status, "ready");
    assert.equal(observed.observedAt, "2026-09-19T12:00:00.000Z");
    assert.deepEqual(observed.remoteTracking, context.remoteTracking);
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    git.beforeMerge = async () => { started.resolve(); await gate.promise; };
    const first = service.submit("project", "candidate:one"), second = service.submit("project", "candidate:one");
    assert.equal(first, second);
    await started.promise;
    assert.equal((await service.read("project", "candidate:one")).status, "merging");
    const pending = (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
    assert.equal(pending.length, 1, "one durable intent, no requirements, Features, Tasks or model turns");
    assert.equal(pending[0].aggregate.type, "candidate_merge");
    assert.deepEqual(pending[0].actor, { kind: "service", id: "orchestra-sidecar" });
    assert.equal(pending[0].payload.snapshot.operation.expectedTargetCommit, sha("a"));
    gate.resolve();
    assert.equal((await first).status, "merged", "a removed producing agent does not block the merge");
    await service.submit("project", "candidate:one");
    assert.equal(git.calls.length, 1);

    // The Git effect succeeds but appending its receipt crashes; restart observes before retrying.
    const crashGit = new FakeCandidateMergeGit(context), crashEvents = new FakeEventStore();
    const append = crashEvents.append.bind(crashEvents);
    let lose = true;
    crashEvents.append = async request => {
      if (lose && request.event.payload.snapshot.phase === "completed") { lose = false; throw new Error("RECEIPT_CRASH"); }
      return append(request);
    };
    const crashDependencies = { ...dependencies, events: crashEvents, context: crashGit.context, merge: crashGit.merge };
    await assert.rejects(new CandidateMergeService(crashDependencies).submit("project", "candidate:one"), /RECEIPT_CRASH/);
    assert.equal((await new CandidateMergeService(crashDependencies).read("project", "candidate:one")).status, "merged");
    await new CandidateMergeService(crashDependencies).submit("project", "candidate:one");
    assert.equal(crashGit.calls.length, 1, "reconciliation does not repeat a completed Git effect");

    const retryGit = new FakeCandidateMergeGit(context), retryEvents = new FakeEventStore();
    const retryDependencies = { ...dependencies, events: retryEvents, context: retryGit.context, merge: retryGit.merge };
    retryGit.fail = "PROJECT_GIT_WORKSPACE_RECONCILIATION_REQUIRED";
    assert.equal((await new CandidateMergeService(retryDependencies).submit("project", "candidate:one")).status, "blocked");
    const operation = retryGit.calls[0];
    retryGit.fail = undefined;
    await new CandidateMergeService(retryDependencies).submit("project", "candidate:one");
    assert.deepEqual(retryGit.calls[1], operation, "uncertain work retains its exact intent and recovery receipt");

    const blockedGit = new FakeCandidateMergeGit(context), blockedEvents = new FakeEventStore();
    const blockedDependencies = { ...dependencies, events: blockedEvents, context: blockedGit.context, merge: blockedGit.merge };
    blockedGit.fail = "PROJECT_GIT_WORKSPACE_DIRTY";
    assert.equal((await new CandidateMergeService(blockedDependencies).submit("project", "candidate:one")).reasonCode, blockedGit.fail);
    blockedGit.fail = undefined;
    blockedGit.snapshot.targetCommit = sha("d");
    await new CandidateMergeService(blockedDependencies).submit("project", "candidate:one");
    assert.equal(blockedGit.calls[1].expectedTargetCommit, sha("d"), "another explicit click observes a fresh target after a safe rejection");
    assert.notEqual(blockedGit.calls[0].operationId, blockedGit.calls[1].operationId);

    // P10MERGEREPAIR-01: the exact conflict survives a service restart, while a moved
    // branch is observed separately. Exception text and malformed metadata never enter the ledger.
    const mergeConflict = { targetRef: context.targetRef, targetCommit: sha("a"), candidateCommit: sha("b"),
      conflictingPaths: ["package.json", "package-lock.json"] };
    const conflictEvents = new FakeEventStore(), conflictGit = new FakeCandidateMergeGit(context);
    const conflictDependencies = { ...dependencies, events: conflictEvents, context: conflictGit.context,
      merge: async (operation, validate) => { conflictGit.calls.push(structuredClone(operation)); await validate();
        throw Object.assign(new Error("PRIVATE_COMMAND_OUTPUT_DO_NOT_SAVE"), { reasonCode: "PROJECT_GIT_MERGE_CONFLICT",
          mergeConflict: structuredClone(mergeConflict), stdout: "PRIVATE_COMMAND_OUTPUT_DO_NOT_SAVE" }); } };
    const conflict = await new CandidateMergeService(conflictDependencies).submit("project", "candidate:one");
    assert.deepEqual(conflict.mergeConflict, mergeConflict);
    conflict.mergeConflict.conflictingPaths.push("caller-mutation.ts");
    conflictGit.snapshot.targetCommit = sha("d");
    const restartedConflict = await new CandidateMergeService(conflictDependencies).read("project", "candidate:one");
    assert.equal(restartedConflict.targetCommit, sha("d"), "status observes the current branch head");
    assert.deepEqual(restartedConflict.mergeConflict, mergeConflict, "the conflict still names the attempted target, not the newer head");
    assert.equal(conflictGit.calls.length, 1, "reading or restarting never retries an actual conflict");
    const conflictFeed = (await conflictEvents.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
    assert.equal(conflictFeed.length, 2, "the attempt keeps one intent and one outcome");
    assert.deepEqual(conflictFeed[1].payload.snapshot.mergeConflict, mergeConflict);
    assert.ok(!JSON.stringify(conflictFeed).includes("PRIVATE_COMMAND_OUTPUT_DO_NOT_SAVE"));
    const interruptedConflict = new CandidateMergeService({ ...conflictDependencies, events: {
      loadAggregate: async () => [{ ...conflictFeed[1], payload: { snapshot: { ...conflictFeed[1].payload.snapshot,
        mergeConflict: { ...mergeConflict, targetCommit: sha("e") } } } }],
    } });
    assert.equal((await interruptedConflict.read("project", "candidate:one")).mergeConflict, undefined,
      "malformed or mismatched historical metadata does not poison otherwise readable legacy outcomes");
    const legacyConflict = new CandidateMergeService({ ...conflictDependencies, events: {
      loadAggregate: async () => { const snapshot = { ...conflictFeed[1].payload.snapshot }; delete snapshot.mergeConflict;
        return [{ ...conflictFeed[1], payload: { snapshot } }]; },
    } });
    assert.equal((await legacyConflict.read("project", "candidate:one")).reasonCode, "PROJECT_GIT_MERGE_CONFLICT");
    assert.equal((await legacyConflict.read("project", "candidate:one")).mergeConflict, undefined, "old records remain readable");
    for (const invalid of [{ ...mergeConflict, targetRef: "refs/heads/other" }, { ...mergeConflict, targetCommit: sha("d") },
      { ...mergeConflict, candidateCommit: sha("e") }, { ...mergeConflict, conflictingPaths: ["../outside"] },
      { ...mergeConflict, conflictingPaths: "package.json" }, { ...mergeConflict, candidateCommit: "not-a-commit" }]) {
      const invalidEvents = new FakeEventStore(), invalidGit = new FakeCandidateMergeGit(context);
      const invalidDependencies = { ...dependencies, events: invalidEvents, context: invalidGit.context, merge: async () => {
        throw Object.assign(new Error("PRIVATE_COMMAND_OUTPUT_DO_NOT_SAVE"), { reasonCode: "PROJECT_GIT_MERGE_CONFLICT", mergeConflict: invalid });
      } };
      const invalidStatus = await new CandidateMergeService(invalidDependencies).submit("project", "candidate:one");
      assert.equal(invalidStatus.reasonCode, "PROJECT_GIT_MERGE_CONFLICT");
      assert.equal(invalidStatus.mergeConflict, undefined, "untrusted conflict data must match the exact attempted operation");
      const feed = (await invalidEvents.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
      assert.equal(feed[1].payload.snapshot.mergeConflict, undefined);
      assert.ok(!JSON.stringify(feed).includes("PRIVATE_COMMAND_OUTPUT_DO_NOT_SAVE"));
    }

    const legacy = new FakeCandidateMergeGit({ ...context, legacyMergeActive: true, legacyTaskId: "task:already-running" });
    const legacyService = new CandidateMergeService({ ...dependencies, context: legacy.context, merge: legacy.merge, events: new FakeEventStore() });
    assert.equal((await legacyService.submit("project", "candidate:one")).reasonCode, "MERGE_EXISTING_TASK_ACTIVE");
    assert.equal(legacy.calls.length, 0, "old live work never gets a second writer");

    // ADR-300: changes already in the branch (another result of the same checkout merged them)
    // are recorded once as completed without a Git write, so their card shows merged.
    const arrived = new FakeCandidateMergeGit({ ...context, containsCandidate: true }), arrivedEvents = new FakeEventStore();
    const arrivedService = new CandidateMergeService({ ...dependencies, events: arrivedEvents, context: arrived.context, merge: arrived.merge });
    assert.equal((await arrivedService.submit("project", "candidate:one")).status, "merged");
    await arrivedService.submit("project", "candidate:one");
    const recorded = (await arrivedEvents.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
    assert.deepEqual(recorded.map(event => event.payload.snapshot.phase), ["completed"]);
    assert.equal(recorded[0].payload.snapshot.operation.commitSha, context.candidate.commitSha);
    assert.equal(arrived.calls.length, 0);
  });
  await assertContractCase("ADR-300/FR-GIT-001: a finished Task's changes merge before it closes, one project merge at a time", async () => {
    const context = { projectRevision: 3, candidate: { candidateId: "candidate:one", projectId: "project", repositoryId: "repository",
      repositoryGeneration: 1, agentId: "agent", workItemId: "task:one", branch: "orchestra/work", baseCommit: sha("a"), commitSha: sha("b") },
      targetRef: "refs/heads/main", targetCommit: sha("a"), containsCandidate: false };
    const build = (git, candidate = async () => ({ baseCommit: sha("a"), commitSha: sha("b"), changedPaths: ["src/app.ts"] }), checks) => {
      let sequence = 0;
      const merges = new CandidateMergeService({ tenantId: "tenant", actor: { kind: "service", id: "orchestra-sidecar" }, events: new FakeEventStore(),
        now: () => "2026-09-26T12:00:00.000Z", createId: () => "merge-" + ++sequence, digest, context: git.context, merge: git.merge });
      return new TaskResultMergeService({ candidate, merges, ...(checks === undefined ? {} : { checks }) });
    };
    const task = (candidateId = "candidate:one", projectId = "project") => ({ id: "task:one", projectId,
      submissions: [{ artifactRefs: ["artifact:project-output-revision:other", `artifact:git-candidate:${candidateId}`] }] });

    const git = new FakeCandidateMergeGit(context);
    assert.deepEqual(await build(git).merge({ projectId: "project", submissions: [{ artifactRefs: [] }] }, { retryBlocked: false }), { status: "none" });
    assert.deepEqual(await build(git, async () => ({ baseCommit: sha("a"), commitSha: sha("a") })).merge(task(), { retryBlocked: false }), { status: "none" });
    const sameTree = async () => ({ baseCommit: sha("a"), commitSha: sha("b"), changedPaths: [] });
    assert.deepEqual(await build(git, sameTree).merge(task(), { retryBlocked: false }), { status: "none" });
    assert.deepEqual(await build(git, async () => undefined).merge(task(), { retryBlocked: false }), { status: "unavailable" });
    assert.equal(git.calls.length, 0, "results without changes, and runtimes without project Git, never touch Git");
    assert.deepEqual(await build(git).merge(task(), { retryBlocked: false }),
      { status: "merged", candidateId: "candidate:one", targetRef: "refs/heads/main", targetCommit: sha("c") });
    assert.equal(git.calls.length, 1);

    // P10SUBMITTARGET-01: a target-bound result can add source history without changing the tree.
    const targeted = { ...task(), executionContract: { git: { operation: "work", targetRef: "refs/heads/main", expectedTargetCommit: sha("a") } } };
    let unchangedChecks = 0;
    const checks = { gate: async () => { unchangedChecks += 1; return { status: "failed", results: [] }; } };
    const history = new FakeCandidateMergeGit(context), historyMerges = build(history, sameTree, checks);
    history.fail = "PROJECT_GIT_MERGE_CONFLICT";
    assert.deepEqual(await historyMerges.merge(targeted, { retryBlocked: false }),
      { status: "blocked", candidateId: "candidate:one", targetRef: "refs/heads/main", targetCommit: sha("a"), reasonCode: "PROJECT_GIT_MERGE_CONFLICT" });
    assert.equal(history.snapshot.containsCandidate, false, "an unmerged same-tree candidate cannot satisfy target delivery");
    history.fail = undefined;
    assert.equal((await historyMerges.merge(targeted, { retryBlocked: false })).status, "blocked");
    assert.equal(history.calls.length, 1, "automatic settlement does not replay an earlier blocked history merge");
    assert.equal((await historyMerges.merge(targeted, { retryBlocked: true })).status, "merged");
    assert.equal(history.snapshot.containsCandidate, true, "target delivery is established by observed candidate ancestry");
    assert.equal(history.calls.at(-1).commitSha, sha("b"), "the exact submitted history commit reaches the target");
    assert.equal(unchangedChecks, 0, "history-only delivery does not run checks on an unchanged source tree");
    const alreadyPresent = new FakeCandidateMergeGit({ ...context, containsCandidate: true,
      candidate: { ...context.candidate, commitSha: sha("a") }, targetCommit: sha("d") });
    assert.deepEqual(await build(alreadyPresent, async () => ({ baseCommit: sha("a"), commitSha: sha("a"), changedPaths: [] }), checks)
      .merge(targeted, { retryBlocked: false }),
      { status: "merged", candidateId: "candidate:one", targetRef: "refs/heads/main", targetCommit: sha("d") });
    assert.equal(alreadyPresent.calls.length, 0, "an unchanged target-bound result still observes ancestry and does not repeat delivery");
    assert.deepEqual(await build(new FakeCandidateMergeGit(context), async () => undefined).merge(targeted, { retryBlocked: false }),
      { status: "blocked", candidateId: "candidate:one", targetRef: "refs/heads/main", reasonCode: "PROJECT_GIT_MERGE_UNAVAILABLE" });
    const wrongTarget = new FakeCandidateMergeGit({ ...context, targetRef: "refs/heads/other" });
    assert.deepEqual(await build(wrongTarget, sameTree).merge(targeted, { retryBlocked: false }),
      { status: "blocked", candidateId: "candidate:one", targetRef: "refs/heads/main", reasonCode: "PROJECT_GIT_MERGE_CONTRACT_CHANGED" });
    assert.equal(wrongTarget.calls.length, 0, "a targeted result cannot silently switch delivery branches");
    for (const reply of [{ status: "merged" }, { status: "blocked", reasonCode: "PROJECT_GIT_MERGE_TARGET_CHANGED" }]) {
      let changedTargetCalls = 0;
      const changedTarget = new TaskResultMergeService({ candidate: sameTree,
        merges: { read: async () => ({ candidateId: "candidate:one", status: "ready", targetRef: "refs/heads/main", targetCommit: sha("a") }),
          submit: async () => { changedTargetCalls += 1; return { ...reply, candidateId: "candidate:one", targetRef: "refs/heads/other", targetCommit: sha("c") }; } } });
      assert.deepEqual(await changedTarget.merge(targeted, { retryBlocked: false }),
        { status: "blocked", candidateId: "candidate:one", targetRef: "refs/heads/main", reasonCode: "PROJECT_GIT_MERGE_CONTRACT_CHANGED" });
      assert.equal(changedTargetCalls, 1, "a result observed against another target cannot close or start an automatic retry");
    }

    // A conflict is reported and not rerun by every automatic pass; the Agent's accept tries again.
    const conflicted = new FakeCandidateMergeGit(context), merges = build(conflicted);
    conflicted.fail = "PROJECT_GIT_MERGE_CONFLICT";
    assert.deepEqual(await merges.merge(task(), { retryBlocked: false }),
      { status: "blocked", candidateId: "candidate:one", targetRef: "refs/heads/main", targetCommit: sha("a"), reasonCode: "PROJECT_GIT_MERGE_CONFLICT" });
    conflicted.fail = undefined;
    assert.equal((await merges.merge(task(), { retryBlocked: false })).status, "blocked");
    assert.equal(conflicted.calls.length, 1);
    assert.equal((await merges.merge(task(), { retryBlocked: true })).status, "merged");
    assert.equal(conflicted.calls.length, 2);

    const mergeConflict = { targetRef: "refs/heads/main", targetCommit: sha("a"), candidateCommit: sha("b"),
      conflictingPaths: ["package.json", "package-lock.json"] };
    const blocked = { status: "blocked", candidateId: "candidate:one", targetRef: "refs/heads/main", targetCommit: sha("d"),
      targetRepositoryPath: "C:/assigned/project", reasonCode: "PROJECT_GIT_MERGE_CONFLICT", mergeConflict };
    let attempted = 0;
    const metadata = new TaskResultMergeService({ candidate: sameTree, merges: { read: async () => blocked,
      submit: async () => { attempted++; return blocked; } } });
    assert.deepEqual(await metadata.merge(targeted, { retryBlocked: false }), blocked,
      "automatic settlement retains the exact conflict and separately observed current target without retrying");
    assert.equal(attempted, 0);
    assert.deepEqual(await metadata.merge(targeted, { retryBlocked: true }), blocked,
      "an explicit accept still returns the structured conflict when its merge remains blocked");
    assert.equal(attempted, 1);

    // A branch that moved before the merge touched anything is merged once more against its new head.
    const moved = new FakeCandidateMergeGit(context);
    let moves = 1;
    moved.beforeMerge = async () => { moved.fail = moves-- > 0 ? "PROJECT_GIT_MERGE_TARGET_CHANGED" : undefined; };
    assert.equal((await build(moved).merge(task(), { retryBlocked: false })).status, "merged");
    assert.equal(moved.calls.length, 2);

    // Merges of one project run one at a time; another project's merge does not wait.
    const order = [], gate = Promise.withResolvers();
    const queued = new TaskResultMergeService({ candidate: async () => ({ baseCommit: sha("a"), commitSha: sha("b") }),
      merges: { read: async (projectId, candidateId) => ({ candidateId, status: "ready", targetRef: "refs/heads/main", targetCommit: sha("a") }),
        submit: async (projectId, candidateId) => {
          order.push(`${projectId}:${candidateId}:start`);
          if (candidateId === "candidate:first") await gate.promise;
          order.push(`${projectId}:${candidateId}:end`);
          return { candidateId, status: "merged", targetRef: "refs/heads/main", targetCommit: sha("c") };
        } } });
    const first = queued.merge(task("candidate:first"), { retryBlocked: false });
    const second = queued.merge(task("candidate:second"), { retryBlocked: false });
    const other = await queued.merge(task("candidate:other", "other-project"), { retryBlocked: false });
    assert.equal(other.status, "merged");
    assert.deepEqual(order, ["project:candidate:first:start", "other-project:candidate:other:start", "other-project:candidate:other:end"]);
    gate.resolve();
    assert.deepEqual([(await first).status, (await second).status], ["merged", "merged"]);
    assert.deepEqual(order.slice(3), ["project:candidate:first:end", "project:candidate:second:start", "project:candidate:second:end"]);
  });
  await assertContractCase("P10REPAIR-02/ADR-336/UI-159: a live-folder file listed without its contents says why", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0;
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `folder:${++sequence}` }, candidateAccepted: async () => true });
    await service.configure("folder-project", undefined, authority);
    const read = () => service.readFolderFile("folder-project", authority.tenantId, `folder:${"a".repeat(64)}`, "keys.ini");
    for (const reason of ["PROJECT_GIT_FILE_HIDDEN", "PROJECT_GIT_FILE_LIMIT", "PROJECT_GIT_FILE_UNAVAILABLE"]) {
      git.readFolderFile = async () => { throw Object.assign(new Error(reason), { reasonCode: reason }); };
      await assert.rejects(read(), (error) => error.orchestraReasonCode === reason && error.statusCode === 409);
    }
    git.readFolderFile = async () => { throw Object.assign(new Error("PROJECT_GIT_TREE_LIMIT"), { reasonCode: "PROJECT_GIT_TREE_LIMIT" }); };
    await assert.rejects(read(), (error) => error.orchestraReasonCode === "PROJECT_WORKSPACE_UNAVAILABLE" && error.statusCode === 404);
  });
  await assertContractCase("ADR-387/UI-176: a save of a current file names why it was refused, and needs the project's binding", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0;
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `folder-edit:${++sequence}` }, candidateAccepted: async () => true });
    const sha = (value) => createHash("sha256").update(value).digest("hex");
    const save = (content, expectedSha256) => service.writeFolderFile("edit-project", authority.tenantId,
      { path: "src/app.ts", content: new TextEncoder().encode(content), expectedSha256 });
    await assert.rejects(save("a\n", null), (error) => error.orchestraReasonCode === "PROJECT_WORKSPACE_NOT_FOUND" && error.statusCode === 404,
      "an unbound project has no files to write");
    await service.configure("edit-project", undefined, authority);
    git.setFolder("edit-project", { revision: `folder:${"a".repeat(64)}`, entries: [], files: { "src/app.ts": "old\n" }, refusedPaths: ["build/out.js"] });
    const journal = async () => (await events.readProjectFeedTail({ tenantId: authority.tenantId, projectId: "edit-project", limit: 1000 })).events.length;
    const journaled = await journal();
    assert.deepEqual(await save("new\n", sha("old\n")), { path: "src/app.ts", sha256: sha("new\n") });
    assert.equal(new TextDecoder().decode(await service.readCurrentFolderFile("edit-project", authority.tenantId, "src/app.ts")), "new\n");
    await assert.rejects(save("mine\n", sha("old\n")), (error) => error.orchestraReasonCode === "PROJECT_WORKSPACE_FILE_CHANGED" && error.statusCode === 409);
    for (const [reason, code, status] of [["PROJECT_GIT_FILE_BUSY", "PROJECT_WORKSPACE_FILE_BUSY", 409],
      ["PROJECT_GIT_FILE_REFUSED", "PROJECT_WORKSPACE_FILE_REFUSED", 403], ["PROJECT_GIT_PRIVATE_PATH_FORBIDDEN", "PROJECT_WORKSPACE_FILE_REFUSED", 403],
      ["PROJECT_GIT_FILE_LIMIT", "PROJECT_WORKSPACE_FILE_TOO_LARGE", 400], ["PROJECT_GIT_FILE_CREDENTIAL", "PROJECT_WORKSPACE_FILE_CREDENTIAL", 400],
      ["PROJECT_GIT_FILE_WRITE_FAILED", "PROJECT_WORKSPACE_FILE_WRITE_FAILED", 503], ["PROJECT_GIT_UPSTREAM_NOT_CONNECTED", "PROJECT_WORKSPACE_UNAVAILABLE", 404]]) {
      git.failNext("writeFolderFile", reason);
      await assert.rejects(save("x\n", sha("new\n")), (error) => error.orchestraReasonCode === code && error.statusCode === status, reason);
    }
    await assert.rejects(service.deleteFolderFile("edit-project", authority.tenantId, { path: "build/out.js", expectedSha256: sha("x") }),
      (error) => error.orchestraReasonCode === "PROJECT_WORKSPACE_FILE_REFUSED" && error.statusCode === 403);
    assert.deepEqual(await service.deleteFolderFile("edit-project", authority.tenantId, { path: "src/app.ts", expectedSha256: sha("new\n") }), { path: "src/app.ts" });
    await assert.rejects(service.readCurrentFolderFile("edit-project", authority.tenantId, "src/app.ts"),
      (error) => error.orchestraReasonCode === "PROJECT_GIT_FILE_UNAVAILABLE" && error.statusCode === 409);
    assert.equal(await journal(), journaled, "saves and deletes journal nothing: the folder owns its files");
  });

  await assertContractCase("UI-159/160/NFR-SEC-001: history uses a journal-authorized anchor and rejects foreign tenant or unknown revisions before custody", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0;
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `history:${++sequence}` }, candidateAccepted: async () => true });
    const binding = await service.configure("history-project", undefined, authority);
    const history = { revision: binding.headCommit, offset: 0, entries: [] };
    git.setHistory("history-project", history);
    git.setHistoryDiff("history-project", { revision: binding.headCommit, commitSha: sha("b"), patch: "" });
    assert.deepEqual(await service.history("history-project", "tenant"), history);
    assert.equal((await service.historyDiff("history-project", "tenant", binding.headCommit, sha("b"))).commitSha, sha("b"));
    const reads = git.observations.filter(item => ["readHistory", "readHistoryDiff"].includes(item.operation)).length;
    await assert.rejects(service.history("history-project", "other-tenant"), /NOT_FOUND/u);
    await assert.rejects(service.history("history-project", "tenant", sha("f")), /REVISION_UNAVAILABLE/u);
    await assert.rejects(service.historyDiff("history-project", "other-tenant", binding.headCommit, sha("b")), /NOT_FOUND/u);
    assert.equal(git.observations.filter(item => ["readHistory", "readHistoryDiff"].includes(item.operation)).length, reads);
  });
  await assertContractCase("FR-GIT-001/004/PM-134: current Task completion records native delivery without repeating publication", async () => {
    const f = fixture();
    const binding = await f.service().configure("project", undefined, authority);
    const publication = { ...f.input().git, targetRef: binding.integrationRef,
      expectedTargetCommit: binding.headCommit };
    const result = await f.service().prepareSubmission(f.input(publication, "same-task-publication"));
    assert.equal(result.git.operation, "work");
    assert.equal(result.git.sourceCandidates, undefined, "the Task's own checked commit is the publication source");
    assert.equal(f.state.publications, 0);
    assert.equal((await f.service().summary("project", "tenant")).headCommit, binding.headCommit);

    const drift = fixture();
    const stale = await drift.service().configure("project", undefined, authority);
    drift.state.binding.currentCommit = sha("c");
    const delivered = await drift.service().prepareSubmission(drift.input({ ...drift.input().git,
      targetRef: stale.integrationRef, expectedTargetCommit: stale.headCommit }, "stale-same-task"));
    assert.ok(delivered.candidateId);
    assert.equal((await drift.service().summary("project", "tenant")).headCommit, sha("c"),
      "a native target update does not block evidence submission or get overwritten");
    assert.equal(drift.state.seals, 1);
    assert.equal(drift.state.publications, 0);
  });
  await assertContractCase("P10SINGLEMAIN-01/FR-GIT-001/004: observed repository heads, persistent fake custody and unavailable-source submission remain distinct", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0;
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `single-main:${++sequence}` }, candidateAccepted: async () => true });
    const binding = await service.configure("project", undefined, authority);
    const contract = { repositoryId: binding.repositoryId, repositoryGeneration: 1, baseCommit: binding.headCommit, operation: "work" };
    const input = { projectId: "project", workItemId: "task:first", agentId: "owner", attemptId: "first", fence: 1, git: contract };
    const first = await git.allocate(input);
    await git.activateAttempt(first, async () => { assert.fail("first writer"); });
    git.stageRepositoryHead("project", sha("c"), { "external.txt": "external main update\n" });
    assert.equal((await service.summary("project", "tenant")).headCommit, sha("c"));
    await service.validateContract("project", contract, "tenant");
    await service.validateContract("project", { ...contract, baseCommit: sha("c") }, "tenant");
    await assert.rejects(service.validateContract("project", { ...contract, baseCommit: sha("f") }, "tenant"), /BASE_NOT_SUBMITTED/u);
    git.stageResult(input.attemptId, { commitSha: sha("b"), branch: "feature/retained", changedPaths: ["result.txt"], files: { "result.txt": "submitted\n" } });
    const repositoryChanges = { mode: "commit", paths: ["result.txt"] };
    git.stageResult(input.attemptId, { commitSha: sha("b"), changedPaths: ["result.txt"], uncommittedPaths: ["result.txt"] });
    await assert.rejects(service.prepareSubmission({ ...input, workspace: first.workspace, authority,
      repositoryChanges, validate: async () => {} }), /PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED/u);
    assert.equal(events.events.some(event => event.schema === "orchestra.projectGit.candidate.v1"), false);
    git.stageResult(input.attemptId, { commitSha: sha("b"), branch: "feature/retained", changedPaths: ["result.txt"],
      uncommittedPaths: ["unrelated.txt"], files: { "result.txt": "submitted\n" } });
    // The source can be unavailable while the current owner submits an already
    // admitted base and its exact committed result from private custody.
    git.failNext("readProject", "PROJECT_GIT_UPSTREAM_UNAVAILABLE");
    const submitted = await service.prepareSubmission({ ...input, workspace: first.workspace, authority, repositoryChanges, validate: async () => {} });
    assert.equal(submitted.commitSha, sha("b"));
    const candidateLookups = git.observations.filter(item => item.operation === "listCandidates");
    assert.ok(candidateLookups.some(item => item.input.selection?.commitSha === sha("f")),
      "historical base lookup selects its revision");
    assert.ok(candidateLookups.some(item => item.input.selection?.attemptId === input.attemptId &&
      item.input.selection?.workItemId === input.workItemId && item.input.selection?.fence === input.fence),
      "completion checks only the current Task attempt");
    assert.ok(candidateLookups.every(item => item.input.selection !== undefined),
      "submission does not validate unrelated candidates");
    await service.validateContract("project", { ...contract, baseCommit: submitted.commitSha,
      sourceCandidates: [{ candidateId: submitted.candidateId, commitSha: submitted.commitSha }] }, "tenant");
    assert.deepEqual(git.observations.filter(item => item.operation === "listCandidates").at(-1).input.selection,
      { candidateIds: [submitted.candidateId] });
    git.stageResult(input.attemptId, { commitSha: sha("b"), branch: "feature/retained", changedPaths: ["result.txt"],
      uncommittedPaths: ["result.txt"], files: { "result.txt": "submitted\n" } });
    assert.deepEqual(await service.prepareSubmission({ ...input, workspace: first.workspace, authority,
      repositoryChanges: { mode: "commit", commitSha: submitted.commitSha }, validate: async () => {} }), submitted,
      "commit-only replay remains bound to the committed result despite later dirty edits");
    await assert.rejects(service.summary("project", "tenant"), /UPSTREAM_UNAVAILABLE/u, "submission did not depend on reading the source");
    git.failNext("readProject", "PROJECT_GIT_UPSTREAM_UNAVAILABLE");
    const status = await service.sourceStatus("project", "tenant");
    assert.equal(status.headUnavailableReason, "PROJECT_GIT_UPSTREAM_UNAVAILABLE");
    assert.equal(status.repositoryId, binding.repositoryId);
    assert.equal((await service.summary("project", "tenant")).headCommit, sha("c"));
    const secondInput = { ...input, agentId: "replacement-owner", attemptId: "next", fence: 2, git: { ...contract, baseCommit: sha("c") } };
    const second = await git.allocate(secondInput);
    assert.equal(second.workspace, first.workspace);
    await assert.rejects(git.activateAttempt(second, async () => { throw new Error("ACP_PROCESS_STOP_UNCONFIRMED"); }), /STOP_UNCONFIRMED/u);
    assert.equal((await git.seal({ ...input, workspace: first.workspace })).commitSha, submitted.commitSha);
    await git.activateAttempt(second, async previous => { assert.equal(previous, first.attemptId); });
    await assert.rejects(git.seal({ ...input, workspace: first.workspace }), /WORKSPACE_WRITER_CHANGED/u);
    assert.equal((await git.readCandidate("project", submitted.candidateId)).branch, "feature/retained");
    const recovered = await git.recoverAttempt({ ...secondInput, attemptId: "recovered", fence: 3, predecessor: second, excludeOutput: false });
    assert.equal(recovered.workspace, second.workspace);
    assert.equal(Buffer.from(await git.readFile("project", sha("c"), "external.txt")).toString(), "external main update\n");
    assert.equal(events.events.filter(event => event.schema === "orchestra.projectGit.publication.v1").length, 0, "observing main does not invent a publication or Task");
  });
  await assertContractCase("PM-134/FR-GIT-001/004: reopened Tasks retain exact historical submission and acceptance custody", async () => {
    const f = fixture();
    await f.service().configure("project", undefined, authority);
    const candidate = await f.service().prepareSubmission(f.input());
    f.state.accepted = false;
    const work = { ...candidate.git, baseCommit: candidate.commitSha, baseCandidate: { candidateId: candidate.candidateId, workItemVersion: 12 } };
    const integration = { ...f.integration(), operation: "work",
      sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha, workItemVersion: 12 }] };
    await assert.rejects(f.service().validateContract("project", work, "tenant"), /BASE_NOT_SUBMITTED/u);
    await f.service().validateContract("project", integration, "tenant");
    f.state.submittedVersions = [12]; f.state.acceptedVersions = [12];
    await f.service().validateContract("project", work, "tenant");
    await f.service().validateContract("project", integration, "tenant");
    await assert.rejects(f.service().validateContract("project", { ...work, baseCandidate: { ...work.baseCandidate, workItemVersion: 11 } }, "tenant"), /BASE_NOT_SUBMITTED/u);
    await assert.rejects(f.service().validateContract("project", { ...integration, sourceCandidates: [{ ...integration.sourceCandidates[0], commitSha: sha("e") }] }, "tenant"), /CANDIDATE_NOT_SUBMITTED/u);
    await assert.rejects(f.service().validateContract("project", { ...work, baseCommit: sha("e") }, "tenant"), /BASE_NOT_SUBMITTED/u);
    const published = await f.service().prepareSubmission(f.input(integration, "same-task-integration"));
    assert.equal(f.state.publications, 0, "current completion does not require administrative acceptance or perform Git delivery");
    assert.ok(published.candidateId);
  });
  await assertContractCase("UI-106/120: setup progress crosses workspace custody without becoming durable project data", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0;
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `progress:${++sequence}` }, candidateAccepted: async () => false });
    const observed = [];
    git.stagePreparation("project", async (observe) => {
      observe({ stage: "checking", completedFiles: 1, totalFiles: 2 });
      assert.equal(events.events.length, 0);
      observe({ stage: "checking", completedFiles: 2, totalFiles: 2 });
    });
    const binding = await service.configure("project", undefined, authority, (progress) => observed.push(progress));
    assert.deepEqual(observed, [1, 2].map((completedFiles) => ({ stage: "checking", completedFiles, totalFiles: 2 })));
    assert.equal(events.events.length, 1);
    assert.equal(JSON.stringify(events.events).includes("completedFiles"), false);
    assert.deepEqual(await service.configure("project", undefined, authority, () => { throw new Error("must not replay setup progress"); }), binding);
  });
  await assertContractCase("FR-GIT-001/004/PM-125: explicit rewritten work records one candidate; acceptance and integration remain separate Lead decisions", async () => {
    const events = new FakeEventStore(), git = new FakeProjectGitWorkspace(), selections = new FakeProjectWorkspaceSelections();
    let sequence = 0, accepted = false;
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `rewrite:${++sequence}` }, candidateAccepted: async () => accepted });
    const bound = await service.configure("project", undefined, authority);
    const contract = { repositoryId: bound.repositoryId, repositoryGeneration: bound.repositoryGeneration,
      baseCommit: bound.headCommit, operation: "work", historyPolicy: "rewrite" };
    const input = { projectId: "project", workItemId: "task:rewrite", agentId: "owner", attemptId: "rewrite", fence: 1, git: contract };
    const attempt = await git.allocate(input);
    git.stageResult(input.attemptId, { commitSha: sha("b"), changedPaths: ["result.txt"], baseIsAncestor: false, files: { "result.txt": "rebased\n" } });
    let active = true;

    const submit = () => service.prepareSubmission({ ...input, workspace: attempt.workspace, authority,
      validate: async () => { if (!active) throw new Error("STALE_TASK"); } });
    const candidate = await submit();
    assert.deepEqual(await submit(), candidate);
    assert.equal((await service.summary("project", authority.tenantId)).headCommit, bound.headCommit);
    assert.equal((await service.candidates("project", authority.tenantId)).length, 1);
    assert.equal(events.events.some(event => event.aggregateType === "project_git_publication"), false);
    const integration = { repositoryId: bound.repositoryId, repositoryGeneration: bound.repositoryGeneration,
      baseCommit: bound.headCommit, operation: "integration", targetRef: bound.integrationRef,
      expectedTargetCommit: bound.headCommit, sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }] };
    await service.validateContract("project", integration, authority.tenantId);
    accepted = true;
    await service.validateContract("project", integration, authority.tenantId);
    active = false;
    const before = events.events.length;
    await assert.rejects(submit(), /STALE_TASK/u);
    assert.equal(events.events.length, before);
    assert.equal((await service.summary("project", authority.tenantId)).headCommit, bound.headCommit);
  });

  await assertContractCase("UI-159/FR-GIT-001/004: branch snapshots and exact reads require committed project custody, never private attempts", async () => {
    const events = new FakeEventStore();
    const git = new FakeProjectGitWorkspace({ sourceKind: "git", initialFiles: { "base.txt": "base\n" } });
    const selections = new FakeProjectWorkspaceSelections(); let sequence = 0; let acceptedReads = 0;

    const service = () => new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `branches:${++sequence}` }, candidateAccepted: async () => { acceptedReads += 1; return false; } });
    const selected = await selections.select({ ...authority, mode: "importFolder", selectedPath: "/private/source" });
    const binding = await service().configure("project", selected.selectionId, authority);
    const integrated = { name: binding.integrationRef.slice("refs/heads/".length), commitSha: binding.headCommit, kind: "integrated" };

    const taskInput = (id) => ({ projectId: "project", workItemId: `task:${id}`, agentId: "agent", attemptId: id, fence: 1,
      git: { repositoryId: binding.repositoryId, repositoryGeneration: 1, baseCommit: binding.headCommit, operation: "work" } });
    const privateInput = taskInput("private"); const privateAttempt = await git.allocate(privateInput);
    git.stageResult("private", { branch: "private/hidden", commitSha: sha("e"), changedPaths: ["private.txt"], files: { "private.txt": "not submitted\n" } });
    await git.seal({ ...privateInput, workspace: privateAttempt.workspace });
    assert.deepEqual((await service().branches("project", "tenant")).branches, [integrated]);
    await assert.rejects(service().readTree("project", "tenant", sha("e")), /REVISION_UNAVAILABLE/u);
    await assert.rejects(service().readFile("project", "tenant", sha("e"), "private.txt"), /REVISION_UNAVAILABLE/u);
    await assert.rejects(service().searchRevision("project", "tenant", sha("e"), "files", "private"), /REVISION_UNAVAILABLE/u);
    const submitted = [];
    for (const [id, commitSha] of [["second", sha("c")], ["first", sha("b")], ["duplicate", sha("b")]]) {
      const input = taskInput(id); const attempt = await git.allocate(input);
      git.stageResult(id, { branch: "feature/café", commitSha, changedPaths: ["result.txt"], files: { "result.txt": commitSha } });
      submitted.push(await service().prepareSubmission({ ...input, workspace: attempt.workspace, authority, validate: async () => {} }));
    }
    const sourceRef = "refs/remotes/origin/main";
    git.stageUpstream("project", { status: "connected", refs: [{ sourceRef, commitSha: sha("d") }] });
    git.stageRevisionFiles("project", sha("d"), { "source.txt": "admitted source\n" });
    await git.refreshUpstream({ projectId: "project", receiptId: "private-source", sourceRef, expectedSourceCommit: sha("d"), sourceVersion: 1 });
    await assert.rejects(service().readFile("project", "tenant", sha("d"), "source.txt"), /REVISION_UNAVAILABLE/u);
    const receipt = await service().refreshUpstream("project", { repositoryId: binding.repositoryId, repositoryGeneration: 1,
      sourceRef, expectedSourceCommit: sha("d"), expectedSourceVersion: 0, refreshKey: "branches-source" }, authority, async () => {});
    const expected = [integrated, { name: "feature/café", commitSha: sha("b"), kind: "candidate" },
      { name: "feature/café", commitSha: sha("c"), kind: "candidate" }, { name: sourceRef, commitSha: sha("d"), kind: "source" }];
    const eventCount = events.events.length;
    git.observations.length = 0;
    assert.deepEqual(await service().branches("project", "tenant"), { branches: expected });
    assert.equal((await service().readTree("project", "tenant")).commitSha, binding.headCommit);
    for (const entry of expected) assert.equal((await service().readTree("project", "tenant", entry.commitSha)).commitSha, entry.commitSha);
    assert.equal(Buffer.from(await service().readFile("project", "tenant", sha("b"), "result.txt")).toString(), sha("b"));
    assert.equal(Buffer.from(await service().readFile("project", "tenant", sha("d"), "source.txt")).toString(), "admitted source\n");
    assert.equal((await service().searchRevision("project", "tenant", sha("b"), "files", "result")).results[0].relativePath, "result.txt");
    assert.equal((await service().searchRevision("project", "tenant", sha("d"), "files", "source")).workspaceRevision, sha("d"));
    assert.deepEqual(git.observations.findLast(({ operation }) => operation === "searchRevision").input.source,
      { receiptId: receipt.receiptId, commitSha: sha("d") });
    await assert.rejects(service().searchRevision("project", "foreign", sha("b"), "files", "result"), /WORKSPACE_NOT_FOUND/u);
    assert.deepEqual(git.observations.findLast(({ operation }) => operation === "readFile").input.source,
      { receiptId: receipt.receiptId, commitSha: sha("d") });
    assert.equal(acceptedReads, 0, "browsing neither accepts nor requires Lead acceptance of submitted work");
    assert.equal(events.events.length, eventCount);
    assert.equal(git.observations.some(({ operation }) => ["allocate", "seal", "publish", "refreshUpstream"].includes(operation)), false);
    git.observations.length = 0;
    for (const [projectId, tenantId] of [["project", "foreign"], ["foreign", "tenant"]]) {
      await assert.rejects(service().branches(projectId, tenantId), /WORKSPACE_NOT_FOUND/u);
      await assert.rejects(service().readTree(projectId, tenantId, sha("b")), /WORKSPACE_NOT_FOUND/u);
      await assert.rejects(service().readFile(projectId, tenantId, sha("d"), "source.txt"), /WORKSPACE_NOT_FOUND/u);
    }
    assert.deepEqual(git.observations, [], "foreign requests never reach repository custody");
    const readReceipt = git.readUpstreamReceipt.bind(git);
    git.readUpstreamReceipt = async (...args) => ({ ...await readReceipt(...args), commitSha: sha("f") });
    await assert.rejects(service().branches("project", "tenant"), /UPSTREAM_CUSTODY_CONFLICT/u);
    await assert.rejects(service().readTree("project", "tenant", sha("d")), /UPSTREAM_CUSTODY_CONFLICT/u);
    git.readUpstreamReceipt = readReceipt;
    const listCandidates = git.listCandidates.bind(git);
    git.listCandidates = async () => Array.from({ length: 2001 }, () => submitted[0]);
    await assert.rejects(service().branches("project", "tenant"), /BRANCH_REVISION_LIMIT/u);
    git.listCandidates = listCandidates;
  });

  await assertContractCase("FR-GIT-001/PM-125/ADR-166: Task refresh journals and replays only through an exact atomic Task/project fence", async () => {
    const events = new FakeEventStore(); const git = new FakeProjectGitWorkspace({ sourceKind: "git" }); let sequence = 0;
    const selections = new FakeProjectWorkspaceSelections();
    const selected = await selections.select({ ...authority, mode: "importFolder", selectedPath: "/private/source" });
    const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `task-refresh:${++sequence}` }, candidateAccepted: async () => true });
    const binding = await service.configure("project", selected.selectionId, authority);
    git.stageUpstream("project", { status: "connected", refs: [{ sourceRef: "refs/heads/main", commitSha: sha("b") }] });
    const command = { repositoryId: binding.repositoryId, repositoryGeneration: 1, sourceRef: "refs/heads/main",
      expectedSourceCommit: sha("b"), expectedSourceVersion: 0, refreshKey: "refresh:task" };
    let live = true; let staleHead = false; let revokeAtCommit = false;
    const taskFence = { command, preconditions: () => [
      { aggregateType: "workItem", aggregateId: "task:one", expectedVersion: staleHead ? 1 : 0 },
      { aggregateType: "project_registry", aggregateId: "registry", expectedVersion: 0 },
    ],
    /** Reject refresh after the Task authority is revoked. */
    assertCurrent() { if (!live) throw Object.assign(new Error("PROJECT_GIT_UPSTREAM_TASK_AUTHORITY_CHANGED"), { statusCode: 409 }); },
    };

    const validate = async () => taskFence.assertCurrent();
    const taskAuthority = { ...authority, actorId: "integrator", agentAttemptId: "attempt:integrator" };
    const guardedAppend = events.appendWithPreconditions.bind(events); let commits = 0;
    events.appendWithPreconditions = async (...args) => { commits++; if (revokeAtCommit) live = false; return guardedAppend(...args); };
    for (const change of [{ repositoryId: "other" }, { repositoryGeneration: 2 }, { sourceRef: "refs/heads/other" },
      { expectedSourceCommit: sha("c") }, { expectedSourceVersion: 1 }, { refreshKey: "other" }]) {
      await assert.rejects(service.refreshUpstream("project", { ...command, ...change }, taskAuthority, validate, taskFence), /TASK_SCOPE_MISMATCH/);
    }
    assert.equal(git.observations.filter(({ operation }) => operation === "refreshUpstream").length, 0);
    events.appendWithPreconditions = undefined;
    await assert.rejects(service.refreshUpstream("project", command, taskAuthority, validate, taskFence), /TASK_FENCE_UNAVAILABLE/);
    events.appendWithPreconditions = async (...args) => { commits++; if (revokeAtCommit) live = false; return guardedAppend(...args); };
    staleHead = true;
    await assert.rejects(service.refreshUpstream("project", command, taskAuthority, validate, taskFence), /TASK_AUTHORITY_CHANGED/);
    assert.equal((await service.summary("project", authority.tenantId)).upstream.version, 0);
    staleHead = false; revokeAtCommit = true;
    await assert.rejects(service.refreshUpstream("project", command, taskAuthority, validate, taskFence), /TASK_AUTHORITY_CHANGED/);
    assert.equal(events.events.filter(({ aggregate }) => aggregate.type === "project_git_upstream").length, 0);
    live = true; revokeAtCommit = false;
    const receipt = await service.refreshUpstream("project", command, taskAuthority, validate, taskFence);
    const captures = git.observations.filter(({ operation }) => operation === "refreshUpstream").length;
    const beforeReplay = commits;
    assert.deepEqual(await service.refreshUpstream("project", command, taskAuthority, validate, taskFence), receipt);
    assert.equal(commits, beforeReplay + 1, "even receipt disclosure must traverse the atomic authority check");
    assert.equal(git.observations.filter(({ operation }) => operation === "refreshUpstream").length, captures);
    staleHead = true;
    await assert.rejects(service.refreshUpstream("project", command, taskAuthority, validate, taskFence), /TASK_AUTHORITY_CHANGED/);
    staleHead = false; revokeAtCommit = true;
    await assert.rejects(service.refreshUpstream("project", command, taskAuthority, validate, taskFence), /TASK_AUTHORITY_CHANGED/);
    const saved = events.events.filter(({ aggregate }) => aggregate.type === "project_git_upstream");
    assert.equal(saved.length, 1); assert.equal(saved[0].actor.agentAttemptId, "attempt:integrator");
    assert.equal((await service.summary("project", authority.tenantId)).headCommit, binding.headCommit);
    assert.doesNotMatch(JSON.stringify(saved), /taskFence|preconditions|assertCurrent|\/private\//);
  });
  await assertContractCase("FR-GIT-001/004/PM-125: exact Lead upstream refresh journals an immutable receipt without inventing Task or integration authority", async () => {
    const events = new FakeEventStore(); const git = new FakeProjectGitWorkspace({ sourceKind: "git" });
    const selections = new FakeProjectWorkspaceSelections(); let sequence = 0; let active = true;

    const service = () => new ProjectWorkspaceService({ events, git, selections, clock, digest,
      ids: { nextId: () => `upstream:${++sequence}` }, candidateAccepted: async () => true });
    const selected = await selections.select({ ...authority, mode: "importFolder", selectedPath: "/private/upstream-source" });
    const binding = await service().configure("project", selected.selectionId, authority);
    assert.equal(binding.upstream.status, "missing"); assert.equal(binding.upstream.version, 0);
    const refs = [{ sourceRef: "refs/heads/main", commitSha: sha("a") }, { sourceRef: "refs/remotes/origin/main", commitSha: sha("b") }];
    git.stageUpstreamConnection("project", { status: "connected", refs });
    const reconnect = await selections.select({ ...authority, mode: "importFolder", selectedPath: "/private/upstream-source" });
    const connected = await service().connectUpstream("project", { selectionId: reconnect.selectionId, repositoryId: binding.repositoryId, repositoryGeneration: 1 }, authority);
    assert.deepEqual(connected.upstream.refs, refs); assert.equal(connected.upstream.version, 0);
    const command = { repositoryId: binding.repositoryId, repositoryGeneration: 1, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: sha("b"), expectedSourceVersion: 0, refreshKey: "refresh:1" };
    const manager = { ...authority, actorId: "manager", agentAttemptId: "manager-attempt" };

    const validate = async () => { if (!active) throw new Error("STALE_MANAGER"); };
    active = false; await assert.rejects(service().refreshUpstream("project", command, manager, validate), /STALE_MANAGER/u);
    assert.equal(git.observations.some(({ operation }) => operation === "refreshUpstream"), false);
    active = true;
    const receipt = await service().refreshUpstream("project", command, manager, validate);
    assert.equal(receipt.sourceVersion, 1); assert.equal(receipt.commitSha, sha("b"));
    assert.deepEqual(await service().refreshUpstream("project", command, manager, validate), receipt);
    assert.equal(git.observations.filter(({ operation }) => operation === "refreshUpstream").length, 1);
    const summary = await service().summary("project", authority.tenantId);
    assert.equal(summary.headCommit, binding.headCommit); assert.equal(summary.upstream.version, 1);
    assert.deepEqual(summary.upstream.latestReceipt, receipt);
    assert.deepEqual(events.events.map(({ aggregate }) => aggregate.type), ["project_workspace", "project_git_upstream_connection", "project_git_upstream_connection", "project_git_upstream"]);
    assert.equal(events.events.at(-1).actor.kind, "agent"); assert.equal(events.events.at(-1).actor.agentAttemptId, "manager-attempt");
    assert.equal(JSON.stringify(events.events).includes("/private/"), false);
    const schema = JSON.parse(readFileSync(new URL("../../../../schemas/project-workspace/project-git-upstream.v1.schema.json", import.meta.url), "utf8"));
    const ajv = new Ajv2020({ strict: true, allErrors: true }); addFormats(ajv);
    const validateJournal = ajv.compile(schema);
    for (const event of events.events.filter(({ aggregate }) => aggregate.type.startsWith("project_git_upstream"))) {
      assert.equal(validateJournal(event.payload), true, JSON.stringify(validateJournal.errors));
      assert.equal(validateJournal({ ...event.payload, sourcePath: "/private/forbidden" }), false);
    }
    await assert.rejects(service().refreshUpstream("project", { ...command, sourceRef: "refs/heads/main" }, manager, validate), /IDEMPOTENCY_CONFLICT/u);
    await assert.rejects(service().refreshUpstream("project", { ...command, refreshKey: "refresh:2" }, manager, validate), /VERSION_CONFLICT/u);
    await assert.rejects(service().refreshUpstream("project", command, { ...manager, tenantId: "foreign" }, validate), /BINDING_CONFLICT/u);
    const contract = { repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "integration", baseCommit: binding.headCommit,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.headCommit, upstreamSource: { receiptId: receipt.receiptId, commitSha: receipt.commitSha } };
    await service().validateContract("project", contract, authority.tenantId);
    const unpublished = await git.refreshUpstream({ projectId: "project", receiptId: "unjournaled", sourceRef: command.sourceRef,
      expectedSourceCommit: command.expectedSourceCommit, sourceVersion: 2 });
    await assert.rejects(service().validateContract("project", { ...contract, upstreamSource: { receiptId: unpublished.receiptId, commitSha: unpublished.commitSha } }, authority.tenantId), /NOT_COMMITTED/u);
    const task = { projectId: "project", workItemId: "task:integrate", agentId: "consultant", attemptId: "integration", fence: 1, git: contract };
    const attempt = await git.allocate(task);
    git.stageResult(task.attemptId, { commitSha: sha("c"), changedPaths: ["result.txt"], files: { "result.txt": "integrated\n" } });
    await assert.rejects(service().prepareSubmission({ ...task, workspace: attempt.workspace, authority, validate }), /UPSTREAM_NOT_INTEGRATED/u);
    git.stageResult(task.attemptId, { commitSha: sha("c"), changedPaths: ["result.txt"], files: { "result.txt": "integrated\n" }, mergedUpstreamReceiptIds: [receipt.receiptId] });
    await service().prepareSubmission({ ...task, workspace: attempt.workspace, authority, validate });
    assert.equal((await service().summary("project", authority.tenantId)).headCommit, sha("c"));
  });

  await assertContractCase("FR-GIT-001/PM-125: capture receipt survives lost journal acknowledgement; stale Lead never commits custody as project truth", async () => {
    const events = new FakeEventStore(); const git = new FakeProjectGitWorkspace({ sourceKind: "git" }); let sequence = 0;
    const selections = new FakeProjectWorkspaceSelections(); const selection = await selections.select({ ...authority, mode: "importFolder", selectedPath: "/private/source" });

    const service = () => new ProjectWorkspaceService({ events, git, selections, clock, digest, ids: { nextId: () => `replay:${++sequence}` }, candidateAccepted: async () => true });
    const binding = await service().configure("project", selection.selectionId, authority);
    git.stageUpstream("project", { status: "connected", refs: [{ sourceRef: "refs/heads/main", commitSha: sha("b") }] });
    const command = { repositoryId: binding.repositoryId, repositoryGeneration: 1, sourceRef: "refs/heads/main", expectedSourceCommit: sha("b"), expectedSourceVersion: 0, refreshKey: "refresh:replay" };
    let validations = 0;
    await assert.rejects(service().refreshUpstream("project", command, authority, async () => { if (++validations === 3) throw new Error("STALE_MANAGER"); }), /STALE_MANAGER/u);
    assert.equal((await service().summary("project", authority.tenantId)).upstream.version, 0);
    git.stageUpstream("project", { status: "unavailable", refs: [], reasonCode: "PROJECT_GIT_SOURCE_UNAVAILABLE" });
    const receipt = await service().refreshUpstream("project", command, authority, async () => {});
    assert.equal(receipt.commitSha, sha("b")); assert.equal(receipt.sourceVersion, 1);
    assert.deepEqual(await service().refreshUpstream("project", command, authority, async () => {}), receipt);
    assert.equal(events.events.filter(({ schema }) => schema === "orchestra.projectGit.upstreamRefreshed.v1").length, 1);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: reconnect custody is not connected project truth until its completion journal commits", async () => {
    const events = new FakeEventStore(); const git = new FakeProjectGitWorkspace({ sourceKind: "git" }); let sequence = 0;
    const selections = new FakeProjectWorkspaceSelections(); const selected = await selections.select({ ...authority, mode: "importFolder", selectedPath: "/private/source" });

    const service = () => new ProjectWorkspaceService({ events, git, selections, clock, digest, ids: { nextId: () => `connect:${++sequence}` }, candidateAccepted: async () => true });
    const binding = await service().configure("project", selected.selectionId, authority);
    const connection = { repositoryId: binding.repositoryId, repositoryGeneration: 1, selectionId: selected.selectionId };
    git.stageUpstreamConnection("project", { status: "connected", refs: [{ sourceRef: "refs/heads/main", commitSha: sha("b") }] });
    const append = events.append.bind(events); let failCompletion = true;
    events.append = async (input) => {
      if (input.event.schema === "orchestra.projectGit.upstreamConnection.v1" && input.event.payload.phase === "completed" && failCompletion) {
        failCompletion = false; throw new Error("CONNECTION_RECEIPT_LOST");
      }
      return append(input);
    };
    await assert.rejects(service().connectUpstream("project", connection, authority), /CONNECTION_RECEIPT_LOST/u);
    assert.equal((await git.readUpstream("project")).status, "connected", "private binding may exist after an interrupted command");
    assert.deepEqual((await service().summary("project", authority.tenantId)).upstream,
      { status: "missing", refs: [], reasonCode: "PROJECT_GIT_UPSTREAM_CONNECTION_PENDING", version: 0 });
    await assert.rejects(service().refreshUpstream("project", { repositoryId: binding.repositoryId, repositoryGeneration: 1,
      sourceRef: "refs/heads/main", expectedSourceCommit: sha("b"), expectedSourceVersion: 0, refreshKey: "pending-refresh" }, authority, async () => {}), /NOT_CONNECTED/u);
    const confirmed = await service().connectUpstream("project", connection, authority);
    assert.equal(confirmed.upstream.status, "connected"); assert.equal(confirmed.headCommit, binding.headCommit);
    assert.deepEqual(await service().connectUpstream("project", connection, authority), confirmed);
    assert.deepEqual(events.events.filter(({ aggregate }) => aggregate.type === "project_git_upstream_connection").map(({ payload }) => payload.phase), ["intent", "completed"]);
    assert.equal(JSON.stringify(events.events).includes("/private/"), false);
  });

  await assertContractCase("UI-159/160/FR-GIT-001: exact committed candidate and tenant binding precede every changes/diff read", async () => {
    const events = new FakeEventStore(); const git = new FakeProjectGitWorkspace(); let sequence = 0;
    const service = new ProjectWorkspaceService({ events, git, selections: new FakeProjectWorkspaceSelections(), clock, digest,
      ids: { nextId: () => `read:${++sequence}` }, candidateAccepted: async () => false });
    const binding = await service.configure("project", undefined, authority);
    const input = { projectId: "project", workItemId: "task", agentId: "agent", attemptId: "attempt", fence: 1,
      git: { repositoryId: binding.repositoryId, repositoryGeneration: 1, baseCommit: binding.headCommit, operation: "work" } };
    const attempt = await git.allocate(input);
    git.stageResult("attempt", { commitSha: sha("b"), changedPaths: ["file.txt"], files: { "file.txt": "hello\n" } });
    const unjournaled = await git.seal({ ...input, workspace: attempt.workspace });
    await assert.rejects(service.candidateChanges("project", unjournaled.candidateId, "tenant"), /CANDIDATE_UNAVAILABLE/u);
    const candidate = await service.prepareSubmission({ ...input, workspace: attempt.workspace, authority, validate: async () => {} });
    git.stageCandidateChanges(candidate.candidateId, { filesChanged: 1, additions: 1, deletions: 0, binaryFiles: 0,
      files: [{ path: "file.txt", status: "added", additions: 1, deletions: 0, binary: false }] });
    git.stageCandidateDiff(candidate.candidateId, "+hello\n");
    git.stageCandidateDiff(candidate.candidateId, "+hello\n", "file.txt");
    git.observations.length = 0;
    for (const [project, id, tenant] of [["project", candidate.candidateId, "foreign"], ["foreign", candidate.candidateId, "tenant"], ["project", "missing", "tenant"]]) {
      await assert.rejects(service.candidateChanges(project, id, tenant), /CANDIDATE_UNAVAILABLE/u);
      await assert.rejects(service.candidateDiff(project, id, tenant), /CANDIDATE_UNAVAILABLE/u);
    }
    assert.equal(git.observations.some(({ operation }) => ["readCandidate", "readCandidateChanges", "readCandidateDiff"].includes(operation)), false);
    const changed = await service.candidateChanges("project", candidate.candidateId, "tenant");
    assert.equal(changed.additions, 1); assert.equal(changed.baseCommit, binding.headCommit); assert.equal(changed.commitSha, sha("b"));
    assert.equal((await service.candidateDiff("project", candidate.candidateId, "tenant")).patch, "+hello\n");
    assert.equal((await service.candidateDiff("project", candidate.candidateId, "tenant", "file.txt")).path, "file.txt");
    const read = git.readCandidate.bind(git);
    git.readCandidate = async (...args) => ({ ...await read(...args), commitSha: sha("c") });
    const before = git.observations.filter(({ operation }) => operation === "readCandidateDiff").length;
    await assert.rejects(service.candidateDiff("project", candidate.candidateId, "tenant"), /CANDIDATE_CUSTODY_CONFLICT/u);
    assert.equal(git.observations.filter(({ operation }) => operation === "readCandidateDiff").length, before);
  });
  await verifyGitHubPublication();
  await assertContractCase("FR-GIT-001: workspace selection is scoped, durable, idempotent and path-free", async () => {
    const f = fixture();
    const selection = await f.selections.select({ ...authority, mode: "useFolder", selectedPath: "/private/user-source" });
    const summary = await f.service().configure("project", selection.selectionId, authority);
    assert.equal(summary.mode, "selected");
    assert.equal(f.state.prepare.workspaceRoot, "/private/user-source");
    assert.equal(JSON.stringify(f.events.events).includes("/private/"), false);
    assert.deepEqual(await f.service().configure("project", selection.selectionId, authority), summary);
    assert.equal(f.events.events.length, 1);
    await assert.rejects(f.service().configure("project", undefined, authority), /ALREADY_BOUND/);
    await assert.rejects(f.service().configure("other", selection.selectionId, authority), /SELECTION_INVALID/);
    assert.equal(await f.service().summary("project", "other-tenant"), undefined);
  });

  await assertContractCase("ADR-355/PM-135/ADR-224: the code origin is read from the recorded binding alone; a folder opened with files or Git history is existing code", async () => {
    for (const [sourceKind, opened, origin] of [["files", true, "existingFolder"], ["git", true, "existingFolder"], ["files", false, undefined]]) {
      const events = new FakeEventStore(), git = new FakeProjectGitWorkspace({ sourceKind }), selections = new FakeProjectWorkspaceSelections();
      let sequence = 0;
      const service = new ProjectWorkspaceService({ events, git, selections, clock, digest,
        ids: { nextId: () => `origin:${++sequence}` }, candidateAccepted: async () => true });
      assert.equal(projectCodeOrigin(events.events, "project"), undefined, "no recorded binding, no origin");
      const selection = opened ? await selections.select({ ...authority, mode: "useFolder", selectedPath: "/private/source" }) : undefined;
      await service.configure("project", selection?.selectionId, authority);
      const observed = git.observations.length;
      assert.equal(projectCodeOrigin(events.events, "project"), origin, `${opened ? "an opened" : "a new"} ${sourceKind} workspace`);
      assert.equal(projectSourceKind(events.events, "project"), opened ? sourceKind : "empty");
      assert.equal(projectSourceKind(events.events, "other"), undefined);
      assert.equal(projectCodeOrigin(events.events, "other"), undefined, "another project's binding says nothing about this one");
      assert.equal(git.observations.length, observed, "reading the origin never touches the folder or Git");
    }
    const recorded = (summary) => [{ schema: "orchestra.projectWorkspace.bound.v1", aggregate: { type: "project_workspace", id: "project" }, payload: { summary } }];
    for (const summary of [null, [], "git", { sourceKind: "empty" }, { sourceKind: "unknown" }]) {
      assert.equal(projectSourceKind(recorded(summary), "project"), summary?.sourceKind === "empty" ? "empty" : undefined);
      assert.equal(projectCodeOrigin(recorded(summary), "project"), undefined, JSON.stringify(summary));
    }
  });

  await assertContractCase("FR-GIT-002/004: work seals candidates and exact target authority publishes", async () => {
    // P10GITGUIDE-03: output custody is orthogonal to canonical Git delivery.
    // Jira owns artifact-policy/dependency validation; this boundary receives the
    // exact Task coordinates and accepted-candidate decision, with no Preview consent.
    for (const artifactPolicy of ["workspaceChanges", "projectOutput"]) {
      const f = fixture();
      const initial = await f.service().configure("project", undefined, authority);
      const workInput = { ...f.input(), ...(artifactPolicy === "projectOutput"
        ? { allowedOutputRoot: "/private/attempt/output" } : {}) };
      const work = await f.service().prepareSubmission(workInput);
      assert.equal(f.state.lastSeal.allowedOutputRoot, workInput.allowedOutputRoot);
      assert.equal(work.workItemId, workInput.workItemId);
      assert.equal(work.agentId, workInput.agentId);
      assert.deepEqual(work.git, workInput.git);
      assert.equal(f.state.publications, 0);
      assert.equal((await f.service().summary("project", "tenant")).headCommit, initial.headCommit,
        "a producing Task submission does not advance canonical HEAD");
      assert.deepEqual(await f.service().candidates("project", "tenant"), [work]);

      // Even when the Lead has accepted the producing Task, its sealed commit may
      // be used as an explicit work base without becoming the published revision.
      await f.service().validateContract("project", { ...work.git, baseCommit: work.commitSha }, "tenant");
      assert.equal(f.state.acceptanceReads.length, 0, "Git custody does not invent an administrative acceptance gate");
      assert.deepEqual(await f.service().prepareSubmission(workInput), work);
      assert.equal(f.state.publications, 0);
      assert.equal((await f.service().summary("project", "tenant")).headCommit, initial.headCommit);
      assert.deepEqual(f.events.events.map(({ aggregate }) => aggregate.type),
        ["project_workspace", "project_git_candidate"],
        "accepted work invents no integration, Preview, assignment or closure event");

      const integrationInput = f.input(f.integration(), "integration");
      f.state.accepted = false;
      await f.service().validateContract("project", integrationInput.git, "tenant");
      assert.equal(f.state.publications, 0);
      assert.equal((await f.service().summary("project", "tenant")).headCommit, initial.headCommit);
      f.state.accepted = true;
      const merged = await f.service().prepareSubmission(integrationInput);
      assert.equal(merged.workItemId, integrationInput.workItemId);
      assert.equal(merged.agentId, integrationInput.agentId);
      assert.deepEqual(merged.git, integrationInput.git);
      assert.deepEqual(merged.git.sourceCandidates, [{ candidateId: work.candidateId, commitSha: work.commitSha }]);
      assert.equal(merged.commitSha, sha("c"));
      assert.equal(f.state.publications, 1);
      assert.equal((await f.service().summary("project", "tenant")).headCommit, merged.commitSha);
      const publication = f.events.events.find(({ payload }) => payload.phase === "completed").payload.receipt;
      assert.equal(publication.candidateId, merged.candidateId);
      assert.equal(publication.targetRef, integrationInput.git.targetRef);
      assert.equal(publication.previousCommit, integrationInput.git.expectedTargetCommit);
      assert.equal(publication.commitSha, merged.commitSha);
      assert.deepEqual(f.events.events.map(({ aggregate }) => aggregate.type),
        ["project_workspace", "project_git_candidate", "project_git_candidate", "project_git_publication", "project_git_publication"],
        "publication journals only the addressed Git candidate and CAS, without inventing work or consent");
      const eventCount = f.events.events.length;
      await f.service().prepareSubmission(integrationInput);
      assert.equal(f.state.publications, 1);
      assert.equal(f.events.events.length, eventCount);
    }
  });

  await assertContractCase("FR-GIT-004: a lost publication receipt reconciles exact Git CAS after restart", async () => {
    const f = fixture();
    await f.service().configure("project", undefined, authority);
    await f.service().prepareSubmission(f.input());
    f.state.loseReceipt = true;
    await assert.rejects(f.service().prepareSubmission(f.input(f.integration(), "integration")), /INJECTED_RECEIPT_CRASH/);
    assert.equal(f.state.binding.currentCommit, sha("c"));
    const intents = f.events.events.filter((event) => event.payload.phase === "intent");
    assert.equal(intents.length, 1);
    await f.service().prepareSubmission(f.input(f.integration(), "integration"));
    assert.equal(f.state.publications, 2);
    const receipt = f.events.events.find((event) => event.payload.phase === "completed").payload.receipt;
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.commitSha, sha("c"));
    assert.equal(f.events.events.filter((event) => event.payload.phase === "intent").length, 1);
  });

  await assertContractCase("FR-GIT-003/004: stale authority, unsubmitted bases and changed targets never publish", async () => {
    const f = fixture();
    await f.service().configure("project", undefined, authority);
    await assert.rejects(f.service().prepareSubmission(f.input({ ...f.input().git, baseCommit: sha("e") })), /BASE_NOT_SUBMITTED/);
    await assert.rejects(f.service().prepareSubmission(f.input(f.integration(), "integration")), /CANDIDATE_NOT_SUBMITTED/);
    f.state.active = false;
    await assert.rejects(f.service().prepareSubmission(f.input()), /STALE_TASK/);
    assert.equal(f.state.seals, 0);
    f.state.active = true;
    f.state.onSeal = () => { f.state.active = false; };
    await assert.rejects(f.service().prepareSubmission(f.input()), /STALE_TASK/);
    assert.deepEqual(await f.service().candidates("project", "tenant"), []);
    assert.equal(f.state.publications, 0);

    // Authority may change while a legacy publication records its intent.
    for (const revokeAtPhase of ["candidate", "intent"]) {
      const race = fixture();
      await race.service().configure("project", undefined, authority);
      await race.service().prepareSubmission(race.input());
      const append = race.events.append.bind(race.events);
      race.events.append = async (request) => {
        const result = await append(request);
        if (revokeAtPhase === "candidate" && request.event.payload.candidate?.attemptId === "integration" ||
            revokeAtPhase === "intent" && request.event.payload.phase === "intent") race.state.active = false;
        return result;
      };
      await assert.rejects(race.service().prepareSubmission(race.input(race.integration(), "integration")), /STALE_TASK/);
      assert.equal(race.state.publications, 0);
      assert.equal(race.state.seals, 2);
      assert.equal(race.state.acceptanceReads.length, 0);
    }
  });
}
