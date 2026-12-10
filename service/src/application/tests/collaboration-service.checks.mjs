// Verifies durable collaboration channels, project memory curation, and report access.
import { FakeProjectReportStore } from "../../../../testkit/src/fake-project-report-store.mjs";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollaborationService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run chat, attachment, curation, authorization, and replay contracts against SQLite. */
export async function verifyContract() {
  /** Hash message and memory identities for durable receipts. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");

  /** Build authenticated channel authority with optional scope changes. */
  const authority = (overrides = {}) => ({
    tenantId: "tenant-1",
    projectId: "project-1",
    actorId: "human-1",
    actorKind: "human",
    correlationId: "correlation-1",
    classification: ["internal"],
    ...overrides,
  });

  /** Create an isolated collaboration service with optional bounded adapters. */
  function fixture({ projectPageLimit, attachments, reports } = {}) {
    const directory = mkdtempSync(join(tmpdir(), "collaboration-"));
    const events = new SqliteEventStore({ dbPath: join(directory, "events.db") });
    const serviceEvents = projectPageLimit === undefined
      ? events
      : {
          append: (request) => events.append(request),
          readIdempotencyReceipt: (request) => events.readIdempotencyReceipt(request),
          loadAggregate: (request) => events.loadAggregate(request),
          readProjectFeed: (request) => events.readProjectFeed({
            ...request,
            limit: Math.min(request.limit, projectPageLimit),
          }),
          readRunFeed: (request) => events.readRunFeed(request),
        };
    let sequence = 0;
    let time = 0;
    const service = new CollaborationService({
      events: serviceEvents,
      reports,
      clock: {
        now: () => new Date(
          Date.parse("2026-07-25T12:00:00.000Z") + (time += 1) * 1_000,
        ).toISOString(),
      },
      eventIds: { nextId: () => `event-${sequence += 1}` },
      digest,
      ...(attachments === undefined ? {} : { attachments }),
      sourceRefsResolve: async ({ sourceRefs }) =>
        new Set(
          sourceRefs.filter(
            (ref) => ref === "event-source" || ref === "message-source",
          ),
        ),
    });
    return {
      service,
      events,

      /** Close SQLite before removing the fixture directory. */
      cleanup() {
        events.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      },
    };
  }

  // ---------------------------------------------------------------------------
  // P3-34 — memory curation is authorized, previewed, versioned, and append-only
  // (ADR-042 §7, verification clause 11)
  // ---------------------------------------------------------------------------

  await assertContractCase("PM-124/FR-RUNTIME-008: completed Manager reply metadata and Task routing survive durable replay without duplicate publication", async () => {
    const context = fixture(), manager = authority({ actorId: "agent-1", actorKind: "agent" });
    try {
      const channel = await context.service.firstChannelActivity({ workItemId: "project-room", initialMembers: ["human-1", "agent-1"],
        content: "Ready", idempotencyKey: "reply-draft-create" }, authority());
      const managerReplyDraft = { rootSourceMessageId: "project-handoff:source", resultMessageId: "completed-result", afterHumanMessageId: "human:latest", afterConversationMessageId: "manager:latest" };
      const managerConsultantResponses = [{ clientRef: "correction", agentId: "subagent-1", workItemId: "task-1", expectedVersion: 3 }];
      const command = { channelId: channel.channelId, expectedVersion: channel.version, content: "Completed background result",
        managerReplyDraft, managerConsultantResponses, idempotencyKey: "reply-draft-post" };
      const posted = await context.service.postChannel(command, manager);
      assert.deepEqual(posted.messages.at(-1).managerReplyDraft, managerReplyDraft);
      assert.deepEqual(posted.messages.at(-1).managerConsultantResponses, managerConsultantResponses);
      assert.deepEqual((await context.service.readChannel(channel.channelId, manager)).messages.at(-1), posted.messages.at(-1),
        "replaying stored channel events retains the completed reply and original Task response coordinates");
      await context.service.postChannel({ channelId: channel.channelId, expectedVersion: posted.version,
        content: "New human confirmation", idempotencyKey: "reply-draft-later" }, authority());
      const reversedMetadata = { afterConversationMessageId: "manager:latest", afterHumanMessageId: "human:latest", resultMessageId: "completed-result", rootSourceMessageId: "project-handoff:source" };
      assert.deepEqual(await context.service.postChannel({ ...command, managerReplyDraft: reversedMetadata }, manager), posted,
        "the exact completed reply recovers its receipt despite later chat and property order");
      for (const key of ["rootSourceMessageId", "resultMessageId", "afterHumanMessageId", "afterConversationMessageId"]) {
        await assert.rejects(context.service.postChannel({ ...command, managerReplyDraft: { ...managerReplyDraft, [key]: "different" } }, manager),
          /idempotencyConflict/u, "no completed reply can be redirected using its existing receipt");
      }
      for (const conflict of [{ publicProcessNote: { kind: "managerIntent", summary: "Working" } },
        { consultantUpdate: { kind: "progress", workItemId: "task-1", summary: "Working" } },
        { humanCommand: { kind: "research", agentIds: ["agent-1"], description: "Investigate" } }]) {
        await assert.rejects(context.service.postChannel({ ...command, ...conflict }, manager), /manager reply draft/u);
      }
      await assert.rejects(context.service.postChannel(command, authority()), /manager reply draft requires agent authority/u,
        "human callers cannot mint or replay an internal Agent checkpoint");
    } finally { context.cleanup(); }
  });

  /** Build the canonical memory curation proposal. */
  const proposal = (overrides = {}) => ({
    recordId: "mem-curate",
    provenance: {
      sourceKind: "chatMessage",
      sourceRef: "message-source",
      derivedFrom: [],
    },
    content: "The payments service owns idempotency keys.",
    idempotencyKey: "propose-curate",
    ...overrides,
  });

  /** Commit the canonical proposal through the collaboration service. */
  async function proposed(t, auth = authority()) {
    return await t.service.proposeMemory(proposal(), auth);
  }

  /** Preview and commit one version-fenced curation verb. */
  async function commit(t, verb, head, auth = authority(), overrides = {}) {
    const preview = await t.service.previewCuration(
      { recordId: head.recordId, verb, reason: "because" },
      auth,
    );
    return await t.service.curateMemory(
      {
        recordId: head.recordId,
        verb,
        expectedHeadVersion: head.version,
        idempotencyKey: `${verb}-${head.version}`,
        previewToken: preview.previewToken,
        reason: "because",
        ...overrides,
      },
      auth,
    );
  }

  await assertContractCase("UI-163: admitted project inputs bind to the committed chat message", async () => {
    const resolutions = [];
    const context = fixture({
      attachments: {

        /** Resolve admitted attachment IDs into safe message metadata. */
        async resolveForMessage(input) {
          resolutions.push(input);
          return input.attachmentIds.map((attachmentId) => ({
            attachmentId,
            versionId: `${attachmentId}:v1`,
            safeName: "requirements.md",
            detectedMediaType: "text/plain",
            byteLength: 14,
            contentDigest: `sha256:${"a".repeat(64)}`,
          }));
        },
      },
    });
    try {
      const channel = await context.service.firstChannelActivity({
        workItemId: "work-attachments",
        initialMembers: ["human-1", "agent-1"],
        content: "first",
        idempotencyKey: "attachments-create",
      }, authority());
      const posted = await context.service.postChannel({
        channelId: channel.channelId,
        expectedVersion: channel.version,
        content: "Review the attached requirements.",
        attachmentIds: ["attachment:one"],
        idempotencyKey: "attachments-post",
      }, authority());
      assert.deepEqual(resolutions, [{
        projectId: "project-1",
        sourceActorId: "human-1",
        attachmentIds: ["attachment:one"],
      }]);
      assert.deepEqual(posted.messages.at(-1).attachments, [{
        attachmentId: "attachment:one",
        versionId: "attachment:one:v1",
        safeName: "requirements.md",
        detectedMediaType: "text/plain",
        byteLength: 14,
        contentDigest: `sha256:${"a".repeat(64)}`,
      }]);
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-037: channel state persists, deduplicates, and membership fails closed", async () => {
    const context = fixture();
    try {
      const command = {
        workItemId: "work-1",
        initialMembers: ["human-1", "agent-1"],
        content: "first activity",
        idempotencyKey: "channel-create-1",
      };
      const first = await context.service.firstChannelActivity(command, authority());
      const repeated = await context.service.firstChannelActivity(command, authority());
      assert.deepEqual(repeated, first);
      const posted = await context.service.postChannel({
        channelId: first.channelId,
        expectedVersion: first.version,
        content: "follow-up",
        idempotencyKey: "channel-post-1",
      }, authority());
      assert.equal(posted.messages.length, 2);
      assert.equal(posted.messages[0].body, "first activity");
      assert.equal(posted.messages[0].authorKind, "human");
      assert.equal(posted.messages[1].body, "follow-up");
      assert.equal(posted.messages[1].authorKind, "human");
      const removed = await context.service.changeChannelMembers({
        channelId: first.channelId,
        expectedVersion: posted.version,
        members: ["agent-1"],
        idempotencyKey: "channel-members-1",
      }, authority());
      assert.equal(removed.version, 3);
      assert.equal(await context.service.readChannel(first.channelId, authority()), undefined);
      assert.equal(
        (await context.service.readChannel(
          first.channelId,
          authority({ actorId: "agent-1", actorKind: "agent" }),
        )).messages.length,
        2,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-341/PM-121: active Agent intent persists once and every target field binds its receipt", async () => {
    const context = fixture();
    try {
      const channel = await context.service.firstChannelActivity({ workItemId: "work-steer",
        initialMembers: ["human-1", "agent-1"], content: "Start", idempotencyKey: "steer-create" }, authority());
      const agentInput = { mode: "steer", agentId: "agent-1", agentAttemptId: "attempt-1", expectedVersion: 1 };
      const command = { channelId: channel.channelId, expectedVersion: channel.version,
        content: "Use the existing result", agentInput, idempotencyKey: "steer-message" };
      const posted = await context.service.postChannel(command, authority());
      assert.deepEqual(posted.messages.at(-1).agentInput, agentInput);
      const advanced = await context.service.postChannel({ channelId: channel.channelId, expectedVersion: posted.version,
        content: "An unrelated later message", idempotencyKey: "steer-later" }, authority());
      assert.deepEqual(await context.service.postChannel(command, authority()), posted,
        "a recovered receipt returns its own message, not the newer channel head");
      assert.deepEqual((await context.service.readChannel(channel.channelId, authority())).messages[1].agentInput, agentInput);
      for (const changed of [{ mode: "redirect" }, { agentId: "agent-2" }, { agentAttemptId: "attempt-2" }]) {
        await assert.rejects(context.service.postChannel({ ...command, agentInput: { ...agentInput, ...changed } }, authority()),
          /idempotencyConflict/u);
      }
      await assert.rejects(context.service.postChannel({ ...command, expectedVersion: advanced.version,
        idempotencyKey: "agent-spoofed-input" }, authority({ actorId: "agent-1", actorKind: "agent" })), /human authority/u);
      const current = await context.service.readChannel(channel.channelId, authority());
      assert.equal(current.version, advanced.version);
      assert.equal(current.messages.length, 3, "rejected intent mutations and agent authors append nothing");
    } finally { context.cleanup(); }
  });

  await assertContractCase("PM-125/UI-122: consultant Task and runtime attribution commit atomically with Project Chat", async () => {
    const context = fixture();
    const consultant = authority({
      actorId: "agent-1",
      actorKind: "agent",
      agentAttribution: {
        runtimeKind: "claude-code-cli",
        configuredModel: "claude-opus-5",
      },
    });
    try {
      const channel = await context.service.firstChannelActivity({
        workItemId: "project-room",
        initialMembers: ["human-1", "agent-1"],
        content: "Project room ready.",
        idempotencyKey: "typed-update-create",
      }, authority());
      const consultantUpdate = {
        workItemId: "task-1",
        kind: "blocked",
        summary: "Preview generation is absent.",
      };
      const posted = await context.service.postChannel({
        channelId: channel.channelId,
        expectedVersion: channel.version,
        content: "@manager Preview generation is absent.",
        consultantUpdate,
        idempotencyKey: "typed-update-post",
      }, consultant);

      assert.deepEqual(posted.messages.at(-1).consultantUpdate, consultantUpdate);
      assert.deepEqual(posted.messages.at(-1).agentAttribution, {
        runtimeKind: "claude-code-cli",
        configuredModel: "claude-opus-5",
      });
      assert.deepEqual(
        (await context.service.readChannel(channel.channelId, consultant))
          .messages.at(-1).consultantUpdate,
        consultantUpdate,
      );
      await assert.rejects(
        context.service.postChannel({
          channelId: channel.channelId,
          expectedVersion: posted.version,
          content: "not an agent update",
          consultantUpdate,
          idempotencyKey: "typed-update-human",
        }, authority()),
        /consultant update requires agent authority/u,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-053/PM-107: typed status and forecast sources survive event-store reload", async () => {
    const context = fixture();
    const manager = authority({ actorId: "agent-1", actorKind: "agent" });
    try {
      const channel = await context.service.firstChannelActivity({
        workItemId: "project-room",
        initialMembers: ["human-1", "agent-1"],
        content: "Project room ready.",
        idempotencyKey: "status-source-create",
      }, authority());
      const budget = {
        key: "project:budget",
        kind: "budget",
        valueRef: "budget:unavailable:project-status-v1",
        evidenceRef: "project-jira:project-1:42",
        asOf: "project-feed:42",
      };
      const capacity = {
        key: "project:capacity",
        kind: "activeWork",
        valueRef: "capacity:active:1:assigned:1",
        evidenceRef: "project-jira:project-1:42",
        asOf: "project-feed:42",
      };
      const work = {
        key: "work:task-1:active",
        kind: "activeWork",
        valueRef: "work-item:task-1:state:IN_PROGRESS",
        evidenceRef: "work-item:task-1:version:2",
        asOf: "project-feed:42",
      };
      const managerStatusAnswer = {
        contextReceiptId: "context-receipt-1",
        contextReceiptHash: "sha256:context-1",
        statusView: {
          projectId: "project-1",
          asOf: "project-feed:42",
          claims: [budget, capacity, work],
        },
        observedClaims: [work, budget],
        forecast: {
          scenarioId: "forecast:manager:1",
          version: 1,
          projectId: "project-1",
          inputBoundary: "project-feed:42",
          affectedWorkRefs: ["work-item:task-1:version:2"],
          assumptions: ["The current owner remains available."],
          excludedUncertainties: ["External review latency."],
          methodVersion: "project-lead-forecast-v1",
          confidenceClass: "medium",
          range: {
            earliest: "2026-08-31T12:00:00.000Z",
            latest: "2026-09-02T12:00:00.000Z",
          },
          budgetInputRef: budget.valueRef,
          capacityInputRef: capacity.valueRef,
          dependencyInputRefs: [],
          riskRefs: [],
          invalidationSubjects: [work.valueRef],
        },
      };
      const posted = await context.service.postChannel({
        channelId: channel.channelId,
        expectedVersion: channel.version,
        content: "Server-rendered status and forecast.",
        managerStatusAnswer,
        idempotencyKey: "status-source-post",
      }, manager);

      assert.deepEqual(posted.messages.at(-1).managerStatusAnswer, managerStatusAnswer);
      assert.deepEqual(
        (await context.service.readChannel(channel.channelId, manager))
          .messages.at(-1).managerStatusAnswer,
        managerStatusAnswer,
      );
      await assert.rejects(
        context.service.postChannel({
          channelId: channel.channelId,
          expectedVersion: posted.version,
          content: "Wrong project.",
          managerStatusAnswer: {
            ...managerStatusAnswer,
            statusView: { ...managerStatusAnswer.statusView, projectId: "project-2" },
          },
          idempotencyKey: "status-source-wrong-project",
        }, manager),
        /project mismatch/u,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-037: agents cannot change membership and cross-project reads are non-enumerating", async () => {
    const context = fixture();
    try {
      const channel = await context.service.firstChannelActivity({
        workItemId: "work-1",
        initialMembers: ["human-1", "agent-1"],
        content: "first",
        idempotencyKey: "create-1",
      }, authority());
      await assert.rejects(
        context.service.changeChannelMembers({
          channelId: channel.channelId,
          expectedVersion: 1,
          members: ["agent-1", "agent-2"],
          idempotencyKey: "members-agent",
        }, authority({ actorId: "agent-1", actorKind: "agent" })),
        /human authority/,
      );
      assert.equal(
        await context.service.readChannel(
          channel.channelId,
          authority({ projectId: "project-2" }),
        ),
        undefined,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("baseline 14.2: channel retries recover before version and duplicate-message guards", async () => {
    const context = fixture();
    try {
      const channel = await context.service.firstChannelActivity({
        workItemId: "work-retry",
        initialMembers: ["human-1", "agent-1"],
        content: "first",
        idempotencyKey: "retry-create",
      }, authority());
      const post = {
        channelId: channel.channelId,
        expectedVersion: channel.version,
        content: "committed once",
        idempotencyKey: "retry-post",
      };
      const posted = await context.service.postChannel(post, authority());
      const membership = {
        channelId: channel.channelId,
        expectedVersion: posted.version,
        members: ["human-1", "agent-1", "agent-2"],
        idempotencyKey: "retry-members",
      };
      const changed = await context.service.changeChannelMembers(membership, authority());
      await context.service.postChannel({
        channelId: channel.channelId,
        expectedVersion: changed.version,
        content: "advance beyond both receipts",
        idempotencyKey: "advance-post",
      }, authority());

      assert.deepEqual(await context.service.postChannel(post, authority()), posted);
      assert.deepEqual(
        await context.service.postChannel(
          { ...post, expectedVersion: changed.version },
          authority(),
        ),
        posted,
      );
      assert.deepEqual(
        await context.service.changeChannelMembers(membership, authority()),
        changed,
      );
      await assert.rejects(
        context.service.postChannel(
          { ...post, content: "changed meaning" },
          authority(),
        ),
        /idempotencyConflict/,
      );
      assert.equal(
        (await context.events.loadAggregate({
          tenantId: "tenant-1",
          aggregateType: "work_item_channel",
          aggregateId: channel.channelId,
        })).length,
        4,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-042: memory versions append through the event store and retain provenance", async () => {
    const context = fixture();
    try {
      const first = await context.service.proposeMemory({
        recordId: "memory-1",
        provenance: {
          sourceKind: "chatMessage",
          sourceRef: "event-source",
          derivedFrom: ["message-source"],
        },
        content: "Agent claim",
        idempotencyKey: "memory-1-v1",
      }, authority());
      assert.deepEqual({
        version: first.version,
        governance: first.governance,
        epistemic: first.epistemic,
        trust: first.trust,
      }, {
        version: 1,
        governance: "proposed",
        epistemic: "unverified",
        trust: "untrusted_data",
      });
      const second = await context.service.proposeMemory({
        recordId: "memory-1",
        provenance: {
          sourceKind: "humanEntry",
          sourceRef: "event-source",
          derivedFrom: [],
        },
        content: "Human correction",
        expectedHeadVersion: 1,
        idempotencyKey: "memory-1-v2",
      }, authority());
      assert.equal(second.version, 2);
      assert.equal(second.supersedesGeneration, 1);
      assert.equal((await context.service.readMemory("memory-1", authority())).content, "Human correction");
      assert.equal(
        await context.service.readMemory("memory-1", authority({ projectId: "project-2" })),
        undefined,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-124: agent writes are accepted/unverified/untrusted, idempotent, and human callers are denied", async () => {
    const context = fixture();
    const command = {
      recordId: "memory-agent-written",
      provenance: {
        sourceKind: "derived",
        sourceRef: "event-source",
        attemptId: "attempt:1",
        contextManifestId: "event-source",
        derivedFrom: ["message-source"],
      },
      content: "The release branch is selected explicitly.",
      idempotencyKey: "memory-agent-write-1",
    };
    try {
      const agentAuthority = authority({ actorId: "agent:manager", actorKind: "agent" });
      const first = await context.service.writeAgentMemory(command, agentAuthority);
      const repeated = await context.service.writeAgentMemory(command, agentAuthority);
      assert.deepEqual(repeated, first);
      assert.deepEqual({
        governance: first.governance,
        epistemic: first.epistemic,
        trust: first.trust,
        writtenBy: first.writtenBy,
      }, {
        governance: "accepted",
        epistemic: "unverified",
        trust: "untrusted_data",
        writtenBy: "agent:manager",
      });
      await assert.rejects(
        context.service.writeAgentMemory(
          { ...command, recordId: "memory-human-write", idempotencyKey: "human-write" },
          authority(),
        ),
        /notAuthorized/,
      );
      await assert.rejects(
        context.service.writeAgentMemory(
          { ...command, content: "Changed retry" },
          agentAuthority,
        ),
        /idempotencyConflict/,
      );
      assert.equal((await context.events.loadAggregate({
        tenantId: "tenant-1",
        aggregateType: "memory_record",
        aggregateId: command.recordId,
      })).length, 1);
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-134: deliberation metadata is idempotency-bound and a stable slot cannot be overwritten", async () => {
    const context = fixture();
    const command = {
      recordId: "deliberation:stable-slot",
      provenance: {
        sourceKind: "derived",
        sourceRef: "event-source",
        attemptId: "attempt:1",
        contextManifestId: "event-source",
        derivedFrom: ["message-source"],
      },
      content: "The timeout evidence does not cover cancellation.",
      deliberation: {
        sessionId: "design-review",
        kind: "counterclaim",
        sequence: 1,
        inReplyTo: { recordId: "deliberation:prior", version: 1 },
      },
      idempotencyKey: "deliberation-write-1",
    };
    try {
      const agentAuthority = authority({ actorId: "agent:reviewer", actorKind: "agent" });
      const first = await context.service.writeAgentMemory(command, agentAuthority);
      assert.deepEqual(
        await context.service.writeAgentMemory(command, agentAuthority),
        first,
      );
      assert.deepEqual(first.deliberation, command.deliberation);
      await assert.rejects(
        context.service.writeAgentMemory({
          ...command,
          deliberation: { ...command.deliberation, kind: "evidence" },
        }, agentAuthority),
        /idempotencyConflict/,
      );
      await assert.rejects(
        context.service.writeAgentMemory({
          ...command,
          content: "A different contribution cannot replace the same slot.",
          idempotencyKey: "deliberation-write-2",
        }, agentAuthority),
        /versionConflict/,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("baseline 14.2: memory proposal retries recover the committed generation before head guards", async () => {
    const context = fixture();
    const secondCommand = {
      recordId: "memory-retry",
      provenance: {
        sourceKind: "humanEntry",
        sourceRef: "event-source",
        derivedFrom: [],
      },
      content: "accepted correction",
      expectedHeadVersion: 1,
      idempotencyKey: "memory-retry-v2",
    };
    try {
      await context.service.proposeMemory({
        ...secondCommand,
        content: "initial",
        expectedHeadVersion: undefined,
        idempotencyKey: "memory-retry-v1",
      }, authority());
      const second = await context.service.proposeMemory(secondCommand, authority());
      await context.service.proposeMemory({
        ...secondCommand,
        content: "later generation",
        expectedHeadVersion: 2,
        idempotencyKey: "memory-retry-v3",
      }, authority());

      assert.deepEqual(
        await context.service.proposeMemory(secondCommand, authority()),
        second,
      );
      await assert.rejects(
        context.service.proposeMemory(
          { ...secondCommand, content: "changed meaning" },
          authority(),
        ),
        /idempotencyConflict/,
      );
      assert.equal(
        (await context.events.loadAggregate({
          tenantId: "tenant-1",
          aggregateType: "memory_record",
          aggregateId: "memory-retry",
        })).length,
        3,
      );
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("ADR-042: unresolved provenance and stale expected versions never append", async () => {
    const context = fixture();
    try {
      await assert.rejects(
        context.service.proposeMemory({
          recordId: "memory-bad",
          provenance: {
            sourceKind: "derived",
            sourceRef: "missing",
            derivedFrom: [],
          },
          content: "unsourced",
          idempotencyKey: "bad-1",
        }, authority()),
        /provenanceUnresolved/,
      );
      assert.equal(await context.service.readMemory("memory-bad", authority()), undefined);
    } finally {
      context.cleanup();
    }
  });

  await assertContractCase("NFR-PERF-001: every provenance ref is resolved in one batch, not one lookup per ref", async () => {
    const directory = mkdtempSync(join(tmpdir(), "orchestra-collab-batch-"));
    const events = new SqliteEventStore({ dbPath: join(directory, "events.sqlite") });
    const calls = [];
    let sequence = 0;
    let time = 0;
    const service = new CollaborationService({
      events,
      clock: {
        now: () => new Date(
          Date.parse("2026-07-25T12:00:00.000Z") + (time += 1) * 1_000,
        ).toISOString(),
      },
      eventIds: { nextId: () => `event-${sequence += 1}` },
      digest,
      sourceRefsResolve: async ({ sourceRefs }) => {
        calls.push([...sourceRefs]);
        return new Set(sourceRefs);
      },
    });
    try {
      const derivedFrom = Array.from({ length: 250 }, (_, index) => `derived-${index}`);
      await service.proposeMemory({
        recordId: "mem-batch",
        provenance: { sourceKind: "derived", sourceRef: "message-source", derivedFrom },
        content: "batched provenance",
        idempotencyKey: "propose-batch",
      }, authority());
      // One call carrying every ref. Resolving per ref meant one complete project-feed
      // scan each, so 251 refs meant 251 scans in a single request.
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], ["message-source", ...derivedFrom]);
    } finally {
      events.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  await assertContractCase("MEM-110: a ref the batch does not return still fails provenance closed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "orchestra-collab-partial-"));
    const events = new SqliteEventStore({ dbPath: join(directory, "events.sqlite") });
    let sequence = 0;
    let time = 0;
    const service = new CollaborationService({
      events,
      clock: {
        now: () => new Date(
          Date.parse("2026-07-25T12:00:00.000Z") + (time += 1) * 1_000,
        ).toISOString(),
      },
      eventIds: { nextId: () => `event-${sequence += 1}` },
      digest,
      // The source resolves; one derived ref does not.
      sourceRefsResolve: async ({ sourceRefs }) =>
        new Set(sourceRefs.filter((ref) => ref !== "derived-missing")),
    });
    try {
      await assert.rejects(
        service.proposeMemory({
          recordId: "mem-partial",
          provenance: {
            sourceKind: "derived",
            sourceRef: "message-source",
            derivedFrom: ["derived-present", "derived-missing"],
          },
          content: "partially sourced",
          idempotencyKey: "propose-partial",
        }, authority()),
        /provenanceUnresolved/u,
      );
    } finally {
      events.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  await assertContractCase("ADR-042 §1: promote admits a record, which is what makes it deliverable", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      assert.equal(head.governance, "proposed");

      const admitted = await commit(t, "promote", head);
      assert.equal(admitted.governance, "accepted");
      // §3: admission appends rather than rewriting.
      assert.equal(admitted.version, head.version + 1);
      assert.equal(admitted.supersedesGeneration, head.version);
      assert.equal(admitted.admittedBy, "human-1");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-042 §7: an agent cannot admit, verify, or tombstone", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const agent = authority({ actorId: "agent-a", actorKind: "agent" });

      for (const verb of ["promote", "verify", "tombstone"]) {
        await assert.rejects(
          () => t.service.previewCuration({ recordId: head.recordId, verb }, agent),
          /notAuthorized/,
          `an agent previewed ${verb}`,
        );
      }
      // The one verb agents do have. Contesting is cheap by design.
      const preview = await t.service.previewCuration(
        { recordId: head.recordId, verb: "contradict" },
        agent,
      );
      assert.equal(preview.permitted, true);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-044: the preview states the delivery consequence, not just the governance word", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const preview = await t.service.previewCuration(
        { recordId: head.recordId, verb: "promote" },
        authority(),
      );
      // A proposed record does not deliver; admitting it is precisely what changes that.
      assert.equal(preview.deliversBefore, false);
      assert.equal(preview.deliversAfter, true);
      assert.equal(preview.atVersion, head.version);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-041 §5 shape: a preview bound to one generation cannot commit against another", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const stale = await t.service.previewCuration(
        { recordId: head.recordId, verb: "verify" },
        authority(),
      );
      // Someone else curates first, moving the record on.
      const moved = await commit(t, "promote", head);

      await assert.rejects(
        () => t.service.curateMemory({
          recordId: head.recordId,
          verb: "verify",
          expectedHeadVersion: moved.version,
          idempotencyKey: "verify-stale",
          previewToken: stale.previewToken,
        }, authority()),
        /stalePreview/,
        "a preview shown against an older generation was accepted",
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("14.2: a stale expected version is refused rather than clobbering", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const preview = await t.service.previewCuration(
        { recordId: head.recordId, verb: "promote" },
        authority(),
      );
      await assert.rejects(
        () => t.service.curateMemory({
          recordId: head.recordId,
          verb: "promote",
          expectedHeadVersion: head.version + 5,
          idempotencyKey: "promote-stale",
          previewToken: preview.previewToken,
        }, authority()),
        /versionConflict/,
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-042 §3: curation builds a chain the log can replay", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const admitted = await commit(t, "promote", head);
      const verified = await commit(t, "verify", admitted);
      const disputed = await commit(t, "contradict", verified);

      assert.deepEqual(
        [head.version, admitted.version, verified.version, disputed.version],
        [1, 2, 3, 4],
      );
      assert.equal(disputed.epistemic, "disputed");
      // Verifying did not raise trust: the axes stay independent.
      assert.equal(verified.trust, head.trust);

      // Every generation is still in the log, in order.
      const stored = await t.events.loadAggregate({
        tenantId: "tenant-1",
        aggregateType: "memory_record",
        aggregateId: head.recordId,
      });
      assert.deepEqual(
        stored.map((e) => e.payload.transition),
        ["proposed", "promote", "verify", "contradict"],
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-042 §7: all remaining curation verbs append explicit generations", async () => {
    const t = fixture();
    try {
      const initial = await t.service.proposeMemory(proposal({
        provenance: {
          sourceKind: "humanEntry",
          sourceRef: "event-source",
          derivedFrom: [],
        },
      }), authority());
      const admitted = await commit(t, "promote", initial);
      const declassified = await commit(t, "declassify", admitted);
      assert.equal(declassified.trust, "untrusted_data");
      assert.equal(declassified.declassifiedBy, "human-1");
      const redacted = await commit(t, "redact", declassified);
      assert.equal(redacted.content, undefined);
      assert.equal(redacted.redaction.reason, "because");
      const restored = await commit(t, "restore", redacted);
      assert.equal(restored.content, initial.content);
      assert.equal(restored.governance, "proposed");
      assert.equal(restored.restoredFromGeneration, declassified.version);
      const superseded = await commit(t, "supersede", restored);
      assert.equal(superseded.epistemic, "superseded");
      assert.deepEqual(
        [initial, admitted, declassified, redacted, restored, superseded]
          .map((version) => version.version),
        [1, 2, 3, 4, 5, 6],
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-042 §7/14.2: an exact curation retry returns the original generation", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const preview = await t.service.previewCuration(
        { recordId: head.recordId, verb: "contradict", reason: "same reason" },
        authority(),
      );
      const command = {
        recordId: head.recordId,
        verb: "contradict",
        expectedHeadVersion: head.version,
        idempotencyKey: "contradict-retry",
        previewToken: preview.previewToken,
        reason: "same reason",
      };
      const first = await t.service.curateMemory(command, authority());
      const repeated = await t.service.curateMemory(command, authority());
      assert.deepEqual(repeated, first);
      const stored = await t.events.loadAggregate({
        tenantId: "tenant-1",
        aggregateType: "memory_record",
        aggregateId: head.recordId,
      });
      assert.equal(stored.length, 2);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-044 §3: preview binds reason, policy, event position, and invalidation", async () => {
    const t = fixture();
    try {
      const head = await proposed(t);
      const preview = await t.service.previewCuration(
        { recordId: head.recordId, verb: "contradict", reason: "shown" },
        authority(),
      );
      assert.equal(preview.policyVersion, "memory-curation-v1");
      assert.equal(typeof preview.eventPosition, "string");
      assert.deepEqual(preview.invalidation, {
        snapshots: [],
        caches: [],
        handoffs: [],
        agents: [],
      });
      await assert.rejects(
        () => t.service.curateMemory({
          recordId: head.recordId,
          verb: "contradict",
          expectedHeadVersion: head.version,
          idempotencyKey: "changed-reason",
          previewToken: preview.previewToken,
          reason: "different",
        }, authority()),
        /stalePreview/,
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("MEM-105/110: curation scans every authorized feed page", async () => {
    const t = fixture({ projectPageLimit: 2 });
    try {
      const head = await proposed(t);
      for (const [index, aggregateType, aggregateId, payload] of [
        [1, "unrelated", "unrelated-1", { value: "other" }],
        [2, "unrelated", "unrelated-2", { value: "other" }],
        [3, "agent_snapshot", "agent-snapshot-1", { recordId: head.recordId }],
      ]) {
        const appended = await t.events.append({
          idempotencyKey: `source-${index}`,
          idempotencyFingerprint: `source-${index}-fingerprint`,
          expectedVersion: 0,
          event: {
            id: `source-event-${index}`,
            schema: "orchestra.test.source.v1",
            tenantId: authority().tenantId,
            aggregateType,
            aggregateId,
            projectId: authority().projectId,
            occurredAt: `2026-07-25T12:01:0${index}.000Z`,
            actor: { kind: "system", id: "source-test" },
            correlationId: "source-test",
            classification: ["internal"],
            payload,
          },
        });
        assert.equal(appended.status, "appended");
      }

      const preview = await t.service.previewCuration(
        { recordId: head.recordId, verb: "contradict", reason: "shown" },
        authority(),
      );
      assert.deepEqual(preview.invalidation.agents, ["agent-snapshot-1"]);
      assert.deepEqual(preview.invalidation.snapshots, ["agent-snapshot-1"]);
      assert.equal(preview.eventPosition, "4");
    } finally {
      t.cleanup();
    }
  });
  await assertContractCase("MEM-101/PM-133: reports persist before memory, stay small, and obey read authority", async () => {
    const reports = new FakeProjectReportStore();
    const context = fixture({ reports });
    const actor = authority({ actorKind: "agent", actorId: "agent:manager" });
    const command = { ...proposal(), recordId: "report:one", agentKey: "design-report", content: "# Design findings\n\n" + "The system uses project storage. ".repeat(200) };
    try {
      reports.failWrites = true;
      await assert.rejects(context.service.writeAgentMemory(command, actor), /PROJECT_REPORT_STORE_UNAVAILABLE/);
      assert.equal(await context.service.readMemory(command.recordId, actor), undefined);
      reports.failWrites = false;
      const result = await context.service.writeAgentMemory(command, actor);
      assert.ok(result.content.length < 1_000);
      assert.ok(result.report.summary.length <= 400);
      assert.equal(JSON.parse(result.content).kind, "projectReport");
      assert.equal((await context.service.readReport(command.recordId, actor)).content, command.content);
      assert.deepEqual(await context.service.writeAgentMemory(command, actor), result);
      assert.equal(reports.files.size, 1);
      const automatic = { ...proposal(), recordId: "automatic:report", agentKey: "findings",
        idempotencyKey: "automatic:report", content: "Unicode findings: " + "界".repeat(700) };
      const saved = await context.service.writeAgentMemory(automatic, actor);
      assert.equal(saved.report.kind, "projectReport", "UTF-8 bytes trigger indirection without a naming convention");
      assert.equal((await context.service.readReport(saved.recordId, actor)).content, automatic.content);
      assert.ok(Buffer.byteLength(saved.content) < 2_048);
      assert.deepEqual(await context.service.writeAgentMemory(automatic, actor), saved);
      assert.equal(reports.files.size, 2);
      const boundary = { ...proposal(), recordId: "inline:boundary", idempotencyKey: "inline:boundary", content: "x".repeat(2048) };
      assert.equal((await context.service.writeAgentMemory(boundary, actor)).content, boundary.content);
      await context.service.writeAgentMemory({ ...proposal(), recordId: "forged:report", idempotencyKey: "forged:report", content: result.content }, actor);
      await assert.rejects(context.service.readReport("forged:report", actor), /notFound/);

      await assert.rejects(context.service.readReport(command.recordId, { ...actor, projectId: "other" }), /notFound/);
      const room = await context.service.writeAgentMemory({ ...proposal(), recordId: "room:one", idempotencyKey: "room:one",
        content: "# Research\nThe reference supports this observation.", deliberation: { sessionId: "room:1", kind: "fact", sequence: 1 } }, actor);
      assert.equal(JSON.parse(room.content).kind, "projectReport");
      const plain = await context.service.writeAgentMemory({ ...proposal(), recordId: "plain:one", idempotencyKey: "plain:one" }, actor);
      assert.equal(plain.content, proposal().content);
      const preview = await context.service.previewCuration({ recordId: result.recordId, verb: "redact", reason: "removed" }, authority());
      await context.service.curateMemory({ recordId: result.recordId, verb: "redact", reason: "removed", expectedHeadVersion: result.version,
        previewToken: preview.previewToken, idempotencyKey: "redact-report" }, authority());
      await assert.rejects(context.service.readReport(command.recordId, actor), /notFound/);
    } finally { context.cleanup(); }
  });

}
