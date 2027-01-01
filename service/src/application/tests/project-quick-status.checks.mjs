/** ADR-379 quick status contracts: written from the project view and the Agent's turn queue alone, bounded and schema-valid. */

import assert from "node:assert/strict";
import { parseStatusAnswer } from "@orchestra/schemas/wire/status-answer";
import { availableReviewAssets, pendingAssetCount, planNeedsAssetReview, renderQuickStatus } from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const AS_OF = "2026-10-08T12:00:00.000Z";

/** A Work view Task with controlled lifecycle, owner and waits. */
const task = (key, title, overrides = {}) => ({
  id: `task:${key}`, version: 1, key, level: "task", title, kind: "implementation", workKind: "implementation", priority: "P2",
  state: "IN_PROGRESS", waitKind: "NONE", attention: "NORMAL", waitReason: null, reconciliationRequired: false,
  assignedTo: { kind: "agent", id: "coder.sub-ab12" }, assignedBy: { kind: "agent", id: "agent" }, parentId: null, iterationId: null,
  dependencyWorkItemIds: [], hierarchyStatus: "linked", progress: { completed: 0, total: 1, percent: 0 }, executionContract: null,
  checks: [], evidence: [], submissions: [], resolutionProposal: null, latestResolution: null, description: "", ...overrides,
});

/** A project view with one of every kind of Task and two things that wait on the human. */
const projection = (items, extra = {}) => ({
  workspaceTeam: { manager: { id: "agent", name: "Mischief Manager", role: "manager", color: "#000" },
    consultants: [{ id: "coder", name: "Coder", role: "consultant", color: "#111" }] },
  workHierarchy: { asOfPosition: "1", truncated: false, items },
  agentActivity: { asOfPosition: "1", rosterCount: 2, activeAgentCount: 1, agents: [{ agent: { id: "coder", name: "Coder", role: "consultant", color: "#111" },
    responsibility: "consultant", status: "working", activeTaskCount: 1, narrative: [], narrativeTruncated: false,
    tasks: [{ id: "task:EMB-1", key: "EMB-1", title: "Build the title screen", state: "IN_PROGRESS", attention: "NORMAL", execution: "running",
      currentActivity: { label: "Running tests", occurredAt: AS_OF } }] }] },
  ...extra,
});

const ITEMS = [
  task("EMB-1", "Build the title screen"),
  task("EMB-2", "Draw the map", { state: "BACKLOG", dependencyWorkItemIds: ["task:EMB-1"] }),
  task("EMB-3", "Wire the sound", { recovery: "needsYou" }),
  task("EMB-4", "Write tests", { state: "RESOLVED" }),
  task("EMB-5", "Fix the menu", { overlay: { kind: "blocked", reason: "The build tool is missing", startedAt: AS_OF, elapsed: { minutes: 3, asOf: AS_OF } } }),
  task("EMB-6", "Plan the level", { state: "CLOSED", detail: "summary" }),
  task("EMB-7", "Old idea", { state: "CANCELLED", detail: "summary" }),
];

