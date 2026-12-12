/** Checks channel membership, message provenance, and retention without losing historical delivery evidence. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  PROJECT_RUNTIME_KINDS,
  changeChannelMembership,
  createChannelWithFirstActivity,
  deriveWorkItemChannelId,
  parseAgentInputIntent,
  postChannelMessage,
  readChannel,
  tombstoneChannelMessage,
  wasMessageDelivered,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies scoped identity, current access, immutable attribution, typed Manager metadata, and tombstone restrictions. */
export async function verifyContract() {

  /** Supplies deterministic hashing for channel identity derivation. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const activity = {
    messageId: "message-1",
    authorId: "agent-a",
    authorKind: "agent",
    committedAt: "2026-07-25T12:00:00.000Z",
    contentHash: "content-1",
    body: "current authorized content",
  };

  /** Creates a channel and its first member-authored message atomically, with per-case overrides. */
  const create = (overrides = {}) =>
    createChannelWithFirstActivity({
      tenantId: "tenant-1",
      projectId: "project-1",
      workItemId: "work-1",
      initialMembers: ["agent-b", "agent-a"],
      activity,
      ...overrides,
    }, digest);

  await assertContractCase("PM-124/FR-RUNTIME-008: completed Manager reply drafts retain result custody without relaxing public-note or human provenance", () => {
    const managerReplyDraft = { rootSourceMessageId: "project-handoff:source", resultMessageId: "result-1", afterHumanMessageId: "human:latest", afterConversationMessageId: "manager:latest" };
    const managerConsultantResponses = [{ clientRef: "correction-1", agentId: "agent-b", workItemId: "task-1", expectedVersion: 4 }];
    const channel = create({ activity: { ...activity, managerReplyDraft, managerConsultantResponses } });
    assert.deepEqual(channel.messages[0].managerReplyDraft, managerReplyDraft);
    assert.deepEqual(channel.messages[0].managerConsultantResponses, managerConsultantResponses);
    const posted = postChannelMessage(channel, { expectedVersion: channel.version,
      message: { ...activity, messageId: "reply-draft-2", managerReplyDraft } });
    assert.deepEqual(posted.messages.at(-1).managerReplyDraft, managerReplyDraft);
    for (const conflict of [{ authorKind: "human" }, { publicProcessNote: { kind: "managerIntent", summary: "Working" } },
      { consultantUpdate: { workItemId: "task-1", kind: "progress", summary: "Working" } },
      { humanCommand: { kind: "research", agentIds: ["agent-a"], description: "Investigate" } }]) {
      assert.throws(() => create({ activity: { ...activity, managerReplyDraft, ...conflict } }));
      assert.throws(() => postChannelMessage(channel, { expectedVersion: channel.version,
        message: { ...activity, messageId: "invalid-draft", managerReplyDraft, ...conflict } }));
    }
    for (const invalid of [null, [], {}, { ...managerReplyDraft, extra: true },
      ...["", "with space", "line\nbreak", "nul\0id", "../path", "x".repeat(513), 1].flatMap((coordinate) =>
        ["rootSourceMessageId", "resultMessageId", "afterHumanMessageId", "afterConversationMessageId"].map((key) => ({ ...managerReplyDraft, [key]: coordinate })))]) {
      assert.throws(() => create({ activity: { ...activity, managerReplyDraft: invalid } }), /manager reply reconciliation is invalid/u);
    }
    assert.throws(() => create({ activity: { ...activity, managerConsultantResponses,
      publicProcessNote: { kind: "managerIntent", summary: "Working" } } }), /manager process note cannot carry task routing/u);
  });

  await assertContractCase("ADR-341/PM-121: active Agent direction is exact typed human metadata", () => {
    const intent = { mode: "steer", agentId: "agent-a", agentAttemptId: "attempt:exact-1", expectedVersion: 1 };
    for (const mode of ["steer", "redirect"]) {
      const agentInput = { ...intent, mode };
      assert.deepEqual(parseAgentInputIntent(agentInput), agentInput);
      const channel = create({ activity: { ...activity, authorKind: "human", agentInput } });
      assert.deepEqual(channel.messages[0].agentInput, agentInput);
      const posted = postChannelMessage(channel, { expectedVersion: channel.version,
        message: { ...activity, messageId: "human-steer", authorKind: "human", agentInput } });
      assert.deepEqual(posted.messages.at(-1).agentInput, agentInput);
      const removed = tombstoneChannelMessage(channel, { expectedVersion: channel.version, messageId: "message-1",
        actorId: "human:owner", reason: "retention", deletedAt: "2026-07-25T13:00:00.000Z" });
      assert.equal(removed.messages[0].agentInput, undefined, "deleted message metadata cannot retain executable input intent");
    }
    assert.throws(() => create({ activity: { ...activity, agentInput: intent } }), /human authority/u);
    assert.throws(() => create({ activity: { ...activity, authorKind: "human", agentInput: intent,
      humanCommand: { kind: "research", agentIds: ["agent-a"], description: "Research the change" } } }),
    /human message metadata is invalid/u);
    for (const invalid of [null, [], { ...intent, mode: "queue" }, { ...intent, mode: ["steer"] }, { ...intent, mode: { toString: () => "steer" } },
      { ...intent, expectedVersion: 2 }, { ...intent, agentId: "" }, { ...intent, agentAttemptId: "other attempt" },
      { ...intent, agentId: "a".repeat(129) }, { ...intent, extra: true },
      { mode: "steer", agentId: "agent-a", expectedVersion: 1 }]) {
      assert.throws(() => parseAgentInputIntent(invalid), /invalid agent input/u, "input fields require their exact primitive types");
    }
  });

  await assertContractCase("ADR-360/UI-175: the design in view is the human's context for the Agent, never on a direct command, and goes with its message", () => {
    const design = { name: "emberfall", revision: 2, screenId: "title", blockId: "play" };
    const channel = create({ activity: { ...activity, authorKind: "human", design } });
    assert.deepEqual(channel.messages[0].design, design);
    const posted = postChannelMessage(channel, { expectedVersion: channel.version,
      message: { ...activity, messageId: "human-design", authorKind: "human", design: { name: "emberfall", revision: 2, screenId: "hud" } } });
    assert.deepEqual(posted.messages.at(-1).design, { name: "emberfall", revision: 2, screenId: "hud" });
    const removed = tombstoneChannelMessage(channel, { expectedVersion: channel.version, messageId: "message-1",
      actorId: "human:owner", reason: "retention", deletedAt: "2026-07-25T13:00:00.000Z" });
    assert.equal(removed.messages[0].design, undefined, "a deleted message keeps no design");
    assert.throws(() => create({ activity: { ...activity, design } }), /human authority/u);
    assert.throws(() => create({ activity: { ...activity, authorKind: "human", design,
      humanCommand: { kind: "research", agentIds: ["agent-a"], description: "Research the change" } } }), /human message metadata is invalid/u);
    for (const invalid of [{ ...design, revision: 0 }, { ...design, screenId: "Title" }, { ...design, extra: true }]) {
      assert.throws(() => create({ activity: { ...activity, authorKind: "human", design: invalid } }), /human message metadata is invalid/u);
    }
  });

  await assertContractCase("ADR-498/UI-175: the Preview's pointed element is the human's context for the Agent, never with a design or a direct command, and goes with its message", () => {
    const preview = { path: "/settings", element: { path: "main > form > button", tag: "button", text: "Save" } };
    const channel = create({ activity: { ...activity, authorKind: "human", preview } });
    assert.deepEqual(channel.messages[0].preview, preview);
    const removed = tombstoneChannelMessage(channel, { expectedVersion: channel.version, messageId: "message-1",
      actorId: "human:owner", reason: "retention", deletedAt: "2026-07-25T13:00:00.000Z" });
    assert.equal(removed.messages[0].preview, undefined, "a deleted message keeps no Preview page");
    assert.throws(() => create({ activity: { ...activity, preview } }), /human authority/u);
    assert.throws(() => create({ activity: { ...activity, authorKind: "human", preview, design: { name: "emberfall", revision: 2, screenId: "hud" } } }),
      /human message metadata is invalid/u);
    for (const invalid of [{ ...preview, path: "settings" }, { ...preview, path: "/a?b" }, { ...preview, element: { path: "main > a", tag: "button" } },
      { ...preview, extra: true }]) {
      assert.throws(() => create({ activity: { ...activity, authorKind: "human", preview: invalid } }), /human message metadata is invalid/u);
    }
  });

  await assertContractCase("ADR-037: identity is deterministic and scoped", () => {
    assert.equal(create().channelId, create().channelId);
    assert.notEqual(
      create().channelId,
      deriveWorkItemChannelId({
        tenantId: "tenant-1",
        projectId: "project-2",
        workItemId: "work-1",
      }, digest),
    );
  });

  await assertContractCase("ADR-037: first activity and channel are one state", () => {
    const channel = create();
    assert.equal(channel.messages.length, 1);
    assert.deepEqual(channel.messages[0].deliveredMemberIds, ["agent-a", "agent-b"]);
    assert.throws(
      () => create({ initialMembers: ["agent-b"] }),
      /author is not a member/,
    );
  });

  await assertContractCase("ADR-037: removal blocks current access but preserves delivery history", () => {
    const original = create();
    const changed = changeChannelMembership(original, {
      expectedVersion: 1,
      actorIsHuman: true,
      members: ["agent-a"],
    });
    assert.equal(readChannel(changed, "agent-b"), undefined);
    assert.equal(wasMessageDelivered(changed, "message-1", "agent-b"), true);
    assert.throws(
      () =>
        postChannelMessage(changed, {
          expectedVersion: 2,
          message: { ...activity, messageId: "message-2", authorId: "agent-b" },
        }),
      /not found/,
    );
  });

  await assertContractCase("ADR-037: activity cannot widen membership and agents cannot change it", () => {
    const channel = create();
    assert.throws(
      () =>
        changeChannelMembership(channel, {
          expectedVersion: 1,
          actorIsHuman: false,
          members: ["agent-a", "agent-b", "agent-c"],
        }),
      /human authority/,
    );
    const posted = postChannelMessage(channel, {
      expectedVersion: 1,
      message: { ...activity, messageId: "message-2" },
    });
    assert.deepEqual(posted.members, channel.members);
    assert.equal(posted.messages[1].aclGeneration, 1);
  });

  await assertContractCase("UI-122: exact agent runtime attribution is immutable and validated", () => {
    for (const runtimeKind of PROJECT_RUNTIME_KINDS) {
      const agentAttribution = { runtimeKind, configuredModel: runtimeKind === "claude-code-cli" ? "sonnet[1m]"
        : runtimeKind === "openrouter-api" ? "~deepseek/deepseek-pro-latest" : "exact-selected-model" };
      const original = create({ activity: { ...activity, agentAttribution } });
      const posted = postChannelMessage(original, {
        expectedVersion: original.version,
        message: { ...activity, messageId: "message-provider-reply", agentAttribution },
      });
      assert.deepEqual(posted.messages.at(-1).agentAttribution, agentAttribution);
    }
    assert.throws(() => create({ activity: { ...activity,
      agentAttribution: { runtimeKind: "unrecognized-provider", configuredModel: "exact-selected-model" },
    } }), /runtime attribution kind is invalid/u);
    const attributed = create({
      activity: {
        ...activity,
        agentAttribution: {
          runtimeKind: "codex-cli",
          configuredModel: "gpt-5.6-terra",
        },
      },
    });
    assert.deepEqual(attributed.messages[0].agentAttribution, {
      runtimeKind: "codex-cli",
      configuredModel: "gpt-5.6-terra",
    });
    assert.throws(
      () => create({
        activity: {
          ...activity,
          authorKind: "human",
          agentAttribution: {
            runtimeKind: "codex-cli",
            configuredModel: "gpt-5.6-terra",
          },
        },
      }),
      /requires an agent author/u,
    );
  });

  await assertContractCase("P6-82/PM-123: Manager response addressing is committed with chat and validated", () => {
    const managerConsultantResponses = [{
      clientRef: "answer-c1",
      agentId: "agent-c1",
      workItemId: "task-1",
      expectedVersion: 3,
    }];
    const channel = create({
      activity: { ...activity, managerConsultantResponses },
    });

    assert.deepEqual(
      channel.messages[0].managerConsultantResponses,
      managerConsultantResponses,
    );
    assert.throws(
      () => create({
        activity: {
          ...activity,
          authorKind: "human",
          managerConsultantResponses,
        },
      }),
      /require a project decision author/u,
    );
    const human = create({ activity: { ...activity, authorKind: "human", humanDecisionRef: "human-command:exact", managerConsultantResponses } });
    assert.deepEqual(human.messages[0].managerConsultantResponses, managerConsultantResponses);
    assert.equal(human.messages[0].humanDecisionRef, "human-command:exact");
    assert.throws(
      () => create({
        activity: {
          ...activity,
          managerConsultantResponses: [
            ...managerConsultantResponses,
            { ...managerConsultantResponses[0] },
          ],
        },
      }),
      /client ref is duplicated/u,
    );
  });

  await assertContractCase("UI-153/159: public process notes require explicit, valid agent metadata", () => {
    const managerIntent = {
      kind: "managerIntent",
      summary: "I will assign the bounded implementation outcome.",
    };
    const channel = create({
      activity: { ...activity, publicProcessNote: managerIntent },
    });
    assert.deepEqual(channel.messages[0].publicProcessNote, managerIntent);
    assert.throws(
      () => create({
        activity: {
          ...activity,
          authorKind: "human",
          publicProcessNote: managerIntent,
        },
      }),
      /requires an agent author/u,
    );
    assert.throws(
      () => create({
        activity: {
          ...activity,
          consultantUpdate: {
            workItemId: "task-1",
            kind: "progress",
            summary: "Different summary.",
          },
          publicProcessNote: {
            kind: "consultantProgress",
            summary: "Public summary.",
          },
        },
      }),
      /requires matching progress/u,
    );
  });

  await assertContractCase("ADR-053/PM-107: Manager status sources are typed, receipt-bound, and exclusive", () => {
    const claim = {
      key: "project:budget",
      kind: "budget",
      valueRef: "budget:unavailable:project-status-v1",
      evidenceRef: "project-jira:project-1:42",
      asOf: "project-feed:42",
    };
    const managerStatusAnswer = {
      contextReceiptId: "context-receipt-1",
      contextReceiptHash: "sha256:context-1",
      statusView: {
        projectId: "project-1",
        asOf: "project-feed:42",
        claims: [claim],
      },
      observedClaims: [claim],
    };
    const channel = create({
      activity: { ...activity, managerStatusAnswer },
    });

    assert.deepEqual(channel.messages[0].managerStatusAnswer, managerStatusAnswer);
    assert.throws(
      () => create({
        activity: { ...activity, authorKind: "human", managerStatusAnswer },
      }),
      /requires an agent author/u,
    );
    assert.throws(
      () => create({
        activity: {
          ...activity,
          managerStatusAnswer: {
            ...managerStatusAnswer,
            observedClaims: [{ ...claim, valueRef: "invented" }],
          },
        },
      }),
      /not in the status view/u,
    );
    assert.throws(
      () => create({
        activity: {
          ...activity,
          managerStatusAnswer,
          publicProcessNote: {
            kind: "managerIntent",
            summary: "Routing must remain separate.",
          },
        },
      }),
      /cannot carry task routing/u,
    );

    const removed = tombstoneChannelMessage(channel, {
      expectedVersion: 1,
      messageId: "message-1",
      actorId: "human:owner",
      reason: "retention",
      deletedAt: "2026-07-25T13:00:00.000Z",
    });
    assert.equal(removed.messages[0].managerStatusAnswer, undefined);
  });

  await assertContractCase("ADR-323/PM-137: the Agent's question to the human is typed, bounded and removed with its message", () => {
    const question = { questionId: `question:${"a".repeat(32)}`, choices: ["Approve", "Don't approve"] };
    const asked = { ...activity, body: "Stage and commit the three files?", managerQuestion: question };
    const channel = create({ activity: asked });
    assert.deepEqual(channel.messages[0].managerQuestion, question);
    // A written answer needs no choices.
    assert.equal(create({ activity: { ...asked, managerQuestion: { questionId: question.questionId } } }).messages[0].managerQuestion.choices, undefined);
    assert.throws(() => create({ activity: { ...asked, authorKind: "human" } }), /requires an agent author/u);
    assert.throws(() => create({ activity: { ...asked, publicProcessNote: { kind: "managerIntent", summary: "Asked." } } }),
      /cannot carry task routing/u);
    for (const questionId of ["question:short", `task:${"a".repeat(32)}`, `question:${"A".repeat(32)}`]) {
      assert.throws(() => create({ activity: { ...asked, managerQuestion: { questionId } } }), /manager question is invalid/u);
    }
    assert.throws(() => create({ activity: { ...asked, body: " " } }), /manager question is invalid/u);
    assert.throws(() => create({ activity: { ...asked, body: "x".repeat(1_001) } }), /manager question is invalid/u);
    for (const choices of [["Only one"], Array.from({ length: 7 }, (_, index) => `Choice ${index}`), ["Yes", "yes"], ["Yes", " No"],
      ["Yes", ""], ["Yes", "x".repeat(61)]]) {
      assert.throws(() => create({ activity: { ...asked, managerQuestion: { ...question, choices } } }), /choices are invalid/u);
    }
    // A deleted question is no longer asked.
    const deleted = tombstoneChannelMessage(channel, { expectedVersion: 1, messageId: "message-1", actorId: "human:owner",
      reason: "retention", deletedAt: "2026-07-25T13:00:00.000Z" });
    assert.equal(deleted.messages[0].managerQuestion, undefined);
    assert.equal(deleted.messages[0].body, undefined);
  });

  await assertContractCase("ADR-037: missing and inaccessible channels are indistinguishable", () => {
    assert.equal(readChannel(create(), "outsider"), undefined);
    assert.equal(readChannel(undefined, "outsider"), undefined);
  });

  await assertContractCase("ADR-037: deletion tombstones and legal hold fails closed", () => {
    const channel = create();
    const deleted = tombstoneChannelMessage(channel, {
      expectedVersion: 1,
      messageId: "message-1",
      actorId: "human:owner",
      reason: "retention",
      deletedAt: "2026-07-25T13:00:00.000Z",
    });
    assert.equal(deleted.messages[0].body, undefined);
    assert.equal(deleted.messages[0].tombstone.reason, "retention");
    assert.throws(
      () =>
        tombstoneChannelMessage({ ...channel, legalHold: true }, {
          expectedVersion: 1,
          messageId: "message-1",
          actorId: "human:owner",
          reason: "retention",
          deletedAt: "2026-07-25T13:00:00.000Z",
        }),
      /legal hold/,
    );
  });
}
