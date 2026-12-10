/** Nearby worker discovery contracts using in-memory datagrams without LAN traffic. */

import assert from "node:assert/strict";
import {
  NearbyRemoteWorkerDiscovery,
} from "../../../../dist/infrastructure/remote/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify minimal advertisements, rejection of public-source offers and the global response burst limit. */
export async function verifyContract() {

  /** Deliver copied multicast packets asynchronously among registered in-memory ports. */
  class FakeDatagramBus {
    handlers = [];

    /** Create a port with a simulated source address and shared sent-packet capture. */
    port(address, sent) {
      let handler;
      return {
        start: async (next) => {
          handler = next;
          this.handlers.push({ address, receive: next });
        },
        sendMulticast: async (bytes) => {
          sent.push(bytes.slice());
          for (const target of this.handlers) {

            queueMicrotask(() => target.receive({ bytes: bytes.slice(), address }));
          }
        },
        close: async () => {
          this.handlers = this.handlers.filter(({ receive }) => receive !== handler);
        },
      };
    }
  }

  /** Capture outgoing discovery packets and allow tests to inject offers directly. */
  class InspectableDatagramPort {
    handler;
    sent = [];
    resolveStarted;
    started = new Promise((resolve) => { this.resolveStarted = resolve; });

    /** Install the receive handler and release tests waiting for the scan to start. */
    async start(handler) {
      this.handler = handler;
      this.resolveStarted();
    }

    /** Keep a byte copy of each outgoing packet for privacy and rate-limit assertions. */
    async sendMulticast(bytes) { this.sent.push(bytes.slice()); }

    /** No-op cleanup because this fake owns no socket. */
    async close() {}

    /** Serialize an injected packet and deliver it from the supplied source address. */
    emit(packet, address) {
      this.handler({ bytes: Buffer.from(JSON.stringify(packet)), address });
    }
  }
  await assertContractCase("FR-REMOTE-003/009: a sharing computer is discovered without publishing identity or capability metadata", async (t) => {
    const bus = new FakeDatagramBus();
    const sent = [];
    const worker = new NearbyRemoteWorkerDiscovery({
      datagrams: bus.port("192.168.1.20", sent),
      advertisement: () => ({ discoveryId: "22222222bbbb" }),
    });
    const origin = new NearbyRemoteWorkerDiscovery({
      datagrams: bus.port("192.168.1.10", sent),
      advertisement: () => null,
    });
    t.after(() => Promise.all([worker.close(), origin.close()]));
    await worker.start();

    const discovered = await origin.scan();
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].discoveryId, "22222222bbbb");
    assert.equal(discovered[0].address, "192.168.1.20");
    assert.equal(Number.isFinite(Date.parse(discovered[0].lastSeenAt)), true);
    const wire = sent.map((bytes) => new TextDecoder().decode(bytes)).join("\n");
    assert.equal(wire.includes("worker:"), false);
    assert.equal(wire.includes("runtime"), false);
    assert.equal(wire.includes("model"), false);
    assert.equal(wire.includes("project"), false);
    assert.equal(wire.includes("secret"), false);
  });

  await assertContractCase("FR-REMOTE-001/009: discovery ignores public-source offers and non-sharing computers", async (t) => {
    const port = new InspectableDatagramPort();
    const origin = new NearbyRemoteWorkerDiscovery({
      datagrams: port,
      advertisement: () => null,
      nextId: () => "scan-11111111",
    });
    t.after(() => origin.close());
    const scan = origin.scan();
    await port.started;
    port.emit({
      format: "orchestra.nearby-worker-discovery.v1",
      kind: "offer",
      scanId: "scan-11111111",
      discoveryId: "22222222bbbb",
      expiresAt: new Date(Date.now() + 1_000).toISOString(),
    }, "8.8.8.8");
    assert.deepEqual(await scan, []);
  });

  await assertContractCase("NFR-SEC-001: discovery offer responses have a global burst budget", async (t) => {
    const port = new InspectableDatagramPort();
    const now = new Date("2026-08-28T12:00:00.000Z");
    const worker = new NearbyRemoteWorkerDiscovery({
      datagrams: port,
      advertisement: () => ({ discoveryId: "22222222bbbb" }),
      now: () => now,
    });
    t.after(() => worker.close());
    await worker.start();

    for (let index = 0; index < 1_000; index += 1) {
      port.emit({
        format: "orchestra.nearby-worker-discovery.v1",
        kind: "query",
        scanId: `scan-${String(index).padStart(8, "0")}`,
        expiresAt: new Date(now.getTime() + 1_000).toISOString(),
      }, "192.168.1.10");
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(port.sent.length, 8);
  });
}
