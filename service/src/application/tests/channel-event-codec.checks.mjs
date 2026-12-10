/** Channel event encoding and replay contracts for delta/checkpoint storage. */

import assert from "node:assert/strict";
import {
  CHANNEL_CHECKPOINT_SCHEMA,
  CHANNEL_DELTA_SCHEMA,
  encodeChannelEvent,
  replayChannelEvents,
} from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify bounded write amplification, legacy snapshot compatibility and historical replay at an exact sequence. */
export async function verifyContract() {

  /** Append one bounded message to a new or existing channel snapshot. */
  function nextChannel(previous, version) {
    const message = {
      messageId: `message-${version}`,
      authorId: "local-user",
      authorKind: "human",
      committedAt: `2026-09-04T00:00:${String(version % 60).padStart(2, "0")}.000Z`,
      aclGeneration: 1,
      deliveredMemberIds: ["local-user"],
      contentHash: `sha256:${version}`,
      body: `Bounded message ${version}`,
    };
    if (previous === undefined) {
      return {
        channelId: "channel:bounded",
        tenantId: "local",
        projectId: "project:bounded",
        workItemId: "project-room",
        version,
        aclGeneration: 1,
        members: ["local-user"],
        messages: [message],
        legalHold: false,
      };
    }
    return {
      ...previous,
      version,
      messages: [...previous.messages, message],
    };
  }

  /** Wrap encoded channel data in a committed event at the selected feed position. */
  function committedEvent(sequence, encoded) {
    return {
      id: `event-${sequence}`,
      schema: encoded.schema,
      tenantId: "local",
      aggregate: { type: "work_item_channel", id: "channel:bounded", sequence },
      projectFeed: { projectId: "project:bounded", position: String(sequence) },
      occurredAt: "2026-09-04T00:00:00.000Z",
      recordedAt: "2026-09-04T00:00:00.001Z",
      actor: { kind: "human", id: "local-user" },
      correlationId: `correlation-${sequence}`,
      classification: ["internal"],
      payload: encoded.payload,
    };
  }
  await assertContractCase("P10-06/NFR-PERF-001: channel events use bounded deltas and exponential checkpoints", () => {
    const events = [];
    let channel;
    let checkpointSequence;
    for (let version = 1; version <= 1_024; version += 1) {
      const previous = channel;
      channel = nextChannel(previous, version);
      const encoded = encodeChannelEvent({
        transition: version === 1 ? "created" : "messagePosted",
        next: channel,
        ...(previous === undefined ? {} : { previous }),
        ...(checkpointSequence === undefined ? {} : { previousCheckpointSequence: checkpointSequence }),
      });
      checkpointSequence = encoded.checkpointSequence;
      events.push(committedEvent(version, encoded));
    }

    assert.equal(events[0].schema, CHANNEL_CHECKPOINT_SCHEMA);
    assert.equal(events[1].schema, CHANNEL_CHECKPOINT_SCHEMA);
    assert.equal(events[2].schema, CHANNEL_DELTA_SCHEMA);
    assert.equal(events[3].schema, CHANNEL_CHECKPOINT_SCHEMA);
    assert.equal(events.at(-1).schema, CHANNEL_CHECKPOINT_SCHEMA);
    assert.deepEqual(replayChannelEvents(events).channel, channel);

    const storedBytes = events.reduce(
      (total, event) => total + Buffer.byteLength(JSON.stringify(event.payload)),
      0,
    );
    const liveBytes = Buffer.byteLength(JSON.stringify(channel));
    assert.ok(
      storedBytes / liveBytes < 7,
      `expected bounded write amplification, received ${(storedBytes / liveBytes).toFixed(2)}x`,
    );
  });

  await assertContractCase("P10-06/NFR-REL-001: a delta replays from an existing legacy snapshot checkpoint", () => {
    let legacy = nextChannel(undefined, 1);
    for (let version = 2; version <= 5; version += 1) {
      legacy = nextChannel(legacy, version);
    }
    const next = nextChannel(legacy, 6);
    const encoded = encodeChannelEvent({
      transition: "messagePosted",
      previous: legacy,
      next,
      previousCheckpointSequence: 5,
    });
    const legacyEvent = committedEvent(5, {
      schema: "orchestra.channel.snapshot.v1",
      payload: { transition: "messagePosted", snapshot: legacy },
      checkpointSequence: 5,
    });

    assert.equal(encoded.schema, CHANNEL_DELTA_SCHEMA);
    const delta = committedEvent(6, encoded);
    const replayed = replayChannelEvents([legacyEvent, delta]).channel;
    replayed.messages[0].deliveredMemberIds.length = 0;
    replayed.messages.at(-1).body = "changed outside the replay";
    assert.deepEqual(legacy.messages[0].deliveredMemberIds, ["local-user"]);
    assert.equal(delta.payload.message.body, "Bounded message 6");
    assert.deepEqual(
      replayChannelEvents([legacyEvent, delta]).channel,
      next,
    );
    for (const repeated of [legacy.messages[0], delta.payload.message]) {
      const duplicate = committedEvent(7, { schema: CHANNEL_DELTA_SCHEMA,
        payload: { ...delta.payload, version: 7, message: repeated } });
      assert.throws(() => replayChannelEvents([legacyEvent, delta, duplicate]), /channel event history is invalid/);
    }
  });

  await assertContractCase("P10-06/NFR-REL-001: exact historical replay stops at the receipt sequence", () => {
    const events = [];
    let channel;
    let expectedAtThree;
    let checkpointSequence;
    for (let version = 1; version <= 7; version += 1) {
      const previous = channel;
      channel = nextChannel(previous, version);
      if (version === 3) expectedAtThree = channel;
      const encoded = encodeChannelEvent({
        transition: version === 1 ? "created" : "messagePosted",
        next: channel,
        ...(previous === undefined ? {} : { previous }),
        ...(checkpointSequence === undefined ? {} : { previousCheckpointSequence: checkpointSequence }),
      });
      checkpointSequence = encoded.checkpointSequence;
      events.push(committedEvent(version, encoded));
    }
    assert.deepEqual(replayChannelEvents(events.slice(1), 3).channel, expectedAtThree);
  });
}
