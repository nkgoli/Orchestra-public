/** Remote worker catalog persistence, credential-handle storage and legacy secret removal. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileRemoteWorkerCatalog,
} from "../../../../dist/infrastructure/remote/index.js";
import {
  discoverWorker,
  requestWorkerEnrollment,
} from "../../../../dist/domain/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify enrollment reload, secret-free endpoint storage, legacy invalidation and worker version conflicts. */
export async function verifyContract() {
  await assertContractCase("FR-REMOTE-001/008: worker and handle-only endpoint survive restart without persisted secret bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-worker-catalog-"));
    const path = join(root, "catalog.json");
    const catalog = new FileRemoteWorkerCatalog(path);
    const discovered = discoverWorker({
      nodeId: "node-1",
      organizationId: "organization-1",
      ownerPrincipalId: "human-1",
      displayName: "Studio workstation",
      identity: {
        peerId: "peer-1",
        algorithm: "ed25519",
        publicKeyDigest: `sha256:${"a".repeat(64)}`,
        generation: 1,
        issuedAt: "2026-08-27T22:00:00.000Z",
      },
    });
    const pending = requestWorkerEnrollment(discovered, { expectedVersion: 1 });
    await catalog.saveWorker({
      tenantId: "local",
      worker: discovered,
      expectedVersion: 0,
    });
    assert.deepEqual(
      await catalog.saveWorker({
        tenantId: "local",
        worker: pending,
        expectedVersion: 1,
      }),
      { status: "saved", version: 2 },
    );
    assert.equal(await catalog.saveEndpoint({
      endpoint: {
        organizationId: "organization-1",
        nodeId: "node-1",
        workerPeerId: "peer-1",
        originPeerId: "origin-peer-1",
        credentialId: "00000000-0000-4000-8000-000000000010",
        host: "192.0.2.10",
        port: 47_921,
        credentialRef: "00000000-0000-4000-8000-000000000001",
        vaultVersion: 1,
        workerSigningPublicKeyId: "worker-signing-1",
        workerSigningPublicKeyPem:
          "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=\n-----END PUBLIC KEY-----\n",
        importedAt: "2026-08-27T22:01:00.000Z",
        revokedAt: null,
      },
      expectedPeerId: null,
    }), "saved");

    const reopened = new FileRemoteWorkerCatalog(path);
    const workers = await reopened.listWorkers({
      tenantId: "local",
      organizationId: "organization-1",
    });
    assert.equal(workers.length, 1);
    assert.equal(workers[0].enrollmentStatus, "pendingApproval");
    assert.equal(JSON.stringify(workers).includes("credentialRef"), false);
    const endpoint = await reopened.loadEndpoint({
      organizationId: "organization-1",
      nodeId: "node-1",
    });
    assert.equal(endpoint.credentialRef, "00000000-0000-4000-8000-000000000001");
    assert.equal(endpoint.vaultVersion, 1);
    const persisted = await readFile(path, "utf8");
    assert.equal(persisted.includes("sharedSecret"), false);
    assert.equal(persisted.includes("BwcHBwcH"), false);
  });

  await assertContractCase("FR-REMOTE-008: initialization invalidates and scrubs legacy secret-bearing endpoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-worker-legacy-"));
    const path = join(root, "catalog.json");
    const secretBase64 = Buffer.alloc(32, 7).toString("base64");
    await writeFile(path, JSON.stringify({
      schemaVersion: "orchestra.remote-worker-catalog.v1",
      workers: [],
      endpoints: [{
        organizationId: "local",
        nodeId: "node-legacy",
        workerPeerId: "peer-legacy",
        originPeerId: "origin-legacy",
        host: "127.0.0.1",
        port: 47_921,
        sharedSecretBase64: secretBase64,
        workerSigningPublicKeyId: "legacy-signing",
        workerSigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nlegacy\n-----END PUBLIC KEY-----\n",
        importedAt: "2026-08-27T22:01:00.000Z",
        revokedAt: null,
      }],
    }), "utf8");

    const catalog = new FileRemoteWorkerCatalog(path);
    assert.deepEqual(await catalog.initialize(), { invalidatedLegacyEndpoints: 1 });
    assert.equal(await catalog.loadEndpoint({ organizationId: "local", nodeId: "node-legacy" }), null);
    const persisted = await readFile(path, "utf8");
    assert.equal(persisted.includes(secretBase64), false);
    assert.equal(JSON.parse(persisted).schemaVersion, "orchestra.remote-worker-catalog.v2");
  });

  await assertContractCase("FR-REMOTE-003/008: optimistic worker and peer changes fail closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-worker-conflict-"));
    const catalog = new FileRemoteWorkerCatalog(root);
    const worker = discoverWorker({
      nodeId: "node-1",
      organizationId: "organization-1",
      ownerPrincipalId: "human-1",
      displayName: "Worker",
      identity: {
        peerId: "peer-1",
        algorithm: "ed25519",
        publicKeyDigest: `sha256:${"b".repeat(64)}`,
        generation: 1,
        issuedAt: "2026-08-27T22:00:00.000Z",
      },
    });
    await catalog.saveWorker({ tenantId: "local", worker, expectedVersion: 0 });
    assert.deepEqual(
      await catalog.saveWorker({ tenantId: "local", worker, expectedVersion: 0 }),
      { status: "versionConflict", actualVersion: 1 },
    );
  });
}
