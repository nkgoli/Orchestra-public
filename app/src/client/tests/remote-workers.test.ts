/** Checks authenticated worker discovery, enrollment, sharing controls, and rejection of malformed worker state. */

import { it, expect, vi } from "vitest";
import { RemoteWorkerClient } from "../remote-workers.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "remote-worker-session-token-0001",
  contractVersion: "1.0.0",
  serviceVersion: "1.0.0",
  instanceId: "instance-1",
};

const worker = {
  nodeId: "worker:11111111-1111-4111-8111-111111111111",
  displayName: "Studio computer",
  enrollmentStatus: "enrolled",
  connectionState: "online",
  runtimeProfiles: [{
    runtimeId: "codex",
    capabilityId: "codex-capability",
    runtimeKind: "codex-cli",
    displayName: "Codex",
    configuredModel: "gpt-5.6-sol",
    version: "1.0.0",
  }],
  lastConnectedAt: "2026-08-27T00:00:00.000Z",
};

const sharingProfile = {
  ...worker.runtimeProfiles[0],
  qualificationStatus: "qualified",
  reasonCode: "REMOTE_SHARE_QUALIFIED",
  evaluatedAt: "2026-08-28T12:00:00.000Z",
  expiresAt: "2026-09-04T12:00:00.000Z",
};

/** Encodes a scripted worker-control response with the status expected for that operation. */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

it("UI-157/NFR-MNT-001: remote-workers scenario", async () => {
  {
    await assertUICase("uses one authenticated non-credential-bearing control surface", async () => {
        const fetchPort = vi.fn()
          .mockResolvedValueOnce(json({ workers: [worker] }))
          .mockResolvedValueOnce(json({ profiles: [sharingProfile] }))
          .mockResolvedValueOnce(json({
            localDiscoveryId: "11111111aaaa",
            nearby: [{
              discoveryId: "22222222bbbb",
              displayName: "Orchestra computer BBBB",
              address: "192.168.1.20",
              lastSeenAt: "2026-08-28T12:00:00.000Z",
            }],
          }))
          .mockResolvedValueOnce(json({ pairingCode: "p".repeat(32) }))
          .mockResolvedValueOnce(json({ worker }, 201))
          .mockResolvedValueOnce(new Response(null, { status: 204 }))
          .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const client = new RemoteWorkerClient(bootstrap, fetchPort);

        await expect(client.list()).resolves.toEqual([worker]);
        await expect(client.sharingProfiles()).resolves.toEqual([sharingProfile]);
        await expect(client.scanNearby()).resolves.toEqual({
          localDiscoveryId: "11111111aaaa",
          nearby: [{
            discoveryId: "22222222bbbb",
            displayName: "Orchestra computer BBBB",
            address: "192.168.1.20",
            lastSeenAt: "2026-08-28T12:00:00.000Z",
          }],
        });
        await expect(client.pairingCode("worker.local")).resolves.toBe("p".repeat(32));
        await expect(client.enroll("e".repeat(32))).resolves.toEqual(worker);
        await expect(client.revoke(worker.nodeId)).resolves.toBeUndefined();
        await expect(client.stopSharing()).resolves.toBeUndefined();

        expect(fetchPort.mock.calls.map(([url]) => (url as URL).pathname)).toEqual([
          "/runtime/remote-workers",
          "/runtime/remote-workers/sharing-profiles",
          "/runtime/remote-workers/nearby-scan",
          "/runtime/remote-workers/pairing-code",
          "/runtime/remote-workers/enroll",
          `/runtime/remote-workers/${encodeURIComponent(worker.nodeId)}/revoke`,
          "/runtime/remote-workers/stop-sharing",
        ]);
        for (const [, init] of fetchPort.mock.calls) {
          expect(new Headers((init as RequestInit).headers).get("x-orchestra-session")).toBe(
            bootstrap.sessionAuthorization,
          );
          expect((init as RequestInit).credentials).toBe("omit");
          expect((init as RequestInit).redirect).toBe("error");
        }
      }, { before: [], after: [] });

    await assertUICase("fails closed on malformed worker or runtime projections", async () => {
        const client = new RemoteWorkerClient(
          bootstrap,
          vi.fn().mockResolvedValue(json({
            workers: [{ ...worker, enrollmentStatus: "magicallyTrusted" }],
          })),
        );
        await expect(client.list()).rejects.toThrow("REMOTE_WORKER_RESPONSE_INVALID");
      }, { before: [], after: [] });
  }
}, 120_000);
