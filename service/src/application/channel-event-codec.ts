/** Channel event persistence codec: compact message/membership deltas with replay-base pointers and periodic full checkpoints. Readers preserve prior snapshot compatibility and reject inconsistent delta sequences. */
import type {
  ChannelMessage,
  CommittedDomainEvent,
  JsonObject,
  WorkItemChannel,
} from "../domain/index.js";

export const CHANNEL_AGGREGATE = "work_item_channel";
export const CHANNEL_CHECKPOINT_SCHEMA = "orchestra.channel.checkpoint.v2";
export const CHANNEL_DELTA_SCHEMA = "orchestra.channel.delta.v2";

export interface EncodedChannelEvent {
  readonly schema: string;
  readonly payload: JsonObject;
  readonly checkpointSequence: number;
}

export interface ReplayedChannel {
  readonly channel: WorkItemChannel;
  readonly checkpointSequence: number;
  readonly headSequence: number;
}

/** A replay owns a private message array until it publishes the finished channel. */
type ReplayChannel = Omit<WorkItemChannel, "messages"> & { readonly messages: ChannelMessage[] };

/** Reject channel histories whose snapshot, delta, identity or sequence envelope cannot be replayed safely. */
export class ChannelEventCodecError extends Error {

  /** Return a stable codec error name with an optional caller-supplied explanation. */
  constructor(message = "channel event history is invalid") {
    super(message);
    this.name = "ChannelEventCodecError";
  }
}

/** Encode message/membership deltas between power-of-two checkpoints, falling back to full checkpoints for creation or unsupported transition kinds. */
export function encodeChannelEvent(input: {
  readonly transition: string;
  readonly previous?: WorkItemChannel;
  readonly next: WorkItemChannel;
  readonly previousCheckpointSequence?: number;
}): EncodedChannelEvent {
  const { transition, previous, next } = input;
  assertChannel(next);
  if (
    transition === "created"
    || previous === undefined
    || isPowerOfTwo(next.version)
  ) {
    return {
      schema: CHANNEL_CHECKPOINT_SCHEMA,
      payload: {
        transition,
        version: next.version,
        checkpoint: structuredClone(next),
      } as unknown as JsonObject,
      checkpointSequence: next.version,
    };
  }

  if (previous.version + 1 !== next.version) throw new ChannelEventCodecError();
  const checkpointSequence = input.previousCheckpointSequence;
  if (
    checkpointSequence === undefined
    || !Number.isSafeInteger(checkpointSequence)
    || checkpointSequence < 1
    || checkpointSequence > previous.version
  ) {
    throw new ChannelEventCodecError();
  }

  if (transition === "messagePosted") {
    if (next.messages.length !== previous.messages.length + 1) {
      throw new ChannelEventCodecError();
    }
    return {
      schema: CHANNEL_DELTA_SCHEMA,
      payload: {
        transition,
        version: next.version,
        checkpointSequence,
        message: structuredClone(next.messages.at(-1)),
      } as unknown as JsonObject,
      checkpointSequence,
    };
  }
  if (transition === "membershipChanged") {
    if (next.messages.length !== previous.messages.length) {
      throw new ChannelEventCodecError();
    }
    return {
      schema: CHANNEL_DELTA_SCHEMA,
      payload: {
        transition,
        version: next.version,
        checkpointSequence,
        aclGeneration: next.aclGeneration,
        members: [...next.members],
      } as unknown as JsonObject,
      checkpointSequence,
    };
  }

  // A future channel transition remains safe and readable even before it gets a compact delta.
  return {
    schema: CHANNEL_CHECKPOINT_SCHEMA,
    payload: {
      transition,
      version: next.version,
      checkpoint: structuredClone(next),
    } as unknown as JsonObject,
    checkpointSequence: next.version,
  };
}

/** Read a channel checkpoint’s own sequence or the replay-base pointer carried by a delta. */
export function channelCheckpointSequence(
  event: CommittedDomainEvent,
): number | undefined {
  if (event.aggregate.type !== CHANNEL_AGGREGATE) return undefined;
  if (isCheckpointEvent(event)) return event.aggregate.sequence;
  if (event.schema !== CHANNEL_DELTA_SCHEMA) return undefined;
  const value = event.payload["checkpointSequence"];
  return Number.isSafeInteger(value) && Number(value) >= 1
    ? Number(value)
    : undefined;
}

/** Recognize current or compatible snapshot checkpoints only within the channel aggregate family. */
export function isChannelCheckpointEvent(
  event: CommittedDomainEvent,
): boolean {
  return event.aggregate.type === CHANNEL_AGGREGATE && isCheckpointEvent(event);
}

/** Recognize the compact v2 delta schema on a channel aggregate. */
export function isChannelDeltaEvent(event: CommittedDomainEvent): boolean {
  return event.aggregate.type === CHANNEL_AGGREGATE && event.schema === CHANNEL_DELTA_SCHEMA;
}

