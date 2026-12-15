/** Exercise real transport recovery across queued chunks, hung bodies and missing heartbeats. */
import { expect, vi } from "vitest";
import { LiveCockpitClient } from "../live-cockpit.js";
import { ProjectRegistryClient } from "../project-registry.js";
import { diagnosticContext } from "../service-request-error.js";
import { cockpitProjectionFixture as projection } from "../../tests/cockpit-projection-fixture.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "wake-test-session-00000001",
  contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "wake-test" };
const frame = (id: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(`event: committed\nid: ${id}\ndata: {}\n\n`);

/** P10WAKERECONNECT-01/UI-120/121/NFR-REL-001: transport recovery belongs to the live-cockpit scenario. */
export async function verifyWakeReconnectContract(): Promise<void> {
  await assertUICase("fresh encrypted cursors on projection-only refresh never reconnect an idle stream", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    try {
      let reads = 0, connections = 0;
      let refreshed: () => void = () => undefined;
      const applied = new Promise<void>(resolve => { refreshed = resolve; });
      const client = new LiveCockpitClient(bootstrap, async input => {
        if (new URL(String(input)).pathname === "/client/cockpit") {
          // A new opaque token need not represent a new feed position.
          return Response.json({ version: 1, projection: projection(), feedCursor: `fresh-nonce-${++reads}` });
        }
        if (++connections > 1) throw new Error("Unexpected idle reconnect");
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode("event: projection_invalidated\ndata: {}\n\n"));
        } }));
      });
      await client.load("project-1");
      const watching = client.watch("project-1", async () => { await client.load("project-1"); refreshed(); }, stop.signal)
        .catch(error => { if (!stop.signal.aborted) throw error; });
      await applied;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(connections).toBe(1);
      expect(reads).toBe(2);
      stop.abort();
      await watching;
      expect(vi.getTimerCount()).toBe(0);
    } finally { stop.abort(); vi.useRealTimers(); }
  }, { before: [], after: [] });

  await assertUICase("a retired stream never acknowledges an unapplied batch", async () => {
    const stop = new AbortController();
    const checkpoints = { read: () => "last-applied", write: vi.fn(), clear: vi.fn() };
    const client = new LiveCockpitClient(bootstrap, async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frame("before-switch"));
        controller.enqueue(frame("still-pending"));
      },
    })), checkpoints);
    await client.watch("project-1", async () => { stop.abort(); return false; }, stop.signal);
    expect(checkpoints.write).not.toHaveBeenCalled();
    expect(checkpoints.clear).not.toHaveBeenCalled();
  }, { before: [], after: [] });

  await assertUICase("snapshot catch-up discards buffered chunks and retains commits racing snapshot assembly", async () => {
    const stop = new AbortController();
    const seeds: (string | null)[] = [];
    let reads = 0;
    const cancelled = vi.fn();
    const observePerformance = vi.fn();
    const checkpoints = { read: () => undefined, write: vi.fn(), clear: vi.fn() };
    const client = new LiveCockpitClient(bootstrap, async input => {
      const url = new URL(String(input));
      if (url.pathname === "/client/cockpit") {
        const cursor = ["before-sleep", "fresh-boundary", "racing-commit"][reads++];
        return Response.json({ version: 1, projection: projection(), feedCursor: cursor });
      }
      seeds.push(url.searchParams.get("after"));
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          if (seeds.length === 1) {
            for (let index = 0; index < 100; index++) controller.enqueue(frame(`old-${index}`));
          } else controller.enqueue(frame("racing-commit"));
        },
        cancel: cancelled,
      }));
    }, checkpoints, { observePerformance });
    await client.load("project-1");
    let reloads = 0;
    await client.watch("project-1", async () => {
      await client.load("project-1");
      if (++reloads === 2) stop.abort();
    }, stop.signal);
    expect(seeds).toEqual(["before-sleep", "fresh-boundary"]);
    expect(reads).toBe(3);
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect(checkpoints.write.mock.calls.map(call => call[1])).toEqual(["fresh-boundary", "racing-commit"]);
    expect(observePerformance).toHaveBeenCalledWith({ kind: "feedCatchup", invalidationCount: 32 });
  }, { before: [], after: [] });

  await assertUICase("a failed snapshot retains the old cursor for the next connection", async () => {
    const seeds: (string | null)[] = [];
    const checkpoints = { read: () => "retained", write: vi.fn(), clear: vi.fn() };
    const client = new LiveCockpitClient(bootstrap, async input => {
      const url = new URL(String(input));
      if (url.pathname === "/client/cockpit") return new Response("", { status: 500 });
      seeds.push(url.searchParams.get("after"));
      return new Response(frame("unapplied"));
    }, checkpoints);
    await expect(client.watch("project-1", async () => { await client.load("project-1"); }, new AbortController().signal)).rejects.toMatchObject({ status: 500 });
    expect(checkpoints.write).not.toHaveBeenCalled();
    const stop = new AbortController();
    await client.watch("project-1", async () => stop.abort(), stop.signal);
    expect(seeds).toEqual(["retained", "retained"]);
  }, { before: [], after: [] });

  await assertUICase("hung projection headers, registry bodies and feed heartbeats release recovery without a command retry", async () => {
    vi.useFakeTimers();
    try {
      const stop = new AbortController();
      let late: (response: Response) => void = () => undefined;
      const checkpoints = { read: () => undefined, write: vi.fn(), clear: vi.fn() };
      const observePerformance = vi.fn();
      const stalled = new LiveCockpitClient(bootstrap, async () => await new Promise<Response>(resolve => { late = resolve; }), checkpoints, { observePerformance });
      const read = expect(stalled.load("project-1", stop.signal)).rejects.toThrow("COCKPIT_TRANSPORT_FAILED");
      await vi.advanceTimersByTimeAsync(30_000);
      await read;
      expect(observePerformance).toHaveBeenCalledWith({ kind: "readTimeout", stage: "projection" });
      late(Response.json({ version: 1, projection: projection(), feedCursor: "late-unusable-snapshot" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(checkpoints.write).not.toHaveBeenCalled();
      const cancelBody = vi.fn();
      const body = new ProjectRegistryClient(bootstrap, async () => new Response(new ReadableStream({ cancel: cancelBody })));
      const registry = expect(body.load(stop.signal).catch(error => {
        expect(diagnosticContext(error)).toEqual({ reasonCode: "PROJECT_REGISTRY_READ_TIMEOUT" });
        throw error;
      })).rejects.toThrow("PROJECT_REGISTRY_TRANSPORT_FAILED");
      await vi.advanceTimersByTimeAsync(30_000);
      await registry;
      expect(cancelBody).toHaveBeenCalledTimes(1);
      const cancel = vi.fn();
      const feed = new LiveCockpitClient(bootstrap, async () => new Response(new ReadableStream({ cancel })), checkpoints, { observePerformance });
      const watch = expect(feed.watch("project-1", vi.fn(), stop.signal)).rejects.toThrow("COCKPIT_TRANSPORT_FAILED");
      await vi.advanceTimersByTimeAsync(30_000);
      await watch;
      expect(observePerformance).toHaveBeenCalledWith({ kind: "readTimeout", stage: "feedHeartbeat" });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stop.signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  }, { before: [], after: [] });
}
