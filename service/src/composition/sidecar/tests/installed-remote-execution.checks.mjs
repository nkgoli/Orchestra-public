// Verifies installed remote execution routing, capabilities, and result boundaries.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect, Server as TcpServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstalledRemoteExecutionCoordinator } from "../../../../dist/composition/sidecar/installed-remote-execution.js";
import { STANDARD_SINGLE_FILE_BYTES } from "../../../../dist/domain/index.js";
import {
  Ed25519RemoteProjectCryptography,
  FileRemoteWorkerCatalog,
  FilesystemRemoteWorkerResultWorkspace,
  RemoteOriginResultReceiver,
  RemoteWorkerResultSealer,
  SecureTcpRemoteAgentBackendTransport,
  loadOrCreateRemoteSigningIdentity,
} from "../../../../dist/infrastructure/remote/index.js";
import {
  FakeAgentBackend,
  agentTaskManifest,
  FakeRemotePairingCredentialStore,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  const credentialStores = new Map();

  // Opens a coordinator while retaining pairing credentials across fixture restarts.
  function openCoordinator(root, options = {}) {
    let credentials = credentialStores.get(root);
    if (credentials === undefined) {
      credentials = new FakeRemotePairingCredentialStore();
      credentialStores.set(root, credentials);
    }
    return InstalledRemoteExecutionCoordinator.open(root, {
      ...options,
      credentials,
    });
  }

  // Builds an installed ACP runtime with observable remote-route lifecycle hooks.
  function fakeInstalledRuntime(label, qualification = {
    qualified: true,
    reasonCode: "REMOTE_SHARE_QUALIFIED",
  }, version = "test") {
    const capability = remoteCapability(label, version);
    const backend = new FakeAgentBackend({
      backendId: "acp-runtime",
      capabilities: [capability],
    });
    const workerBackends = [];
    const addedRoutes = new Map();
    const removedRoutes = [];
    const qualificationCalls = [];
    let readinessRefreshes = 0;
    const observation = {
      runtimeKind: "codex-cli",
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
      displayName: `Codex ${label}`,
      state: "available",
      reason: "authenticated",
      version: "test",
    };
    const runtime = {
      backendId: "acp-runtime",
      backend,
      readiness: {
        snapshot: () => [observation],
        refresh: async () => { readinessRefreshes += 1; return [observation]; },
      },
      profile: () => undefined,

      // Records and returns the configured capability qualification outcome.
      async qualifyRemoteSharing(capabilityId) {
        qualificationCalls.push(capabilityId);
        return {
          capabilityId,
          ...qualification,
        };
      },

      // Creates the worker-facing backend restricted to the qualified capability.
      remoteWorkerBackend(backendId, allowedCapabilityIds) {
        assert.deepEqual(allowedCapabilityIds, [capability.capabilityId]);
        const remote = new FakeAgentBackend({
          backendId,
          capabilities: [{ ...capability, backendId }],
        });
        let closed = false;
        remote.closeAll = async () => { closed = true; };
        remote.wasClosed = () => closed;
        workerBackends.push(remote);
        return remote;
      },

      // Publishes an enrolled worker route into the installed runtime.
      addRemoteRoute(route) {
        addedRoutes.set(route.executionBackendId, route);
      },

      // Removes a worker route and records the revocation.
      async removeRemoteRoute(executionBackendId) {
        removedRoutes.push(executionBackendId);
        addedRoutes.delete(executionBackendId);
      },

      // Closes every remote backend created by this installed runtime.
      async close() {
        await Promise.all(workerBackends.map((remote) => remote.closeAll()));
      },
    };
    return {
      runtime,
      addedRoutes,
      removedRoutes,
      closedWorkerBackends: () => workerBackends.filter((remote) => remote.wasClosed()).length,
      qualificationCalls: () => [...qualificationCalls],
      readinessRefreshes: () => readinessRefreshes,
    };
  }

  // Replays sealed worker output through the real origin result receiver.
  async function diagnoseResultBoundary({ root, route, enrolled, originWorkspace, originOutput }) {
    const remoteRoot = join(root, "origin", "remote-execution");
    const provisionRoot = join(remoteRoot, "origin-provision");
    const [workerDirectory] = await readdir(provisionRoot);
    const [recordName] = await readdir(join(provisionRoot, workerDirectory));
    const state = JSON.parse(await readFile(join(provisionRoot, workerDirectory, recordName), "utf8"));
    const catalog = new FileRemoteWorkerCatalog(remoteRoot);
    const endpoint = await catalog.loadEndpoint({ organizationId: "local", nodeId: enrolled.nodeId });
    assert.ok(endpoint);
    const originIdentity = await loadOrCreateRemoteSigningIdentity(join(remoteRoot, "origin-signing.json"));
    const workerIdentity = await loadOrCreateRemoteSigningIdentity(join(root, "worker", "remote-execution", "worker-signing.json"));
    const cryptography = new Ed25519RemoteProjectCryptography({
      privateKeyPem: workerIdentity.privateKeyPem,
      publicKeys: [workerIdentity.publicKeyPem, originIdentity.publicKeyPem],
    });
    const workspace = new FilesystemRemoteWorkerResultWorkspace({
      executionRoot: join(root, "diagnostic-worker"),
      cryptography,
      maximumFileCount: 4_096,
      maximumFileBytes: STANDARD_SINGLE_FILE_BYTES,
    });
    const materialized = await workspace.materializeProjectPackage({
      organizationId: state.grant.organizationId,
      projectId: state.grant.projectId,
      attemptId: state.grant.attemptId,
      grant: state.grant,
      projectPackage: state.projectPackage,
      files: await Promise.all(state.projectPackage.entries.map(async (entry) => ({
        normalizedRelativePath: entry.normalizedRelativePath,
        bytes: new Uint8Array(await readFile(join(originWorkspace, ...entry.normalizedRelativePath.split("/")))),
        executable: entry.executable,
        classification: entry.classification,
      }))),
    });
    await writeFile(join(materialized.workspacePath, "source.txt"), "after remote edit\n", "utf8");
    await mkdir(join(materialized.workspacePath, "output"), { recursive: true });
    await writeFile(join(materialized.workspacePath, "output", "index.html"), "<h1>Remote result</h1>\n", "utf8");
    const sealer = new RemoteWorkerResultSealer({ workspace, cryptography });
    await sealer.registerWorkspace({ route: state.route, grant: state.grant, projectPackage: state.projectPackage });
    const summary = "Remote worker completed the exact assigned task.";
    const collection = await sealer.collect({
      route: state.route,
      request: {
        attemptId: state.grant.attemptId,
        manifestId: `result:${state.grant.attemptId}:diagnostic`,
        taskNotificationMessageId: "remote-notification:diagnostic",
        chunkByteLimit: 1024 * 1024,
        checkpointId: null,
        outputSummarySha256: cryptography.digest(summary),
        checkRefs: [],
        evidenceRefs: [],
        artifactRefs: [],
        workerCommitSha: null,
      },
    });
    const receiver = new RemoteOriginResultReceiver({
      stateRoot: join(remoteRoot, "diagnostic-results"),
      cryptography: new Ed25519RemoteProjectCryptography({
        privateKeyPem: originIdentity.privateKeyPem,
        publicKeys: [originIdentity.publicKeyPem, endpoint.workerSigningPublicKeyPem],
      }),
    });
    const diagnosticOrigin = join(root, "diagnostic-origin");
    const diagnosticOutput = join(root, "diagnostic-output");
    await mkdir(diagnosticOrigin, { recursive: true });
    await mkdir(diagnosticOutput, { recursive: true });
    await writeFile(
      join(diagnosticOrigin, "source.txt"),
      await readFile(join(originWorkspace, "source.txt")),
    );
    await receiver.receive({
      route: state.route,
      grant: state.grant,
      projectPackage: state.projectPackage,
      originWorkspacePath: diagnosticOrigin,
      originOutputPath: diagnosticOutput,
      collection,
    });
    assert.equal(await readFile(join(diagnosticOrigin, "source.txt"), "utf8"), "after remote edit\n");
    assert.equal(await readFile(join(diagnosticOutput, "index.html"), "utf8"), "<h1>Remote result</h1>\n");
  }

  // Describes the exact ACP capability advertised to a remote worker.
  function remoteCapability(label, version = "test") {
    return {
      capabilityId: `remote-codex-${label}`,
      backendId: "acp-runtime",
      runtime: { family: "externalHarness", runtimeId: "codex", version },
      modelId: null,
      observedAt: "2026-08-27T00:00:00.000Z",
      contextWindowTokens: null,
      tools: [],
      permissions: ["workspaceRead", "workspaceWrite"],
      approvalModes: ["never"],
      workspace: { access: "readWrite", isolatedWorktree: true },
      supports: {
        send: true,
        cancel: true,
        resume: true,
        toolEvents: true,
        approvals: false,
        usage: true,
        artifacts: true,
      },
      readiness: "ready",
      quality: "certified",
    };
  }

  // Builds a remote session with explicit context, authority, and bridge coordinates.
  function sessionConfig({
    originWorkspace,
    originOutput,
    bridge,
    route,
    coordinates,
    attemptId = "attempt-remote-1",
    contextMode = "fullProject",
    packagePaths,
  }) {
    return {
      profile: {
        runtimeKind: "codex-cli",
        program: "codex",
        target: {
          runtimeKind: "codex-cli",
          packageOrBinaryVersion: "test",
          configurationDigest: "test",
          configuredModel: "user-configured",
        },
      },
      cwd: originWorkspace,
      additionalWritableDirectories: [originOutput],
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: bridge.url,
        ORCHESTRA_AGENT_BRIDGE_TOKEN: bridge.token,
      },
      role: "consultant",
      sandbox: "workspace-write",
      executionBackendId: route.executionBackendId,
      authority: {
        tenantId: "local",
        projectId: "project-remote-1",
        logicalAgentId: "agent-remote-c1",
        taskId: "task-remote-1",
        attemptId,
        workReceiptId: "receipt-remote-1",
        correlationId: "correlation-remote-1",
      },
      remoteExecution: {
        ...coordinates,
        contextMode,
        contextModeReasonRef: `manager:${contextMode}-needed`,
        ...(packagePaths === undefined ? {} : { packagePaths }),
        readPaths: contextMode === "fullProject" ? ["."] : ["source.txt"],
        writePaths: contextMode === "fullProject" ? ["."] : ["source.txt", "output"],
        baseRevision: "origin-revision-1",
        selectionExplanation: "The Project Lead selected the enrolled worker and full context.",
        policyVersion: "remote-project-context.v1",
      },
    };
  }

  // Starts a loopback bridge that records authenticated worker callbacks.
  async function originBridge() {
    const token = "origin-bridge-session-token-123456789";
    const requests = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({
          path: request.url,
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/json");
        response.end('{"accepted":true}');
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
      url: `http://127.0.0.1:${address.port}`,
      token,
      requests,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  await assertContractCase("FR-REMOTE-001/003/009: installed discovery projects anonymous observations and rotates its local identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-nearby-"));
    let closed = 0;
    const discovery = {

      // Represents an already available discovery adapter.
      async start() {},

      // Returns one anonymous nearby-worker observation.
      async scan() {
        return [{
          discoveryId: "22222222bbbb",
          address: "192.168.1.20",
          lastSeenAt: "2026-08-28T12:00:00.000Z",
        }];
      },

      // Records discovery shutdown for coordinator ownership assertions.
      async close() { closed += 1; },
    };
    const coordinator = await openCoordinator(root, {
      nearbyDiscovery: discovery,
    });
    const first = await coordinator.scanNearbyWorkers();
    assert.match(first.localDiscoveryId, /^[a-f0-9]{12}$/u);
    assert.deepEqual(first.nearby, [{
      discoveryId: "22222222bbbb",
      displayName: "Orchestra computer BBBB",
      address: "192.168.1.20",
      lastSeenAt: "2026-08-28T12:00:00.000Z",
    }]);
    await coordinator.stopSharing();
    const second = await coordinator.scanNearbyWorkers();
    assert.notEqual(second.localDiscoveryId, first.localDiscoveryId);
    await coordinator.close();
    assert.equal(closed, 1);
  });

  await assertContractCase("FR-REMOTE-001/008: an installation advertises only exact agent capabilities it qualifies", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-qualification-"));
    const coordinator = await openCoordinator(root);
    const runtime = fakeInstalledRuntime("qualification");
    assert.deepEqual(coordinator.startupRuntimeKinds(), [], "ordinary launch does not admit providers for disabled sharing");
    await coordinator.attachRuntime(runtime.runtime);
    t.after(async () => Promise.allSettled([coordinator.close(), runtime.runtime.close()]));

    assert.equal((await coordinator.sharingProfiles())[0]?.qualificationStatus, "qualificationRequired");
    assert.equal(runtime.readinessRefreshes(), 0, "ADR-301: reading remote sharing must not discover providers");
    const document = JSON.parse(Buffer.from(
      await coordinator.pairingCode("127.0.0.1"),
      "base64url",
    ).toString("utf8"));
    assert.equal(runtime.qualificationCalls().length, 1);
    assert.deepEqual(
      document.runtimeProfiles.map(({ capabilityId }) => capabilityId),
      runtime.qualificationCalls(),
    );
    assert.equal((await coordinator.sharingProfiles())[0]?.qualificationStatus, "qualified");

    await coordinator.pairingCode("127.0.0.1");
    assert.equal(runtime.qualificationCalls().length, 1, "current exact qualification is reused");
    assert.deepEqual(coordinator.startupRuntimeKinds(), ["codex-cli"], "enabled sharing retains only its exact qualified provider");
    await coordinator.close();
    const restored = await openCoordinator(root);
    assert.deepEqual(restored.startupRuntimeKinds(), ["codex-cli"]);
    await restored.close();
    const qualificationPath = join(root, "remote-execution", "remote-sharing-qualifications.json");
    const saved = await readFile(qualificationPath, "utf8");
    const withRetired = JSON.parse(saved);
    withRetired.records.push({ ...withRetired.records[0], capabilityId: "retired-gemini", runtimeKind: "gemini-cli" });
    await writeFile(qualificationPath, JSON.stringify(withRetired));
    const retired = await openCoordinator(root);
    assert.deepEqual(retired.startupRuntimeKinds(), ["codex-cli"], "ADR-399: a retired runtime's qualification is dropped and the others stay");
    await retired.close();
    await writeFile(qualificationPath, saved);
    const legacy = JSON.parse(await readFile(qualificationPath, "utf8"));
    for (const record of legacy.records) delete record.runtimeKind;
    await writeFile(qualificationPath, JSON.stringify(legacy));
    const migrated = await openCoordinator(root);
    assert.deepEqual([...migrated.startupRuntimeKinds()].sort(), ["codex-cli", "claude-code-cli", "github-copilot-cli",
      "muse-code-cli", "ollama-local"].sort(),
      "legacy enabled sharing discovers the supported catalog until exact receipts are restored");
    await migrated.attachRuntime(runtime.runtime);
    assert.deepEqual(migrated.startupRuntimeKinds(), ["codex-cli"], "matching legacy receipts migrate to the exact kind");
    await migrated.stopSharing();
    assert.deepEqual(migrated.startupRuntimeKinds(), [], "disabled sharing cannot cause provider discovery");
    await migrated.close();
  });

  await assertContractCase("FR-REMOTE-001/008: a failed agent qualification remains local and cannot be paired", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-disqualified-"));
    const coordinator = await openCoordinator(root);
    const runtime = fakeInstalledRuntime("disqualified", {
      qualified: false,
      reasonCode: "REMOTE_SHARE_QUALIFICATION_RESPONSE_INVALID",
    });
    await coordinator.attachRuntime(runtime.runtime);
    t.after(async () => Promise.allSettled([coordinator.close(), runtime.runtime.close()]));

    await assert.rejects(coordinator.pairingCode("127.0.0.1"), {
      message: "REMOTE_WORKER_HAS_NO_QUALIFIED_RUNTIMES",
    });
    const [profile] = await coordinator.sharingProfiles();
    assert.equal(profile?.qualificationStatus, "failed");
    assert.equal(profile?.reasonCode, "REMOTE_SHARE_QUALIFICATION_RESPONSE_INVALID");
  });

  await assertContractCase("FR-REMOTE-001/008: a runtime identity change invalidates this installation's prior pass", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-stale-"));
    let coordinator = await openCoordinator(root);
    let runtime = fakeInstalledRuntime("stale", undefined, "test-v1");
    await coordinator.attachRuntime(runtime.runtime);
    await coordinator.pairingCode("127.0.0.1");
    await coordinator.close();
    await runtime.runtime.close();

    coordinator = await openCoordinator(root);
    runtime = fakeInstalledRuntime("stale", undefined, "test-v2");
    await coordinator.attachRuntime(runtime.runtime);
    const [profile] = await coordinator.sharingProfiles();
    assert.equal(profile?.qualificationStatus, "stale");
    assert.equal(runtime.qualificationCalls().length, 0);
    await coordinator.close();
    await runtime.runtime.close();
  });

  await assertContractCase("FR-REMOTE-008: startup scrubs the legacy worker invitation secret and invalidates old codes", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-legacy-invitation-"));
    const remoteRoot = join(root, "remote-execution");
    await mkdir(remoteRoot, { recursive: true });
    const legacySecret = Buffer.alloc(32, 13).toString("base64");
    await writeFile(join(remoteRoot, "worker-invitation.json"), JSON.stringify({
      schemaVersion: 1,
      nodeId: "worker:legacy",
      displayName: "Legacy worker",
      workerPeerId: "worker-peer:legacy",
      originPeerId: "origin-peer:legacy",
      sharedSecretBase64: legacySecret,
      listenPort: 49_812,
      enabled: true,
      createdAt: "2026-08-28T12:00:00.000Z",
    }), "utf8");

    const coordinator = await openCoordinator(root);
    const migratedBytes = await readFile(join(remoteRoot, "worker-invitation.json"), "utf8");
    const migrated = JSON.parse(migratedBytes);
    assert.equal(migrated.schemaVersion, 2);
    assert.equal(migrated.enabled, false);
    assert.equal(migrated.listenPort, 0);
    assert.equal(migratedBytes.includes(legacySecret), false);
    assert.equal(migratedBytes.includes("sharedSecret"), false);
    await coordinator.close();
  });

  await assertContractCase("FR-REMOTE-008: each paired origin receives a distinct native credential and exact revocation deletes only its handle", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-origin-credentials-"));
    const workerRoot = join(root, "worker");
    const originARoot = join(root, "origin-a");
    const originBRoot = join(root, "origin-b");
    const worker = await openCoordinator(workerRoot);
    const originA = await openCoordinator(originARoot);
    const originB = await openCoordinator(originBRoot);
    const workerRuntime = fakeInstalledRuntime("credential-worker");
    const originARuntime = fakeInstalledRuntime("credential-origin-a");
    const originBRuntime = fakeInstalledRuntime("credential-origin-b");
    await worker.attachRuntime(workerRuntime.runtime);
    await originA.attachRuntime(originARuntime.runtime);
    await originB.attachRuntime(originBRuntime.runtime);
    t.after(async () => Promise.allSettled([
      worker.close(),
      originA.close(),
      originB.close(),
      workerRuntime.runtime.close(),
      originARuntime.runtime.close(),
      originBRuntime.runtime.close(),
    ]));

    const codeA = await worker.pairingCode("127.0.0.1");
    const codeB = await worker.pairingCode("127.0.0.1");
    const documentA = JSON.parse(Buffer.from(codeA, "base64url").toString("utf8"));
    const documentB = JSON.parse(Buffer.from(codeB, "base64url").toString("utf8"));
    assert.notEqual(documentA.credentialId, documentB.credentialId);
    assert.notEqual(documentA.sharedSecretBase64, documentB.sharedSecretBase64);
    assert.equal(Buffer.from(documentA.sharedSecretBase64, "base64").includes(0), false);
    assert.equal(Buffer.from(documentB.sharedSecretBase64, "base64").includes(0), false);

    const enrolledA = await originA.importAndApprove(codeA);
    await assert.rejects(
      originB.importAndApprove(codeA),
      /REMOTE_AGENT_CONNECTION_CLOSED|REMOTE_AGENT_AUTHENTICATION_FAILED/u,
      "a credential already bound to one stable origin cannot be replayed by another",
    );
    const enrolledB = await originB.importAndApprove(codeB);
    assert.equal(enrolledA.nodeId, enrolledB.nodeId);
    const replacementCodeA = await worker.pairingCode("127.0.0.1");
    const replacementDocumentA = JSON.parse(
      Buffer.from(replacementCodeA, "base64url").toString("utf8"),
    );
    await originA.importAndApprove(replacementCodeA);
    const workerStateBytes = await readFile(
      join(workerRoot, "remote-execution", "worker-pairing-credentials.json"),
      "utf8",
    );
    const workerState = JSON.parse(workerStateBytes);
    assert.deepEqual(workerState.records.map(({ state }) => state), ["enrolled", "enrolled"]);
    assert.deepEqual(
      new Set(workerState.records.map(({ credentialId }) => credentialId)),
      new Set([documentB.credentialId, replacementDocumentA.credentialId]),
    );
    assert.equal(
      workerState.records.some(({ credentialId }) => credentialId === documentA.credentialId),
      false,
      "re-pairing the same stable origin deletes its previous credential",
    );
    assert.equal(
      new Set(workerState.records.map(({ originPeerId }) => originPeerId)).size,
      2,
    );
    assert.equal(new Set(workerState.records.map(({ credentialRef }) => credentialRef)).size, 2);
    assert.equal(workerStateBytes.includes("sharedSecret"), false);
    assert.equal(workerStateBytes.includes(documentA.sharedSecretBase64), false);
    assert.equal(workerStateBytes.includes(documentB.sharedSecretBase64), false);
    assert.equal(workerStateBytes.includes(replacementDocumentA.sharedSecretBase64), false);
    for (const originRoot of [originARoot, originBRoot]) {
      const catalogBytes = await readFile(
        join(originRoot, "remote-execution", "remote-workers.json"),
        "utf8",
      );
      assert.equal(catalogBytes.includes("credentialRef"), true);
      assert.equal(catalogBytes.includes("sharedSecret"), false);
    }

    assert.equal(credentialStores.get(workerRoot).size(), 2);
    assert.equal(credentialStores.get(originARoot).size(), 1);
    assert.equal(credentialStores.get(originBRoot).size(), 1);
    const originARoute = originA.initialRemoteRoutes()[0];
    credentialStores.get(originARoot).failNext("delete");
    await assert.rejects(originA.revoke(enrolledA.nodeId), {
      message: "CREDENTIAL_STORE_FAILURE",
    });
    assert.equal(credentialStores.get(originARoot).size(), 1);
    await assert.rejects(originARoute.backend.health());
    await originA.revoke(enrolledA.nodeId);
    assert.equal(credentialStores.get(originARoot).size(), 0);
    assert.equal(credentialStores.get(originBRoot).size(), 1);
    assert.equal((await originB.initialRemoteRoutes()[0].backend.health()).status, "ready");
  });

  await assertContractCase("FR-REMOTE-002/004/007: installed computers pair, transfer a full project, return output, and revoke without fallback", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-e2e-"));
    const worker = await openCoordinator(join(root, "worker"));
    const origin = await openCoordinator(join(root, "origin"));
    const workerRuntime = fakeInstalledRuntime("worker");
    const originRuntime = fakeInstalledRuntime("origin");
    await worker.attachRuntime(workerRuntime.runtime);
    await origin.attachRuntime(originRuntime.runtime);
    t.after(async () => {
      await Promise.allSettled([
        worker.close(),
        origin.close(),
        workerRuntime.runtime.close(),
        originRuntime.runtime.close(),
      ]);
    });

    const ipv6Document = JSON.parse(Buffer.from(
      await worker.pairingCode("[::1]"),
      "base64url",
    ).toString("utf8"));
    assert.equal(ipv6Document.host, "::1");
    await assert.rejects(worker.pairingCode("invalid..host"), {
      message: "REMOTE_PAIRING_HOST_INVALID",
    });
    const code = await worker.pairingCode("127.0.0.1");
    const enrolled = await origin.importAndApprove(code);
    assert.equal(enrolled.enrollmentStatus, "enrolled");
    const route = origin.initialRemoteRoutes()[0];
    assert.ok(route);
    const coordinates = origin.executionCoordinates(route.executionBackendId);
    assert.ok(coordinates);
    assert.equal(coordinates.workerNodeId, enrolled.nodeId);
    assert.equal(originRuntime.addedRoutes.has(route.executionBackendId), true);

    const originWorkspace = join(root, "origin-project");
    const originOutput = join(root, "origin-output");
    await mkdir(originWorkspace, { recursive: true });
    await mkdir(originOutput, { recursive: true });
    await writeFile(join(originWorkspace, "source.txt"), "before\n", "utf8");
    await writeFile(join(originWorkspace, "unselected.txt"), "full context only\n", "utf8");
    // P10RELIABILITY-01: a file past the former 16 MiB cap reaches the worker, as it would a local checkout.
    await mkdir(join(originWorkspace, "assets"), { recursive: true });
    await writeFile(join(originWorkspace, "assets", "theme.ogg"), Buffer.alloc(20 * 1024 * 1024, 7));
    const bridge = await originBridge();
    t.after(() => bridge.close());

    const config = sessionConfig({
      originWorkspace,
      originOutput,
      bridge,
      route,
      coordinates,
    });
    const provisioned = await route.provision(config);
    assert.notEqual(provisioned.cwd, originWorkspace);
    assert.equal(await readFile(join(provisioned.cwd, "source.txt"), "utf8"), "before\n");
    assert.equal(await readFile(join(provisioned.cwd, "unselected.txt"), "utf8"), "full context only\n");
    assert.equal((await stat(join(provisioned.cwd, "assets", "theme.ogg"))).size, 20 * 1024 * 1024);
    // A second paired origin cannot reuse a known active route or replay its signed workspace grant.
    const remoteRoot = join(root, "origin", "remote-execution"), provisionRoot = join(remoteRoot, "origin-provision");
    const [workerDirectory] = await readdir(provisionRoot);
    const [recordName] = await readdir(join(provisionRoot, workerDirectory));
    const saved = JSON.parse(await readFile(join(provisionRoot, workerDirectory, recordName), "utf8"));
    const identity = await loadOrCreateRemoteSigningIdentity(join(remoteRoot, "origin-signing.json"));
    const ownPairing = JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
    const foreignPairing = JSON.parse(Buffer.from(await worker.pairingCode("127.0.0.1"), "base64url").toString("utf8"));
    const transport = (pairing, originPeerId) => new SecureTcpRemoteAgentBackendTransport({ resolve: async () => ({
      host: pairing.host, port: pairing.port, workerPeerId: pairing.workerPeerId, originPeerId,
      credentialId: pairing.credentialId, sharedSecret: Buffer.from(pairing.sharedSecretBase64, "base64"),
    }) });
    const ownerTransport = transport(ownPairing, "origin-peer:" + identity.keyId);
    const foreignTransport = transport(foreignPairing, "origin-peer:other");
    const invoke = (client, command) => client.invoke({ route: saved.route, commandId: "security-check", idempotencyKey: "security-check", command });
    assert.equal((await invoke(foreignTransport, { kind: "health" })).code, "SESSION_CLOSED");
    await assert.rejects(foreignTransport.releaseWorkspace(saved.route), { code: "SESSION_CLOSED" });
    await assert.rejects(foreignTransport.provisionWorkspace({
      route: saved.route, grant: saved.grant, projectPackage: saved.projectPackage,
      originSigningPublicKeyPem: identity.publicKeyPem,
      files: await Promise.all(saved.projectPackage.entries.map(async entry => ({
        normalizedRelativePath: entry.normalizedRelativePath, bytes: new Uint8Array(await readFile(join(originWorkspace, entry.normalizedRelativePath))),
        executable: entry.executable, classification: entry.classification,
      }))),
    }), { code: "SESSION_CLOSED" });
    const manifest = agentTaskManifest(); manifest.workspace.attemptId = saved.grant.attemptId;
    const task = { requestId: "security-start", idempotencyKey: "security-start", capabilityId: saved.route.capabilityId,
      binding: { tenantId: "local", projectId: saved.grant.projectId, taskId: saved.grant.taskId, attemptId: saved.grant.attemptId, workReceiptId: "receipt-remote-1" },
      receipt: { contextReceiptId: manifest.contextReceiptId, correlationId: "security", causationId: "security" }, manifest,
      instruction: "fixture", instructionDigest: "sha256:" + "a".repeat(64) };
    const wrongTask = structuredClone(task); wrongTask.binding.taskId = "other-task";
    assert.equal((await invoke(ownerTransport, { kind: "start", request: wrongTask })).code, "SESSION_CLOSED");
    const started = await invoke(ownerTransport, { kind: "start", request: task });
    assert.equal(started.kind, "session");
    assert.equal((await invoke(foreignTransport, { kind: "cancel", sessionId: started.session.sessionId })).code, "SESSION_CLOSED");
    assert.equal((await invoke(ownerTransport, { kind: "resume", sessionId: started.session.sessionId })).kind, "session");

    await writeFile(join(provisioned.cwd, "source.txt"), "after remote edit\n", "utf8");
    await mkdir(join(provisioned.cwd, "output"), { recursive: true });
    await writeFile(join(provisioned.cwd, "output", "index.html"), "<h1>Remote result</h1>\n", "utf8");
    await diagnoseResultBoundary({ root, route, enrolled, originWorkspace, originOutput });
    const workerBridge = worker.workerEnvironment("attempt-remote-1");
    const submission = await fetch(new URL("/agent/v1/updates", workerBridge.ORCHESTRA_AGENT_BRIDGE_URL), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerBridge.ORCHESTRA_AGENT_BRIDGE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        kind: "submission",
        idempotencyKey: "installed-remote-submission-1",
        summary: "Remote worker completed the exact assigned task.",
      }),
    });
    const submissionBody = await submission.text();
    assert.equal(submission.status, 200, submissionBody);
    assert.equal(bridge.requests.length, 1);
    assert.equal(await readFile(join(originWorkspace, "source.txt"), "utf8"), "after remote edit\n");
    assert.equal(await readFile(join(originOutput, "index.html"), "utf8"), "<h1>Remote result</h1>\n");

    const partial = await route.provision(sessionConfig({
      originWorkspace,
      originOutput,
      bridge,
      route,
      coordinates,
      attemptId: "attempt-remote-partial",
      contextMode: "partial",
      packagePaths: ["source.txt"],
    }));
    assert.equal(await readFile(join(partial.cwd, "source.txt"), "utf8"), "after remote edit\n");
    await assert.rejects(readFile(join(partial.cwd, "unselected.txt")));
    await partial.release?.();
    assert.throws(
      () => worker.workerEnvironment("attempt-remote-partial"),
      /REMOTE_BRIDGE_ATTEMPT_NOT_REGISTERED/u,
    );

    const discussionConfig = sessionConfig({
      originWorkspace,
      originOutput,
      bridge,
      route,
      coordinates,
      attemptId: "attempt-remote-discussion",
    });
    delete discussionConfig.remoteExecution;
    const discussion = await route.provision(discussionConfig);
    assert.equal(
      await readFile(join(discussion.cwd, "ORCHESTRA_REMOTE_DISCUSSION.md"), "utf8"),
      "This is an Orchestra-managed discussion workspace. No project files were disclosed.\n",
    );
    await assert.rejects(readFile(join(discussion.cwd, "source.txt")));
    await discussion.release?.();
    assert.throws(
      () => worker.workerEnvironment("attempt-remote-discussion"),
      /REMOTE_BRIDGE_ATTEMPT_NOT_REGISTERED/u,
    );

    await origin.revoke(enrolled.nodeId);
    assert.equal(originRuntime.removedRoutes.includes(route.executionBackendId), true);
    await assert.rejects(route.backend.health());
    await assert.rejects(origin.importAndApprove(code), {
      message: "REMOTE_WORKER_REENROLLMENT_REQUIRES_NEW_IDENTITY",
    });
    await provisioned.release?.();
  });

  await assertContractCase("FR-REMOTE-006: stop sharing interrupts worker sessions and invalidates a previously issued pairing code", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-stop-"));
    const worker = await openCoordinator(join(root, "worker"));
    const origin = await openCoordinator(join(root, "origin"));
    const workerRuntime = fakeInstalledRuntime("worker-stop");
    const originRuntime = fakeInstalledRuntime("origin-stop");
    await worker.attachRuntime(workerRuntime.runtime);
    await origin.attachRuntime(originRuntime.runtime);
    t.after(async () => {
      await Promise.allSettled([worker.close(), origin.close()]);
    });
    const code = await worker.pairingCode("127.0.0.1");
    await origin.importAndApprove(code);
    const route = origin.initialRemoteRoutes()[0];
    assert.equal((await route.backend.health()).status, "ready");

    // An uncooperative socket also cannot delay durable revocation at the installed boundary.
    const pairing = JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
    const held = connect(pairing.port, pairing.host); held.on("error", () => undefined);
    t.after(() => held.destroy());
    await new Promise(resolve => held.once("connect", resolve));
    const disconnected = new Promise(resolve => held.once("close", resolve));
    let timer;
    try {
      await Promise.race([worker.stopSharing(), new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("stop sharing retained a socket")), 1000);
      })]);
      await disconnected;
    } finally { clearTimeout(timer); }
    await assert.rejects(route.backend.health());
    assert.equal(workerRuntime.closedWorkerBackends(), 1);

    const secondOrigin = await openCoordinator(join(root, "second-origin"));
    const secondRuntime = fakeInstalledRuntime("second-origin");
    await secondOrigin.attachRuntime(secondRuntime.runtime);
    t.after(() => secondOrigin.close());
    await assert.rejects(secondOrigin.importAndApprove(code));
    // Hold the actual listener creation until Stop sharing has revoked its generation.
    let entered, releaseListen;
    const listening = new Promise(resolve => { entered = resolve; });
    const originalListen = TcpServer.prototype.listen;
    TcpServer.prototype.listen = function (...args) {
      if (args[1] !== "0.0.0.0") return Reflect.apply(originalListen, this, args);
      releaseListen = () => Reflect.apply(originalListen, this, args);
      entered();
      return this;
    };
    try {
      const pendingPairing = worker.pairingCode("127.0.0.1");
      const refusedPairing = assert.rejects(pendingPairing, { code: "REMOTE_WORKER_SHARING_STOPPED" });
      await listening;
      const stopped = worker.stopSharing();
      releaseListen();
      await Promise.all([stopped, refusedPairing]);
    } finally { TcpServer.prototype.listen = originalListen; }
    const invitation = JSON.parse(await readFile(join(root, "worker", "remote-execution", "worker-invitation.json"), "utf8"));
    assert.equal(invitation.enabled, false, "late listener cannot re-enable sharing");
    assert.equal(credentialStores.get(join(root, "worker")).size(), 0);
  });

  await assertContractCase("FR-REMOTE-006: ordinary shutdown fences an opening listener and prevents reuse of the closed coordinator", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-close-"));
    const workerRoot = join(root, "worker");
    const worker = await openCoordinator(workerRoot);
    const runtime = fakeInstalledRuntime("worker-close");
    await worker.attachRuntime(runtime.runtime);
    t.after(async () => Promise.allSettled([worker.close(), runtime.runtime.close()]));
    let entered, releaseListen, heldServer;
    const listening = new Promise(resolve => { entered = resolve; });
    const originalListen = TcpServer.prototype.listen;
    TcpServer.prototype.listen = function (...args) {
      if (args[1] !== "0.0.0.0") return Reflect.apply(originalListen, this, args);
      heldServer = this;
      releaseListen = () => Reflect.apply(originalListen, this, args);
      entered();
      return this;
    };
    try {
      const pairing = worker.pairingCode("127.0.0.1");
      const refused = assert.rejects(pairing, { code: "REMOTE_WORKER_SHARING_STOPPED" });
      await listening;
      let finished = false;
      const closing = worker.close();
      void closing.then(() => { finished = true; });
      assert.equal(worker.close(), closing, "repeated shutdown joins the same cleanup");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(finished, false, "shutdown waits for the pending listener to retire");
      releaseListen();
      releaseListen = undefined;
      await Promise.all([closing, refused]);
      assert.equal(heldServer.listening, false, "the late listener cannot survive shutdown");
    } finally {
      TcpServer.prototype.listen = originalListen;
      releaseListen?.();
    }
    await assert.rejects(worker.pairingCode("127.0.0.1"), { code: "REMOTE_EXECUTION_CLOSED" });
    await assert.rejects(worker.attachRuntime(runtime.runtime), { code: "REMOTE_EXECUTION_CLOSED" });
    assert.equal(credentialStores.get(workerRoot).size(), 0, "late pairing creates no credential");
    const invitation = JSON.parse(await readFile(join(workerRoot, "remote-execution", "worker-invitation.json"), "utf8"));
    assert.equal(invitation.enabled, false, "a never-published listener cannot enable durable sharing");
  });

  await assertContractCase("FR-REMOTE-002/003/007: an enrolled route reconnects after the worker app restarts", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-restart-"));
    const workerRoot = join(root, "worker");
    let worker = await openCoordinator(workerRoot);
    let workerRuntime = fakeInstalledRuntime("worker-restart");
    const origin = await openCoordinator(join(root, "origin"));
    const originRuntime = fakeInstalledRuntime("origin-restart");
    await worker.attachRuntime(workerRuntime.runtime);
    await origin.attachRuntime(originRuntime.runtime);
    const enrolled = await origin.importAndApprove(await worker.pairingCode("127.0.0.1"));
    const route = origin.initialRemoteRoutes()[0];
    assert.equal((await route.backend.health()).status, "ready");

    await worker.close();
    await workerRuntime.runtime.close();
    await assert.rejects(route.backend.health());
    assert.equal(
      (await origin.listWorkers()).find(({ nodeId }) => nodeId === enrolled.nodeId)?.connectionState,
      "offline",
    );

    worker = await openCoordinator(workerRoot);
    workerRuntime = fakeInstalledRuntime("worker-restart");
    await worker.attachRuntime(workerRuntime.runtime);
    assert.equal((await route.backend.health()).status, "ready");

    const reconnected = (await origin.listWorkers()).find(({ nodeId }) => nodeId === enrolled.nodeId);
    assert.equal(reconnected?.enrollmentStatus, "enrolled");
    assert.equal(reconnected?.connectionState, "online");

    t.after(async () => {
      await Promise.allSettled([
        worker.close(),
        workerRuntime.runtime.close(),
        origin.close(),
        originRuntime.runtime.close(),
      ]);
    });
  });
}
