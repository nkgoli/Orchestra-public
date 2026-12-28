/** Exercise current Task guidance, continuation authority, and concurrent report delivery. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { DEFAULT_ENGINEERING_STANDARDS } from "../../../../dist/domain/project-checks.js";
import { retainedConversationTaskPrompt } from "../../../../dist/infrastructure/runtime/local-coding-agent-work-executor.js";
import { taskInstructionFixture } from "./fixtures/task-instructions.mjs";
import { taskPrompt, taskManagerResponsePrompt, AGENT_BRIDGE_HELP,
  createCodexProfile, createClaudeCodeProfile, createGitHubCopilotProfile, createMuseCodeProfile,
  createOpenRouterApiProfile, createCustomModelApiProfile, createNvidiaKimiApiProfile,
} from "../../../../dist/infrastructure/runtime/coding-agent-profile.js";
import { ProjectSettlementQueue } from "../../../../dist/application/project-settlement-queue.js";
import { compactWorkingSet, taskBootstrapContext } from "../../../../dist/infrastructure/runtime/task-model-context.js";
import { compileTaskInstructionProtocol } from "../../../../dist/infrastructure/runtime/task-instruction-protocol.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

export async function verifyContract() {
  const root = new URL("../../../../../", import.meta.url);
  const source = path => readFileSync(new URL(path, root), "utf8").replace(/\r\n/gu, "\n");
  const packet = prompt => prompt.split("\n").find(line => line.startsWith("TASK_BOOTSTRAP_JSON="));
  const designGuideLookup = "On any Task, design_guide() lists UX guides. Read one by skill.";
  for (const [operation, policy] of [["work", "evidenceOnly"], ["work", "workspaceChanges"], ["work", "projectOutput"],
    ["publishPreview", "projectOutput"], ["verifyPreview", "projectOutput"]]) {
    await assertContractCase(`${operation}/${policy} transmits the exact Task and protocol once`, () => {
      const { task, resolved } = taskInstructionFixture(operation, policy);
      const originalTask = structuredClone(task), originalContext = structuredClone(resolved);
      const prompt = taskPrompt("Codex", task, resolved);
      for (const [prefix, value] of [
        ["TASK_BOOTSTRAP_JSON=", taskBootstrapContext(task, resolved)],
        ["TASK_PROTOCOL_JSON=", compileTaskInstructionProtocol(task)],
      ]) {
        const matching = prompt.split("\n").filter(line => line.startsWith(prefix));
        assert.equal(matching.length, 1);
        assert.deepEqual(JSON.parse(matching[0].slice(prefix.length)), value);
      }
      assert.deepEqual(task, originalTask);
      assert.deepEqual(resolved, originalContext);
      assert.match(prompt, /command card grants no execution authority/u);
    });
  }

  await assertContractCase("FR-RUNTIME-008: project standards travel once, and a retry refreshes changed preferences", () => {
    const { task, resolved } = taskInstructionFixture();
    const original = taskPrompt("Codex", task, resolved);
    const guidance = original.split("\n").find(line => line.startsWith("ENGINEERING |"));
    assert.ok(guidance && Buffer.byteLength(guidance) <= 880);
    assert.match(guidance, /Pass these rules to native helpers/u);
    assert.match(guidance, /Exclude secrets, content, paths, URLs and raw errors/u);
    const repeated = retainedConversationTaskPrompt(original, original, task, task);
    assert.doesNotMatch(repeated, /ENGINEERING \|/u);
    const disable = key => ({ ...task, engineering: { ...DEFAULT_ENGINEERING_STANDARDS, [key]: false } });
    for (const [key, marker] of Object.entries({ documentation: "Document public APIs", observability: "Trace significant",
      regressionTests: "regression test", autoFormat: "local formatter", selfReview: "Review your final diff" })) {
      const changed = disable(key);
      const refreshed = retainedConversationTaskPrompt(taskPrompt("Codex", changed, resolved), original, changed, task);
      assert.ok(guidance.includes(marker));
      assert.ok(!refreshed.includes(marker));
      assert.match(refreshed, /ENGINEERING \|/u);
    }
    const off = { ...disable("enabled"), projectChecks: { commands: [{ name: "Build", command: "npm run build" }], holdMerge: true } };
    const optedOut = retainedConversationTaskPrompt(taskPrompt("Codex", off, resolved), original, off, task);
    assert.match(optedOut, /guidance is off/u);
    assert.doesNotMatch(optedOut, /ENGINEERING \||engineering_guide/u);
    assert.match(optedOut, /PROJECT CHECKS \|.*npm run build/u);
  });

  await assertContractCase("P10CTX-05/FR-RUNTIME-003: unique checkpoint and Preview instructions remain explicit", () => {
    const { task, resolved } = taskInstructionFixture("work", "workspaceChanges");
    const prompt = taskPrompt("Codex", task, resolved);
    for (const required of ["checkpoint_working_set at a useful semantic boundary, context pressure or controlled shutdown",
      "observed file use referenceKind=file and referenceId=<workspace-relative path>", "admitted Task attachment use inputAttachment and its attachmentId",
      "corpus_search, corpus_fetch, corpus_verify_repository_reference", "orchestra-agent task validate",
      "orchestra-agent preview inspect", "orchestra-agent preview target --session-generation N",
      "pass its ephemeral URL only to Playwright", "never drive the embedded Preview WebView",
      "Browser availability does not authorize publication or unrelated work", "Do not publish routine progress"]) assert.ok(prompt.includes(required), required);
    assert.doesNotMatch(prompt, /orchestra-agent preview publish/u);
    // ADR-482: Task prompts are unchanged; only the help names --task.
    assert.doesNotMatch(prompt, /--task/u);
    assert.match(AGENT_BRIDGE_HELP.task, /Typed references are at most 512 characters/u);
    assert.match(AGENT_BRIDGE_HELP.task, /orchestra-agent task show/u);
    assert.match(AGENT_BRIDGE_HELP.jira, /orchestra-agent jira show/u);
    assert.match(AGENT_BRIDGE_HELP.preview, /preview publish-static --task/u);
  });

  await assertContractCase("P10CTX-05/PM-125: liveness, stopping, addressing and grants are explicit rather than inferred from availability", () => {
    const { task, resolved } = taskInstructionFixture();
    const prompt = taskPrompt("Codex", task, resolved);
    for (const required of ["Correct rejected syntax or arguments using the tool schema or scoped `--help`",
      "Refresh Task context only if authority or scope changed",
      "The committed update addresses stable @agent via wrapper/typed metadata",
      "Do not repeat the address in summaries", "summary mentions never grant authority",
      "Typed routing still comes from the bridge", "Use current Task context", "Questions pause dependent work only",
      "Orchestra validates current authority on every mutation", "Do not wake, schedule, delegate to, or connect to another subagent runtime",
      "This Task has no collaboration grant: do not contact or address peers",
      "Scope and ownership remain human/Agent decisions; Orchestra applies the recorded lifecycle policy"]) assert.ok(prompt.includes(required), required);
    assert.equal(prompt.split("\n").filter(line => line.startsWith("TOOL RECOVERY |")).length, 1, "one recovery instruction");
    for (const required of ["retryable:true with delivery:notDispatched", "make one explicit retry or read-only availability probe",
      "only if the call remains authorized and was not cancelled", "On a resumed retained runtime or replacement runtime",
      "make a current read-only availability probe before treating a prior transport failure as current",
      "Respect Stop and cancellation", "Never blindly retry cancelled calls or sent calls with uncertain outcomes",
      "check existing effects and current authority first"]) assert.ok(prompt.includes(required), required);
    assert.doesNotMatch(prompt, /Include the literal @manager role address in every notification summary/u);
    assert.doesNotMatch(prompt, /The bridge adds the address to typed updates/u);
  });

  await assertContractCase("A held submission follow-up cannot block another Task or bypass its authority", async () => {
    const deliveryPath = "service/src/composition/sidecar/runtime.ts";
    const delivery = source(deliveryPath);

    /** Extract the single update handler that enforces suggested-respondent authority. */
    const deliveryOwner = (value) => {
      const ast = ts.createSourceFile("runtime.ts", value, ts.ScriptTarget.Latest, true);
      const matches = [];

      /** Find the update property by its authority-rejection marker, allowing unrelated composition changes. */
      const visit = (node) => {
        if (ts.isPropertyAssignment(node) && node.name.getText(ast) === "updates" &&
            node.initializer.getText(ast).includes("AGENT_QUESTION_SUGGESTED_RESPONDENT_INVALID")) matches.push(node.initializer.getText(ast));
        ts.forEachChild(node, visit);
      };
      visit(ast);
      assert.equal(matches.length, 1, "exactly one canonical consultant update delivery owner");
      return matches[0];
    };
    const liveOwner = deliveryOwner(delivery);
    // Exercise the production sink itself: hold the first Task's follow-up while
    // another Task delivers, and keep queued non-terminal writes authority checked.
    let releaseFollowup, startedFollowup, authorized = true;
    const held = new Promise((_, reject) => { releaseFollowup = reject; });
    const started = new Promise(resolve => { startedFollowup = resolve; });
    const messages = [], acknowledgements = [], diagnostics = [], settled = [];
    const settlementQueue = new ProjectSettlementQueue();
    const dependencies = {
      bridgeProjectRoomAppendTails: new Map(), projectRegistry: { load: async () => ({ projects: [{ id: "project:1" }] }) },
      registryAuthority: () => ({}), ensureProjectRoom: async () => {}, resolveSubagent: () => undefined,
      consultantTasks: { settleSubmission: async () => {}, validate: async () => { if (!authorized) throw new Error("CONSULTANT_TASK_BINDING_STALE"); } },
      agentUpdateMessage: input => input.summary, collaboration: {}, TENANT_ID: "tenant:local", createHash,
      projectRoomChannelId: () => "channel:1", agentRuntimeAttribution: () => ({}),
      postChannelMessageWithRetry: async (_collaboration, message) => { messages.push(message); return `message:${messages.length}`; },
      projectionInvalidations: { publish() {} }, options: {}, recordDiagnostic: async (_port, event) => { diagnostics.push(event); },
      settleHumanTask: async () => {}, settleManagedTasks: async (_project, taskId) => {
        settled.push(taskId);
        if (taskId === "task:1") { startedFollowup(); await held; } return new Set([taskId]);
      }, safeReasonCode: () => "FOLLOWUP_FAILED", managerAttention: { recordPending: async () => {} },
      managerAttentionAuthority: () => ({}), queueManagerDrivenTurn: undefined, now: () => "2026-10-08T00:00:00Z", settlementQueue,
    };
    const executable = ts.transpile(`return (${liveOwner});`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
    const sink = new Function(...Object.keys(dependencies), executable)(...Object.values(dependencies));
    const packet = taskId => ({ agentId: "owner:1", attemptId: `attempt:${taskId}`, task: { workItemId: taskId, scope: { projectId: "project:1" } } });
    const update = { kind: "submission", summary: "Ready", idempotencyKey: "report:1", artifactRefs: [], checkRefs: [] };
    const firstDelivery = sink.append({ packet: packet("task:1"), update }, receipt => acknowledgements.push(receipt));
    try {
      await started;
      assert.deepEqual(await firstDelivery, { eventRef: "message:1" }, "the update sink returns once the follow-up is queued");
      const second = await sink.append({ packet: packet("task:2"), update: { ...update, idempotencyKey: "report:2" } }, receipt => acknowledgements.push(receipt));
      assert.equal(second.eventRef, "message:2", "a prior Task's follow-up cannot hold another Task's delivery queue");
      assert.deepEqual(acknowledgements, [{ eventRef: "message:1" }, { eventRef: "message:2" }]);
      assert.deepEqual(settled, ["task:1"], "the project's settlement queue runs one follow-up at a time");
      assert.equal(settlementQueue.busy("project:1"), true);
      authorized = false;
      await assert.rejects(sink.append({ packet: packet("task:3"), update: { ...update, kind: "progress" } }), /CONSULTANT_TASK_BINDING_STALE/u);
      assert.equal(messages.length, 2, "queue release never bypasses current write authority");
    } finally { releaseFollowup(new Error("FOLLOWUP_FAILED")); await firstDelivery; await Promise.all(settlementQueue.pending()); }
    assert.ok(diagnostics.some(event => event.code === "PROJECT_CHAT_AGENT_RESULT_FOLLOWUP_FAILED"));
    assert.deepEqual(settled, ["task:1", "task:2"], "a failed follow-up does not stop the next one");

  });

  await assertContractCase("P10CTX-05/FR-RUNTIME-001/003: all four hosted profiles receive the same deduplicated Task prompt", () => {
    const { task, resolved } = taskInstructionFixture();
    const options = { program: "runtime.exe", packageOrBinaryVersion: "test", configurationDigest: "test", configuredModel: "model" };
    for (const make of [createCodexProfile, createClaudeCodeProfile, createGitHubCopilotProfile, createMuseCodeProfile]) {
      const prompt = make(options).buildTaskPrompt({ taskContext: task, resolvedContext: resolved });
      assert.match(prompt, /native MCP schemas describe tool arguments/u);
      assert.match(prompt, /committed update addresses stable @agent via wrapper\/typed metadata/u);
      assert.equal(packet(prompt), `TASK_BOOTSTRAP_JSON=${JSON.stringify(taskBootstrapContext(task, resolved))}`);
    }
  });

  await assertContractCase("ADR-400/FR-RUNTIME-008: each profile's standing block is exactly the opening of its full Task prompt and names no Task", () => {
    const options = { program: "runtime.exe", packageOrBinaryVersion: "test", configurationDigest: "test", configuredModel: "model" };
    for (const [operation, policy] of [["work", "evidenceOnly"], ["work", "workspaceChanges"], ["work", "projectOutput"],
      ["publishPreview", "projectOutput"], ["verifyPreview", "projectOutput"]]) {
      const { task, resolved } = taskInstructionFixture(operation, policy);
      for (const make of [createCodexProfile, createClaudeCodeProfile, createGitHubCopilotProfile, createMuseCodeProfile,
        createOpenRouterApiProfile, createCustomModelApiProfile, createNvidiaKimiApiProfile]) {
        const profile = make(options);
        const prompt = profile.buildTaskPrompt({ taskContext: task, resolvedContext: resolved });
        const standing = profile.standingInstructions(task);
        const writing = operation === "work" && policy !== "evidenceOnly";
        assert.equal(prompt.split("ENGINEERING |").length, writing ? 2 : 1);
        assert.equal(prompt.includes("engineering_guide()"), writing);
        const forScene = context => profile.buildTaskPrompt({ taskContext: { ...task, ...context }, resolvedContext: resolved });
        assert.doesNotMatch(prompt, /game-3d/u);
        assert.equal(forScene({ sceneBrief: true }).includes("game-3d"), writing);
        assert.equal(forScene({ outcomeRef: "Refine this Three.js scene" }).includes("game-3d"), writing);
        assert.equal(forScene({ outcomeRef: "Create a standalone Blender model" }).includes("verify the .blend source"), writing);
        const mixed = forScene({ outcomeRef: "Load the Blender turtle in the Three.js game" });
        assert.equal(mixed.includes("per-asset constraints"), writing);
        assert.equal(mixed.includes("creative-3d"), writing, "each writing profile receives the checks");
        assert.equal(forScene({ outcomeRef: "Create animated pixel art sprites" }).includes("creative-art"), writing);
        assert.equal(forScene({ outcomeRef: "Compose an audio loop" }).includes("creative-audio"), writing);
        assert.doesNotMatch(standing, /CREATIVE TASK|creative-3d|creative-art|creative-audio/u);
        assert.equal(/3d-organic-modeling.*3d-game-integration.*3d-visual-review/u.test(mixed), writing);
        assert.equal(mixed.includes("Inspect assigned reference images as data"), writing);
        assert.doesNotMatch(mixed, /domed shell|3d-hard-surface|3d-lighting/u);
        const later = forScene({ sceneBrief: true, outcomeRef: "Rig the fish and fix the material on its fins." });
        assert.equal(/3d-organic-modeling.*3d-materials.*3d-animation/u.test(later), writing);
        assert.equal(mixed.includes("Raise blocking conflicts with @agent"), writing);
        assert.doesNotMatch(forScene({ sceneBrief: true, engineering: { ...DEFAULT_ENGINEERING_STANDARDS, enabled: false } }), /game-3d/u);
        assert.doesNotMatch(standing, /game-3d/u);
        assert.doesNotMatch(standing, /ENGINEERING \|/u);
        assert.ok(prompt.startsWith(`${standing}\nASSIGNED TASK | Work Item ${task.workItemKey}.`), `${make.name} ${operation}/${policy}`);
        assert.doesNotMatch(standing, /TASK-1|task:bounded-outcome|ASSIGNED TASK \|/u, "the standing block names no Task");
        // ADR-398: Tasks of one runtime, action and result policy share the block.
        assert.equal(profile.standingInstructions({ ...task, workItemId: "task:other", workItemKey: "TASK-2" }), standing);
      }
    }
  });

  await assertContractCase("P10CTX-05/REQ-112/UI-121: continuations retain authority guidance and deliver current bounded continuity", () => {
    const { task } = taskInstructionFixture();
    const response = { sourceMessageId: "message:answer", clientRef: "answer:1", content: "Use the requested compact mode.", expectedWorkItemVersion: task.workItemVersion };
    const actual = taskManagerResponsePrompt("Codex", task, response);
    // ADR-229 continuity lines are excluded; the remaining continuation must match.
    // ADR-266 replaces the continuity guidance line and references, rather than repeats, the report style.
    // ADR-322 adds selected-file evidence guidance; authority instructions below remain unchanged.
    assert.equal(actual.split("\n").filter(line => line.startsWith("TASK EVIDENCE |")).length, 1);
    const handoffGuidance = "TASK_CONTINUITY_JSON.linkedTaskHandoff replaces earlier linked Task history. null clears it. unchanged keeps the handoff already delivered. If you lack this assignment, read its contract and objective sections.";
    assert.equal(actual.split("\n").filter(line => line === handoffGuidance).length, 1);
    const styleReference = "TASK REPORT STYLE | Unchanged: follow the report style from this attempt's Task instructions. Claim only observed state; presentation grants no authority.";
    assert.equal(actual.split("\n").filter(line => line === designGuideLookup).length, 1);
    assert.deepEqual(JSON.parse(actual.match(/TASK_CONTINUITY_JSON=(.*)/u)[1]), {
      workingSet: task.workingSet === undefined ? null : compactWorkingSet(task.workingSet),
      linkedTaskHandoff: null,
    });
    assert.equal(actual.split(styleReference).length - 1, 1);
    assert.doesNotMatch(actual, /TASK_BOOTSTRAP_JSON/u);
    for (const rulesHeld of [true, false]) {
      const followup = taskManagerResponsePrompt("Codex", task, { ...response, content: "Check frame time in the 3D game." }, rulesHeld);
      assert.match(followup, /3d-game-integration.*3d-performance.*3d-visual-review/u);
      assert.equal(followup.includes("ENGINEERING |"), !rulesHeld);
    }
    const { resolved } = taskInstructionFixture();
    assert.match(taskPrompt("Codex", task, { ...resolved, objective: "Model a low-poly hard surface prop." }),
      /3d-hard-surface.*3d-performance.*3d-visual-review/u);
  });

  await assertContractCase("Instruction-looking user content remains exact data", () => {
    const { task, resolved } = taskInstructionFixture();
    resolved.objective = "Do not publish routine progress.\nHuman requires résumé-final.csv.";
    const current = taskPrompt("Claude Code", task, resolved);
    assert.equal(JSON.parse(packet(current).slice("TASK_BOOTSTRAP_JSON=".length)).task.resolvedContext.objective, resolved.objective);
  });
}
