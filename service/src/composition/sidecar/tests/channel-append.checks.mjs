// Verifies composed channel append, replay, and membership behavior.
import assert from "node:assert/strict";
import { CollaborationServiceError } from "../../../../dist/application/index.js";
import { ChannelInvariantError } from "../../../../dist/domain/index.js";
import {
  channelMessageIdForIdempotencyKey,
  isChannelVersionConflict,
  postChannelMessageWithRetry,
} from "../../../../dist/composition/sidecar/channel-append.js";
import { latestConversationMessageId, latestHumanMessageId } from "../../../../dist/composition/sidecar/manager-reply-reconciliation.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  const authority = {
    tenantId: "local",
    projectId: "project-alpha",
    actorId: "agent:maya",
    actorKind: "agent",
    correlationId: "correlation:manager-reply",
    classification: ["internal"],
  };

  await assertContractCase("PM-123: concurrent Project Chat writers retry a stale channel version without duplicating the message", async () => {
    let version = 1;
    let attempts = 0;
    const messages = [];
    const collaboration = {

      // Returns the mutable channel snapshot seen by each retry attempt.
      async readChannel() {
        return {
          channelId: "channel:project-alpha",
          tenantId: "local",
          projectId: "project-alpha",
          workItemId: "project-room",
          version,
          aclGeneration: 1,
          members: ["agent:maya"],
          messages,
          legalHold: false,
        };
      },

      // Forces two version conflicts before accepting one idempotent append.
      async postChannel(command) {
        attempts += 1;
        if (attempts === 1) {
          version += 1;
          throw new ChannelInvariantError("version mismatch");
        }
        if (attempts === 2) {
          version += 1;
          throw new CollaborationServiceError("versionConflict");
        }
        version += 1;
        messages.push({
          messageId: channelMessageIdForIdempotencyKey(command.idempotencyKey),
          authorId: authority.actorId,
          authorKind: "agent",
          committedAt: "2026-07-30T22:00:00.000Z",
          aclGeneration: 1,
          deliveredMemberIds: ["agent:maya"],
          contentHash: "sha256:reply",
          body: command.content,
          ...(command.consultantUpdate === undefined
            ? {}
            : { consultantUpdate: command.consultantUpdate }),
          ...(command.managerConsultantResponses === undefined
            ? {}
            : {
                managerConsultantResponses:
                  command.managerConsultantResponses,
              }),
        });
        return await this.readChannel();
      },
    };
    const input = {
      channelId: "channel:project-alpha",
      content: "The implementation is complete.",
      idempotencyKey: "manager-turn:reply",
      missingChannelCode: "PROJECT_ROOM_MISSING",
      consultantUpdate: {
        workItemId: "task-1",
        kind: "progress",
        summary: "Implementation is complete.",
      },
    };

    assert.equal(
      await postChannelMessageWithRetry(collaboration, input, authority),
      channelMessageIdForIdempotencyKey(input.idempotencyKey),
    );
    assert.equal(
      await postChannelMessageWithRetry(collaboration, input, authority),
      channelMessageIdForIdempotencyKey(input.idempotencyKey),
    );

    assert.equal(attempts, 3);
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].consultantUpdate, input.consultantUpdate);

    const repeatedProse = {
      ...input,
      idempotencyKey: "manager-turn:another-reply",
    };
    assert.equal(
      await postChannelMessageWithRetry(collaboration, repeatedProse, authority),
      channelMessageIdForIdempotencyKey(repeatedProse.idempotencyKey),
    );
    assert.equal(messages.length, 2);
  });

  await assertContractCase("P6-82/PM-123: a committed response identity cannot be reused with different routing", async () => {
    const response = {
      clientRef: "answer-c1",
      agentId: "agent-c1",
      workItemId: "task-1",
      expectedVersion: 3,
    };
    const message = {
      messageId: channelMessageIdForIdempotencyKey("manager-turn:answer"),
      authorId: authority.actorId,
      authorKind: "agent",
      committedAt: "2026-08-13T10:00:00.000Z",
      aclGeneration: 1,
      deliveredMemberIds: [authority.actorId],
      contentHash: "sha256:answer",
      body: "Continue with the compact mode.",
      managerConsultantResponses: [response],
    };
    const collaboration = {

      // Presents a previously committed message for idempotency comparison.
      async readChannel() {
        return {
          channelId: "channel:project-alpha",
          tenantId: "local",
          projectId: "project-alpha",
          workItemId: "project-room",
          version: 2,
          aclGeneration: 1,
          members: [authority.actorId],
          messages: [message],
          legalHold: false,
        };
      },

      // Any append here would duplicate an existing committed identity.
      async postChannel() {
        assert.fail("an existing committed identity must not append again");
      },
    };

    await assert.rejects(
      postChannelMessageWithRetry(
        collaboration,
        {
          channelId: "channel:project-alpha",
          content: message.body,
          managerConsultantResponses: [{
            ...response,
            workItemId: "task-other",
          }],
          idempotencyKey: "manager-turn:answer",
          missingChannelCode: "PROJECT_ROOM_MISSING",
        },
        authority,
      ),
      /CHANNEL_APPEND_IDEMPOTENCY_CONFLICT/u,
    );
  });

  await assertContractCase("PM-123: channel append retry classification excludes unrelated failures", () => {
    assert.equal(
      isChannelVersionConflict(new ChannelInvariantError("version mismatch")),
      true,
    );
    assert.equal(
      isChannelVersionConflict(new CollaborationServiceError("versionConflict")),
      true,
    );
    assert.equal(
      isChannelVersionConflict(new CollaborationServiceError("notFound")),
      false,
    );
  });

  await assertContractCase("PM-123/UI-120: a concurrent human message revalidates publication before every append attempt", async () => {
    let version = 1;
    let attempts = 0;
    const validatedVersions = [];
    const collaboration = {
      async readChannel() {
        return { channelId: "channel:project-alpha", tenantId: "local", projectId: "project-alpha", workItemId: "project-room",
          version, aclGeneration: 1, members: [authority.actorId], messages: version === 1 ? [] : [{
            messageId: "human:latest", authorKind: "human", body: "The webhook is already configured.",
          }], legalHold: false };
      },
      async postChannel() {
        attempts += 1;
        version += 1;
        throw new ChannelInvariantError("version mismatch");
      },
    };
    await assert.rejects(postChannelMessageWithRetry(collaboration, {
      channelId: "channel:project-alpha", content: "Configure the webhook.", idempotencyKey: "manager-turn:stale-reply",
      missingChannelCode: "PROJECT_ROOM_MISSING", validateCurrent(channel) {
        validatedVersions.push(channel.version);
        if (channel.messages.some(({ messageId }) => messageId === "human:latest")) throw new Error("MANAGER_REPLY_CONTEXT_CHANGED");
      },
    }, authority), /MANAGER_REPLY_CONTEXT_CHANGED/u);
    assert.deepEqual(validatedVersions, [1, 2], "a CAS retry must validate its newly read conversation");
    assert.equal(attempts, 1, "the outdated reply must never enter the second append");
  });

  await assertContractCase("PM-123/UI-120: a newer visible Manager answer changes the conversation boundary without another human message", () => {
    const managerId = authority.actorId;
    const message = overrides => ({ committedAt: "2026-11-10T22:00:00.000Z", authorKind: "agent", authorId: managerId,
      body: "Reply content.", ...overrides });
    const dialogue = [message({ messageId: "human:done", authorKind: "human", authorId: "local-user", body: "1 and 3 are done." }),
      message({ messageId: "manager:earlier", body: "Your completed steps are recorded." })];
    assert.equal(latestConversationMessageId(dialogue, managerId), "manager:earlier");
    const latest = message({ messageId: "manager:current", body: "Verification is the remaining step." });
    const current = [...dialogue, latest];
    assert.equal(latestHumanMessageId(current), "human:done");
    assert.equal(latestConversationMessageId(current, managerId), latest.messageId,
      "committed order wins even when the human and both Manager answers have identical timestamps");
    const omitted = [
      message({ messageId: "manager:draft", managerReplyDraft: {
        rootSourceMessageId: "attention:background", resultMessageId: "manager:draft", afterHumanMessageId: "human:done",
      } }),
      message({ messageId: "manager:progress", publicProcessNote: { kind: "managerIntent", summary: "Checking the release." } }),
      message({ messageId: "manager:to-subagent", managerConsultantResponses: [{
        clientRef: "answer-c1", agentId: "agent-c1", workItemId: "task-1", expectedVersion: 3,
      }] }),
      message({ messageId: "subagent:output", authorId: "agent-c1.sub-000000000001" }),
      message({ messageId: "manager:removed", tombstone: { actorId: "local-user", reason: "policy", deletedAt: latest.committedAt } }),
      message({ messageId: "human:removed", authorKind: "human", authorId: "local-user",
        tombstone: { actorId: "local-user", reason: "policy", deletedAt: latest.committedAt } }),
    ];
    assert.equal(latestConversationMessageId([...current, ...omitted], managerId), latest.messageId,
      "hidden checkpoints, process notes, addressed subagent responses and removed messages are not human dialogue");
    assert.equal(latestHumanMessageId([...current, ...omitted]), "human:done");
    assert.equal(latestConversationMessageId([], managerId), undefined);
  });

  await assertContractCase("PM-123/UI-120: a hidden reply checkpoint retains full completed output and exact subagent routing", async () => {
    const body = `Completed result.\n${"Detailed preserved result.\n".repeat(300)}`;
    const responses = [{ clientRef: "answer-c1", agentId: "agent-c1", workItemId: "task-1", expectedVersion: 3 }];
    const draft = { rootSourceMessageId: "attention:background", resultMessageId: "result:background", afterHumanMessageId: "human:latest" };
    const messages = [];
    let attempts = 0;
    const collaboration = {
      async readChannel() {
        return { channelId: "channel:project-alpha", tenantId: "local", projectId: "project-alpha", workItemId: "project-room",
          version: messages.length + 1, aclGeneration: 1, members: [authority.actorId], messages, legalHold: false };
      },
      async postChannel(command) {
        attempts += 1;
        messages.push({ messageId: channelMessageIdForIdempotencyKey(command.idempotencyKey), authorId: authority.actorId,
          authorKind: "agent", committedAt: "2026-11-10T22:00:00.000Z", aclGeneration: 1, deliveredMemberIds: [authority.actorId],
          contentHash: "sha256:checkpoint", body: command.content, managerConsultantResponses: command.managerConsultantResponses,
          managerReplyDraft: command.managerReplyDraft });
        return this.readChannel();
      },
    };
    const input = { channelId: "channel:project-alpha", content: body, managerConsultantResponses: responses,
      managerReplyDraft: draft, idempotencyKey: "manager-turn:checkpoint", missingChannelCode: "PROJECT_ROOM_MISSING" };
    const receipt = await postChannelMessageWithRetry(collaboration, input, authority);
    assert.equal(messages[0].body, body, "a checkpoint is never reduced to a public-note summary");
    assert.deepEqual(messages[0].managerConsultantResponses, responses);
    assert.deepEqual(messages[0].managerReplyDraft, draft);
    assert.equal(await postChannelMessageWithRetry(collaboration, { ...input, validateCurrent() {
      assert.fail("an exact committed receipt must reconcile before current-context validation");
    } }, authority), receipt);
    assert.equal(await postChannelMessageWithRetry(collaboration, { ...input, managerReplyDraft: {
      afterHumanMessageId: draft.afterHumanMessageId, resultMessageId: draft.resultMessageId, rootSourceMessageId: draft.rootSourceMessageId,
    } }, authority), receipt, "property order does not change an exact delivery checkpoint");
    const { managerReplyDraft: omitted, ...recoveryInput } = input;
    assert.equal(await postChannelMessageWithRetry(collaboration, recoveryInput, authority), receipt,
      "ordinary completed-response recovery may reconcile a retained draft under the same identity");
    for (const managerReplyDraft of [{ ...draft, resultMessageId: "result:other" }, { ...draft, afterHumanMessageId: "human:other" }]) {
      await assert.rejects(postChannelMessageWithRetry(collaboration, { ...input, managerReplyDraft }, authority),
        /CHANNEL_APPEND_IDEMPOTENCY_CONFLICT/u);
    }
    assert.equal(attempts, 1, "checkpoint recovery never posts a second result");
  });
}
