// ADR-323: in the composed service, the Agent asks the human a question, the flyout projects it, and the human's answer is their message replying to it, which wakes the Agent once.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { projectOpenAgentQuestions } from "../../../../dist/composition/sidecar/project-room.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Wait for a condition the composed service reaches asynchronously, failing after a bounded number of checks. */
async function until(read, label, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Drive the Agent's question and the human's answers through the real routes. */
export async function verifyContract() {
  await assertContractCase("P10DUALAGENT-02/ADR-393: with two Agent sessions the human's answer wakes the coordinator that asked, never the human session", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-question-dual-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "dual-questions") activationReady.resolve();
      return receipt;
    };
    const turns = [];
    let context, runtime;
    t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { supportsConcurrentSessions: true, prepare: async () => {},
          decide: async turn => { turns.push(turn); return { kind: "conversation", reply: "Noted." }; } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
          attemptId: `attempt:${command.targetAgentId}`, executorId: "fixture", fence: 1 }),
        execute: async ({ assignment }) => assignment,
      };
    } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-dual-questions",
      project: { id: "dual-questions", name: "Dual questions", organization: "Local", environment: "Development", dataClassification: "local",
        definitionSchemaVersion: 1, team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#888888", runtimeKind: "codex-cli" },
          consultants: [] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/dual-questions/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("dual-questions");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli", sessionKind: "project" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:question", attemptId: "manager:question",
      contextReceiptId: "receipt:question", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const asked = await (await fetch(new URL("/agent/v1/manager/ask_human", context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "ask-dual", arguments: { question: "Ship the beta now?", choices: ["Yes", "Not yet"] } }) })).json();
    assert.equal(asked.status, "asked", JSON.stringify(asked));
    const approved = await fetch(`${base}/projects/dual-questions/questions/${encodeURIComponent(asked.questionId)}/answer`, {
      method: "POST", headers: { ...headers, "idempotency-key": "dual-yes" },
      body: JSON.stringify({ answer: { kind: "choice", choice: "Yes" }, idempotencyKey: "dual-yes" }) });
    assert.equal(approved.status, 200, await approved.clone().text());
    const { messageId } = await approved.json();
    const woken = await until(() => turns.find(turn => turn.sourceMessageId === messageId), "the coordinator's turn for the answer");
    assert.equal(woken.sessionKind, "project", "the session that asked hears the answer");
    assert.equal(woken.trigger, "humanMessage");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(turns.filter(turn => turn.sourceMessageId === messageId).map(turn => turn.sessionKind), ["project"],
      "the answer wakes one session, once");
  });

  await assertContractCase("ADR-323/PM-137/UI-157: the Agent asks in the flyout, and only the human's answer, replying to the question, wakes it", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-question-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "questions") activationReady.resolve();
      return receipt;
    };
    const turns = [];
    let context, runtime;
    t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async turn => { turns.push(turn); return { kind: "conversation", reply: "Noted." }; } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
          attemptId: `attempt:${command.targetAgentId}`, executorId: "fixture", fence: 1 }),
        execute: async ({ assignment }) => assignment,
      };
    } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = (id) => ({ id, name: id === "lead" ? "Lead" : "Builder", role: id === "lead" ? "Project Manager" : "Engineer",
      color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-questions",
      project: { id: "questions", name: "Questions", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/questions/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("questions");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:question", attemptId: "manager:question",
      contextReceiptId: "receipt:question", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const call = async (name, requestId, args) => (await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) })).json();
    const cockpit = async () => (await (await fetch(`${base}/client/cockpit?projectId=questions`, { headers })).json()).projection;
    const entry = (projection, messageId) => projection.committed.find(item => item.messageId === messageId);

    // The Agent's choices are checked before anything is asked.
    for (const choices of [["Approve"], ["Approve", "approve"], Array.from({ length: 7 }, (_, index) => `Choice ${index}`), ["Approve", "x".repeat(61)]]) {
      const refused = await call("ask_human", `bad-${choices.length}-${choices[1]?.length ?? 0}`, { question: "Stage the files?", choices });
      assert.deepEqual([refused.status, refused.code], ["rejected", "MANAGER_TOOL_CHOICES_INVALID"], JSON.stringify(refused));
      assert.match(refused.instruction, /two to six distinct choices/u);
    }
    assert.equal((await cockpit()).agentQuestions, undefined, "a refused question is never asked");

    // The Agent asks; a retried request asks nothing new.
    const asked = await call("ask_human", "ask-stage", { question: "  Stage and commit the migration, the test fix and the notes?  ",
      choices: ["Approve", "Don't approve"] });
    assert.equal(asked.status, "asked", JSON.stringify(asked));
    assert.match(asked.questionId, /^question:[a-f0-9]{32}$/u);
    assert.match(asked.attention, /End your turn now without repeating it/u);
    const replayed = await call("ask_human", "ask-stage", { question: "  Stage and commit the migration, the test fix and the notes?  ",
      choices: ["Approve", "Don't approve"] });
    assert.deepEqual([replayed.questionId, replayed.messageId], [asked.questionId, asked.messageId]);
    const open = await cockpit();
    assert.deepEqual(open.agentQuestions.map(({ questionId, messageId, question, choices }) => ({ questionId, messageId, question, choices })),
      [{ questionId: asked.questionId, messageId: asked.messageId, question: "Stage and commit the migration, the test fix and the notes?",
        choices: ["Approve", "Don't approve"] }]);
    assert.equal(entry(open, asked.messageId).author.kind, "agent", "the question is the Agent's message in the conversation");
    assert.equal(open.committed.filter(item => item.messageId === asked.messageId).length, 1);

    // Only the local human answers, with one of the choices, a written answer or a skip.
    const answer = (questionId, body, extra = {}) => fetch(`${base}/projects/questions/questions/${encodeURIComponent(questionId)}/answer`, {
      method: "POST", headers: { ...headers, "idempotency-key": body.idempotencyKey, ...extra }, body: JSON.stringify(body) });
    const anonymous = await fetch(`${base}/projects/questions/questions/${encodeURIComponent(asked.questionId)}/answer`, { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "anonymous" },
      body: JSON.stringify({ answer: { kind: "choice", choice: "Approve" }, idempotencyKey: "anonymous" }) });
    assert.ok([401, 403, 404].includes(anonymous.status), `a request without the human's session is refused: ${anonymous.status}`);
    const refusals = [
      [asked.questionId, { answer: { kind: "choice", choice: "Maybe" }, idempotencyKey: "not-a-choice" }, 400, "AGENT_QUESTION_ANSWER_INVALID"],
      [asked.questionId, { answer: { kind: "text", text: "   " }, idempotencyKey: "blank" }, 400, "AGENT_QUESTION_ANSWER_INVALID"],
      [asked.questionId, { answer: { kind: "vote" }, idempotencyKey: "unknown-kind" }, 400, "AGENT_QUESTION_REQUEST_INVALID"],
      [asked.questionId, { answer: { kind: "skip", note: "extra" }, idempotencyKey: "extra-field" }, 400, "AGENT_QUESTION_REQUEST_INVALID"],
      [`question:${"b".repeat(32)}`, { answer: { kind: "skip" }, idempotencyKey: "unknown-question" }, 404, "AGENT_QUESTION_NOT_FOUND"],
    ];
    for (const [questionId, body, status, code] of refusals) {
      const refused = await answer(questionId, body);
      assert.equal(refused.status, status, `${body.idempotencyKey}: ${await refused.clone().text()}`);
      assert.equal((await refused.json()).error?.code ?? code, code);
    }
    const mismatched = await answer(asked.questionId, { answer: { kind: "skip" }, idempotencyKey: "body-key" }, { "idempotency-key": "header-key" });
    assert.equal(mismatched.status, 400, "the header and body replay keys must match");
    assert.equal(turns.length, 0, "nothing wakes the Agent before the human answers");

    const approved = await answer(asked.questionId, { answer: { kind: "choice", choice: "Approve", note: "  The migration first.  " }, idempotencyKey: "approve" });
    assert.equal(approved.status, 200, await approved.clone().text());
    const { messageId } = await approved.json();
    // A retried click finishes the same answer; a different second answer is refused.
    const retried = await answer(asked.questionId, { answer: { kind: "choice", choice: "Approve", note: "The migration first." }, idempotencyKey: "approve-again" });
    assert.deepEqual([retried.status, (await retried.json()).messageId], [200, messageId]);
    const changed = await answer(asked.questionId, { answer: { kind: "choice", choice: "Don't approve" }, idempotencyKey: "changed" });
    assert.equal(changed.status, 409, await changed.clone().text());

    // The answer is the human's message replying to the question; the question closes and the Agent wakes once with it.
    const answered = await cockpit();
    assert.equal(answered.agentQuestions, undefined);
    const reply = entry(answered, messageId);
    assert.equal(reply.author.kind, "human");
    assert.equal(reply.replyPreview.messageId, asked.messageId);
    const woken = await until(() => turns.find(turn => turn.sourceMessageId === messageId), "the Agent's turn for the answer");
    const heard = woken.conversation.find(message => message.messageId === messageId);
    assert.equal(heard.content, "Approve\n\nThe migration first.");
    assert.deepEqual(heard.replyTo, { messageId: asked.messageId, excerpt: "Stage and commit the migration, the test fix and the notes?" });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(turns.filter(turn => turn.sourceMessageId === messageId).length, 1, "the answer wakes the Agent once");

    // A question without choices takes a written answer; another can be skipped.
    const written = await call("ask_human", "ask-name", { question: "What should the app be called?" });
    const skipped = await call("ask_human", "ask-theme", { question: "Which colour theme should it default to?" });
    assert.deepEqual((await cockpit()).agentQuestions.map(({ questionId, choices }) => [questionId, choices]),
      [[written.questionId, undefined], [skipped.questionId, undefined]]);
    const picked = await answer(written.questionId, { answer: { kind: "choice", choice: "Ledger" }, idempotencyKey: "no-choices" });
    assert.equal(picked.status, 400, "a question without choices takes a written answer");
    const named = await answer(written.questionId, { answer: { kind: "text", text: "Ledger" }, idempotencyKey: "named" });
    assert.equal(named.status, 200, await named.clone().text());
    const skip = await answer(skipped.questionId, { answer: { kind: "skip" }, idempotencyKey: "skip" });
    assert.equal(skip.status, 200, await skip.clone().text());
    const settled = await cockpit();
    assert.equal(settled.agentQuestions, undefined);
    assert.equal(entry(settled, (await named.json()).messageId).author.kind, "human");
    const skipTurn = await until(() => turns.find(turn => turn.conversation.some(message => message.content === "Skipped this question.")), "the skip's turn");
    assert.equal(skipTurn.conversation.find(message => message.content === "Skipped this question.").replyTo.excerpt, "Which colour theme should it default to?");
  });

  await assertContractCase("ADR-323/UI-157: open questions are the current Agent's unanswered ones, and a Reply in the conversation answers one too", () => {
    const message = (messageId, fields) => ({ messageId, authorId: "lead", authorKind: "agent", committedAt: `2026-09-30T10:00:${messageId.slice(-2)}.000Z`,
      aclGeneration: 1, deliveredMemberIds: ["lead", "human"], contentHash: "hash", ...fields });
    const question = (messageId, index) => message(messageId, { body: `Question ${index}?`,
      managerQuestion: { questionId: `question:${String(index).padStart(32, "0")}` } });
    const messages = [
      question("q-01", 1), question("q-02", 2), question("q-03", 3),
      // Answered by a Reply in the conversation.
      message("a-04", { authorId: "human", authorKind: "human", body: "Yes", replyToMessageId: "q-01" }),
      // A deleted answer does not answer; a deleted question is not asked.
      message("a-05", { authorId: "human", authorKind: "human", replyToMessageId: "q-02", tombstone: { actorId: "human", reason: "x", deletedAt: "2026-09-30T11:00:00.000Z" } }),
      message("q-06", { managerQuestion: { questionId: `question:${"6".repeat(32)}` }, tombstone: { actorId: "human", reason: "x", deletedAt: "2026-09-30T11:00:00.000Z" } }),
      // An earlier Agent's question is not this Agent's to ask.
      { ...question("q-07", 7), authorId: "former-lead" },
      message("m-08", { body: "Plain reply." }),
    ];
    assert.deepEqual(projectOpenAgentQuestions(messages, "lead").map(({ messageId }) => messageId), ["q-02", "q-03"]);
    assert.deepEqual(projectOpenAgentQuestions(messages, undefined), []);
    // The flyout keeps the ten latest; older ones stay in the conversation.
    const many = Array.from({ length: 12 }, (_, index) => question(`q-${String(index + 10).padStart(2, "0")}`, index + 10));
    assert.deepEqual(projectOpenAgentQuestions(many, "lead").map(({ messageId }) => messageId), many.slice(2).map(({ messageId }) => messageId));
  });
}