/** Replay one channel through the requested sequence, requiring each delta to follow its current checkpoint and head without gaps. */
export function replayChannelEvents(
  source: readonly CommittedDomainEvent[],
  throughSequence = Number.MAX_SAFE_INTEGER,
): ReplayedChannel {
  const events = [...source]
    .filter(
      (event) =>
        event.aggregate.type === CHANNEL_AGGREGATE
        && event.aggregate.sequence <= throughSequence,
    )
    .sort((left, right) => left.aggregate.sequence - right.aggregate.sequence);
  if (events.length === 0) throw new ChannelEventCodecError();

  let channel: ReplayChannel | undefined;
  let messageIds = new Set<string>();
  let checkpointSequence: number | undefined;
  let headSequence = 0;
  let aggregateId: string | undefined;

  for (const event of events) {
    if (aggregateId !== undefined && event.aggregate.id !== aggregateId) {
      throw new ChannelEventCodecError();
    }
    aggregateId = event.aggregate.id;
    if (isCheckpointEvent(event)) {
      channel = checkpointFrom(event);
      messageIds = new Set(channel.messages.map(message => message.messageId));
      checkpointSequence = event.aggregate.sequence;
      headSequence = event.aggregate.sequence;
      continue;
    }
    if (event.schema !== CHANNEL_DELTA_SCHEMA || channel === undefined) {
      throw new ChannelEventCodecError();
    }
    if (
      event.aggregate.sequence !== headSequence + 1
      || event.payload["checkpointSequence"] !== checkpointSequence
      || event.payload["version"] !== channel.version + 1
    ) {
      throw new ChannelEventCodecError();
    }
    channel = applyDelta(channel, event.payload, messageIds);
    headSequence = event.aggregate.sequence;
  }

  if (
    channel === undefined
    || checkpointSequence === undefined
    || channel.channelId !== aggregateId
    || channel.version !== headSequence
  ) {
    throw new ChannelEventCodecError();
  }
  return {
    channel,
    checkpointSequence,
    headSequence,
  };
}

/** Recognize v2 checkpoints and non-delta events carrying an older object snapshot. */
function isCheckpointEvent(event: CommittedDomainEvent): boolean {
  return event.schema === CHANNEL_CHECKPOINT_SCHEMA
    || (
      event.schema !== CHANNEL_DELTA_SCHEMA
      && typeof event.payload["snapshot"] === "object"
      && event.payload["snapshot"] !== null
      && !Array.isArray(event.payload["snapshot"])
    );
}

/** Read the applicable snapshot field and require its channel identity/version to match the event envelope. */
function checkpointFrom(event: CommittedDomainEvent): ReplayChannel {
  const value = event.schema === CHANNEL_CHECKPOINT_SCHEMA
    ? event.payload["checkpoint"]
    : event.payload["snapshot"];
  assertChannel(value);
  const channel = value as unknown as WorkItemChannel;
  if (
    channel.channelId !== event.aggregate.id
    || channel.version !== event.aggregate.sequence
  ) {
    throw new ChannelEventCodecError();
  }
  return structuredClone({ ...channel, messages: [...channel.messages] });
}

/** Append a unique message or advance membership by one ACL generation; other changes require a checkpoint. */
function applyDelta(channel: ReplayChannel, payload: JsonObject, messageIds: Set<string>): ReplayChannel {
  const version = payload["version"];
  if (!Number.isSafeInteger(version)) throw new ChannelEventCodecError();
  if (payload["transition"] === "messagePosted") {
    const message = payload["message"];
    assertChannelMessage(message);
    if (messageIds.has(message.messageId)) throw new ChannelEventCodecError();
    messageIds.add(message.messageId);
    channel.messages.push(structuredClone(message));
    return { ...channel, version: Number(version) };
  }
  if (payload["transition"] === "membershipChanged") {
    const members = payload["members"];
    const aclGeneration = payload["aclGeneration"];
    if (
      !Array.isArray(members)
      || members.length === 0
      || members.some((member) => typeof member !== "string" || member.length === 0)
      || !Number.isSafeInteger(aclGeneration)
      || Number(aclGeneration) !== channel.aclGeneration + 1
    ) {
      throw new ChannelEventCodecError();
    }
    return {
      ...channel,
      version: Number(version),
      aclGeneration: Number(aclGeneration),
      members: [...members] as string[],
    };
  }
  throw new ChannelEventCodecError();
}

/** Check the structural fields needed to replay a channel snapshot and inspect each message envelope. */
function assertChannel(value: unknown): asserts value is WorkItemChannel {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new ChannelEventCodecError();
  }
  const channel = value as Partial<WorkItemChannel>;
  if (
    typeof channel.channelId !== "string"
    || typeof channel.tenantId !== "string"
    || typeof channel.projectId !== "string"
    || typeof channel.workItemId !== "string"
    || !Number.isSafeInteger(channel.version)
    || Number(channel.version) < 1
    || !Number.isSafeInteger(channel.aclGeneration)
    || Number(channel.aclGeneration) < 1
    || !Array.isArray(channel.members)
    || !Array.isArray(channel.messages)
    || typeof channel.legalHold !== "boolean"
  ) {
    throw new ChannelEventCodecError();
  }
  channel.messages.forEach(assertChannelMessage);
}

/** Require the message identity, attribution and delivery fields needed by replay without reinterpreting message content. */
function assertChannelMessage(value: unknown): asserts value is ChannelMessage {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) {
    throw new ChannelEventCodecError();
  }
  const message = value as Partial<ChannelMessage>;
  if (
    typeof message.messageId !== "string"
    || typeof message.authorId !== "string"
    || (message.authorKind !== "human" && message.authorKind !== "agent")
    || typeof message.committedAt !== "string"
    || !Number.isSafeInteger(message.aclGeneration)
    || !Array.isArray(message.deliveredMemberIds)
    || typeof message.contentHash !== "string"
  ) {
    throw new ChannelEventCodecError();
  }
}

/** Choose exponentially spaced checkpoints using safe-integer arithmetic rather than 32-bit bitwise truncation. */
function isPowerOfTwo(value: number): boolean {
  if (!Number.isSafeInteger(value) || value < 1) return false;
  let remainder = value;
  while (remainder % 2 === 0) remainder /= 2;
  return remainder === 1;
}
