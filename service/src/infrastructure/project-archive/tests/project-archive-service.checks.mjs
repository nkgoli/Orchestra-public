/**
 * ADR-353: the archive service's refusals and arrival changes, against testkit fakes for every store: a busy project
 * cannot leave, a tampered archive is refused, authority stays home, the code arrives in the human's clone, and a failed
 * import leaves nothing behind.
 */

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectCheckService, ProjectGitHubService, ProjectRegistryService, ProjectToolApproval, PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE } from "../../../../dist/application/index.js";
import { PROJECT_GITHUB_CONNECTION_SCHEMA } from "../../../../dist/domain/index.js";
import { ProjectArchiveService, contextSigningKeyId, readArchive, writeArchive } from "../../../../dist/infrastructure/index.js";
import {
  FakeContextSigningTrust, FakeEventStore, FakeProjectArchiveFiles, FakeProjectGitWorkspace, FakeUsageTelemetryStore,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const NOW = "2026-10-05T12:00:00.000Z";
const AUTHORITY = { tenantId: "local", subjectId: "local-user", actorId: "local-user", correlationId: "correlation:archive", classification: ["internal"] };
const sha = (value) => createHash("sha256").update(value).digest("hex");

const notGemini = (agent) => agent.runtimeKind !== "gemini-cli";

/** One installation built from fakes, with the real registry, checks and GitHub services over its event store. */
function machine(root, name, runnable = notGemini) {
  const events = new FakeEventStore();
  let sequence = 0;
  const ids = { nextId: () => `${name}-${++sequence}` };
  const clock = { now: () => NOW };
  const registry = new ProjectRegistryService({ events, clock, eventIds: ids });
  const checks = new ProjectCheckService({ tenantId: "local", events, now: clock.now, createId: ids.nextId, digest: sha, candidate: async () => undefined });
  const github = new ProjectGitHubService({ events, clock, ids, digest: sha });
  const git = new FakeProjectGitWorkspace();
  const files = new FakeProjectArchiveFiles();
  const usage = new FakeUsageTelemetryStore();
  const pair = generateKeyPairSync("ed25519");
  const signing = new FakeContextSigningTrust({ keyId: contextSigningKeyId(pair.publicKey), publicKey: pair.publicKey });
  let blockers = [];
  const archives = new ProjectArchiveService({ tenantId: "local", subjectId: "local-user", events, usage, files, git, signing, registry, checks, github,
    readiness: async () => blockers, runnable: async (agent) => runnable(agent), root: join(root, name), clock, ids });
  return { name, events, registry, checks, github, git, files, usage, signing, archives, root: join(root, name), block: (value) => { blockers = value; } };
}

/** A settled project on machine A: checks with a command, a GitHub connection, a measurement, a file and its custody. */
async function source(a) {
  const agent = (id, name, extra) => ({ id, name, role: "Engineer", color: "#8f82ff", ...extra });
  await a.registry.create({ expectedVersion: 0, idempotencyKey: "create", idempotencyFingerprint: "create",
    project: { id: "moving", name: "Moving day", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
      team: { manager: agent("lead", "Lead", { runtimeKind: "codex-cli" }), consultants: [
        agent("gem", "Gem", { runtimeKind: "gemini-cli", configuredModel: "gemini-2.5-pro" }),
        agent("astra", "Astra", { runtimeKind: "codex-cli", configuredModel: "gpt-6-astra", experimentalContextManagement: true }),
        agent("router", "Router", { runtimeKind: "openrouter-api", configuredModel: "openai/gpt-5", providerProfileId: "openrouter-work",
          executionBackendId: "acp-runtime" }),
      ] } } }, AUTHORITY);
  await a.git.prepareProject({ projectId: "moving", repositoryId: "repository:moving", repositoryGeneration: 1, sourceKind: "empty" });
  await a.checks.update("moving", { actor: { kind: "human", id: "local-user" }, correlationId: "c", idempotencyKey: "checks", expectedVersion: 0,
    settings: { commands: [{ name: "Unit tests", command: "npm test" }], holdMerge: true, timeoutMinutes: 10 } });
  await a.events.append({ idempotencyKey: "github", idempotencyFingerprint: "github", expectedVersion: 0, event: {
    id: "github-1", schema: PROJECT_GITHUB_CONNECTION_SCHEMA, tenantId: "local", aggregateType: "project_github_connection", aggregateId: "moving",
    projectId: "moving", occurredAt: NOW, actor: { kind: "human", id: "local-user" }, correlationId: "c", classification: ["internal"],
    payload: { connection: { projectId: "moving", version: 1, status: "connected", repository: { owner: "octo", name: "game" },
      credentialRef: "0f8fad5b-d9cb-469f-a165-70867728950e", vaultVersion: 1, defaultBranch: "main" } } } });
  a.usage.append({ id: "usage-1", tenantId: "local", projectId: "moving", taskId: null, attemptId: null, provider: "codex", model: "gpt-6",
    inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, totalTokens: 110, costUsd: "0.010000", costProvenance: "providerReported",
    totalDurationMs: null, loadDurationMs: null, promptEvalDurationMs: null, evalDurationMs: null, source: "provider_final", measuredAt: NOW, recordedAt: NOW });
  a.files.seed("moving", "inputs", "abc/notes.txt", "level one");
}

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-archive-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const refusal = (code) => (error) => error?.reasonCode === code;
const HEAD = "a".repeat(40);
/** The folder the human cloned the project's code into on the arriving machine. */
const CLONE = "/clones/moving";
const cloned = (m, root = CLONE, commits = [HEAD]) => m.git.setCheckout(root, { branches: { main: commits }, files: { "game.js": "console.log('level one');\n" } });
const into = (root) => () => root;

/** Rewrite one archive's entries and re-digest its manifest, as a crafted file would. */
async function repack(root, source, target, edit) {
  const extracted = await mkdtemp(join(root, "repack-"));
  const entries = await readArchive(source, extracted);
  const files = await Promise.all(entries.map(async ({ path }) => ({ path, bytes: edit(path, await readFile(join(extracted, ...path.split("/")))) })));
  const manifest = JSON.parse(files[0].bytes.toString("utf8"));
  manifest.entries = files.slice(1).map(({ path, bytes }) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));
  await writeArchive(target, [{ path: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest)) }, ...files.slice(1)]);
}

