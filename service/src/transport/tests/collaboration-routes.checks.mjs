/** Collaboration HTTP contracts backed by the production service and a temporary SQLite event store. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollaborationService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { FileProjectInputAttachmentStore } from "../../../dist/infrastructure/project-input-attachments/index.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerCollaborationRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify channel and memory commands through authenticated route injection, including hidden-project and malformed-input failures. */
export async function verifyContract() {
  const TOKEN = "collaboration-test-token-with-thirty-two-bytes";

  /** Hash event content for the collaboration service fixture. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");

  /** Create an isolated SQLite-backed collaboration server and its cleanup callback. */
  async function fixture({ validateHumanMessage = async () => {}, messageCommitted } = {}) {
    const directory = mkdtempSync(join(tmpdir(), "collaboration-routes-"));
    const events = new SqliteEventStore({ dbPath: join(directory, "events.db") });
    let sequence = 0;
    const attachments = new FileProjectInputAttachmentStore(join(directory, "inputs"));
    const service = new CollaborationService({
      events, attachments,
      clock: { now: () => "2026-07-25T12:00:00.000Z" },
      eventIds: { nextId: () => `event-${sequence += 1}` },
      digest,
      sourceRefsResolve: async ({ sourceRefs }) => new Set(sourceRefs),
    });
    const ids = { nextId: () => `request-${sequence += 1}` };
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-1",
        subjectId: "human-1",
      }),
      requestIds: ids,
      correlationIds: ids,

      /** Bind collaboration routes to the service and one human project grant. */
      registerRoutes(instance) {
        registerCollaborationRoutes(instance, {
          service,
          // Admit metadata so rejection proves the command boundary, not a missing hook.
          validateHumanMessage,
          ...(messageCommitted === undefined ? {} : { messageCommitted }),
          authorizer: {

            /** Construct human collaboration authority only for the fixture project. */
            async authorize(input) {
              return input.projectId === "project-1"
                ? {
                    status: "authorized",
                    authority: {
                      tenantId: input.tenantId,
                      projectId: "project-1",
                      actorId: input.subjectId,
                      actorKind: "human",
                      correlationId: "correlation-1",
                      classification: ["internal"],
                    },
                  }
                : { status: "denied" };
            },
          },
        });
      },
    });
    return {
      server, service, attachments,
      cleanup: async () => {
        await server.close();
        events.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      },
    };
  }

  await assertContractCase("Plan §2a: authenticated channel and memory commands survive HTTP and SQLite", async () => {
    const context = await fixture();
    try {
      const created = await context.server.inject({
        method: "POST",
        url: "/phase3/channels",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          projectId: "project-1",
          workItemId: "work-1",
          initialMembers: ["human-1"],
          content: "hello",
          idempotencyKey: "create-1",
        },
      });
      assert.equal(created.statusCode, 201);
      const channel = created.json().channel;
      const read = await context.server.inject({
        method: "GET",
        url: `/phase3/channels/${channel.channelId}?projectId=project-1`,
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(read.statusCode, 200);
      assert.equal(read.json().channel.messages.length, 1);
      assert.equal(read.json().channel.messages[0].body, "hello");
      for (const kind of ["debate", "discuss", "chatroom"]) {
        const removed = await context.server.inject({ method: "POST", url: `/phase3/channels/${channel.channelId}/messages`,
          headers: { "x-orchestra-session": TOKEN }, payload: { projectId: "project-1", expectedVersion: channel.version,
            content: "Compare approaches", idempotencyKey: `removed-${kind}`,
            humanCommand: { kind, agentIds: ["a", "b"], description: "Compare approaches" } } });
        assert.equal(removed.statusCode, 400);
      }
      const unchanged = await context.server.inject({ method: "GET",
        url: `/phase3/channels/${channel.channelId}?projectId=project-1`, headers: { "x-orchestra-session": TOKEN } });
      assert.equal(unchanged.json().channel.messages.length, 1, "removed commands never commit a message or dispatch work");
      // ADR-354: a new research command is one run for one subagent, with its method and limits.
      const research = { method: "sources", maxMinutes: 60, maxAttempts: 20 };
      for (const [index, command] of [{ kind: "research", agentIds: ["a"], description: "Research approaches" },
        { kind: "research", agentIds: ["a", "b"], description: "Research approaches", research },
        { kind: "research", agentIds: ["a"], description: "Research approaches", research: { ...research, maxMinutes: 2 } },
        { kind: "task", agentIds: ["a"], description: "Research approaches", research }].entries()) {
        const refused = await context.server.inject({ method: "POST", url: `/phase3/channels/${channel.channelId}/messages`,
          headers: { "x-orchestra-session": TOKEN }, payload: { projectId: "project-1", expectedVersion: channel.version,
            content: "Research approaches", idempotencyKey: `refused-research-${index}`, humanCommand: command } });
        assert.equal(refused.statusCode, 400, `${index}: ${refused.body}`);
      }
      const current = await context.server.inject({ method: "POST", url: `/phase3/channels/${channel.channelId}/messages`,
        headers: { "x-orchestra-session": TOKEN }, payload: { projectId: "project-1", expectedVersion: channel.version,
          content: "Research approaches", idempotencyKey: "current-research",
          humanCommand: { kind: "research", agentIds: ["a"], description: "Research approaches", research } } });
      assert.deepEqual([current.statusCode, current.json().code], [400, "HUMAN_COMMAND_REMOVED"], current.body);
      for (const [kind, extra] of [["question", {}], ["task", { task: { kind: "implementation", artifactPolicy: "evidenceOnly",
        acceptanceCriteria: ["Check"], evidenceRequirements: ["Evidence"], stopCondition: "Stop" } }]]) {
        const refused = await context.server.inject({ method: "POST", url: `/phase3/channels/${channel.channelId}/messages`,
          headers: { "x-orchestra-session": TOKEN }, payload: { projectId: "project-1", expectedVersion: channel.version,
            content: "Direct work", idempotencyKey: "retired-" + kind, humanCommand: { kind, agentIds: ["a"], description: "Direct work", ...extra } } });
        assert.deepEqual([refused.statusCode, refused.json().code], [400, "HUMAN_COMMAND_REMOVED"]);
      }
      const oldCommand = { kind: "research", agentIds: ["a"], description: "Old research", research };
      const oldPayload = { projectId: "project-1", expectedVersion: channel.version, content: "Old research", idempotencyKey: "saved-research", humanCommand: oldCommand };
      const legacy = await context.service.postChannel({ channelId: channel.channelId, expectedVersion: channel.version,
        content: oldPayload.content, idempotencyKey: oldPayload.idempotencyKey, humanCommand: oldCommand },
      { tenantId: "tenant-1", projectId: "project-1", actorId: "human-1", actorKind: "human", correlationId: "legacy-fixture", classification: ["internal"] });
      const retried = await context.server.inject({ method: "POST", url: `/phase3/channels/${channel.channelId}/messages`,
        headers: { "x-orchestra-session": TOKEN }, payload: oldPayload });
      assert.equal(retried.statusCode, 202, retried.body);
      assert.equal(retried.json().channel.version, legacy.version, "an exact saved command reconciles without a new append");
      const changed = await context.server.inject({ method: "POST", url: `/phase3/channels/${channel.channelId}/messages`,
        headers: { "x-orchestra-session": TOKEN }, payload: { ...oldPayload, content: "Changed old request" } });
      assert.equal(changed.statusCode, 409, "a different request cannot reuse the saved command identity");

      const memory = await context.server.inject({
        method: "POST",
        url: "/phase3/memory/proposals",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          projectId: "project-1",
          recordId: "memory-1",
          sourceKind: "chatMessage",
          sourceRef: "event-source",
          derivedFrom: [],
          content: "claim",
          idempotencyKey: "memory-1",
        },
      });
      assert.equal(memory.statusCode, 201);
      assert.equal(memory.json().memory.governance, "proposed");
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("UI-163/PM-121: both project modes deliver the brief and its admitted input to the Manager together", async () => {
    for (const journeyMode of ["guided", "oneShot"]) {
      const committed = [];
      const context = await fixture({ messageCommitted: async message => { committed.push(message); } });
      try {
        const headers = { "x-orchestra-session": TOKEN };
        const projectId = "project-1";
        const created = await context.server.inject({ method: "POST", url: "/phase3/channels", headers,
          payload: { projectId, workItemId: "project-room", initialMembers: ["human-1", "agent-1"],
            content: "Start", idempotencyKey: "journey-create" } });
        assert.equal(created.statusCode, 201, created.body);
        const { channelId, version } = created.json().channel;
        const file = await context.attachments.admit({ projectId, sourceActorId: "human-1", idempotencyKey: "brief-upload",
          displayName: "walk.md", declaredMediaType: "text/markdown", bytes: new TextEncoder().encode("# Trail map"),
          createdAt: "2026-07-25T12:00:00.000Z" });
        const sent = await context.server.inject({ method: "POST", url: `/phase3/channels/${channelId}/messages`, headers,
          payload: { projectId, expectedVersion: version, content: "Build a game", journeyMode, journeyKind: "game",
            attachmentIds: [file.attachmentId], idempotencyKey: "brief-send" } });
        assert.equal(sent.statusCode, 202, sent.body);
        const message = sent.json().channel.messages.at(-1);
        assert.equal(message.attachments[0].contentDigest, file.contentDigest);
        assert.equal(committed.length, 1);
        assert.equal(committed[0].journeyMode, journeyMode);
        assert.equal(committed[0].journeyKind, "game");
        assert.deepEqual(committed[0].attachments, message.attachments);
      } finally {
        await context.cleanup();
      }
    }
  });

  await assertContractCase("PM-121: only a human message can switch the workflow, and each retry is bound to its original mode", async () => {
    const validated = [], committed = [];
    const context = await fixture({ validateHumanMessage: async input => { validated.push(input); },
      messageCommitted: async input => { committed.push(input); } });
    try {
      const headers = { "x-orchestra-session": TOKEN };
      const created = await context.server.inject({ method: "POST", url: "/phase3/channels", headers,
        payload: { projectId: "project-1", workItemId: "project-room", initialMembers: ["human-1", "agent-1"],
          content: "Start", idempotencyKey: "journey-create" } });
      assert.equal(created.statusCode, 201, created.body);
      const { channelId, version } = created.json().channel;
      const post = payload => context.server.inject({ method: "POST", url: `/phase3/channels/${channelId}/messages`, headers, payload });
      const start = { projectId: "project-1", expectedVersion: version, content: "Build a game", journeyMode: "oneShot", journeyKind: "game", idempotencyKey: "journey-start" };
      const first = await post(start);
      assert.equal(first.statusCode, 202, first.body);
      const original = first.json().channel;
      assert.equal(original.messages.at(-1).journeyMode, "oneShot");
      assert.equal(validated[0].journeyMode, "oneShot");
      assert.equal(committed[0].journeyMode, "oneShot");
      assert.equal(original.messages.at(-1).journeyKind, "game");
      assert.equal(validated[0].journeyKind, "game");
      assert.equal(committed[0].journeyKind, "game");
      const change = { ...start, journeyKind: undefined, expectedVersion: original.version, content: "Review each stage", journeyMode: "guided", idempotencyKey: "journey-switch" };
      const switched = await post(change);
      assert.equal(switched.statusCode, 202, switched.body);
      assert.equal(committed.at(-1).journeyMode, "guided");

      const replay = await post(start);
      assert.equal(replay.statusCode, 202, replay.body);
      assert.deepEqual(replay.json().channel, original);
      assert.equal(committed.at(-1).messageId, original.messages.at(-1).messageId);
      assert.equal(committed.at(-1).journeyMode, "oneShot");
      const delivered = committed.length;
      for (const fields of [{ journeyMode: "guided" }, { journeyMode: undefined, journeyKind: undefined },
        { journeyKind: "app" }, { journeyKind: undefined }]) {
        const conflict = await post({ ...start, ...fields });
        assert.equal(conflict.statusCode, 409, conflict.body);
      }
      const expectedVersion = switched.json().channel.version;
      const invalid = [null, "one-shot", ["guided"], true, { mode: "oneShot" }].map(journeyMode => ({ journeyMode }));
      invalid.push({ journeyKind: ["game"] }, { journeyKind: null }, { journeyKind: "unsupported" }, { journeyMode: undefined },
        { content: "   " }, { content: undefined }, { humanCommand: { kind: "question", agentIds: ["agent-1"], description: "Why?" } });
      for (const [index, fields] of invalid.entries()) {
        const refused = await post({ ...start, expectedVersion, idempotencyKey: `journey-invalid-${index}`, ...fields });
        assert.equal(refused.statusCode, 400, refused.body);
      }
      assert.equal(committed.length, delivered, "a conflicting retry or invalid switch never reaches delivery");
      await assert.rejects(context.service.postChannel({ channelId, expectedVersion, content: "I prefer automation",
        journeyMode: "oneShot", journeyKind: "video", idempotencyKey: "journey-spoof" }, { tenantId: "tenant-1", projectId: "project-1",
        actorKind: "agent", actorId: "agent-1", correlationId: "journey-test", classification: ["internal"] }), /human authority/u);

      const read = await context.server.inject({ method: "GET", url: `/phase3/channels/${channelId}?projectId=project-1`, headers });
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual(read.json().channel.messages.map(message => message.journeyMode), [undefined, "oneShot", "guided"]);
      assert.deepEqual(read.json().channel.messages.map(message => message.journeyKind), [undefined, "game", undefined]);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("ADR-341/PM-121: HTTP steering commits exact human intent and retries deliver the original message", async () => {
    const validated = [], committed = [];
    const context = await fixture({ validateHumanMessage: async (input) => { validated.push(input); },
      messageCommitted: async (input) => { committed.push(input); } });
    try {
      const headers = { "x-orchestra-session": TOKEN };
      const created = await context.server.inject({ method: "POST", url: "/phase3/channels", headers,
        payload: { projectId: "project-1", workItemId: "work-steer", initialMembers: ["human-1"],
          content: "Start", idempotencyKey: "steer-create" } });
      assert.equal(created.statusCode, 201, created.body);
      const first = created.json().channel;
      const url = `/phase3/channels/${first.channelId}/messages`;
      const agentInput = { mode: "redirect", agentId: "manager-1", agentAttemptId: "attempt-1", expectedVersion: 1 };
      const payload = { projectId: "project-1", expectedVersion: first.version, content: "Use the existing evidence",
        agentInput, idempotencyKey: "steer-post" };
      const posted = await context.server.inject({ method: "POST", url, headers, payload });
      assert.equal(posted.statusCode, 202, posted.body);
      const message = posted.json().channel.messages.at(-1);
      assert.deepEqual(message.agentInput, agentInput);
      assert.deepEqual(validated[0].agentInput, agentInput);
      assert.equal(committed[0].authorId, "human-1");
      assert.equal(committed[0].authorKind, "human");
      assert.deepEqual(committed[0].agentInput, agentInput);
      const later = await context.server.inject({ method: "POST", url, headers,
        payload: { projectId: "project-1", expectedVersion: posted.json().channel.version,
          content: "A later message", idempotencyKey: "steer-later" } });
      assert.equal(later.statusCode, 202, later.body);
      const retried = await context.server.inject({ method: "POST", url, headers, payload });
      assert.equal(retried.statusCode, 202, retried.body);
      assert.equal(committed.at(-1).messageId, message.messageId);
      assert.equal(committed.at(-1).content, payload.content);
      assert.deepEqual(committed.at(-1).agentInput, agentInput);
      assert.equal(retried.json().channel.version, posted.json().channel.version);
      const before = committed.length;
      for (const [index, malformed] of [{ ...agentInput, mode: "queue" }, { ...agentInput, mode: ["steer"] }, { ...agentInput, expectedVersion: 2 },
        { ...agentInput, native: true }, { ...agentInput, agentAttemptId: "" }].entries()) {
        const rejected = await context.server.inject({ method: "POST", url, headers,
          payload: { ...payload, agentInput: malformed, idempotencyKey: `bad-steer-${index}` } });
        assert.equal(rejected.statusCode, 400, rejected.body);
      }
      const mixed = await context.server.inject({ method: "POST", url, headers, payload: { ...payload,
        humanCommand: { kind: "research", agentIds: ["manager-1"], description: "Research", research: { method: "sources", maxMinutes: 60, maxAttempts: 20 } },
        idempotencyKey: "mixed-input" } });
      assert.equal(mixed.statusCode, 400, mixed.body);
      assert.equal((await context.server.inject({ method: "POST", url, payload })).statusCode, 401);
      assert.equal((await context.server.inject({ method: "POST", url, headers,
        payload: { ...payload, projectId: "project-2" } })).statusCode, 404);
      assert.equal(committed.length, before, "invalid or unauthorized input cannot reach post-commit delivery");
      const current = await context.server.inject({ method: "GET", url: `/phase3/channels/${first.channelId}?projectId=project-1`, headers });
      assert.equal(current.json().channel.messages.length, 3);
    } finally { await context.cleanup(); }
  });

  await assertContractCase("ADR-360/UI-175: a message from Design mode carries the design in view through the check, the commit and delivery; a malformed one or one on a direct command is refused", async () => {
    const validated = [], committed = [];
    const context = await fixture({ validateHumanMessage: async (input) => {
      validated.push(input);
      // The composition checks the design in view against the stored design.
      if (input.design?.screenId === "credits") throw Object.assign(new Error("DESIGN_FOCUS_NOT_FOUND"), { statusCode: 400, orchestraReasonCode: "DESIGN_FOCUS_NOT_FOUND" });
    }, messageCommitted: async (input) => { committed.push(input); } });
    try {
      const headers = { "x-orchestra-session": TOKEN };
      const created = await context.server.inject({ method: "POST", url: "/phase3/channels", headers,
        payload: { projectId: "project-1", workItemId: "work-design", initialMembers: ["human-1"], content: "Start", idempotencyKey: "design-create" } });
      assert.equal(created.statusCode, 201, created.body);
      const first = created.json().channel;
      const url = `/phase3/channels/${first.channelId}/messages`;
      const design = { name: "emberfall", revision: 2, screenId: "title", blockId: "play" };
      const payload = { projectId: "project-1", expectedVersion: first.version, content: "Make the play button bigger", design, idempotencyKey: "design-post" };
      const posted = await context.server.inject({ method: "POST", url, headers, payload });
      assert.equal(posted.statusCode, 202, posted.body);
      assert.deepEqual(posted.json().channel.messages.at(-1).design, design);
      assert.deepEqual([validated.at(-1).design, committed.at(-1).design, committed.at(-1).authorKind], [design, design, "human"]);
      const retried = await context.server.inject({ method: "POST", url, headers, payload });
      assert.deepEqual([retried.statusCode, retried.json().channel.version], [202, posted.json().channel.version], "a retry is the same message");
      const before = committed.length;
      const next = { ...payload, expectedVersion: posted.json().channel.version };
      const missing = await context.server.inject({ method: "POST", url, headers,
        payload: { ...next, design: { ...design, screenId: "credits" }, idempotencyKey: "design-missing" } });
      assert.deepEqual([missing.statusCode, missing.json().code], [400, "DESIGN_FOCUS_NOT_FOUND"]);
      for (const [index, malformed] of [{ ...design, revision: 0 }, { ...design, name: "Emberfall" }, { ...design, extra: true }, { name: "emberfall" },
        "emberfall", null].entries()) {
        const rejected = await context.server.inject({ method: "POST", url, headers, payload: { ...next, design: malformed, idempotencyKey: `design-bad-${index}` } });
        assert.equal(rejected.statusCode, 400, rejected.body);
      }
      const command = await context.server.inject({ method: "POST", url, headers, payload: { ...next,
        humanCommand: { kind: "research", agentIds: ["manager-1"], description: "Research", research: { method: "sources", maxMinutes: 60, maxAttempts: 20 } },
        idempotencyKey: "design-command" } });
      assert.equal(command.statusCode, 400, command.body);
      assert.equal(committed.length, before, "a refused design reaches no delivery");
      const current = await context.server.inject({ method: "GET", url: `/phase3/channels/${first.channelId}?projectId=project-1`, headers });
      assert.equal(current.json().channel.messages.length, 2);
    } finally { await context.cleanup(); }
  });

  await assertContractCase("ADR-498/UI-175: a message about the running app carries the Preview page and pointed element through the check, the commit and delivery", async () => {
    const validated = [], committed = [];
    const context = await fixture({ validateHumanMessage: async (input) => { validated.push(input); },
      messageCommitted: async (input) => { committed.push(input); } });
    try {
      const headers = { "x-orchestra-session": TOKEN };
      const created = await context.server.inject({ method: "POST", url: "/phase3/channels", headers,
        payload: { projectId: "project-1", workItemId: "work-preview", initialMembers: ["human-1"], content: "Start", idempotencyKey: "preview-create" } });
      const first = created.json().channel;
      const url = `/phase3/channels/${first.channelId}/messages`;
      const preview = { path: "/checkout", element: { path: "main > form > button:nth-of-type(2)", tag: "button", text: "Pay now" } };
      const payload = { projectId: "project-1", expectedVersion: first.version, content: "Make this button green", preview, idempotencyKey: "preview-post" };
      const posted = await context.server.inject({ method: "POST", url, headers, payload });
      assert.equal(posted.statusCode, 202, posted.body);
      assert.deepEqual([posted.json().channel.messages.at(-1).preview, validated.at(-1).preview, committed.at(-1).preview], [preview, preview, preview]);
      const next = { ...payload, expectedVersion: posted.json().channel.version };
      const before = committed.length;
      for (const [index, malformed] of [{ ...preview, path: "https://example.com/" }, { ...preview, element: { ...preview.element, tag: "a" } },
        { path: "/checkout" }, "checkout"].entries()) {
        const rejected = await context.server.inject({ method: "POST", url, headers, payload: { ...next, preview: malformed, idempotencyKey: `preview-bad-${index}` } });
        assert.equal(rejected.statusCode, 400, rejected.body);
      }
      const both = await context.server.inject({ method: "POST", url, headers, payload: { ...next, design: { name: "emberfall", revision: 2, screenId: "title" },
        idempotencyKey: "preview-both" } });
      assert.equal(both.statusCode, 400, "a message names a design or a Preview page, not both");
      assert.equal(committed.length, before);
    } finally { await context.cleanup(); }
  });

  await assertContractCase("NFR-SEC-001: auth, project denial, and malformed commands fail before disclosure", async () => {
    const context = await fixture();
    try {
      const unauthenticated = await context.server.inject({
        method: "GET",
        url: "/phase3/memory/memory-1?projectId=project-1",
      });
      assert.equal(unauthenticated.statusCode, 401);
      const denied = await context.server.inject({
        method: "GET",
        url: "/phase3/memory/memory-1?projectId=project-2",
        headers: { "x-orchestra-session": TOKEN },
      });
      const absent = await context.server.inject({
        method: "GET",
        url: "/phase3/memory/missing?projectId=project-1",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(denied.statusCode, 404);
      assert.equal(absent.statusCode, 404);
      assert.deepEqual(denied.json().code, absent.json().code);

      const malformed = await context.server.inject({
        method: "POST",
        url: "/phase3/channels",
        headers: { "x-orchestra-session": TOKEN },
        payload: {
          projectId: "project-1",
          workItemId: "work-1",
          initialMembers: ["human-1"],
          content: "hello",
          idempotencyKey: "create-1",
          actorId: "attacker",
        },
      });
      assert.equal(malformed.statusCode, 400);
    } finally {
      await context.cleanup();
    }
  });
}