/** Verify the Agent's activity and queue, Tasks by state, what waits on the human, focus, and bounded valid output. */
export async function verifyContract() {
  await assertContractCase("UI-157: One shot private use and the review shortcut interpret the same asset rules", () => {
    const snapshot = { assets: [{ kind: "audio", feedback: [], revisions: [{ revision: 1, verifiedOutput: true }] }] };
    const task = { owner: "team", title: "Integrate sound assets", doneWhen: "Play the sound", execution: { state: "notStarted" } };
    const plan = { accepted: true, waitingOnYou: [], stages: [], decisions: [], guardrails: [], phases: [{ status: "active", nodes: [task] }] };
    assert.equal(planNeedsAssetReview(plan, { guardrails: [], decisions: [{ by: "human", text: "Review all assets." }] }),
      true, "an older approval requirement remains active outside the work view's recent decisions");
    const completed = { ...plan, decisions: [{ by: "human", text: "Approved Phase 2: Editable models." }] };
    assert.equal(planNeedsAssetReview(completed), false);
    assert.equal(availableReviewAssets(snapshot, "oneShot", completed).assets[0].oneShotRevision, 1);
    for (const [summary, held] of [["Integrate the existing assets", false], ["Use only approved models", true]]) {
      const updated = { ...plan, decisions: [{ by: "human", text: "Accepted the change: " + summary }] };
      assert.equal(planNeedsAssetReview(updated), held);
      assert.equal(availableReviewAssets(snapshot, "oneShot", updated).assets[0].oneShotRevision, held ? undefined : 1);
    }
    const finalReview = { title: "Final review", explicitReview: true, goal: "Review the playable build", tasks: [], doneWhen: [] };
    for (const [stage, held] of [
      [finalReview, false],
      [{ ...finalReview, title: "Approve sound assets" }, true],
      [{ ...finalReview, title: "Character models", goal: "Do not integrate them until I approve." }, true],
      [{ ...finalReview, title: "Textures", goal: "", doneWhen: ["Wait for my approval."] }, true],
      [{ ...finalReview, doneWhen: ["32 models load in the game."] }, false],
      [{ ...finalReview, goal: "Wait for human approval of textures" }, true],
      [{ ...finalReview, doneWhen: ["Only approved models are used."] }, true],
      [{ ...finalReview, tasks: [{ owner: "team", title: "Confirm approval of audio", doneWhen: "" }] }, true],
      [{ ...finalReview, goal: "Review the models", completion: { by: "human" } }, false],
    ]) {
      const current = { ...plan, stages: [stage] };
      assert.equal(planNeedsAssetReview(current, current), held, stage.title);
      assert.equal(availableReviewAssets(snapshot, "oneShot", current).assets[0].oneShotRevision, held ? undefined : 1);
    }
    for (const [rule, requiresReview] of [
      ["Use free assets. Publishing requires approval.", false],
      ["No push, charges, permission changes or destructive actions. Use licensed textures.", false],
      ["Use local assets. No publishing, spending, or permission changes without explicit approval.", false],
      ["Use licensed assets with attribution and make no permission changes.", false],
      ["Use original materials. Keep the preview private. Ask before a tool substitution or an action that needs new permission.", false],
      ["Use original materials. Ask me before switching tools or an action that requires new permission.", false],
      ["Use original materials. Ask before switching tools or publishing.", false],
      ["Use original materials. Ask me before switching tools or integrating models.", true],
      ["Use original materials. Ask before a tool substitution or an action that needs new permission. Wait for my approval.", true],
      ["Use original models. Ask before a tool substitution, integrating models or an action that needs new permission.", true],
      ["Use original models. Ask before an action that needs new permission for the models.", true],
      ["Use free assets. No publishing or permission changes without my approval.", false],
      ["Use assets with my permission only and make no permission changes.", true],
      ["Do not integrate the models until my permission changes.", true],
      ["Use the textures. Installation or permission changes require my approval.", true],
      ["Use original models. Do not publish, spend money, change permissions or take destructive actions without explicit approval.", false],
      ["Permission changes require approval. Offer optional review of the artwork.", false],
      ["Use original assets. No permission changes. Wait for my permission.", true],
      ["No permission changes or use of unapproved assets.", true],
      ["Publishing and integration of models require approval.", true],
      ["No deployment or permission changes. Only use assets with my permission.", true],
      ["Use original geometry and materials. Keep the review and playable build private.", false],
      ["Use original geometry and materials. Keep the build and review private.", false],
      ["Use original materials. Keep the build and review private. Wait for my approval.", true],
      ["Use original materials. Keep the build and required review private.", true],
      ["Keep review and the preview private. Use original assets.", false],
      ["Use original materials. Keep the review and playable build private. Wait for my approval.", true],
      ["Use original models. Keep the review private until I approve.", true],
      ["Use original models. Keep the review and playable build private and wait for approval.", true],
      ["Keep the required review of assets private.", true],
      ["Use private Review for feedback on assets and the final playable aquarium.", false],
      ["Offer the Review panel to collect feedback on models and textures.", false],
      ["Show assets in private Review for feedback.", false],
      ["Make the artwork available for optional review and feedback.", false],
      ["Make the textures available for private review and feedback.", false],
      ["Use private Review for feedback on assets. Publishing requires approval.", false],
      ["Do not integrate images without showing them in private Review for feedback.", true],
      ["Use private Review for feedback on assets before integration.", true],
      ["Use private Review for feedback on assets. Wait for my approval.", true],
      ["Use Review for feedback on assets and only use approved models.", true],
      ["Use private Review for feedback on assets and review each model.", true],
      ["Keep verified .blend sources, GLB exports and review images in Output.", false],
      ["Save review images in the Output folder.", false],
      ["Keep review images in Output. Wait for my approval.", true],
      ["Review images in Output.", true],
      ["Let me keep exports and review images in Output.", true],
      ["Export models and review images in Output.", true],
      ["Keep the exports and review images before integration.", true],
      ["Do not use the models without review images in Output.", true],
      ["Review all assets before integration.", true],
      ["Non-optional review of all models.", true],
      ["Non-blocking review of all models.", false],
      ["Do not require asset approval.", false],
      ["No asset approval required.", false],
      ["Audio review is optional.", false],
      ["Asset approval is not required.", false],
      ["Never use unapproved assets.", true],
      ["Use the original assets. Wait for my approval first.", true],
      ["Do not use models without approval.", true],
      ["Do not skip asset approval.", true],
      ["Use only approved assets, do not publish.", true],
      ["No asset approval required. Wait for human approval of the models.", true],
    ]) {
      for (const source of [{ guardrails: [rule] }, { decisions: [{ text: rule, by: "human" }] }]) {
        const current = { ...plan, ...source };
        assert.equal(planNeedsAssetReview(current), requiresReview, rule);
        const [asset] = availableReviewAssets(snapshot, "oneShot", current).assets;
        assert.equal(asset.oneShotRevision, requiresReview ? undefined : 1, rule);
        assert.equal(asset.approvedRevision, undefined);
        assert.equal(availableReviewAssets(snapshot, "guided", current).assets[0].oneShotRevision, undefined);
      }
    }
  });

  await assertContractCase("UI-157: an idle plan held for approved assets shows one actionable status without a timed decision", () => {
    const node = { title: "Bind original koi", doneWhen: "Verify approved fish in play.", owner: "team", execution: { state: "notStarted" } };
    const phase = { status: "active", nodes: [node] };
    const plan = { accepted: true, guardrails: ["Use human-approved asset revisions only. Allow unrelated work to continue."],
      phases: [phase], waitingOnYou: [] };
    assert.equal(planNeedsAssetReview(plan), true);
    assert.equal(planNeedsAssetReview({ ...plan, guardrails: ["Use only approved assets. No publishing."] }), true);
    for (const changes of [
      { accepted: false }, { waitingOnYou: ["Approve Phase 2"] }, { guardrails: ["No asset approval required"] },
      { guardrails: ["Do not require asset approval."] }, { guardrails: ["Use free assets. Publishing requires approval."] },
      { phases: [{ ...phase, nodes: [{ ...node, title: "Follow the approved plan", doneWhen: "Run checks" }] }] },
      { guardrails: ["Require approval only for publishing"] }, { phases: [{ ...phase, status: "done" }] },
      { phases: [{ ...phase, nodes: [{ ...node, execution: { state: "done" } }] }] },
      { phases: [{ ...phase, nodes: [{ ...node, title: "Measure frame time", doneWhen: "Run the checks" }] }] },
    ]) assert.equal(planNeedsAssetReview({ ...plan, ...changes }), false);
    const draft = { kind: "image", revisions: [{ revision: 1 }], feedback: [] };
    const assets = Array.from({ length: 27 }, (_, id) => ({ ...draft, id: String(id) }));
    const assetApprovalCount = pendingAssetCount({ assets: [...assets,
      { ...draft, approvedRevision: 1, revisions: [{ revision: 1 }, { revision: 2 }] },
      { ...draft, kind: "studio" }, { ...draft, rejectedRevisions: [1] }, { ...draft, oneShotRevision: 1 }] });
    assert.equal(assetApprovalCount, 27);
    const status = count => renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true,
      projection: projection([], { workHierarchy: { items: [], plan: { ...plan, ...(count && { assetApprovalCount: count }) } } }),
      queued: { human: 0, routine: 0 } });
    const pending = status(assetApprovalCount);
    assert.deepEqual(parseStatusAnswer(pending, "project:one"), pending);
    assert.match(pending.headline, /1 thing needs you/u);
    assert.deepEqual(pending.sections.find(part => part.kind === "needsYou").items,
      [{ text: "The plan requires approved assets. Review 27 drafts in Assets." }]);
    const after = pendingAssetCount({ assets: assets.map(asset => ({ ...asset, approvedRevision: 1 })) });
    assert.equal(after, 0);
    assert.equal(status(after).sections.some(section => section.kind === "needsYou"), false);
  });

  await assertContractCase("PM-124/UI-122: a completed background reply is shown as conversation reconciliation without exposing draft text", () => {
    const status = renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true, projection: projection([]),
      concurrentSessions: true, queued: { human: 0, forYou: 0, routine: 0 },
      turns: [{ sessionKind: "human", trigger: "replyReconciliation", answersHuman: false, startedAt: AS_OF }] });
    assert.deepEqual(parseStatusAnswer(status, "project:one"), status);
    assert.match(status.headline, /updating the conversation/u);
    assert.equal(status.sections[0].items[0].text, "Conversation: updating the conversation (for less than a minute).");
  });

  await assertContractCase("P10AGENTFIRST-02/ADR-379/UI-131/UI-132: the quick status says what the Agent does and where every Task stands", () => {
    const answer = renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true,
      projection: projection(ITEMS, {
        agentQuestions: [{ questionId: "question:1", messageId: "message:1", question: "Which art style?", askedAt: AS_OF }],
        workHierarchy: { asOfPosition: "1", truncated: false, items: ITEMS, plan: { version: 1, goal: "Ship", guardrails: [], accepted: true,
          activeStageId: "phase:1", waitingOnYou: [], decisions: [], progress: { completed: 0, total: 1 },
          phases: [{ id: "phase:1", number: 1, title: "Prototype", goal: "Play it", doneWhen: [] }],
          reviews: [{ stageId: "phase:1", approvalId: "approval:1", summary: "Ready", submittedAt: AS_OF, artifacts: [], criteria: [] }] } },
      }),
      turns: [{ trigger: "taskSettled", answersHuman: true, startedAt: "2026-10-08T11:57:00.000Z" }], queued: { human: 1, routine: 2 } });
    assert.deepEqual(parseStatusAnswer(answer, "project:one"), answer, "the answer is valid against status-answer.v1");
    assert.equal(answer.headline,
      "The Agent is checking in on a finished Task and answering you. 1 Task working, 1 waiting, 1 awaiting review, 1 stuck. 3 things need you.");
    assert.deepEqual(answer.sections.map(({ kind }) => kind), ["agent", "needsYou", "stuck", "working", "review", "waiting", "closed"]);
    const text = kind => answer.sections.find(section => section.kind === kind).items.map(item => item.text);
    assert.deepEqual(text("agent"), [
      "The Agent is checking in on a finished Task and answering you (for 3 minutes).",
      "1 message or decision of yours waits for the Agent; it runs before its other wake-ups.",
      "2 other wake-ups (finished Tasks, updates, reviews) wait after yours.",
    ]);
    assert.deepEqual(text("needsYou"), ["The Agent asks: “Which art style?”", "Phase 1 “Prototype” waits for your review.",
      "EMB-3 Wire the sound — Coder, assigned; every recovery step is used up, so you decide how it goes on"]);
    assert.deepEqual(text("stuck"), ["EMB-5 Fix the menu — Coder, assigned, blocked: The build tool is missing"]);
    assert.deepEqual(text("working"), ["EMB-1 Build the title screen — Coder, working: Running tests"]);
    assert.deepEqual(text("review"), ["EMB-4 Write tests — Coder, submitted, awaiting review"]);
    assert.deepEqual(text("waiting"), ["EMB-2 Draw the map — Coder, starts after EMB-1"]);
    assert.deepEqual(text("closed"), ["1 Task done, 1 cancelled."], "only the lifecycle closes a Task");
    assert.equal(answer.sections.find(({ kind }) => kind === "working").items[0].workItemId, "task:EMB-1", "a Task line opens its Task");
  });

  await assertContractCase("UI-132 quick status excludes only the exact reviews One shot handles immediately", () => {
    const routine = { stageId: "phase:1", approvalId: "approval:1" };
    const manual = { stageId: "phase:2", approvalId: "approval:2" };
    const immediate = { kind: "review", id: routine.approvalId, immediate: true, decidesAt: AS_OF };
    const status = (reviews, humanWaitDefaults, running = true) => renderQuickStatus({
      projectId: "project:one", asOf: AS_OF, running, queued: { human: 0, routine: 0 },
      projection: projection([], { humanWaitDefaults, workHierarchy: { items: [], plan: { review: routine, reviews,
        phases: [{ id: manual.stageId, number: 2, title: "Release" }] } } }),
    });
    const mixed = status([routine, manual], [immediate, { ...immediate, kind: "takeover", id: manual.approvalId }]);
    assert.deepEqual(parseStatusAnswer(mixed, "project:one"), mixed);
    assert.match(mixed.headline, /1 thing needs you/u);
    assert.deepEqual(mixed.sections.find(part => part.kind === "needsYou").items,
      [{ text: "Phase 2 “Release” waits for your review." }]);
    const paused = status(undefined, [immediate], false);
    assert.equal(paused.headline, "The project is paused. No open Tasks.");
    assert.equal(paused.sections.some(part => part.kind === "needsYou"), false);
    for (const defaults of [undefined, [{ ...immediate, id: "older" }], [{ ...immediate, immediate: false }]]) {
      assert.match(status([routine], defaults).headline, /1 thing needs you/u);
    }
  });

  await assertContractCase("UI-131: quick status separates active turns from waiting Tasks with the same lifecycle", () => {
    const snapshot = projection(["local", "new", "idle", "review", "checking"].map(key =>
      task(key, key, { state: ["review", "checking"].includes(key) ? "VERIFYING" : "IN_PROGRESS" })));
    snapshot.agentActivity.agents[0].tasks = [
      { id: "task:local", execution: "queued", executionPhase: "localModel", timing: { basis: "queue", since: "2026-10-08T11:57:00Z" } },
      { id: "task:new", executionPhase: "preparing" }, { id: "task:idle" }, { id: "task:review", executionPhase: "managerReview" },
    ];
    const result = renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true, projection: snapshot, queued: { human: 0, routine: 0 } });
    assert.equal(result.sections.some(section => section.kind === "working"), false);
    assert.deepEqual(result.sections.find(section => section.kind === "waiting").items.map(item => item.text), [
      "local local — Coder, queued for a busy local model (3 minutes queued)",
      "new new — Coder, Orchestra is preparing this Task",
      "idle idle — Coder, assigned, no running turn reported",
      "checking checking — Coder, awaiting submission checks",
    ]);
    assert.match(result.sections.find(section => section.kind === "review").items[0].text, /awaiting the Agent’s review/u);
  });

  await assertContractCase("UI-131: quick status reflects a current pause before asking about exhausted recovery", () => {
    const snapshot = projection([task("hold", "Hold", { recovery: "needsYou" }), task("child", "Child", { recovery: "needsYou" })]);
    snapshot.agentActivity.agents[0].tasks = [
      { id: "task:hold", executionPhase: "profilePaused" }, { id: "task:child", executionPhase: "paused" },
    ];
    const result = renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true, projection: snapshot, queued: { human: 0, routine: 0 } });
    assert.equal(result.sections.some(section => section.kind === "needsYou"), false);
    assert.deepEqual(result.sections.find(section => section.kind === "waiting").items.map(item => item.text), [
      "hold Hold — Coder, paused until you resume the profile",
      "child Child — Coder, paused until you resume this subagent",
    ]);
  });

  await assertContractCase("ADR-379: Tasks the question names by key or title come first; other words focus nothing", () => {
    const ask = question => renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true, projection: projection(ITEMS),
      queued: { human: 0, routine: 0 }, question });
    const byKey = ask("how is emb-2 going?");
    assert.equal(byKey.sections[0].kind, "focus");
    assert.deepEqual(byKey.sections[0].items, [{ text: "EMB-2 Draw the map — Coder, starts after EMB-1", workItemId: "task:EMB-2" }]);
    assert.deepEqual(ask("is the level plan done?").sections[0].items.map(({ text }) => text), ["EMB-6 Plan the level — Coder, done"]);
    assert.deepEqual(ask("what about the sound").sections[0].items.map(({ workItemId }) => workItemId), ["task:EMB-3"]);
    for (const question of ["status", "what is going on?", "EMB-20?"]) {
      assert.notEqual(ask(question).sections[0].kind, "focus", question);
    }
  });

  await assertContractCase("ADR-373/378: a paused project, a failed start, a stopped turn and an idle Agent each say how work goes on", () => {
    const base = { projectId: "project:one", asOf: AS_OF, projection: projection([]), queued: { human: 0, routine: 0 } };
    const paused = renderQuickStatus({ ...base, running: false });
    assert.equal(paused.headline, "The project is paused. No open Tasks.");
    assert.match(paused.sections[0].items[0].text, /Resume it to continue\./u);
    const failed = renderQuickStatus({ ...base, running: true, projection: projection([], { managerCommunication: { state: "failed",
      observedAt: AS_OF, reasonCode: "RUNTIME_LAUNCH_FAILED", retryAt: "2026-10-08T12:04:30.000Z" } }) });
    assert.equal(failed.headline, "The Agent could not start. No open Tasks.");
    assert.deepEqual(failed.sections[0].items.map(({ text }) => text),
      ["The Agent could not start (RUNTIME_LAUNCH_FAILED). Orchestra tries again in about 5 minutes."]);
    const continuing = renderQuickStatus({ ...base, running: true, stoppedTurn: { continueAt: "2026-10-08T12:01:30.000Z" } });
    assert.match(continuing.sections[0].items.at(-1).text, /continues it on its own in about 2 minutes\.$/u);
    const retry = renderQuickStatus({ ...base, running: true, stoppedTurn: {} });
    assert.equal(retry.sections[0].items.at(-1).text, "The Agent's last turn stopped before it finished and waits for your Retry.");
    const resumed = renderQuickStatus({ ...base, running: true, stoppedTurn: {},
      turns: [{ trigger: "managerTurnFailure", answersHuman: false, startedAt: AS_OF }] });
    assert.deepEqual(resumed.sections[0].items.map(({ text }) => text), ["The Agent is continuing a turn that stopped (for less than a minute)."],
      "a running continuation is the stopped turn going on");
    const idle = renderQuickStatus({ ...base, running: true });
    assert.equal(idle.headline, "The Agent is idle. No open Tasks.");
    assert.deepEqual(idle.sections.map(({ kind }) => kind), ["agent"]);
  });

  await assertContractCase("ADR-393: the quick status shows both of the Agent's sessions and counts the human's requests for coordination apart", () => {
    const base = { projectId: "project:one", asOf: AS_OF, running: true, projection: projection([]), concurrentSessions: true };
    const both = renderQuickStatus({ ...base, queued: { human: 1, forYou: 2, routine: 1 },
      turns: [{ sessionKind: "project", trigger: "taskSettled", answersHuman: false, startedAt: "2026-10-08T11:57:00.000Z" },
        { sessionKind: "human", trigger: "humanMessage", answersHuman: true, startedAt: "2026-10-08T11:59:30.000Z" }] });
    assert.deepEqual(parseStatusAnswer(both, "project:one"), both);
    assert.equal(both.headline, "The Agent is answering you while coordination is checking in on a finished Task. No open Tasks.");
    assert.deepEqual(both.sections[0].items.map(({ text }) => text), [
      "Conversation: answering you (for less than a minute).",
      "Coordination: checking in on a finished Task (for 3 minutes).",
      "1 message of yours waits for the conversation.",
      "2 requests or decisions of yours wait for coordination; they run before its other wake-ups.",
      "1 other wake-up (finished Tasks, updates, reviews) waits for coordination after yours.",
    ], "a running coordinator is never hidden and the human's own requests are not routine wake-ups");
    const forwarded = renderQuickStatus({ ...base, queued: { human: 0, forYou: 0, routine: 0 },
      turns: [{ sessionKind: "project", trigger: "projectHandoff", answersHuman: true, startedAt: AS_OF }] });
    assert.equal(forwarded.headline, "The Agent is working on your request. No open Tasks.");
    const decision = renderQuickStatus({ ...base, queued: { human: 0, forYou: 0, routine: 0 },
      turns: [{ sessionKind: "project", trigger: "humanMessage", answersHuman: true, startedAt: AS_OF }] });
    assert.deepEqual(decision.sections[0].items.map(({ text }) => text), ["Coordination: acting on your decision (for less than a minute)."]);
    const single = renderQuickStatus({ ...base, concurrentSessions: false, queued: { human: 0, forYou: 1, routine: 1 } });
    assert.deepEqual(single.sections[0].items.map(({ text }) => text), [
      "1 message or decision of yours waits for the Agent; it runs before its other wake-ups.",
      "1 other wake-up (finished Tasks, updates, reviews) waits after yours.",
    ], "with one session, a waiting turn the human waits on counts as theirs");
  });

  await assertContractCase("ADR-379: long lists and long text stay within the answer's bounds", () => {
    const many = Array.from({ length: 20 }, (_, index) => task(`EMB-${index + 10}`, `${"Long title ".repeat(80)}${index}`, { state: "READY" }));
    const answer = renderQuickStatus({ projectId: "project:one", asOf: AS_OF, running: true, projection: projection(many), queued: { human: 0, routine: 0 } });
    assert.deepEqual(parseStatusAnswer(answer, "project:one"), answer);
    const waiting = answer.sections.find(({ kind }) => kind === "waiting");
    assert.equal(waiting.items.length, 8);
    assert.equal(waiting.more, 12);
    assert.ok(waiting.items.every(({ text }) => text.length <= 600 && text.endsWith("…")));
    assert.throws(() => parseStatusAnswer(answer, "project:other"), /STATUS_ANSWER_INVALID/u);
  });
}