const editJson = (bytes, change) => Buffer.from(JSON.stringify(change(JSON.parse(bytes.toString("utf8")))));

/** Verify the export refusal, the preview, tamper refusal, arrival changes and cleanup after a failed restore. */
export async function verifyContract() {
  await assertContractCase("ADR-353: a busy project cannot leave; a settled one arrives with authority stripped and nothing replayed", async (t) => {
    const root = await scratch(t);
    const a = machine(root, "a"), b = machine(root, "b", (agent) => notGemini(agent) && agent.configuredModel !== "gpt-6-astra");
    await source(a);
    const target = join(root, "Moving day.orchestra-project");
    a.block([{ code: "PROJECT_ARCHIVE_TASKS_OPEN", count: 2 }]);
    await assert.rejects(a.archives.export("moving", target), (error) => error.reasonCode === "PROJECT_ARCHIVE_NOT_READY" &&
      error.statusCode === 409 && error.blockers[0].count === 2);
    a.block([]);
    const exported = await a.archives.export("moving", target);
    assert.deepEqual({ ...exported.counts, bytes: undefined }, { events: 2, tasks: 0, measurements: 1, files: 1, bytes: undefined },
      "the checks and GitHub records travel; the registry entry travels as project.json");
    assert.deepEqual(exported.repository, { branch: "main", commit: HEAD }, "the receipt names what to push; the code is not in the file");
    const extracted = join(root, "export-content"); await mkdir(extracted);
    assert.deepEqual((await readArchive(target, extracted)).map(({ path }) => path).filter((path) => !path.startsWith("files/")),
      ["manifest.json", "project.json", "repository.json", "history/events.jsonl", "history/usage.jsonl", "keys/context-signing.json"]);
    assert.deepEqual(await readdir(a.root), [], "export staging is removed");

    const preview = await b.archives.stageImport(target);
    assert.deepEqual(preview.arrival, { checksTurnedOff: ["Unit tests"], githubDisconnected: "octo/game",
      agentsNeedingSetup: [{ name: "Gem", runtimeKind: "gemini-cli", model: "gemini-2.5-pro" }, { name: "Astra", runtimeKind: "codex-cli", model: "gpt-6-astra" }] });
    assert.equal(preview.blocked, undefined);
    assert.deepEqual(preview.repository, { branch: "main", commit: HEAD });
    cloned(b);
    const receipt = await b.archives.commitImport(preview.importId, AUTHORITY, into(CLONE));
    assert.deepEqual(receipt.project, { id: "moving", name: "Moving day" });
    const team = receipt.registry.projects.find(({ id }) => id === "moving").team;
    assert.deepEqual(team.consultants.find(({ id }) => id === "gem"), { id: "gem", name: "Gem", role: "Consultant", color: "#8f82ff" },
      "an agent this machine cannot run arrives without a runtime; nothing runs on a substituted model");
    assert.deepEqual(team.consultants.find(({ id }) => id === "astra"), { id: "astra", name: "Astra", role: "Consultant", color: "#8f82ff" },
      "launch preferences that need the runtime leave with it, so the registry accepts the agent");
    const router = team.consultants.find(({ id }) => id === "router");
    assert.equal(router.providerProfileId, undefined, "a provider-profile binding never travels");
    assert.deepEqual([router.runtimeKind, router.configuredModel, router.executionBackendId], ["openrouter-api", "openai/gpt-5", "acp-runtime"]);
    assert.deepEqual((await b.checks.settings("moving")).settings.commands, [], "checks arrive turned off");
    assert.equal((await b.github.load({ tenantId: "local", projectId: "moving" })).status, "disconnected", "GitHub arrives disconnected");
    const history = b.events.events.filter((event) => event.projectFeed?.projectId === "moving");
    const arrivals = history.filter((event) => event.actor.id === "local-user" && event.occurredAt === NOW && event.correlationId === AUTHORITY.correlationId);
    assert.deepEqual(arrivals.map(({ aggregate }) => aggregate.type).sort(), ["project_github_connection", PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE].sort(),
      "the arrival changes are recorded as the importing human");
    assert.deepEqual(b.usage.records.map(({ id }) => id), ["usage-1"]);
    assert.deepEqual([...b.files.files("moving").keys()], ["inputs/abc/notes.txt"]);
    assert.deepEqual(b.signing.trusted, [a.signing.currentKey().keyId], "machine A's key verifies the records that came with the project");
    assert.deepEqual(await b.git.readProject("moving").then(({ mode, workspaceRoot, repositoryId }) => ({ mode, workspaceRoot, repositoryId })),
      { mode: "selected", workspaceRoot: CLONE, repositoryId: "repository:moving" }, "the project works in the human's clone, with its identity kept");
    assert.deepEqual(await readdir(b.root), [], "staging and the journal are removed");
  });

  await assertContractCase("NFR-SEC-001: local tool consent cannot travel, arrive in crafted history or revive through a deleted project", async (t) => {
    const root = await scratch(t);
    const a = machine(root, "a"), b = machine(root, "b");
    await source(a);
    const approval = new ProjectToolApproval({ events: a.events, now: () => NOW, nextId: () => "approval-1" });
    await approval.set("local", "moving", "local-user", { enabled: true, expectedVersion: 0, idempotencyKey: "allow" });
    const grant = a.events.events.at(-1);
    const takeover = new ProjectToolApproval({ events: a.events, now: () => NOW, nextId: () => "takeover-1", purpose: "managerTakeover" });
    await takeover.set("local", "moving", "local-user", { enabled: true, expectedVersion: 0, idempotencyKey: "allow" });
    const takeoverGrant = a.events.events.at(-1);
    const target = join(root, "original.orchestra-project");
    const exported = await a.archives.export("moving", target);
    assert.equal(exported.counts.events, 2, "only checks and GitHub travel");
    for (const event of [grant, takeoverGrant]) {
      const injected = join(root, event.id + ".orchestra-project");
      await repack(root, target, injected, (path, bytes) => path === "history/events.jsonl"
        ? Buffer.from(bytes.toString("utf8").replace(/^[^\n]+/u, JSON.stringify({ event, receipts: [] }))) : bytes);
      await assert.rejects(b.archives.stageImport(injected), refusal("PROJECT_ARCHIVE_HISTORY_INVALID"));
    }
    assert.equal(b.events.events.length, 0);

    // A tombstone alone blocks reusing this ID even with no feed or repository left on the receiving installation.
    await b.registry.create({ expectedVersion: 0, idempotencyKey: "create", idempotencyFingerprint: "create",
      project: { id: "moving", name: "Earlier project", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1, team: { consultants: [] } } }, AUTHORITY);
    await b.registry.delete({ projectId: "moving", expectedVersion: 1, expectedProjectRevision: 1,
      idempotencyKey: "delete", idempotencyFingerprint: sha("delete") }, AUTHORITY);
    const preview = await b.archives.stageImport(target);
    assert.equal(preview.blocked, "PROJECT_ARCHIVE_PROJECT_KNOWN");
    await assert.rejects(b.archives.commitImport(preview.importId, AUTHORITY, into(CLONE)), refusal("PROJECT_ARCHIVE_PROJECT_KNOWN"));
    await b.archives.discardImport(preview.importId);
  });

  await assertContractCase("ADR-353/NFR-SEC-001: a tampered archive is refused before anything is interpreted", async (t) => {
    const root = await scratch(t);
    const a = machine(root, "a"), b = machine(root, "b");
    await source(a);
    const target = join(root, "original.orchestra-project");
    await a.archives.export("moving", target);
    const extracted = join(root, "extracted");
    await mkdir(extracted);
    const entries = await readArchive(target, extracted);
    const tampered = join(root, "tampered.orchestra-project");
    await writeArchive(tampered, await Promise.all(entries.map(async ({ path }) => {
      const bytes = await readFile(join(extracted, ...path.split("/")));
      return { path, bytes: path === "project.json" ? Buffer.from(bytes.toString("utf8").replace("Moving day", "Moving dax")) : bytes };
    })));
    await assert.rejects(b.archives.stageImport(tampered), refusal("PROJECT_ARCHIVE_DIGEST_MISMATCH"));
    assert.deepEqual(await readdir(b.root), [], "the quarantine is removed");
    // Re-digested by hand: each part is checked for what it says, not only for matching its manifest.
    const renamed = join(root, "renamed.orchestra-project");
    await repack(root, target, renamed, (path, bytes) => path === "project.json" ? editJson(bytes, (project) => ({ ...project, name: "Someone else" })) : bytes);
    await assert.rejects(b.archives.stageImport(renamed), refusal("PROJECT_ARCHIVE_PROJECT_MISMATCH"));
    const unregistrable = join(root, "unregistrable.orchestra-project");
    await repack(root, target, unregistrable, (path, bytes) => path === "project.json" ? editJson(bytes, (project) => ({ ...project,
      team: { ...project.team, consultants: project.team.consultants.map((agent) => ({ ...agent, color: "red" })) } })) : bytes);
    await assert.rejects(b.archives.stageImport(unregistrable), refusal("PROJECT_ARCHIVE_PROJECT_INVALID"), "the registry's own rules apply before anything is restored");
    assert.deepEqual(await readdir(b.root), [], "every refused quarantine is removed");
    await assert.rejects(b.archives.commitImport("project-import:unknown", AUTHORITY, into(CLONE)), refusal("PROJECT_ARCHIVE_IMPORT_EXPIRED"));
  });

  await assertContractCase("ADR-353: a folder that cannot hold the code leaves no files, custody, history or journal, and the same preview then arrives", async (t) => {
    const root = await scratch(t);
    const a = machine(root, "a"), c = machine(root, "c");
    await source(a);
    const target = join(root, "Moving day.orchestra-project");
    await a.archives.export("moving", target);
    const preview = await c.archives.stageImport(target);
    const nothingLeft = async () => {
      assert.equal(await c.files.occupied("moving"), false);
      assert.equal(await c.git.readProject("moving"), undefined);
      assert.equal(c.events.events.some((event) => event.projectFeed?.projectId === "moving"), false);
      assert.deepEqual(c.usage.records, []);
      assert.deepEqual((await readdir(c.root)).filter((name) => name.startsWith("journal-")), []);
    };
    await assert.rejects(c.archives.commitImport(preview.importId, AUTHORITY, into("/plain")), refusal("PROJECT_GIT_ARCHIVE_NOT_GIT"));
    await nothingLeft();
    cloned(c, "/clones/stale", ["b".repeat(40)]);
    await assert.rejects(c.archives.commitImport(preview.importId, AUTHORITY, into("/clones/stale")), refusal("PROJECT_GIT_ARCHIVE_COMMIT_MISSING"));
    await nothingLeft();
    await c.registry.create({ expectedVersion: 0, idempotencyKey: "other", idempotencyFingerprint: "other", project: { id: "other", name: "Other",
      organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1, team: { consultants: [] } } }, AUTHORITY);
    await c.git.prepareProject({ projectId: "other", repositoryId: "repository:other", repositoryGeneration: 1, sourceKind: "git", sourceRoot: CLONE, workspaceRoot: CLONE });
    await assert.rejects(c.archives.commitImport(preview.importId, AUTHORITY, into(CLONE)), refusal("PROJECT_ARCHIVE_FOLDER_IN_USE"),
      "a folder another project works in cannot also hold this one");
    await nothingLeft();
    c.git.failNext("adoptProjectRepository", "PROJECT_GIT_SOURCE_HISTORY_UNSUPPORTED");
    cloned(c, "/clones/shallow");
    await assert.rejects(c.archives.commitImport(preview.importId, AUTHORITY, into("/clones/shallow")), refusal("PROJECT_GIT_ARCHIVE_HISTORY_UNSUPPORTED"));
    await nothingLeft();
    cloned(c, "/clones/fresh", [HEAD, "c".repeat(40)]);
    assert.deepEqual((await c.archives.commitImport(preview.importId, AUTHORITY, into("/clones/fresh"))).project, { id: "moving", name: "Moving day" },
      "after a refusal the same preview arrives once a folder holds the code");
    assert.equal((await c.git.readProject("moving")).currentCommit, "c".repeat(40), "a clone that moved on keeps its newer commits"); 
    const known = await c.archives.stageImport(target);
    assert.equal(known.blocked, "PROJECT_ARCHIVE_PROJECT_KNOWN");
    await c.archives.discardImport(known.importId);
    await c.archives.recover(AUTHORITY);
    assert.deepEqual(await readdir(c.root), []);
  });
}
