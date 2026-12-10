/** Measure synthetic channel append/replay, projection reads and bounded diagnostic writes in a temporary SQLite project. */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  CollaborationService,
} from "../dist/application/index.js";
import {
  createProjectSnapshotEventReader,
} from "../dist/composition/sidecar/runtime.js";
import {
  DiagnosticSegmentStore,
  SqliteEventStore,
} from "../dist/infrastructure/index.js";

const messageCount = Number(
  process.argv.find((argument) => argument.startsWith("--messages="))?.split("=")[1]
    ?? 2_000,
);
if (!Number.isSafeInteger(messageCount) || messageCount < 2 || messageCount > 10_000) {
  throw new Error("messages must be an integer from 2 through 10000");
}

const root = mkdtempSync(join(tmpdir(), "orchestra-long-project-"));
const dbPath = join(root, "events.db");
const events = new SqliteEventStore({ dbPath });
let eventSequence = 0;
let clockSequence = 0;

/** Provide SHA-256 content identity for synthetic collaboration records. */
const digest = (value) => createHash("sha256").update(value).digest("hex");
const service = new CollaborationService({
  events,
  clock: {
    now: () => new Date(
      Date.parse("2026-09-04T00:00:00.000Z") + (clockSequence += 1),
    ).toISOString(),
  },
  eventIds: { nextId: () => `event-${eventSequence += 1}` },
  digest,
  sourceRefsResolve: async () => new Set(),
});
const authority = {
  tenantId: "local",
  projectId: "project:performance",
  actorId: "local-user",
  actorKind: "human",
  correlationId: "correlation:performance",
  classification: ["internal"],
};

try {
  let channel = await service.firstChannelActivity({
    workItemId: "project-room",
    initialMembers: ["local-user"],
    content: messageBody(1),
    idempotencyKey: "message-1",
  }, authority);
  const appendStarted = performance.now();
  for (let index = 2; index <= messageCount; index += 1) {
    channel = await service.postChannel({
      channelId: channel.channelId,
      expectedVersion: channel.version,
      content: messageBody(index),
      idempotencyKey: `message-${index}`,
    }, authority);
  }
  const appendDurationMs = performance.now() - appendStarted;

  const feedScanMs = [];
  for (let repetition = 0; repetition < 5; repetition += 1) {
    const started = performance.now();
    await events.readProjectFeed({
      tenantId: "local",
      projectId: "project:performance",
      limit: 10_000,
    });
    feedScanMs.push(performance.now() - started);
  }

  const readSnapshot = createProjectSnapshotEventReader({ events });
  const coldStarted = performance.now();
  await readSnapshot({ projectId: "project:performance" });
  const coldSnapshotMs = performance.now() - coldStarted;
  const warmStarted = performance.now();
  await readSnapshot({ projectId: "project:performance" });
  const warmSnapshotMs = performance.now() - warmStarted;

  const restartedService = new CollaborationService({
    events,
    clock: { now: () => "2026-09-04T01:00:00.000Z" },
    eventIds: { nextId: () => "unused" },
    digest,
    sourceRefsResolve: async () => new Set(),
  });
  const coldChannelStarted = performance.now();
  const reloaded = await restartedService.readChannel(channel.channelId, authority);
  const coldChannelMs = performance.now() - coldChannelStarted;
  if (reloaded?.messages.length !== messageCount) {
    throw new Error("channel replay did not reach the expected message count");
  }

  const diagnostics = new DiagnosticSegmentStore({
    logDirectory: join(root, "logs"),
    namespace: "sidecar",
    clock: { now: () => "2026-09-04T02:00:00.000Z" },
    ids: { nextId: () => "segment-performance" },
  });
  const diagnosticStarted = performance.now();
  for (let index = 0; index < 6_000; index += 1) {
    await diagnostics.append(`${JSON.stringify({
      schemaVersion: "orchestra.diagnostic.v1",
      eventCode: "BENCHMARK_RECORD",
      observedAt: "2026-09-04T02:00:00.000Z",
      sequence: index,
      reasonCode: "SYNTHETIC_BOUNDED_RECORD",
    })}\n`);
  }
  const diagnosticDurationMs = performance.now() - diagnosticStarted;

  events.close();
  const databaseBytes = statSync(dbPath).size;
  const liveChannelBytes = Buffer.byteLength(JSON.stringify(channel));
  const latest200MessagesBytes = Buffer.byteLength(JSON.stringify(
    channel.messages.slice(-200),
  ));
  process.stdout.write(`${JSON.stringify({
    messageCount,
    databaseBytes,
    liveChannelBytes,
    latest200MessagesBytes,
    writeAmplification: Number((databaseBytes / liveChannelBytes).toFixed(2)),
    appendDurationMs: Number(appendDurationMs.toFixed(2)),
    medianFeedScanMs: Number(median(feedScanMs).toFixed(2)),
    coldSnapshotMs: Number(coldSnapshotMs.toFixed(2)),
    warmSnapshotMs: Number(warmSnapshotMs.toFixed(2)),
    coldChannelMs: Number(coldChannelMs.toFixed(2)),
    diagnostic6000AppendMs: Number(diagnosticDurationMs.toFixed(2)),
  }, null, 2)}\n`);
} finally {
  try {
    events.close();
  } catch {
    // The successful path already closed the store before measuring its durable size.
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** Produce predictable synthetic conversation text of roughly fixed size for each sequence number. */
function messageBody(index) {
  return `message ${index}: ${"bounded project conversation data ".repeat(7)}`;
}

/** Return the middle sorted sample; the benchmark supplies five measurements. */
function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}
