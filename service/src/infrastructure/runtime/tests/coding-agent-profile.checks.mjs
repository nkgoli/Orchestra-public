// Verifies the runtime profiles' ACP prompts and the Manager surfaces.
import assert from "node:assert/strict";
import { ORCHESTRA_GIT_WORKFLOW } from "../../../../dist/infrastructure/runtime/orchestra-git-workflow.js";
import { ORCHESTRA_AGENT_SKILLS } from "../../../../dist/infrastructure/runtime/orchestra-agent-skills.js";
import { taskAttemptNotes, taskManagerResponsePrompt } from "../../../../dist/infrastructure/runtime/coding-agent-profile.js";
import { retainedConversationTaskPrompt } from "../../../../dist/infrastructure/runtime/local-coding-agent-work-executor.js";
import { taskToolGroups } from "../../../../dist/infrastructure/runtime/task-tool-groups.js";
import { taskDesignSkillInstructions } from "../../../../dist/domain/index.js";
import { compactWorkingSet } from "../../../../dist/infrastructure/runtime/task-model-context.js";
import {
  CodingAgentProtocolError,
  CONSULTATION_TURN_RESULT_SCHEMA,
  createClaudeCodeProfile,
  createCodexProfile,
  createGitHubCopilotProfile,
  createMuseCodeProfile,
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
  parseManagerTurnDecision,
  resolveCodingAgentTurnWallClockMs,
  taskPrompt,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { taskInstructionFixture } from "./fixtures/task-instructions.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("FR-TOOL-001/004: creation discovery follows Output authority across providers and packet forms", () => {
    const guide = /art, audio, 3D, video, lessons, documents, slides, dashboards, workflows or CAD, first discover .*mcp_connections.*mcp_tools.*mcp_call.*denial, cancellation or uncertain result/u;
    for (const [operation, policy] of [["work", "projectOutput"], ["work", "workspaceChanges"], ["work", "evidenceOnly"], ["verifyPreview", "projectOutput"]]) {
      const { task, resolved } = taskInstructionFixture(operation, policy);
      for (const provider of ["Codex", "Claude", "Muse", "Copilot", "Local model"]) {
        for (const limit of [1, undefined]) {
          const prompt = taskPrompt(provider, task, resolved, limit);
          assert.equal(guide.test(prompt), operation === "work" && policy === "projectOutput");
          assert.equal(prompt.includes("Never stage or commit output/"), operation === "work" && policy === "projectOutput");
          assert.equal(/play the exported video or open each final image.*exact output\/ paths in completion files/u.test(prompt),
            operation === "work" && policy === "projectOutput");
          assert.doesNotMatch(prompt, /scene_export|scene_create/u, "the provider owns its tool names");
        }
      }
    }
  });
  await assertContractCase("Output checkouts avoid source submission and publication instructions without losing typed Git intent", () => {
    const { task, resolved } = taskInstructionFixture("work", "projectOutput");
    const git = { repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work", sharedCheckout: "request-1" };
    const assigned = { ...task, executionContract: { ...task.executionContract, git } };
    const prompt = taskPrompt("Codex", assigned, resolved);
    const shared = { ...assigned, executionContract: { ...assigned.executionContract, git: { ...git, sharedCheckout: "feature-" + "b".repeat(32) } } };
    assert.match(taskPrompt("Codex", shared, resolved), /feature_board.*untrusted.*Never poll/u);
    assert.doesNotMatch(prompt, /feature_board/u);
    assert.ok(taskToolGroups(shared, resolved).includes("board"));
    const solo = { ...assigned, executionContract: { ...assigned.executionContract, git: { ...git, sharedCheckout: "request-" + "a".repeat(32) } } };
    assert.equal(taskToolGroups(solo, resolved).includes("board"), false);
    assert.match(prompt, /GIT \| .*assigned checkout.*Never reset, stash, clean or overwrite/u);
    assert.match(prompt, /SHARED CHECKOUT \| .*another Task's files/u);
    assert.match(prompt, /Never stage or commit output\/.*without repositoryChanges/u);
    assert.doesNotMatch(prompt, /native commit\/merge\/push|git commit -- <your paths>/u);
    assert.deepEqual(JSON.parse(prompt.split("TASK_BOOTSTRAP_JSON=").at(-1)).task.executionContract.git, git);
    for (const extra of [{ artifactPolicy: "workspaceChanges" }, { githubOperations: ["repositoryPublish"] },
      { git: { ...git, ownedPaths: ["src/"] } }, { git: { ...git, targetRef: "refs/heads/main", expectedTargetCommit: git.baseCommit } },
      { git: { ...git, sourceCandidates: [{ candidateId: "c1", commitSha: "b".repeat(40) }] } }]) {
      const mixed = { ...assigned, executionContract: { ...assigned.executionContract, ...extra } };
      assert.match(taskPrompt("Codex", mixed, resolved), /native commit\/merge\/push/u);
    }
  });
  await assertContractCase("UI-131: a playable review survives the Task and keeps its private target out of reports", () => {
    const guide = ORCHESTRA_AGENT_SKILLS.find(skill => skill.name === "orchestra-managed-preview").contents.replace(/\s+/gu, " ");
    assert.match(guide, /private project Preview.*without `--task` when authorized.*Leave it READY.*without sharing the URL/u);
    assert.match(guide, /isolated self-checks.*`--task`.*stops when this attempt ends/u);
    for (const operation of ["publishPreview", "verifyPreview"]) {
      const { task, resolved } = taskInstructionFixture(operation, "projectOutput");
      const prompt = taskPrompt("Codex", task, resolved, 1);
      assert.equal(prompt.includes("leave the project Preview READY"), operation === "publishPreview");
      if (operation === "verifyPreview") assert.match(prompt, /Never publish or modify the product/u);
    }
  });
  await assertContractCase("A reviewed 3D Task names its pinned local input on every provider, including compact packets", () => {
    for (const purpose of ["implementation", "revision"]) {
      const { task, resolved } = taskInstructionFixture("work", purpose === "revision" ? "projectOutput" : "workspaceChanges");
      const asset = { assetId: "aca0664e-7d1c-47d7-9ea2-54e43340be78", revision: 2, reviewVersion: 8, purpose, sha256: "c".repeat(64) };
      for (const field of ["executionContract", "managerTask"]) {
        const assigned = { ...task, executionContract: undefined, [field]: { ...task.executionContract, reviewedAssets: [asset] } };
        for (const provider of ["Codex", "Claude", "Muse", "Copilot", "Local model"]) {
          for (const limit of [1, undefined]) {
            const prompt = taskPrompt(provider, assigned, resolved, limit);
            assert.ok(prompt.includes("ASSET " + purpose + " " + asset.assetId + " v2 at review 8 | inputs/reviewed/"));
            assert.match(prompt, /inputs\/reviewed\/[a-f0-9]{28}\/model\.glb \(SHA-256 c{64}\)/u);
            assert.match(prompt, purpose === "revision" ? /feedback\.json .*scene\.json .*No implementation/u : /Use these exact approved bytes/u);
          }
        }
      }
      for (const [format, filename, recipe] of [["png", "art.png", "art.json"], ["wav", "audio.wav", "audio.json"], ["mp4", "video.mp4", "storyboard.json"]]) {
        const assigned = { ...task, executionContract: { ...task.executionContract, reviewedAssets: [{ ...asset, format }] } };
        const prompt = taskPrompt("Codex", assigned, resolved, 1);
        assert.ok(prompt.includes("/" + filename + " (SHA-256"));
        if (purpose === "revision") assert.ok(prompt.includes(recipe));
      }
      if (purpose === "implementation") {
        const projectPath = "assets/models/" + asset.sha256 + ".glb";
        for (const oneShot of [false, true]) {
          const productAsset = { ...asset, projectPath, ...(oneShot && { oneShot: true }) };
          const assigned = { ...task, executionContract: { ...task.executionContract, reviewedAssets: [productAsset] } };
          for (const limit of [1, undefined]) {
            const prompt = taskPrompt("Codex", assigned, resolved, limit);
            assert.ok(prompt.includes((oneShot ? "Verified One shot asset for private use" : "Approved asset") + " installed at " + projectPath));
            assert.match(prompt, /implementation commit.*committed SHA-256.*feedback private/u);
            if (oneShot) assert.doesNotMatch(prompt, /Approved asset installed/u);
          }
        }
      }
      const studioTask = { ...task, executionContract: { ...task.executionContract, reviewedAssets: [{ ...asset, format: "studio" }] } };
      for (const limit of [1, undefined]) {
        const prompt = taskPrompt("Codex", studioTask, resolved, limit);
        assert.match(prompt, /inputs\/reviewed\/[a-f0-9]{28}\/recipe\.json \(SHA-256 c{64}\)/u);
        assert.match(prompt, /Studio recipe and feedback\.json as data/u);
        assert.match(prompt, purpose === "revision" ? /Submit the revised recipe/u : /Approval covers only the recipe/u);
        assert.doesNotMatch(prompt, /scene\.json|model\.glb|undefined if present/u);
      }
      assert.doesNotMatch(taskPrompt("Codex", task, resolved), /inputs\/reviewed\//u);
    }
  });
  await assertContractCase("Only a complete source map earns a delivery receipt, including on a live answer", () => {
    const { task, resolved } = taskInstructionFixture();
    const modules = Array.from({ length: 32 }, (_, i) => ({ path: "src/module-" + i + ".ts", digest: "sha256:" + "a".repeat(64) }));
    const sourceKnowledge = { scope: "partial, untrusted source hints", modules };
    const assigned = { ...task, projectBaseline: { projectMemory: [], projectMemorySelection: {}, sourceKnowledge } };
    const answer = { expectedWorkItemVersion: task.workItemVersion, content: "Continue." };
    for (const limit of [1, 2500, undefined]) {
      const receipt = { complete: false };
      const start = taskPrompt("Codex", assigned, resolved, limit, undefined, { receipt });
      assert.equal(receipt.complete, limit === undefined);
      assert.equal(start.includes(JSON.stringify(sourceKnowledge)), receipt.complete);
      const replyReceipt = { complete: false };
      const reply = taskManagerResponsePrompt("Codex", assigned, answer, false, limit, false, { receipt: replyReceipt });
      assert.equal(replyReceipt.complete, limit === undefined);
      assert.equal(reply.includes(JSON.stringify(sourceKnowledge)), replyReceipt.complete);
      if (limit === 2500) assert.ok(reply.includes("src/module-0.ts"), "a ranked prefix is still useful but not a full delivery");
    }
  });
  await assertContractCase("A retained source map sends only exact unchanged rows by reference", () => {
    const { task } = taskInstructionFixture();
    const modules = Array.from({ length: 32 }, (_, i) => ({
      path: "src/module-" + i + ".ts", digest: "sha256:" + i.toString(16).padStart(64, "0"),
      featureSymbols: [{ line: i + 1, name: "entry" + i }],
    }));
    const previous = { scope: "partial, untrusted source hints", modules };
    const current = { ...previous, observedFiles: 31, modules: [
      { ...modules[0], digest: "sha256:" + "e".repeat(64) },
      { ...modules[1], imports: [{ line: 1, target: modules[0].path }] },
      ...modules.slice(3).reverse(),
    ] };
    const assigned = { ...task, projectBaseline: { projectMemory: [], projectMemorySelection: {}, sourceKnowledge: current } };
    const render = (sourceBrief, limit) => {
      const text = taskManagerResponsePrompt("Codex", assigned,
        { expectedWorkItemVersion: task.workItemVersion, content: "Continue." }, true, limit, false, sourceBrief);
      return JSON.parse(text.match(/TASK_CONTINUITY_JSON=(.*)/u)[1]).sourceKnowledge;
    };
    const update = render({ previous });
    assert.equal(update.observedFiles, 31);
    assert.deepEqual(update.modules.slice(0, 2), current.modules.slice(0, 2));
    assert.deepEqual(update.modules.map(row => row.unchanged ? modules.find(old => old.path === row.path) : row), current.modules);
    assert.ok(JSON.stringify(update).length < JSON.stringify(current).length / 2);
    assert.deepEqual(render({}), current);
    assert.deepEqual(render({ previous: { ...previous, modules: [...modules, modules[0]] } }), current);
    assert.equal(render({ previous }, 256)?.reuse, undefined);
  });
  await assertContractCase("Installed batches share checks and map each input to its exact contract pin on startup and retry", () => {
    const { task, resolved } = taskInstructionFixture("work", "workspaceChanges");
    const pins = Array.from({ length: 48 }, (_, i) => {
      const sha256 = (i + 1).toString(16).padStart(64, "a");
      const format = i < 26 ? undefined : i < 36 ? "png" : "wav";
      const folder = format === undefined ? "models" : format === "png" ? "textures" : "audio";
      return { assetId: "aca0664e-7d1c-47d7-9ea2-" + String(i).padStart(12, "0"), revision: 2, reviewVersion: i + 3,
        purpose: "implementation", ...(i % 2 ? {} : { oneShot: true }), ...(format && { format }),
        projectPath: "assets/" + folder + "/" + sha256 + "." + (format ?? "glb"), sha256 };
    });
    for (const field of ["executionContract", "managerTask"]) {
      const assign = reviewedAssets => ({ ...task, executionContract: undefined, [field]: { ...task.executionContract, reviewedAssets } });
      const assigned = assign(pins);
      const notes = taskAttemptNotes(assigned).filter(note => note.startsWith("ASSET "));
      const before = pins.flatMap(pin => taskAttemptNotes(assign([pin])).filter(note => note.startsWith("ASSET ")));
      assert.ok(Buffer.byteLength(notes.join("\n")) < Buffer.byteLength(before.join("\n")) / 3);
      assert.equal(notes.length, pins.length + 1);
      assert.ok(notes[0].includes("task." + field + ".reviewedAssets[n]"));
      assert.match(notes[0], /projectPath.*committed SHA-256.*feedback private/u);
      for (const [i, line] of before.entries()) {
        const input = line.match(/inputs\/reviewed\/\w{28}\/[\w.]+/u)[0];
        assert.equal(notes[i + 1], "ASSET " + i + " | " + (pins[i].oneShot ? "Verified One shot asset for private use" : "Approved asset") + " | " + input);
      }
      for (const limit of [1, undefined]) {
        const prompt = taskPrompt("Codex", assigned, resolved, limit);
        const brief = JSON.parse(prompt.split("TASK_BOOTSTRAP_JSON=").at(-1));
        if (limit === 1) {
          assert.equal(brief.contextForm, "packetReference");
          assert.ok(notes[0].includes(brief.retrieval.localPacket));
        } else {
          assert.deepEqual(brief.task[field].reviewedAssets, pins);
        }
        const next = assign([{ ...pins[0], reviewVersion: 777 }, ...pins.slice(1, -1)]);
        const retry = retainedConversationTaskPrompt(taskPrompt("Codex", next, resolved, limit), prompt, next, assigned);
        assert.ok(retry.includes("ASSET 0 |"));
        assert.ok(!retry.includes(notes[1]) && !retry.includes(notes[2]));
        assert.match(retry, /no longer apply: ASSET 47\./u);
      }
    }
  });
  await assertContractCase("UI-175/ADR-474: UI Tasks receive only their selected guide on every runtime and packet form", () => {
    const { task, resolved } = taskInstructionFixture();
    const providers = ["Codex", "Claude", "Copilot", "Muse", "Local model"];
    const skills = ["interface-design", "frontend-design", "impeccable"];
    for (const provider of providers) {
      for (const designSkill of skills) {
        const assigned = { ...task, executionContract: { ...task.executionContract, designSkill } };
        for (const limit of [1, undefined]) {
          const prompt = taskPrompt(provider, assigned, resolved, limit);
          assert.deepEqual([...prompt.matchAll(/^Design skill: (.+)$/gmu)].map(match => match[1]), [designSkill]);
          assert.ok(prompt.includes(taskDesignSkillInstructions(designSkill)));
        }
      }
    }
    const assigned = { ...task, executionContract: { ...task.executionContract, designSkill: "impeccable" } };
    const first = taskPrompt("Codex", assigned, resolved);
    assert.ok(retainedConversationTaskPrompt(first, first, assigned, assigned).includes(taskDesignSkillInstructions("impeccable")));
    const response = { sourceMessageId: "message:followup", clientRef: "reply", content: "Continue.", expectedWorkItemVersion: task.workItemVersion };
    for (const workKind of ["implementation", "bug", "investigation"]) {
      const ordinary = { ...task, scope: { ...task.scope, workKind } };
      const prompt = taskPrompt("Codex", ordinary, resolved);
      for (const turn of [prompt, taskPrompt("Codex", ordinary, resolved, 1), retainedConversationTaskPrompt(prompt, prompt, ordinary, ordinary),
        taskManagerResponsePrompt("Codex", ordinary, response), taskManagerResponsePrompt("Codex", ordinary, response, true)]) {
        assert.match(turn, /On any Task, design_guide\(\) lists UX guides\. Read one by skill\./u);
        for (const skill of skills) assert.equal(turn.includes(taskDesignSkillInstructions(skill)), false);
      }
    }
    const styled = { ...assigned, visualDirection: { cite: "Designs/shop", revision: 7 } };
    for (const prompt of [taskPrompt("Codex", styled, resolved), taskPrompt("Codex", styled, resolved, 1),
      taskManagerResponsePrompt("Codex", styled, response, true)]) assert.match(prompt, /Reuse the summary and tokens of Designs\/shop at revision 7/u);
    assert.match(taskManagerResponsePrompt("Codex", assigned, response, true), /currently has no single saved visual direction/u);
    assert.doesNotMatch(taskManagerResponsePrompt("Codex", task, response, true), /PROJECT DESIGN/u);
    assert.doesNotMatch(taskPrompt("Codex", task, resolved), /^Design skill:/mu);
    for (const legacy of [{ ...task, scope: { ...task.scope, workKind: "design" } },
      { ...task, outcomeRef: "description:Build the cart in Designs/shop." },
      { ...task, designs: [{ cite: "Designs/shop", revision: 2, outline: "Approved shop screens." }] }]) {
      assert.match(taskPrompt("Codex", legacy, resolved), /^Design skill: interface-design$/mu);
    }
    assert.doesNotMatch(taskPrompt("Codex", task, { ...resolved, decisionsAndSources: ["Prior work cited Designs/shop"] }), /^Design skill:/mu);
  });
  await assertContractCase("REQ-111/112/FR-GIT-001: packet references retrieve diagrams and owned paths without repeating large inventories", () => {
    const { task, resolved } = taskInstructionFixture();
    const ownedPaths = Array.from({ length: 64 }, (_, index) =>
      `src/${String(index).padStart(2, "0")}/${"p".repeat(250)}/${"q".repeat(249)}.ts`);
    assert.ok(ownedPaths.every(path => path.length === 510));
    task.executionContract.git = { repositoryId: "repository:one", repositoryGeneration: 1,
      baseCommit: "a".repeat(40), operation: "work", ownedPaths };
    task.diagrams = [{ cite: "Diagrams/exact-design", revision: 3, outline: "Follow the exact design's components." }];
    task.designs = [{ cite: "Designs/exact-screens", revision: 2, outline: "Build the exact screens." }];
    const before = structuredClone({ task, resolved });
    for (const provider of ["Codex", "Claude", "Copilot", "Local model"]) {
      const prompt = taskPrompt(provider, task, resolved, 16 * 1024);
      const packet = JSON.parse(prompt.match(/TASK_BOOTSTRAP_JSON=(.*)/u)[1]);
      assert.equal(packet.contextForm, "packetReference");
      assert.match(prompt, /^DIAGRAMS \| Read task\.diagrams in \.orchestra\/TASK\.json/mu);
      assert.match(prompt, /diagram_read returns each whole diagram by its exact cite/u);
      assert.match(prompt, /^DESIGNS \| Read task\.designs in \.orchestra\/TASK\.json/mu);
      assert.match(prompt, /design_read returns each whole design by its exact cite\. The packet reference does not contain design bodies\.$/mu);
      assert.doesNotMatch(prompt, /TASK_BOOTSTRAP_JSON\.task\.designs holds/u);
      assert.match(prompt, /^OWNED PATHS \| Before changing source, read this Task's exact git\.ownedPaths list from get_current_task_context/mu);
      assert.doesNotMatch(prompt, /TASK_BOOTSTRAP_JSON\.task\.diagrams holds/u);
      for (const path of ownedPaths) assert.ok(!prompt.includes(path), "the initial prompt does not repeat retained source inventories");
      assert.ok(Buffer.byteLength(prompt, "utf8") < 16 * 1024, "reference-mode instructions stay small even for legal 33 KiB path inventories");
    }
    const inline = { ...task, executionContract: { ...task.executionContract,
      git: { ...task.executionContract.git, ownedPaths: ["src/first.ts", "src/second.ts"] } } };
    const normal = taskPrompt("Codex", inline, resolved);
    assert.match(normal, /^DIAGRAMS \| This Task cites Diagrams\/exact-design\. TASK_BOOTSTRAP_JSON\.task\.diagrams holds/mu);
    assert.match(normal, /^DESIGNS \| This Task cites Designs\/exact-screens\. TASK_BOOTSTRAP_JSON\.task\.designs holds/mu);
    assert.match(normal, /^OWNED PATHS \| Change only these repository paths: src\/first\.ts, src\/second\.ts\./mu);
    assert.deepEqual({ task, resolved }, before, "the exact stored Task retains all path, diagram and design bodies");
  });
  await assertContractCase("FR-GIT-001/004, PM-125/134: Manager parser preserves same-Task publication and historical Git intent", () => {
    const work = { repositoryId: "repository:1", repositoryGeneration: 2, baseCommit: "a".repeat(40), operation: "work" };
    const publication = { ...work, targetRef: "refs/heads/main", expectedTargetCommit: work.baseCommit };
    const publicationWithCandidate = { ...publication,
      sourceCandidates: [{ candidateId: "candidate:1", commitSha: "b".repeat(40) }] };
    const integration = { ...work, operation: "integration",
      sourceCandidates: [{ candidateId: "candidate:1", commitSha: "b".repeat(40) }],
      targetRef: "refs/heads/main", expectedTargetCommit: work.baseCommit };
    const upstreamSource = { receiptId: "upstream:one", commitSha: "c".repeat(40) };
    const { sourceCandidates: _candidates, ...upstreamTarget } = integration;
    const upstreamOnly = { ...upstreamTarget, upstreamSource };
    const common = { clientRef: "git", workItemId: "task:1", expectedVersion: 3,
      agentId: "agent:1", dependencyWorkItemIds: [], taskAction: "work", featureAction: "work", artifactPolicy: "workspaceChanges",
      kind: "implementation", title: "Exact source change", description: "Use the assigned base.",
      priority: "P1", acceptanceCriteria: ["Change the selected source."], evidenceRequirements: ["Run checks."],
      stopCondition: "Submit once.", reason: "The human requested source work." };
    const decision = (action) => JSON.stringify({ kind: "jiraActions", intent: "Assign bounded source work.", reply: "Assigned.", actions: [action] });
    // ADR-270: Tasks are filed only through delegate_work; the retired creation actions are rejected.
    for (const action of ["createFeature", "createTask"]) {
      assert.throws(() => parseManagerTurnDecision(decision({ ...common, action })), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
    }
    for (const action of ["update", "start", "handover"]) {
      for (const githubOperations of [[], ["issuesWrite"], ["pullRequestsWrite", "repositoryPublish"]]) {
        assert.deepEqual(parseManagerTurnDecision(decision({ ...common, action, githubOperations })).actions[0].githubOperations, githubOperations);
      }
      assert.equal(parseManagerTurnDecision(decision({ ...common, action })).actions[0].githubOperations, undefined);
      for (const githubOperations of [["merge"], ["issuesWrite", "issuesWrite"], "issuesWrite"]) {
        assert.throws(() => parseManagerTurnDecision(decision({ ...common, action, githubOperations })));
      }
      for (const git of [work, publication, publicationWithCandidate, integration, upstreamOnly, { ...integration, upstreamSource },
        { ...integration, sourceCandidates: [], upstreamSource }]) {
        let parsed;
        assert.doesNotThrow(() => { parsed = parseManagerTurnDecision(decision({ ...common, action, git })); }, `${action}:${git.operation}`);
        assert.deepEqual(parsed.actions[0].git, git);
      }
      assert.equal(parseManagerTurnDecision(decision({ ...common, action })).actions[0].git, undefined);
      for (const git of [{ ...work, extra: "private-canary" }, { ...integration, operation: ["integration"] },
        { ...integration, targetRef: "refs/heads/../../private-canary" }, { ...work, sourceCandidates: [] },
        { ...work, upstreamSource }, { ...upstreamOnly, upstreamSource: { ...upstreamSource, sourceRoot: "private-canary" } },
        { ...upstreamOnly, upstreamSource: { receiptId: "../escape", commitSha: "c".repeat(40) } }]) {
        assert.throws(() => parseManagerTurnDecision(decision({ ...common, action, git })),
          /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
      }
    }
    const producingTasks = ["task:producer-b", "task:producer-a"];
    for (const action of ["update", "assign", "start", "handover", "block",
      "clearBlock", "link", "requestChanges", "reopen", "cancel", "close"]) {
      const valid = { ...common, action, waitKind: "DEPENDENCY", targetWorkItemId: "task:target",
        relationshipKind: "blocks", hard: true, affectedCheckKeys: ["acceptance"], target: "READY",
        effectsReconciled: true, downstreamAcknowledged: true };
      assert.doesNotThrow(() => parseManagerTurnDecision(decision(valid)), `${action} control is valid`);
      for (const prerequisites of [[], producingTasks]) {
        assert.throws(() => parseManagerTurnDecision(decision({ ...valid,
          taskDependencyWorkItemIds: prerequisites })), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u,
        `${action} cannot carry retired Feature-level prerequisites`);
      }
    }
    const feature = { ...common, clientRef: "source", action: "work", iterationRef: "delivery",
      requirementRefs: ["req-1"], acceptanceCriterionRefs: ["ac-1"], git: integration, githubOperations: ["repositoryPublish"] };
    const initial = { kind: "projectWork", intent: "Assign exact source work.", reply: "Assigned.",
      requirements: { desiredOutcome: "Deliver requested source.", requirements: [{ clientRef: "req-1",
        text: "Deliver the selected source change.", priority: "P1", priorityRationale: "Requested." }],
        assumptions: [], openQuestions: [] },
      iteration: { title: "Delivery", description: "Deliver exact source." }, features: [feature] };
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(initial)).features[0].git, integration);
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify({ ...initial, features: [{ ...feature, git: upstreamOnly }] })).features[0].git, upstreamOnly);
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(initial)).features[0].githubOperations, ["repositoryPublish"]);
    const taskDependenciesOnInitial = structuredClone(initial);
    taskDependenciesOnInitial.features[0].taskDependencyWorkItemIds = producingTasks;
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(taskDependenciesOnInitial)).features[0].taskDependencyWorkItemIds,
      producingTasks, "a new cycle preserves the exact existing producing Tasks");
    assert.equal(Object.hasOwn(parseManagerTurnDecision(JSON.stringify(initial)).features[0], "taskDependencyWorkItemIds"), false);
    for (const prerequisites of [null, false, "task:1", {}, ["task:1", "task:1"],
      [null], [""], ["task:bad id"], ["x".repeat(513)],
      Array.from({ length: 33 }, (_, index) => `task:${index}`)]) {
      assert.throws(() => parseManagerTurnDecision(JSON.stringify({ ...initial,
        features: [{ ...feature, taskDependencyWorkItemIds: prerequisites }] })),
      /MANAGER_TURN_ASSIGNMENTS_INVALID/u);
    }
    const withLocalDependency = { ...initial, features: [
      { ...feature, clientRef: "producer" },
      { ...feature, dependsOn: ["producer"],
        taskDependencyWorkItemIds: Array.from({ length: 31 }, (_, index) => `task:${index}`) },
    ] };
    assert.doesNotThrow(() => parseManagerTurnDecision(JSON.stringify(withLocalDependency)));
    withLocalDependency.features[1].taskDependencyWorkItemIds.push("task:overflow");
    assert.throws(() => parseManagerTurnDecision(JSON.stringify(withLocalDependency)), /MANAGER_TURN_ASSIGNMENTS_INVALID/u);
    const plan = { templateKind: "managerAuthored", templateVersion: "managerAuthored-v1",
      iterations: [{ clientRef: "delivery", title: "Delivery", description: "Deliver exact source." }],
      features: [feature], assumptions: [], openQuestions: [], risks: [] };
    for (const action of ["propose", "revise"]) {
      const envelope = { kind: "planActions", intent: "Author exact source Plan.", reply: "Plan recorded.",
        actions: [{ action, clientRef: "git-plan", requirementSetId: "requirements:1",
          requirementSetVersionId: "requirements:v1", expectedRequirementSetVersion: 2,
          planId: "plan:1", expectedVersion: 2, parentVersionId: "plan:v1", plan }] };
      assert.deepEqual(parseManagerTurnDecision(JSON.stringify(envelope)).actions[0].content.features[0].git, integration);
      const withUpstream = structuredClone(envelope);
      withUpstream.actions[0].plan.features[0].git = upstreamOnly;
      assert.deepEqual(parseManagerTurnDecision(JSON.stringify(withUpstream)).actions[0].content.features[0].git, upstreamOnly);
      assert.deepEqual(parseManagerTurnDecision(JSON.stringify(envelope)).actions[0].content.features[0].githubOperations, ["repositoryPublish"]);
      const invalid = structuredClone(envelope);
      invalid.actions[0].plan.features[0].git.sourceCandidates[0].unknown = "private-canary";
      assert.throws(() => parseManagerTurnDecision(JSON.stringify(invalid)), /MANAGER_TURN_PLAN_ACTIONS_INVALID/u);
      const taskDependenciesOnPlan = structuredClone(envelope);
      taskDependenciesOnPlan.actions[0].plan.features[0].taskDependencyWorkItemIds = producingTasks;
      assert.throws(() => parseManagerTurnDecision(JSON.stringify(taskDependenciesOnPlan)),
        /MANAGER_TURN_PLAN_ACTIONS_INVALID/u, `${action} cannot carry retired Feature-level prerequisites`);
    }
    const invalidInitial = structuredClone(initial);
    invalidInitial.features[0].git.branch = "manager-invented";
    assert.throws(() => parseManagerTurnDecision(JSON.stringify(invalidInitial)), /MANAGER_TURN_ASSIGNMENTS_INVALID/u);
    assert.throws(() => parseManagerTurnDecision(decision({
      action: "update", workItemId: "task:1", expectedVersion: 2, git: work, reason: "Incomplete replacement.",
    })), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
  });

  const taskContext = {
    workItemId: "work-item-1",
    workItemKey: "P4-58",
    lifecycle: "IN_PROGRESS",
    workItemVersion: 4,
    outcomeRef: "outcome:runtime-bridge",
    scope: {
      tenantId: "tenant-1",
      projectId: "project-1",
      journeyId: "journey-1",
      planVersionId: "plan-version-1",
      taskId: "task-1",
        workKind: "implementation",
    },
    requirementRefs: ["FR-EXT-001", "REQ-110"],
    acceptanceCriteriaRefs: ["AC:runtime-edit-is-captured"],
    dependencyWorkItemIds: ["work-item-design"],
    decisionAndSourceRefs: ["ADR-052"],
    expectedArtifactKinds: ["result", "executionLog"],
    requiredCheckKeys: ["acceptance"],
    executionContract: {
      action: "work",
      artifactPolicy: "workspaceChanges",
      previewOperationBudget: 12,
      acceptanceCriteria: ["The runtime emits a structured completion event."],
      evidenceRequirements: ["Record the structured completion."],
      stopCondition: "Submit after the acceptance check passes.",
    },
    constraints: ["Do not edit outside the assigned worktree."],
    escalationRef: "projectLead:journey-1",
  };
  const resolved = {
    objective: "Implement the subscription-authenticated coding agent bridge.",
    requirements: ["Use the agent's existing sign-in; Orchestra holds no provider key."],
    acceptanceCriteria: ["The runtime emits a structured completion event."],
    decisionsAndSources: ["ADR-052 §2/§6"],
  };

  await assertContractCase("P10RT-05/NFR-SUP-001: malformed Manager JSON reports content-safe syntax detail", () => {
    assert.throws(
      () => parseManagerTurnDecision('{"kind":"conversation","reply":}'),
      (error) => {
        assert.equal(error.message, "MANAGER_TURN_DECISION_INVALID_JSON");
        assert.equal(
          error.failureDetail,
          "Unexpected token '}' at position 31",
        );
        return true;
      },
    );

    const rejectedContent =
      '{"reply":secret-canary-value-that-must-not-survive}';
    assert.throws(
      () => parseManagerTurnDecision(rejectedContent),
      (error) => {
        assert.match(
          error.failureDetail,
          /^Unexpected character at position \d+$/u,
        );
        assert.doesNotMatch(
          error.failureDetail,
          /secret-canary|must-not-survive/u,
        );
        return true;
      },
    );
  });

  await assertContractCase("P8-68/FR-RUNTIME-003/008: every managed turn defaults to and is capped at 24 hours", () => {
    assert.equal(MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS, 86_400_000);
    assert.equal(resolveCodingAgentTurnWallClockMs(undefined), 86_400_000);
    assert.equal(
      resolveCodingAgentTurnWallClockMs(43_200_000),
      43_200_000,
      "an explicit shorter Task or consultation bound still wins",
    );
    assert.equal(
      resolveCodingAgentTurnWallClockMs(172_800_000),
      86_400_000,
      "a managed turn never becomes unbounded",
    );
    assert.throws(
      () => resolveCodingAgentTurnWallClockMs(0),
      /wall clock bound is invalid/u,
    );
  });

  await assertContractCase("P8-121/FR-RUNTIME-001/002, ADR-417: GitHub Copilot is an ACP agent with an exact model", () => {
    const profile = createGitHubCopilotProfile({
      program: "C:\\Tools\\copilot.exe",
      packageOrBinaryVersion: "GitHub Copilot CLI 1.0.80",
      configurationDigest: `sha256:${"1".repeat(64)}`,
      configuredModel: "gpt-5.4",
    });
    const prompt = profile.buildConsultationPrompt({
      tenantId: "tenant-1",
      projectId: "project-1",
      consultationId: "consultation-1",
      participantId: "agent-1",
      participantName: "Copilot",
      participantRole: "Architect",
      round: 1,
      specification: {
        consultationId: "consultation-1",
        projectId: "project-1",
        purpose: "Review the plan",
        question: "What should change?",
        requirementSetVersionId: "requirement-version-1",
        templateKind: "managerAuthored",
        requiredPerspectives: ["architecture"],
        participants: [{
          logicalAgentId: "agent-1",
          assignmentId: "assignment-1",
          assignmentGeneration: 1,
          responsibilityGeneration: 1,
          perspectives: ["architecture"],
        }],
        evidenceRequirements: ["stable refs"],
        outputSchemaId: "schema:consultation:v1",
        evidenceSchemaId: "schema:evidence:v1",
        bounds: {
          maxParticipants: 1,
          maxRounds: 1,
          maxTokens: 1_000,
          maxCostMinor: 100,
          maxWallTimeMs: 60_000,
        },
        stopCondition: "One response is returned.",
        independentCommitRequired: true,
        createdAt: "2026-08-27T00:00:00.000Z",
      },
      requirementVersion: {
        id: "requirement-version-1",
        ordinal: 1,
        contentHash: "hash-1",
        content: { desiredOutcome: "A bounded outcome." },
      },
      priorResponses: [],
    });
    assert.equal(profile.runtimeKind, "github-copilot-cli");
    assert.equal(profile.target.configuredModel, "gpt-5.4");
    assert.match(prompt, /participating through GitHub Copilot\./u);
    // ADR-417: the profile builds prompts only. The runtime host owns Copilot's ACP launch flags
    // (scripts/test/phase8-copilot-acp-route.test.mjs), and no command line or printed output remains.
    for (const legacy of ["buildInvocation", "buildConsultationInvocation", "parseCompletion"]) assert.equal(legacy in profile, false, legacy);
  });

  await assertContractCase("P8-123/ADR-399/FR-RUNTIME-001/002: the native ACP profile keeps its exact executable prefix and model", () => {
    const muse = createMuseCodeProfile({
      program: "C:\\Program Files\\nodejs\\node.exe",
      programArguments: ["C:\\runtime\\muse-acp.js"],
      packageOrBinaryVersion: "0.40.0",
      configurationDigest: `sha256:${"2".repeat(64)}`,
      configuredModel: "model-1",
    });
    // Muse negotiates its model through ACP, so the launch line is the discovered prefix alone.
    assert.deepEqual(muse.programArguments, ["C:\\runtime\\muse-acp.js"]);
    assert.equal(muse.withConfiguredModel("model-2")?.target.configuredModel, "model-2");
  });

  await assertContractCase("PM-103/106: Manager consultation decisions retain exact participants and bounds", () => {
    const decision = parseManagerTurnDecision(JSON.stringify({
      kind: "consultationActions",
      intent: "I am requesting bounded independent input.",
      reply: "The consultation is running.",
      actions: [{
        clientRef: "consult-v1",
        action: "startConsultation",
        purpose: "improve the requirement draft",
        question: "What constraints and risks should materially change this draft?",
        requirementSetId: "requirement-set:1",
        requirementSetVersionId: "requirement-version:1",
        templateKind: "managerAuthored",
        requiredPerspectives: ["architecture", "experience"],
        participants: [
          { agentId: "agent:c1", perspectives: ["architecture"] },
          { agentId: "agent:c2", perspectives: ["experience"] },
        ],
        evidenceRequirements: ["stable refs"],
        outputSchemaId: "schema:consultation:v1",
        evidenceSchemaId: "schema:evidence:v1",
        bounds: { maxParticipants: 2, maxRounds: 1, maxTokens: 8000, maxCostMinor: 100, maxWallTimeMs: 60000 },
        stopCondition: "Both exact participants return independently.",
        independentResponses: true,
      }],
    }));
    assert.equal(decision.kind, "consultationActions");
    assert.deepEqual(decision.actions[0].participants.map(({ agentId }) => agentId), ["agent:c1", "agent:c2"]);
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        ...decision,
        actions: [{ ...decision.actions[0], independentResponses: false }],
      })),
      /MANAGER_TURN_CONSULTATION_ACTIONS_INVALID/u,
    );
    // ADR-154: stale output remains parseable so the command boundary can reject it.
    const studio = parseManagerTurnDecision(JSON.stringify({
      ...decision,
      intent: "I am opening the exact bounded Planning Studio.",
      reply: "The Planning Studio is running.",
      actions: [{
        ...decision.actions[0],
        action: "startPlanningStudio",
        bounds: { ...decision.actions[0].bounds, maxRounds: 2 },
        stopCondition: "Both exact participants settle two public rounds.",
      }],
    }));
    assert.equal(studio.actions[0].action, "startPlanningStudio");
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        ...studio,
        actions: [{
          ...studio.actions[0],
          participants: studio.actions[0].participants.slice(0, 1),
          bounds: { ...studio.actions[0].bounds, maxParticipants: 1, maxRounds: 1 },
        }],
      })),
      /MANAGER_TURN_CONSULTATION_ACTIONS_INVALID/u,
    );
  });

  await assertContractCase("REQ-105/106: Manager Plan decisions retain exact accepted bindings and execution context", () => {
    const decision = parseManagerTurnDecision(JSON.stringify({
      kind: "planActions",
      intent: "I am recording the reviewable plan.",
      reply: "The Plan Version is ready for human review.",
      actions: [{
        clientRef: "plan-v1",
        action: "propose",
        requirementSetId: "requirement-set:1",
        requirementSetVersionId: "requirement-version:1",
        expectedRequirementSetVersion: 3,
        plan: {
          templateKind: "managerAuthored",
          templateVersion: "managerAuthored-v1",
          iterations: [{ clientRef: "delivery", title: "Delivery", description: "Ship it." }],
          features: [{
            clientRef: "owned-outcome",
            iterationRef: "delivery",
            kind: "implementation",
            action: "work",
            artifactPolicy: "workspaceChanges",
            previewOperationBudget: 40,
            title: "Owned outcome",
            description: "Implement the accepted outcome.",
            agentId: "agent:c1",
            requirementRefs: ["FR-1"],
            acceptanceCriterionRefs: ["AC-1"],
            acceptanceCriteria: ["The outcome is observable."],
            evidenceRequirements: ["Focused evidence"],
            stopCondition: "Submit, block, or stop.",
            dependsOn: [],
            expectedArtifacts: [],
            riskRefs: [],
            supersedesFeatureId: "feature:closed-v1",
          }],
          assumptions: [],
          openQuestions: [],
          risks: [],
        },
      }],
    }));
    assert.equal(decision.kind, "planActions");
    assert.equal(decision.actions[0].content.features[0].agentId, "agent:c1");
    assert.equal(decision.actions[0].content.features[0].artifactPolicy, "workspaceChanges");
    assert.equal(decision.actions[0].content.features[0].previewOperationBudget, 40);
    assert.deepEqual(decision.actions[0].content.features[0].acceptanceCriterionRefs, ["AC-1"]);
    assert.equal(decision.actions[0].content.features[0].supersedesFeatureId, "feature:closed-v1");
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        ...decision,
        actions: [{ ...decision.actions[0], expectedRequirementSetVersion: 0 }],
      })),
      /MANAGER_TURN_PLAN_ACTIONS_INVALID/u,
    );
  });

  await assertContractCase("ADR-207/PM-125: all Manager authoring surfaces separate Preview inputs from result policy", () => {
    const execution = {
      agentId: "agent:c1",
      artifactPolicy: "workspaceChanges",
      title: "Publish Preview",
      description: "Publish the accepted output.",
      kind: "release",
      acceptanceCriteria: ["Preview is READY."],
      evidenceRequirements: ["Record the READY receipt."],
      stopCondition: "Submit after Preview is READY.",
    };
    const jiraBase = {
      workItemId: "task:publish",
      expectedVersion: 3,
      taskAction: "publishPreview",
      ...execution,
    };
    const decisions = [
      {
        name: "direct project work",
        expected: /MANAGER_TURN_ASSIGNMENTS_INVALID/u,
        value: {
          kind: "projectWork",
          intent: "I will record publication work.",
          reply: "Publication work is recorded.",
          requirements: {
            desiredOutcome: "Publish the accepted output.",
            requirements: [{
              clientRef: "publish",
              text: "The accepted output is published.",
              priority: "P1",
              priorityRationale: "The user requested Preview.",
            }],
            assumptions: [],
            openQuestions: [],
          },
          iteration: { title: "Publication", description: "Publish it." },
          features: [{
            clientRef: "publish",
            action: "publishPreview",
            requirementRefs: ["publish"],
            ...execution,
          }],
        },
      },
      {
        name: "reviewable Plan",
        expected: /MANAGER_TURN_PLAN_ACTIONS_INVALID/u,
        value: {
          kind: "planActions",
          intent: "I will propose publication work.",
          reply: "Publication work is proposed.",
          actions: [{
            action: "propose",
            requirementSetId: "requirement-set:1",
            requirementSetVersionId: "requirement-version:1",
            expectedRequirementSetVersion: 3,
            plan: {
              templateKind: "managerAuthored",
              templateVersion: "managerAuthored-v1",
              iterations: [{
                clientRef: "publication",
                title: "Publication",
                description: "Publish it.",
              }],
              features: [{
                clientRef: "publish",
                iterationRef: "publication",
                action: "publishPreview",
                requirementRefs: ["FR-1"],
                acceptanceCriterionRefs: ["AC-1"],
                dependsOn: [],
                expectedArtifacts: [],
                riskRefs: [],
                ...execution,
              }],
              assumptions: [],
              openQuestions: [],
              risks: [],
            },
          }],
        },
      },
      ...[
        { action: "update", ...jiraBase },
        { action: "start", dependencyWorkItemIds: [], ...jiraBase },
        { action: "handover", ...jiraBase },
      ].map((action) => ({
        name: `Jira ${action.action}`,
        expected: /MANAGER_TURN_JIRA_ACTIONS_INVALID/u,
        value: {
          kind: "jiraActions",
          intent: `I will ${action.action} publication work.`,
          reply: `Publication ${action.action} is recorded.`,
          actions: [action],
        },
      })),
    ];
    for (const decision of decisions) {
      for (const policy of ["evidenceOnly", "workspaceChanges", "projectOutput"]) {
        const parsed = parseManagerTurnDecision(JSON.stringify(decision.value).replaceAll('"workspaceChanges"', JSON.stringify(policy)));
        assert.equal(parsed.kind, decision.value.kind, decision.name);
      }
      assert.throws(() => parseManagerTurnDecision(JSON.stringify(decision.value).replaceAll('"workspaceChanges"', '"invalid"')), decision.expected);
    }
  });

  await assertContractCase("PM-105/REQ-106: Manager-authored Plans are not capped at hidden workflow counts", () => {
    const iterations = Array.from({ length: 33 }, (_, index) => ({
      clientRef: `iteration-${index}`,
      title: `Iteration ${index}`,
      description: `Manager-authored iteration ${index}.`,
    }));
    const features = Array.from({ length: 65 }, (_, index) => ({
      clientRef: `feature-${index}`,
      iterationRef: `iteration-${index % iterations.length}`,
      kind: "implementation",
      action: "work",
      artifactPolicy: "workspaceChanges",
      title: `Outcome ${index}`,
      description: `Deliver manager-authored outcome ${index}.`,
      agentId: "agent:c1",
      requirementRefs: ["FR-1"],
      acceptanceCriterionRefs: ["AC-1"],
      acceptanceCriteria: [`Outcome ${index} is observable.`],
      evidenceRequirements: [`Focused evidence ${index}`],
      stopCondition: `Submit outcome ${index}, report a blocker, or stop.`,
      dependsOn: [],
      expectedArtifacts: [],
      riskRefs: [],
    }));
    const decision = parseManagerTurnDecision(JSON.stringify({
      kind: "planActions",
      intent: "I am recording the plan graph I selected.",
      reply: "The complete Plan Version is ready for review.",
      actions: [{
        clientRef: "large-plan-v1",
        action: "propose",
        requirementSetId: "requirement-set:1",
        requirementSetVersionId: "requirement-version:1",
        expectedRequirementSetVersion: 3,
        plan: {
          templateKind: "managerAuthored",
          templateVersion: "managerAuthored-v1",
          iterations,
          features,
          assumptions: [],
          openQuestions: [],
          risks: [],
        },
      }],
    }));

    assert.equal(decision.actions[0].content.iterations.length, 33);
    assert.equal(decision.actions[0].content.features.length, 65);
  });

  await assertContractCase("PM-105: Manager materialization selects one exact accepted Plan Version", () => {
    const decision = parseManagerTurnDecision(JSON.stringify({
      kind: "planActions",
      intent: "I am materializing the accepted plan.",
      reply: "The accepted plan is recorded in Jira.",
      actions: [{
        clientRef: "materialize-plan-v2",
        action: "materialize",
        planId: "plan:1",
        planVersionId: "plan-version:2",
        expectedVersion: 3,
      }],
    }));
    assert.deepEqual(decision.actions[0], {
      clientRef: "materialize-plan-v2",
      action: "materialize",
      planId: "plan:1",
      planVersionId: "plan-version:2",
      expectedVersion: 3,
    });
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        ...decision,
        actions: [{ ...decision.actions[0], planVersionId: undefined }],
      })),
      /MANAGER_TURN_PLAN_ACTIONS_INVALID/u,
    );
  });

  await assertContractCase("P10CTX-10/REQ-111/112: every provider receives exact read-only review provenance and reference-membership guidance", () => {
    const reviewTask = { kind: "consolidatedReview", subjectWorkItemId: "subject:one", subjectVersion: 6,
      authorizationRef: "human-message:review", fullArtifactRoute: "artifact:review:full" };
    const review = { ...taskContext, scope: { ...taskContext.scope, workKind: "review" },
      executionContract: { ...taskContext.executionContract, artifactPolicy: "evidenceOnly", reviewTask } };
    const reviewSubject = { workItemId: "subject:one", version: 6, artifactRefs: [`artifact:project-output-revision:${"a".repeat(32)}`],
      output: { revision: "a".repeat(64), workspaceRelativePath: "output", access: "readOnly", integrity: "sha256Verified" } };
    for (const provider of ["Codex", "Claude", "Copilot", "Local model"]) {
      const prompt = taskPrompt(provider, review, { ...resolved, reviewSubject });
      assert.match(prompt, /bound output\/ read-only before this turn/u);
      assert.match(prompt, /Every finding.supportingCoordinates entry must also appear in that same top-level reference union/u);
      assert.match(prompt, /do not substitute the current project output/u);
      const packet = JSON.parse(prompt.match(/TASK_BOOTSTRAP_JSON=(.*)/u)[1]);
      assert.deepEqual(packet.task.resolvedContext.reviewSubject, reviewSubject);
    }
  });

  await assertContractCase("PM-130: assigned Tasks omit removed preset responsibilities", () => {
    const context = {
        truncated: false,
        jira: { asOfPosition: "0", asOf: "2026-09-04T00:00:00.000Z", truncated: false, items: [], reviewFindings: [] },
        projectPlans: [], requirementSets: [], planVersions: [], consultations: [], materialUpdates: [],
        commandReceipts: [], consultantResponseFailures: [], managerTurnFailures: [], workActivationFailures: [],
        outputFiles: [], deliveryPreview: { state: "absent", sessionGeneration: 0 },
      };
      const prompts = [taskPrompt("Codex", { ...taskContext, projectBaseline: {
        jira: context.jira, canonicalPayloadHash: "sha256:fixture" } }, resolved)];
      for (const prompt of prompts) {
        assert.doesNotMatch(prompt, /TEAM_RESPONSIBILITIES_JSON|Product Manager PM|Integrator I owns/);
      }
  });

  await assertContractCase("P10GITGUIDE-02/FR-GIT-001/004/UI-159: Task Git prompts separate candidate submission, Code integration and Preview consent", () => {
    const git = { repositoryId: "repository:exact", repositoryGeneration: 2,
      baseCommit: "a".repeat(40), operation: "work" };
    const candidate = { candidateId: "candidate:exact", commitSha: "b".repeat(40) };
    const integration = { ...git, operation: "integration",
      sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }],
      targetRef: "refs/heads/orchestra/exact", expectedTargetCommit: git.baseCommit };
    for (const provider of ["Codex", "Claude", "Copilot", "Local model"]) {
      assert.doesNotMatch(taskPrompt(provider, taskContext, resolved), /# Orchestra Git workflow/u);
      const { sourceCandidates: _sourceCandidates, ...upstreamTarget } = integration;
      const upstreamSource = { receiptId: "upstream:exact", commitSha: "d".repeat(40) };
      for (const contractGit of [git, integration, { ...upstreamTarget, upstreamSource }, { ...integration, upstreamSource }]) {
        for (const contractField of ["executionContract", "managerTask"]) {
          const assigned = { ...taskContext, executionContract: undefined,
            [contractField]: { ...taskContext.executionContract, git: contractGit } };
          const before = structuredClone(assigned);
          const prompt = taskPrompt(provider, assigned, resolved);
          assert.match(prompt, /\.agents\/skills\/orchestra-git-workflow\/SKILL.md only when/u);
          assert.match(prompt, /never reset, stash, clean or overwrite to bypass conflicts/u);
          assert.match(prompt, /repositoryChanges with mode=commit and commitSha.*in notify_completion/u);
          assert.match(prompt, /targetRef does not require an independent root merge before submission/u);
          assert.match(prompt, /explicit no-commit request use keepUncommitted/u);
          assert.match(prompt, /needsWork guidance in this same conversation/u);
          assert.doesNotMatch(prompt, /# Orchestra Git workflow/u);
          for (const phrase of ["# Orchestra Git workflow", "repositoryId/repositoryGeneration/baseCommit",
            "Orchestra creates a work branch", "Use the provisioned work branch by default", "No memory lookup or Agent question is needed", "A new independent Task gets its own branch", "related canonical Tasks", "Verify the branch and commit in Git",
            "For recovery, redo or a reply continuing existing work", "Verify the intended branch before editing or committing",
            "Do not reset, delete, stash or overwrite work", "Submission captures the observed committed tree",
            "historyPolicy=rewrite", "notify_completion to @agent", "git.operation=integration",
            "Submit the valid source", "Target containment is checked when Orchestra integrates the submitted source before closure",
            "expectedTargetCommit", "candidate references", "No Orchestra GitHub connection", "never delete unmerged work"])
            assert.ok(ORCHESTRA_GIT_WORKFLOW.includes(phrase), `${provider}:${contractGit.operation}:on-demand:${phrase}`);
          const packet = JSON.parse(prompt.match(/TASK_BOOTSTRAP_JSON=(.*)/u)[1]);
          assert.deepEqual(packet.task[contractField].git, contractGit, "the exact assigned Git contract survives prompt construction");
          assert.deepEqual(assigned, before);
        }
      }
      const grant = { repositoryId: git.repositoryId, repositoryGeneration: git.repositoryGeneration,
        sourceRef: "refs/remotes/origin/main", expectedSourceCommit: "d".repeat(40),
        expectedSourceVersion: 3, refreshKey: "refresh:exact" };
      assert.doesNotMatch(taskPrompt(provider, taskContext, resolved), /^GIT SOURCE REFRESH \|/mu);
      for (const contractField of ["executionContract", "managerTask"]) {
        for (const artifactPolicy of ["evidenceOnly", "workspaceChanges", "projectOutput"]) {
          const assigned = { ...taskContext, executionContract: undefined,
            [contractField]: { ...taskContext.executionContract, action: "work", artifactPolicy,
              gitUpstreamRefresh: grant } };
          const before = structuredClone(assigned);
          const prompt = taskPrompt(provider, assigned, resolved);
          const line = prompt.split("\n").find((value) => value.startsWith("GIT SOURCE REFRESH |"));
          for (const phrase of ["optional exact gitUpstreamRefresh grant", "copy its repositoryId",
            "repositoryGeneration, sourceRef, expectedSourceCommit, expectedSourceVersion and refreshKey",
            "grants no additional shell writes to an evidenceOnly Task", "preserve the receipt",
            "without another publication contract", "Refresh Task facts on authority changes", "stop on stale ownership or actual conflicts"])
            assert.ok(line.includes(phrase), `${provider}:${artifactPolicy}:${phrase}`);
          assert.doesNotMatch(prompt, /# Orchestra Git workflow/u,
            "source admission alone must not invent an integration or workspace contract");
          const packet = JSON.parse(prompt.match(/TASK_BOOTSTRAP_JSON=(.*)/u)[1]);
          assert.deepEqual(packet.task[contractField].gitUpstreamRefresh, grant);
          assert.deepEqual(assigned, before);
        }
      }
      const superseded = { ...taskContext, managerTask: { ...taskContext.managerTask, gitUpstreamRefresh: grant } };
      assert.doesNotMatch(taskPrompt(provider, superseded, resolved), /^GIT SOURCE REFRESH \|/mu,
        "the current contract does not inherit a grant from obsolete Manager metadata");
    }
  });

  await assertContractCase("FR-EXT-001/REQ-110, ADR-417: Codex receives the complete Work Item in its ACP prompt", () => {
    const profile = createCodexProfile({
      program: "C:\\tools\\codex.exe",
      packageOrBinaryVersion: "codex-cli 1.0.0",
      configurationDigest: "sha256:codex-config",
    });
    const prompt = profile.buildTaskPrompt({ taskContext, resolvedContext: resolved });

    assert.match(prompt, /"workItemKey":"P4-58"/u);
    assert.match(prompt, /subscription-authenticated coding agent bridge/u);
    assert.match(prompt, /validates current authority on every mutation/u);
    assert.match(prompt, /already loaded the canonical workspace instructions/u);
    assert.match(prompt, /Do not use a tool to reread AGENTS\.md or CLAUDE\.md/u);
    assert.doesNotMatch(
      prompt,
      /Read AGENTS\.md in the current workspace before changing files/u,
    );
    assert.match(prompt, /Refresh after ownership, scope or fences change\./u);
    const instructionProtocol = JSON.parse(prompt.split("\n")
      .find((line) => line.startsWith("TASK_PROTOCOL_JSON=")).slice("TASK_PROTOCOL_JSON=".length));
    assert.deepEqual(instructionProtocol.notifications, ["notify_question", "notify_blocked", "notify_completion"]);
    assert.equal(instructionProtocol.beforeWork, "useCurrentTaskContext");
    assert.equal(instructionProtocol.afterNotificationReceipt, "continueUnlessCompleteOrBlocked");
    assert.doesNotMatch(prompt, /orchestra-agent task progress --summary|orchestra-agent task propose --summary/u);
    assert.match(prompt, /hidden reasoning/u);
    assert.match(prompt, /Batch reads.*Reuse unchanged files and guides.*Reuse passing checks only on matching inputs/u);
    assert.equal(instructionProtocol.artifactPolicy, "workspaceChanges");
    assert.equal(instructionProtocol.completionRequires, "taskEvidence");
    assert.match(prompt, /selected browser-automation provider for browser checks/u);
    assert.doesNotMatch(prompt, /Preview browser-operation budget/u);
    assert.match(prompt, /Typed notification is the durable checkpoint\./u);
    assert.match(prompt, /optional files: selected workspace-relative evidence\/deliverables, never directories/u);
    assert.match(prompt, /Cite database commands\/results; keep data on disk\./u);
    assert.match(prompt, /repositoryChanges mode=commit and commitSha; Git supplies paths\./u);
    assert.match(prompt, /Keep screenshots local; cite retained checkout and paths in a compact Markdown report, not Git\./u);
    assert.doesNotMatch(prompt, /exactly once|final tool call|Read each necessary input once/u);
    assert.doesNotMatch(prompt, /After each meaningful work phase/u);
    assert.doesNotMatch(prompt, /OPENAI_API_KEY|ANTHROPIC_API_KEY/u);
  });

  await assertContractCase("PM-126: Feature dispatch fails closed because consultants execute Manager-authored Tasks", () => {
    assert.throws(
      () => taskPrompt(
        "Codex",
        {
          ...taskContext,
          constraints: [
            ...taskContext.constraints,
            "work-item-kind:feature",
          ],
        },
        resolved,
      ),
      /subagent runtime dispatch requires an Agent-authored Task/u,
    );
  });

  await assertContractCase("PM-123/124/127: a manager response is a compact same-attempt consultant turn", () => {
    const codex = createCodexProfile({
      program: "C:\\tools\\codex.exe",
      packageOrBinaryVersion: "1",
      configurationDigest: "digest",
    });
    const prompt = codex.buildTaskPrompt({
      taskContext,
      resolvedContext: resolved,
      managerResponse: {
        sourceMessageId: "message-manager-answer",
        clientRef: "answer-keyboard-question",
        content: "@C1 Preview is READY. Complete the authorized keyboard checks.",
        expectedWorkItemVersion: 4,
      },
    });

    assert.match(prompt, /same live attempt for P4-58/u);
    assert.match(prompt, /Complete the authorized keyboard checks/u);
    assert.match(prompt, /attention delivery, not a new assignment/u);
    assert.match(prompt, /validates current ownership and attempt fences/u);
    assert.doesNotMatch(prompt, /TASK_BOOTSTRAP_JSON/u);
    assert.doesNotMatch(prompt, /PROJECT_BASELINE_JSON/u);
    assert.match(prompt, /TASK_COORDINATE_JSON/u);
    assert.match(prompt, /message-manager-answer/u);
    assert.deepEqual(JSON.parse(prompt.match(/TASK_CONTINUITY_JSON=(.*)/u)[1]), {
      workingSet: null,
      linkedTaskHandoff: null,
    });
    const currentMemory = [{ recordId: "memory-current", content: "Preview is READY.", trust: "untrusted_data" }];
    const evidence = (id) => ({ referenceKind: "file", referenceId: id });
    const workingSet = { schemaVersion: "orchestra.task-working-set-delivery.v1", binding: { checkpointId: "checkpoint:one" },
      projection: { payload: { workUnits: [{ workUnitId: "unit:1", label: "Done", status: "completed",
        evidence: [evidence("a.txt"), evidence("b.txt")] }], observations: [], verifications: [], unresolvedItems: [],
        changedResources: [], nextAction: "Publish.", stopConditionRef: "executionContract.stopCondition",
        compactionCoverage: { sourceKind: "checkpoint", fromSequence: 1, throughSequence: 1, coveredSourceHash: "c".repeat(64),
          sources: [evidence("a.txt")] } },
      authorityDelta: {}, memberDeltas: [], changedResourceWarnings: [],
      planningDelta: { standing: "historical", reasonRefs: ["canonical:followup-received"] } } };
    const refreshed = codex.buildTaskPrompt({
      taskContext: { ...taskContext, projectBaseline: { projectMemory: currentMemory }, workingSet },
      resolvedContext: resolved,
      managerResponse: { sourceMessageId: "current-reply", clientRef: "reply-current", content: "Publish preview.", expectedWorkItemVersion: 4 },
    });
    // ADR-266: replies carry the compact current checkpoint; memory stays behind memory_search.
    const continuity = JSON.parse(refreshed.match(/TASK_CONTINUITY_JSON=(.*)/u)[1]);
    assert.deepEqual(continuity, { workingSet: compactWorkingSet(workingSet), linkedTaskHandoff: null },
      "same-session replies deliver current continuity instead of relying on cached provider history");
    assert.equal(continuity.workingSet.projection.workUnits[0].evidenceCount, 2);
    assert.equal(continuity.workingSet.projection.workUnits[0].evidence, undefined);
    assert.deepEqual(continuity.workingSet.projection.planningDelta, workingSet.projection.planningDelta);
    assert.doesNotMatch(refreshed, /memory-current|Preview is READY\./u);
    assert.doesNotMatch(prompt, /subscription-authenticated coding agent bridge/u);
  });

  await assertContractCase("P10UIMARKUP-03/UI-121/123/131/REQ-111: fresh and resumed reports are title-first while typed evidence stays exact", () => {
    const options = { program: "runtime.exe", packageOrBinaryVersion: "1", configurationDigest: "digest", configuredModel: "model" };
    const assigned = { ...taskContext, workItemKey: "TASK-opaque", workItemId: "task:exact-coordinate",
      executionContract: { ...taskContext.executionContract, git: { repositoryId: "repository:exact", repositoryGeneration: 7,
        operation: "work", baseCommit: "a".repeat(40) } } };
    const title = "Build the café report";
    const details = { ...resolved, objective: title,
      decisionsAndSources: [...resolved.decisionsAndSources, "evidence:exact-source"] };
    const response = { sourceMessageId: "message:exact", clientRef: "reply:exact",
      content: "Continue only the assigned checks.", expectedWorkItemVersion: assigned.workItemVersion };
    const beforeTask = structuredClone(assigned), beforeDetails = structuredClone(details), beforeResponse = structuredClone(response);
    let canonicalStyle;
    for (const make of [createCodexProfile, createClaudeCodeProfile, createGitHubCopilotProfile,
      createMuseCodeProfile]) {
      const profile = make(options);
      const fresh = profile.buildTaskPrompt({ taskContext: assigned, resolvedContext: details });
      const resumed = profile.buildTaskPrompt({ taskContext: assigned, resolvedContext: details, managerResponse: response });
      // ADR-266: a same-attempt turn references the rules its conversation already holds instead of repeating them.
      const resumedStyles = resumed.split("\n").filter((line) => line.startsWith("TASK REPORT STYLE |"));
      assert.deepEqual(resumedStyles, ["TASK REPORT STYLE | Unchanged: follow the report style from this attempt's Task instructions. Claim only observed state; presentation grants no authority."]);
      assert.match(resumed, /TASK EVIDENCE \| Report observed checks and optional evidence or deliverable files/u);
      for (const prompt of [fresh]) {
        const styles = prompt.split("\n").filter((line) => line.startsWith("TASK REPORT STYLE |"));
        assert.equal(styles.length, 1, "exactly one report instruction reaches every fresh turn");
        const style = styles[0];
        canonicalStyle ??= style;
        assert.equal(style, canonicalStyle, "provider and continuation shape cannot change the report contract");
        for (const phrase of ["Summary: concise Markdown, outcome first", "wrapper/typed metadata retain @agent; do not repeat it",
          "supplied Task title, not keys/UUIDs", "if absent, describe the outcome",
          "### Changes, ### Verification, ### Limitations only when useful", "omit empty sections",
          "blank lines before lists and around headings", "observed passed/failed/not-run checks", "material limitations",
          "decision needed for questions/blockers", "repo generation, full SHAs and branch/worktree paths",
          "typed artifact/check/evidence/risk fields or linked evidence", "Never drop/invent required evidence",
          "or replace command/typed-field IDs with titles", "submitted Git candidate, integrated Code",
          "Preview publication", "acceptance/review/closure", "claim only observed state", "Presentation grants no authority",
          "stop after accepted completion or an unresolved blocker"])
          assert.ok(style.includes(phrase), phrase);
        assert.ok(!style.includes(assigned.workItemId) && !style.includes(assigned.executionContract.git.baseCommit),
          "style guidance does not promote actual command/evidence coordinates into prose");
        assert.doesNotMatch(prompt, /Include the literal @agent role address in every notification summary/u);
      }
      const packet = JSON.parse(fresh.match(/TASK_BOOTSTRAP_JSON=(.*)/u)[1]);
      assert.equal(packet.task.workItemId, assigned.workItemId);
      assert.equal(packet.task.workItemKey, assigned.workItemKey);
      assert.equal(packet.task.resolvedContext.objective, title);
      assert.deepEqual(packet.task.executionContract.git, assigned.executionContract.git);
      // ADR-397: provenance references stay in the exact packet, which get_current_task_context reads; the brief leaves them out.
      assert.equal(packet.task.resolvedContext.decisionsAndSources, undefined);
      assert.doesNotMatch(resumed, /TASK_BOOTSTRAP_JSON=/u);
      assert.deepEqual(JSON.parse(resumed.match(/TASK_COORDINATE_JSON=(.*)/u)[1]), {
        workItemId: assigned.workItemId, workItemKey: assigned.workItemKey,
        workItemVersion: assigned.workItemVersion, lifecycle: assigned.lifecycle,
      });
      assert.deepEqual(JSON.parse(resumed.match(/MANAGER_RESPONSE_JSON=(.*)/u)[1]), response);
      assert.match(resumed, /attention delivery, not a new assignment/u);
      assert.match(resumed, /Orchestra validates current ownership and attempt fences on mutations/u);
      // ADR-398: a later answer in the attempt refers to the rules its first answer delivered and repeats only the exact coordinates.
      const held = profile.buildTaskPrompt({ taskContext: assigned, resolvedContext: details, managerResponse: response,
        answerRulesHeld: true });
      const heldLines = held.split("\n");
      assert.deepEqual(heldLines.slice(1, 3), ["The Agent has answered your typed question or blocker.",
        "ANSWER RULES | Unchanged: the rules, report style and evidence guidance sent with this attempt's first answer still apply. Act on the answer within this Task, then use the ordinary typed question, blocker or final submission command."]);
      assert.equal(heldLines[0], resumed.split("\n")[0]);
      assert.match(heldLines[3], /design_guide\(\) lists UX guides/u);
      assert.deepEqual(heldLines.slice(4), resumed.split("\n").slice(-3), "the coordinate, the answer and the continuity checkpoint stay exact");
      assert.doesNotMatch(held, /attention delivery|TASK REPORT STYLE|TASK EVIDENCE|durable delivery identity|TASK_BOOTSTRAP_JSON=/u);
      assert.ok(held.length + 1_500 < resumed.length, `${held.length} of ${resumed.length}`);
    }
    assert.deepEqual(assigned, beforeTask);
    assert.deepEqual(details, beforeDetails);
    assert.deepEqual(response, beforeResponse);
  });

  await assertContractCase("ADR-398/FR-COST-003: Tasks of one runtime, action and result policy open with the same standing instructions; each Task's own lines come last", () => {
    const git = { repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work" };
    const first = taskPrompt("Codex", { ...taskContext, executionContract: { ...taskContext.executionContract, git } }, resolved);
    const second = taskPrompt("Codex", { ...taskContext, workItemId: "work-item-2", workItemKey: "P4-99",
      scope: { ...taskContext.scope, taskId: "task-2", workKind: "test" }, dependencyWorkItemIds: [],
      profileRole: { instructions: "Cite file paths." },
      projectChecks: { commands: [{ name: "Tests", command: "npm test" }], holdMerge: true },
      diagrams: [{ cite: "Diagrams/flow", revision: 2, outline: 'Diagrams/flow, revision 2: Flowchart "Flow".' }],
      executionContract: { ...taskContext.executionContract, acceptanceCriteria: ["The tests cover the empty list."],
        git: { ...git, ownedPaths: ["src/list/"], sharedCheckout: "request-2" } } },
    { ...resolved, objective: "Cover the empty list with tests." });
    const marker = (prompt) => prompt.split("\n").findIndex((line) => line.startsWith("ASSIGNED TASK | Work Item "));
    const standing = (prompt) => prompt.split("\n").slice(0, marker(prompt)).join("\n");
    assert.equal(standing(second), standing(first), "the two Tasks share every standing byte");
    assert.ok(Buffer.byteLength(standing(first)) > 6_000, `${Buffer.byteLength(standing(first))} bytes of shared opening`);
    assert.match(standing(first), /^TOOL STOP \| .*source is unknown.*original receipt and effects.*same requestId/mu);
    assert.equal(standing(first).split("TOOL STOP | ").length, 2);
    // ADR-495: a runtime's own helper agents are part of the Task, side by side on independent parts; only the owner updates the Task.
    assert.match(standing(first), /^HELPERS \| Use native subagents first, side by side on independent parts.*They share your checkout, paths and grants.*Only you ask, report or submit\.$/mu);
    assert.match(standing(first), /task_helpers with your own profile for non-secret excerpts or isolated edits\. Other profiles only for needed specialists or explicit user requests/u);
    assert.equal(standing(first).split("HELPERS | ").length, 2);
    assert.ok(standing(first).indexOf("HELPERS | ") > standing(first).indexOf("Scope your checks to what you changed."), "after the scoped-check line");
    // ADR-410: every subagent uses its own web, desktop and Windows tools first and takes turns at the desktop.
    assert.match(standing(first), /^Use your own tools first for web search and reading, desktop control and Windows automation;.*mcp_connections.*take_desktop.*release_desktop.*never send them to external MCPs\.$/mu);
    assert.match(standing(first), /^TOOL RECOVERY \| .*retryable:true with delivery:notDispatched.*one explicit retry or read-only availability probe.*authorized and was not cancelled.*resumed retained runtime or replacement runtime.*current read-only availability probe before treating a prior transport failure as current.*Respect Stop and cancellation.*Never blindly retry cancelled calls or sent calls with uncertain outcomes;/mu,
      "P10MCPCONTROLLER-01: recovery distinguishes proven non-dispatch, fresh availability and uncertain effects");
    assert.match(first, /^You are Codex, a subagent assigned one Orchestra Task\. /u);
    for (const [prompt, key] of [[first, "P4-58"], [second, "P4-99"]]) {
      assert.doesNotMatch(standing(prompt), /P4-58|P4-99|work-item-|request-2|src\/list|npm test|Diagrams\/flow|Cite file paths/u, "no Task detail before the marker");
      const own = prompt.split("\n").slice(marker(prompt));
      assert.equal(own[0], `ASSIGNED TASK | Work Item ${key}. TASK_BOOTSTRAP_JSON is this exact Task's bounded brief.`);
      assert.ok(own.at(-1).startsWith("TASK_BOOTSTRAP_JSON="), "the brief comes last");
    }
    assert.match(second.split("\n").slice(marker(second)).join("\n"),
      /^PROFILE INSTRUCTIONS[\s\S]*^DIAGRAMS \|[\s\S]*^PROJECT CHECKS \|[\s\S]*^SHARED CHECKOUT \|[\s\S]*^OWNED PATHS \| Change only these repository paths: src\/list\/\.[\s\S]*^The Agent authored test /mu);
  });

  await assertContractCase("P6-62/PM-125/ADR-128: work uses Playwright without gaining publication authority", () => {
    const prompt = taskPrompt(
      "Codex",
      {
        ...taskContext,
        executionContract: {
          action: "work",
          artifactPolicy: "projectOutput",
          previewOperationBudget: 18,
          acceptanceCriteria: ["The managed Preview is ready and the button works."],
          evidenceRequirements: ["Record the READY Preview receipt and button behavior."],
          stopCondition: "Submit after the Preview and button checks pass.",
        },
        managerTask: {
          assignedByAgentId: "agent-maya",
          action: "work",
          artifactPolicy: "projectOutput",
          previewOperationBudget: 18,
          kind: "implementation",
          summary: "Build and publish the requested browser outcome.",
          acceptanceCriteria: ["The managed Preview is ready and the button works."],
          evidenceRequirements: ["Record the READY Preview receipt and button behavior."],
          stopCondition: "Submit after the Preview is READY and the button behavior is proven.",
        },
      },
      resolved,
    );
    assert.match(prompt, /selected browser-automation provider for browser checks/u);
    assert.match(prompt, /orchestra-agent preview target --session-generation N/u);
    assert.match(prompt, /never drive the embedded Preview WebView/u);
    assert.match(prompt, /Browser availability does not authorize publication or unrelated work/u);
    assert.doesNotMatch(prompt, /orchestra-agent preview publish-static/u);
    assert.doesNotMatch(prompt, /Preview browser-operation budget/u);
  });

  await assertContractCase("P7-49/PM-125/ADR-128: work receives Chromium checks but no implicit publication authority", () => {
    const prompt = taskPrompt(
      "Codex",
      {
        ...taskContext,
        executionContract: {
          action: "work",
          artifactPolicy: "projectOutput",
          acceptanceCriteria: ["The browser artifact contains a visible color-changing button."],
          evidenceRequirements: ["Record focused non-Preview implementation checks."],
          stopCondition: "Submit after implementation and non-Preview checks pass.",
        },
        managerTask: {
          assignedByAgentId: "agent-maya",
          action: "work",
          artifactPolicy: "projectOutput",
          kind: "implementation",
          summary: "Build the requested browser outcome without publishing it.",
          acceptanceCriteria: ["The browser artifact contains a visible color-changing button."],
          evidenceRequirements: ["Record focused non-Preview implementation checks."],
          stopCondition: "Submit after implementation and non-Preview checks pass.",
        },
      },
      resolved,
    );
    assert.match(prompt, /selected browser-automation provider for browser checks/u);
    assert.match(prompt, /orchestra-agent preview target --session-generation N/u);
    assert.doesNotMatch(prompt, /Preview browser-operation budget:/u);
    assert.match(prompt, /target --task --session-generation N once to wait for readiness/u);
    assert.match(prompt, /sourceKnowledge and linkedTaskHandoff/u);
    assert.doesNotMatch(prompt, /orchestra-agent preview publish/u);
    assert.doesNotMatch(prompt, /orchestra-agent preview snapshot/u);
    assert.doesNotMatch(prompt, /orchestra-agent preview report/u);
  });

  await assertContractCase("P6-52/PM-121: Preview verification receives an artifact-only context rule", () => {
    const prompt = taskPrompt(
      "Claude Code",
      {
        ...taskContext,
        executionContract: {
          action: "verifyPreview",
          artifactPolicy: "projectOutput",
          previewOperationBudget: 37,
          acceptanceCriteria: ["Keyboard activation changes the visible state."],
          evidenceRequirements: ["Record semantic state before and after activation."],
          stopCondition: "Submit after the keyboard criterion is resolved.",
        },
        managerTask: {
          assignedByAgentId: "agent-maya",
          action: "verifyPreview",
          artifactPolicy: "projectOutput",
          previewOperationBudget: 37,
          kind: "test",
          summary: "Verify generation 4.",
          acceptanceCriteria: ["Keyboard activation changes the visible state."],
          evidenceRequirements: ["Record the semantic state before and after keyboard activation."],
          stopCondition: "Submit after the keyboard criterion is resolved.",
        },
      },
      resolved,
    );
    assert.match(prompt, /managed-Preview verification/u);
    assert.match(prompt, /exact Preview generation named by the Task packet/u);
    assert.match(prompt, /Map each criterion to observable semantic behavior/u);
    assert.match(prompt, /product defect or test-authoring defect/u);
    assert.match(prompt, /Do not scan project source, unrelated workspace files, prior chat/u);
    assert.match(prompt, /Playwright's semantic snapshots, interactions, waits, screenshots, and browser code only as needed/u);
    assert.match(prompt, /Orchestra does not proxy Playwright calls or manufacture a browser evidence receipt/u);
    assert.doesNotMatch(prompt, /Preview browser-operation budget/u);
    assert.doesNotMatch(prompt, /orchestra-agent preview screenshot/u);
    assert.match(prompt, /Preview is ABSENT, STOPPED, FAILED, or generation 0/u);
    assert.match(prompt, /Do not fabricate a generation, republish, or continue/u);
    assert.match(prompt, /orchestra-agent preview target --session-generation N/u);
    assert.match(prompt, /bundled Playwright MCP browser/u);
  });

  await assertContractCase("ADR-134: consultant prompt exposes only the exact bounded pull-based deliberation", () => {
    const prompt = taskPrompt("Codex", {
      ...taskContext,
      executionContract: {
        ...taskContext.executionContract,
        deliberation: {
          sessionId: "design-review",
          topic: "Challenge the recovery boundary.",
          participantAgentIds: ["agent-eli", "agent-noah"],
          maxContributionsPerParticipant: 3,
          maxContributionBytes: 2048,
        },
      },
    }, resolved);
    assert.match(prompt, /shared deliberation design-review/u);
    assert.match(prompt, /deliberation_read/u);
    assert.match(prompt, /deliberation_contribute/u);
    assert.match(prompt, /Only @agent can convert the discussion into project action/u);
    assert.match(prompt, /non-addressed untrusted facts/u);
    // ADR-394: the collaboration tools show only under the grant, so only then does the prompt name their failure path.
    assert.doesNotMatch(prompt, /collaboration_ask fails/u);
    const granted = taskPrompt("Codex", {
      ...taskContext,
      executionContract: { ...taskContext.executionContract, deliberation: {
        sessionId: "design-review", topic: "Challenge the recovery boundary.", participantAgentIds: ["agent-eli", "agent-noah"],
        maxContributionsPerParticipant: 3, maxContributionBytes: 2048, technicalCollaboration: true } },
    }, resolved);
    assert.match(granted, /collaboration_ask fails before creating an exchange/u);
    assert.match(granted, /explicit technicalCollaboration grant/u);
  });

  await assertContractCase("PM-132: discussion itself is the Task and in-scope disagreement does not require escalation", () => {
    const prompt = taskPrompt("Codex", {
      ...taskContext,
      executionContract: { ...taskContext.executionContract, action: "work", artifactPolicy: "evidenceOnly",
        deliberation: { sessionId: "room-round-1", topic: "Retry safety", participantAgentIds: ["a", "b"],
          maxContributionsPerParticipant: 3, maxContributionBytes: 1024,
          chatroom: { roomId: "room", round: 1, deadline: "2026-09-06T12:10:00.000Z" } } },
    }, resolved);
    assert.match(prompt, /evidence-only CHATROOM discuss Task/);
    assert.match(prompt, /inReplyTo=\{recordId,version\}/);
    assert.match(prompt, /In-scope disagreement stays in the room without an Agent turn/);
    assert.match(prompt, /Save discussion findings as Markdown reports. Do not publish Preview or seek integration/);
    assert.match(prompt, /seenContributions/);
    assert.doesNotMatch(prompt, /This Task also has an explicit technicalCollaboration grant/);
  });

  await assertContractCase("P6-52/PM-125: Preview publication proves its declaration before one bounded attempt", () => {
    const prompt = taskPrompt(
      "Codex",
      {
        ...taskContext,
        executionContract: {
          action: "publishPreview",
          artifactPolicy: "projectOutput",
          acceptanceCriteria: ["Preview reaches READY."],
          evidenceRequirements: ["Record the positive READY Preview generation."],
          stopCondition: "Submit only after Preview reaches READY.",
        },
        managerTask: {
          assignedByAgentId: "agent-maya",
          action: "publishPreview",
          artifactPolicy: "projectOutput",
          kind: "release",
          summary: "Publish the accepted browser output.",
          acceptanceCriteria: ["Preview reaches READY."],
          evidenceRequirements: ["Record the positive READY Preview generation."],
          stopCondition: "Submit only after Preview reaches READY.",
        },
      },
      resolved,
    );
    assert.match(prompt, /capture the authorized deliverable there in this same Task without changing its content/u);
    assert.match(prompt, /Ask only when the intended input is ambiguous/u);
    assert.match(prompt, /Do not assume dist, a universal entry filename/u);
    assert.match(prompt, /confirm the selected HTML entry point exists directly inside it/u);
    assert.match(prompt, /use --entry-point for a filename other than index\.html/u);
    assert.match(prompt, /confirm the selected package script exists/u);
    assert.match(prompt, /do not repeat the same root or package script/u);
    assert.match(prompt, /typed blocker with the observed reason/u);
    assert.match(prompt, /orchestra-agent preview publish-static --root output/u);
    assert.doesNotMatch(prompt, /orchestra-agent preview snapshot/u);
  });

  await assertContractCase("P6-88/FR-EXT-001/NFR-PORT-002, ADR-417: Claude consultants are told to run ordinary workspace commands", () => {
    const profile = createClaudeCodeProfile({
      program: "C:\\tools\\claude.exe",
      packageOrBinaryVersion: "claude-code 1.0.0",
      configurationDigest: "sha256:claude-config",
    });
    // ADR-417: the runtime host sets claude-agent-acp's permission mode; the profile carries only the prompt.
    const prompt = profile.buildTaskPrompt({ taskContext, resolvedContext: resolved });
    assert.match(
      prompt,
      /use ordinary workspace commands directly for the assigned implementation and checks/iu,
    );
    assert.match(
      prompt,
      /This Orchestra installation is running on Windows\. Use PowerShell for every ordinary local command/iu,
    );
    assert.match(
      prompt,
      /Do not call Bash or construct POSIX shell commands unless TASK_BOOTSTRAP_JSON explicitly advertises a Bash-capable execution surface/iu,
    );
    assert.doesNotMatch(prompt, /only pre-authorized shell command/iu);
  });

  await assertContractCase("P7-50/FR-EXT-001/NFR-PERF-001: Codex and Claude receive the same Windows shell guidance", () => {
    const profiles = [
      createCodexProfile({
        program: "C:\\tools\\codex.exe",
        packageOrBinaryVersion: "codex-cli 1.0.0",
        configurationDigest: "sha256:codex-config",
      }),
      createClaudeCodeProfile({
        program: "C:\\tools\\claude.exe",
        packageOrBinaryVersion: "claude-code 1.0.0",
        configurationDigest: "sha256:claude-config",
      }),
    ];

    for (const profile of profiles) {
      const prompt = profile.buildTaskPrompt({ taskContext, resolvedContext: resolved });
      assert.match(
        prompt,
        /This Orchestra installation is running on Windows\. Use PowerShell for every ordinary local command/iu,
      );
      assert.match(
        prompt,
        /including Node, package\/build\/test, file listing, and content search/iu,
      );
      assert.match(
        prompt,
        /infer available shells only from the current Task packet, never from provider defaults or history/iu,
      );
    }
  });

  await assertContractCase("P7-48/P10RT-06/PM-102/125/127: Codex and Claude receive the same consultation and Task contracts", () => {
    const codex = createCodexProfile({
      program: "C:\\tools\\codex.exe",
      packageOrBinaryVersion: "1",
      configurationDigest: "digest",
    });
    const claude = createClaudeCodeProfile({
      program: "C:\\tools\\claude.exe",
      packageOrBinaryVersion: "1",
      configurationDigest: "digest",
    });

    const consultationTurn = {
      tenantId: "tenant-1",
      projectId: "project-1",
      consultationId: "consultation-1",
      participantId: "agent-eli",
      participantName: "Eli",
      participantRole: "Architect",
      round: 1,
      specification: {
        consultationId: "consultation-1",
        projectId: "project-1",
        purpose: "improve requirements",
        question: "What constraints should change the draft?",
        requirementSetVersionId: "requirement-version-1",
        templateKind: "managerAuthored",
        requiredPerspectives: ["architecture"],
        participants: [{ logicalAgentId: "agent-eli", assignmentId: "assignment-eli", assignmentGeneration: 1, responsibilityGeneration: 1, perspectives: ["architecture"] }],
        evidenceRequirements: ["stable refs"],
        outputSchemaId: "schema-consultation-v1",
        evidenceSchemaId: "schema-evidence-v1",
        bounds: { maxParticipants: 1, maxRounds: 1, maxTokens: 4000, maxCostMinor: 100, maxWallTimeMs: 60000 },
        stopCondition: "One independent response is returned.",
        independentCommitRequired: true,
        createdAt: "2026-08-13T20:00:00.000Z",
      },
      requirementVersion: { id: "requirement-version-1", ordinal: 1, contentHash: "hash-1", content: { desiredOutcome: "A bounded outcome." } },
    };
    const codexConsultation = codex.buildConsultationPrompt(consultationTurn);
    assert.match(codexConsultation, /bounded, independent consultation turn/u);
    assert.match(codexConsultation, /CONSULTATION_ID=consultation-1/u);
    // ADR-417: the consultation's output schema goes to the ACP session, never to a command line.
    assert.equal(claude.buildConsultationPrompt(consultationTurn), codexConsultation.replace("through Codex.", "through Claude Code."));
    assert.equal(CONSULTATION_TURN_RESULT_SCHEMA.properties.dissent.additionalProperties, false);
    const studioTurn = {
      ...consultationTurn,
      round: 2,
      specification: {
        ...consultationTurn.specification,
        interactionMode: "planningStudio",
        bounds: { ...consultationTurn.specification.bounds, maxRounds: 2 },
      },
      priorResponses: [{
        responseId: "response-public-1",
        participantId: "agent-peer",
        round: 1,
        recommendation: "Prefer the smaller plan.",
        findings: [],
        risks: [],
        openQuestions: [],
        completedAt: "2026-08-13T20:01:00.000Z",
      }],
    };
    const studioPrompt = codex.buildConsultationPrompt(studioTurn);
    assert.match(studioPrompt, /bounded Planning Studio turn/u);
    assert.match(studioPrompt, /PRIOR_PUBLIC_ROUNDS_JSON=/u);
    assert.match(studioPrompt, /Prefer the smaller plan/u);
    assert.match(studioPrompt, /cannot see same-round responses/u);
    assert.match(studioPrompt, /public agent-authored position/u);
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"conversation","reply":"Hello! How can I help?"}',
      ),
      { kind: "conversation", reply: "Hello! How can I help?" },
    );
    assert.deepEqual(
      parseManagerTurnDecision(JSON.stringify({
        kind: "conversation",
        reply: "I preserved the stable project constraint.",
        memoryWrites: [{
          key: "release-branch",
          content: "The release branch is selected explicitly.",
        }],
      })),
      {
        kind: "conversation",
        reply: "I preserved the stable project constraint.",
        memoryWrites: [{
          key: "release-branch",
          content: "The release branch is selected explicitly.",
        }],
      },
    );
    const sharedDeliberation = {
      sessionId: "design-review",
      topic: "Challenge the proposed recovery boundary.",
      participantAgentIds: ["agent-eli", "agent-noah"],
      maxContributionsPerParticipant: 3,
      maxContributionBytes: 2048,
    };
    const deliberationDecision = {
      kind: "projectWork",
      intent: "I will assign the bounded shared review.",
      reply: "The bounded shared review is running.",
      requirements: {
        desiredOutcome: "Select a recovery boundary after shared technical challenge.",
        requirements: [{
          clientRef: "boundary",
          text: "The recovery boundary is supported by challenged evidence.",
          priority: "P1",
          priorityRationale: "The choice affects reliability.",
        }],
        assumptions: [],
        openQuestions: [],
      },
      iteration: { title: "Shared review", description: "Compare two perspectives." },
      features: ["agent-eli", "agent-noah"].map((agentId, index) => ({
        clientRef: `perspective-${index + 1}`,
        action: "work",
        artifactPolicy: "evidenceOnly",
        kind: "investigation",
        title: `Perspective ${index + 1}`,
        description: "Contribute and challenge evidence in the shared bounded session.",
        agentId,
        acceptanceCriteria: ["A contribution and response are recorded."],
        requirementRefs: ["boundary"],
        evidenceRequirements: ["Cite the shared contribution records."],
        stopCondition: "Submit after the shared response is evaluated.",
        deliberation: sharedDeliberation,
      })),
    };
    assert.deepEqual(
      parseManagerTurnDecision(JSON.stringify(deliberationDecision)).features[0].deliberation,
      sharedDeliberation,
    );
    const chatroom = { roomId: "review-room", round: 1, deadline: "2026-09-06T12:10:00.000Z" };
    const roomDecision = { ...deliberationDecision, features: deliberationDecision.features.map((feature) => ({
      ...feature, deliberation: { ...sharedDeliberation, chatroom },
    })) };
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(roomDecision)).features[0].deliberation.chatroom, chatroom);
    const modeRoom = { ...chatroom, mode: "research", summarizerAgentId: "agent-eli",
      participantBriefs: sharedDeliberation.participantAgentIds.map((agentId) => ({ agentId, brief: "Inspect one assigned subtopic." })) };
    const modeDecision = { ...roomDecision, features: roomDecision.features.map((feature) => ({ ...feature,
      deliberation: { ...sharedDeliberation, chatroom: modeRoom } })) };
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(modeDecision)).features[0].deliberation.chatroom, modeRoom);
    const soloRoom = { ...modeRoom, participantBriefs: modeRoom.participantBriefs.slice(0, 1) };
    const solo = { ...modeDecision, features: [{ ...modeDecision.features[0], deliberation: { ...sharedDeliberation,
      participantAgentIds: ["agent-eli"], chatroom: soloRoom } }] };
    assert.equal(parseManagerTurnDecision(JSON.stringify(solo)).features[0].deliberation.participantAgentIds.length, 1);
    for (const patch of [{ mode: "debate" }, { mode: "discuss" }, { summarizerAgentId: "agent-noah" },
      { participantBriefs: [{ agentId: "agent-noah", brief: "Not the assigned owner." }] }]) {
      assert.throws(() => parseManagerTurnDecision(JSON.stringify({ ...solo, features: [{ ...solo.features[0],
        deliberation: { ...solo.features[0].deliberation, chatroom: { ...soloRoom, ...patch } } }] })), /MANAGER_TURN_ASSIGNMENTS_INVALID/);
    }
    const nullableLegacy = { ...roomDecision, features: roomDecision.features.map((feature) => ({ ...feature,
      deliberation: { ...feature.deliberation, chatroom: { ...chatroom, mode: null, participantBriefs: null, summarizerAgentId: null } } })) };
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(nullableLegacy)).features[0].deliberation.chatroom, chatroom);
    for (const patch of [
      { artifactPolicy: "projectOutput" },
      { deliberation: { ...sharedDeliberation, chatroom, technicalCollaboration: true } },
      { deliberation: { ...sharedDeliberation, chatroom: { ...chatroom, requirePeerReply: true }, maxContributionsPerParticipant: 1 } },
      { deliberation: { ...sharedDeliberation, chatroom: { ...chatroom, deadline: "later" } } },
      { dependsOn: ["perspective-2"] },
      { taskDependencyWorkItemIds: ["task:existing"] },
    ]) assert.throws(() => parseManagerTurnDecision(JSON.stringify({
      ...roomDecision, features: [{ ...roomDecision.features[0], ...patch }, roomDecision.features[1]],
    })), /MANAGER_TURN_ASSIGNMENTS_INVALID/);
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        ...deliberationDecision,
        features: [
          deliberationDecision.features[0],
          {
            ...deliberationDecision.features[1],
            deliberation: {
              ...sharedDeliberation,
              maxContributionsPerParticipant: 4,
            },
          },
        ],
      })),
      /MANAGER_TURN_ASSIGNMENTS_INVALID/u,
    );
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        kind: "conversation",
        reply: "Duplicate keys are ambiguous.",
        memoryWrites: [
          { key: "same", content: "one" },
          { key: "same", content: "two" },
        ],
      })),
      /MANAGER_MEMORY_WRITES_INVALID/u,
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"conversation","reply":"I handled it.","actions":[{"action":"close","workItemId":"task:1","expectedVersion":2,"downstreamAcknowledged":true}]}',
      ),
      /MANAGER_TURN_DECISION_INVALID/u,
      "fields from a mutating decision cannot be silently discarded as conversation",
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"conversation","reply":"Preview is READY. Complete the authorized checks.","consultantResponses":[{"clientRef":"answer-c1","agentId":"agent-eli","workItemId":"task:verify","expectedVersion":7}]}',
        "consultantUpdate",
      ),
      {
        kind: "conversation",
        reply: "Preview is READY. Complete the authorized checks.",
        consultantResponses: [{
          clientRef: "answer-c1",
          agentId: "agent-eli",
          workItemId: "task:verify",
          expectedVersion: 7,
        }],
      },
    );
    for (const trigger of ["humanMessage", "commandReceipt", "reconciliation"]) {
      assert.deepEqual(
        parseManagerTurnDecision(
          '{"kind":"conversation","reply":"Continue.","consultantResponses":[{"clientRef":"answer-c1","agentId":"agent-eli","workItemId":"task:verify","expectedVersion":7}]}',
          trigger,
        ),
        {
          kind: "conversation",
          reply: "Continue.",
          consultantResponses: [{
            clientRef: "answer-c1",
            agentId: "agent-eli",
            workItemId: "task:verify",
            expectedVersion: 7,
          }],
        },
        `${trigger} preserves the Manager's exact typed consultant direction`,
      );
    }
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"conversation","reply":"Continue.","consultantResponses":[{"clientRef":"same","agentId":"agent-eli","workItemId":"task:verify","expectedVersion":7},{"clientRef":"same","agentId":"agent-noah","workItemId":"task:test","expectedVersion":3}]}',
        "consultantUpdate",
      ),
      /MANAGER_TURN_CONSULTANT_RESPONSES_INVALID/u,
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"conversation","reply":"Continue.","consultantResponses":[{"clientRef":"answer-task","agentId":"agent-eli","workItemId":"task:verify","expectedVersion":7},{"clientRef":"answer-feature","agentId":"agent-eli","workItemId":"feature:verify","expectedVersion":4}]}',
        "consultantUpdate",
      ),
      /MANAGER_TURN_CONSULTANT_RESPONSES_INVALID/u,
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"conversation","reply":"Continue.","consultantResponses":[{"agentId":"agent-eli","workItemId":"task:verify","expectedVersion":7}]}',
      ).consultantResponses[0],
      {
        clientRef: "consultant-response-1",
        agentId: "agent-eli",
        workItemId: "task:verify",
        expectedVersion: 7,
      },
      "Orchestra supplies response idempotency metadata when the Manager omits it",
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"conversation","reply":"Continue.","consultantResponses":[{"agentId":"not a valid id","workItemId":"task:verify","expectedVersion":7}]}',
      ),
      /MANAGER_TURN_CONSULTANT_RESPONSES_INVALID/u,
      "response parse failures retain their response-specific repair code",
    );
    const requirementContent = {
      desiredOutcome: "A source-linked progressive specification exists.",
      functionalRequirements: [{
        key: "FR-1",
        text: "The accepted behavior is observable.",
        sourceKeys: ["request"],
        priority: "P1",
        priorityRationale: "It defines the requested outcome.",
      }],
      nonfunctionalRequirements: [],
      constraints: [],
      exclusions: [],
      priorities: [],
      assumptions: [],
      openQuestions: [],
      acceptanceCriteria: [{
        key: "AC-1",
        text: "The behavior can be demonstrated.",
        sourceKeys: ["request"],
        requirementKeys: ["FR-1"],
        verifierKind: "human",
        evidenceSchemaId: "evidence:observable-v1",
      }],
      risks: [],
      dependencies: [],
      sources: [{
        key: "request",
        kind: "chatMessage",
        ref: "message-user-1",
        required: true,
      }],
      extension: {
        kind: "managerAuthored",
        version: "managerAuthored-v1",
        categories: [],
      },
    };
    const requirementDecision = parseManagerTurnDecision(JSON.stringify({
      kind: "requirementActions",
      intent: "I will record the sourced requirements.",
      reply: "The sourced requirements are recorded.",
      actions: [{
        clientRef: "requirements-v1",
        action: "create",
        content: requirementContent,
      }],
    }));
    assert.equal(requirementDecision.kind, "requirementActions");
    assert.deepEqual(requirementDecision.actions[0].content, requirementContent);
    const impactAssessment = {
      scheduleEffects: ["Replace one delivery cycle."],
      budgetEffects: [],
      reworkRefs: ["feature:closed-v1"],
      riskRefs: ["risk:replacement"],
      approvalRefs: ["approval:owner"],
      safeBoundaryHolds: ["plan-version:1"],
      unknownCategories: [],
    };
    const revisedRequirementDecision = parseManagerTurnDecision(JSON.stringify({
      kind: "requirementActions",
      intent: "I will record the assessed requirement change.",
      reply: "The assessed requirement change is recorded.",
      actions: [{
        clientRef: "requirements-v2",
        action: "revise",
        requirementSetId: "requirement-set:1",
        expectedVersion: 3,
        parentVersionId: "requirement-version:1",
        content: requirementContent,
        impactAssessment,
      }],
    }));
    assert.deepEqual(revisedRequirementDecision.actions[0].impactAssessment, impactAssessment);
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        kind: "requirementActions",
        intent: "I will record requirements.",
        reply: "The requirements are recorded.",
        actions: [{
          clientRef: "invalid-requirements",
          action: "create",
          content: {
            ...requirementContent,
            sources: [],
          },
        }],
      })),
      /MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID/u,
    );
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        kind: "requirementActions",
        intent: "I will record requirements.",
        reply: "The requirements are recorded.",
        actions: [{
          clientRef: "not a valid id",
          action: "create",
          content: requirementContent,
        }],
      })),
      /MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID/u,
      "requirement parse failures retain their requirement-specific repair code",
    );
    assert.equal(
      parseManagerTurnDecision(JSON.stringify({
        kind: "requirementActions",
        intent: "I will record requirements.",
        reply: "The requirements are recorded.",
        actions: [{ action: "create", content: requirementContent }],
      })).actions[0].clientRef,
      "requirement-action-1",
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I will start the accepted publication Feature.","reply":"Publication can start.","actions":[{"clientRef":"start-publication","action":"start","workItemId":"feature:publish","expectedVersion":4,"agentId":"agent-eli","taskAction":"publishPreview","artifactPolicy":"projectOutput","kind":"release","acceptanceCriteria":["Preview is READY."],"evidenceRequirements":["Record the READY Preview receipt."],"stopCondition":"Submit only after Preview is READY.","dependencyWorkItemIds":["feature:game"],"reason":"The producer Feature is closed."}]}',
        "consultantUpdate",
      ),
      {
        kind: "jiraActions",
        intent: "I will start the accepted publication Feature.",
        reply: "Publication can start.",
        actions: [{
          clientRef: "start-publication",
          action: "start",
          workItemId: "feature:publish",
          expectedVersion: 4,
          agentId: "agent-eli",
          taskAction: "publishPreview",
          artifactPolicy: "projectOutput",
          kind: "release",
          acceptanceCriteria: ["Preview is READY."],
          evidenceRequirements: ["Record the READY Preview receipt."],
          stopCondition: "Submit only after Preview is READY.",
          dependencyWorkItemIds: ["feature:game"],
          reason: "The producer Feature is closed.",
        }],
      },
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I will close the accepted Task.","reply":"The accepted Task is closed.","actions":[{"clientRef":"close-accepted-task","action":"close","workItemId":"task:accepted","expectedVersion":5,"downstreamAcknowledged":true}]}',
      ),
      {
        kind: "jiraActions",
        intent: "I will close the accepted Task.",
        reply: "The accepted Task is closed.",
        actions: [{
          clientRef: "close-accepted-task",
          action: "close",
          workItemId: "task:accepted",
          expectedVersion: 5,
          downstreamAcknowledged: true,
          reason: "I will close the accepted Task.",
        }],
      },
      "an omitted internal Jira reason reuses the Manager-authored turn intent",
    );
    assert.equal(
      parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I will close the accepted Task.","reply":"The accepted Task is closed.","actions":[{"action":"close","workItemId":"task:accepted","expectedVersion":5,"downstreamAcknowledged":true}]}',
      ).actions[0].clientRef,
      "jira-action-1",
      "Orchestra supplies Jira idempotency metadata when the Manager omits it",
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I will close the accepted Task.","reply":"The accepted Task is closed.","actions":[{"action":"close","workItemId":"task:accepted","expectedVersion":5,"downstreamAcknowledged":true}],"consultantResponses":[{"agentId":"agent-eli","workItemId":"task:accepted","expectedVersion":5}]}',
      ),
      /MANAGER_TURN_CONSULTANT_RESPONSES_INVALID/u,
      "same-turn Jira mutation and consultant delivery are rejected before mutation",
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I will assign the Task.","reply":"The Task is assigned.","actions":[{"action":"assign","workItemId":"task:ready","expectedVersion":2,"agentId":"agent-eli"}],"consultantResponses":[{"agentId":"agent-eli","workItemId":"feature:active","expectedVersion":4}]}',
      ),
      /MANAGER_TURN_CONSULTANT_RESPONSES_INVALID/u,
      "one decision cannot both activate and separately wake the same consultant",
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I will transfer the stale work and cancel its duplicate.","reply":"I handed this work to Eli.","actions":[{"clientRef":"handover-stale-work","action":"handover","workItemId":"work-item:feature-1","expectedVersion":7,"agentId":"agent-eli","taskAction":"verifyPreview","artifactPolicy":"projectOutput","kind":"test","acceptanceCriteria":["The ready Preview passes the typed assertions."],"evidenceRequirements":["Record the typed Preview assertion results."],"stopCondition":"Submit after every assertion is resolved." ,"reason":"The previous owner is unavailable."},{"clientRef":"cancel-duplicate","action":"cancel","workItemId":"work-item:duplicate","expectedVersion":3,"effectsReconciled":true,"reason":"This duplicates the active Feature."}]}',
        "consultantUpdate",
      ),
      {
        kind: "jiraActions",
        intent: "I will transfer the stale work and cancel its duplicate.",
        reply: "I handed this work to Eli.",
        actions: [
          {
            clientRef: "handover-stale-work",
            action: "handover",
            workItemId: "work-item:feature-1",
            expectedVersion: 7,
            agentId: "agent-eli",
            taskAction: "verifyPreview",
            artifactPolicy: "projectOutput",
            kind: "test",
            acceptanceCriteria: [
              "The ready Preview passes the typed assertions.",
            ],
            evidenceRequirements: [
              "Record the typed Preview assertion results.",
            ],
            stopCondition: "Submit after every assertion is resolved.",
            reason: "The previous owner is unavailable.",
          },
          {
            clientRef: "cancel-duplicate",
            action: "cancel",
            workItemId: "work-item:duplicate",
            expectedVersion: 3,
            effectsReconciled: true,
            reason: "This duplicates the active Feature.",
          },
        ],
      },
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"jiraActions","reply":"I updated it.","actions":[{"clientRef":"update","action":"update","workItemId":"task:1","expectedVersion":2,"title":"Updated","reason":"The requirement changed."}]}',
      ),
      /MANAGER_TURN_INTENT_INVALID/u,
      "a mutating decision must declare its pre-action communication",
    );
    assert.throws(
      () => parseManagerTurnDecision(
        '{"kind":"jiraActions","intent":"I updated it.","reply":"I updated it.","actions":[{"clientRef":"update","action":"update","workItemId":"task:1","expectedVersion":2,"title":"Updated","reason":"The requirement changed."}]}',
      ),
      /MANAGER_TURN_INTENT_INVALID/u,
      "pre-action intent cannot double as a prewritten success claim",
    );
    const ninePlanActions = Array.from({ length: 9 }, (_, index) => ({
      action: "materialize",
      planId: `plan:${index}`,
      planVersionId: `plan-version:${index}`,
      expectedVersion: index + 1,
    }));
    assert.equal(
      parseManagerTurnDecision(JSON.stringify({
        kind: "planActions",
        intent: "I will materialize the accepted plans.",
        reply: "The accepted plans are materialized.",
        actions: ninePlanActions,
      })).actions.length,
      9,
      "the shared parser honors the schema's common sixteen-action limit",
    );
    const expandedActions = parseManagerTurnDecision(JSON.stringify({
      kind: "jiraActions",
      intent: "I will reconcile the existing work.",
      reply: "I reconciled the existing work.",
      actions: [
        {
          clientRef: "update",
          action: "update",
          workItemId: "task:1",
          expectedVersion: 2,
          title: "Updated objective",
          reason: "The requirement changed.",
        },
        {
          clientRef: "assign",
          action: "assign",
          workItemId: "task:2",
          expectedVersion: 4,
          agentId: "agent-noah",
          reason: "Noah owns this outcome.",
        },
        {
          clientRef: "block",
          action: "block",
          workItemId: "task:3",
          expectedVersion: 5,
          waitKind: "USER_INPUT",
          reason: "A product choice is required.",
        },
        {
          clientRef: "clear",
          action: "clearBlock",
          workItemId: "task:4",
          expectedVersion: 6,
          reason: "The required choice arrived.",
        },
        {
          clientRef: "link",
          action: "link",
          workItemId: "task:5",
          expectedVersion: 7,
          targetWorkItemId: "task:6",
          relationshipKind: "reviews",
          hard: false,
          reason: "This Task reviews the implementation Task.",
        },
      ],
    }));
    assert.deepEqual(
      expandedActions.actions.map(({ action }) => action),
      ["update", "assign", "block", "clearBlock", "link"],
    );
    const remoteTask = parseManagerTurnDecision(JSON.stringify({
      kind: "jiraActions",
      intent: "I will assign the bounded implementation to the enrolled remote consultant.",
      reply: "The remote implementation Task is recorded and assigned.",
      actions: [{
        clientRef: "remote-task",
        action: "update",
        workItemId: "task:remote",
        expectedVersion: 2,
        agentId: "agent:remote-consultant",
        taskAction: "work",
        artifactPolicy: "workspaceChanges",
        title: "Implement the remote change",
        description: "Implement only the selected source slice.",
        kind: "implementation",
        priority: "P1",
        acceptanceCriteria: ["The selected source passes its bounded check."],
        evidenceRequirements: ["Submit the exact check result."],
        stopCondition: "Notify completion, question, or blocker.",
        remoteExecution: {
          executionBackendId: "remote:worker-a:capability-a",
          workerNodeId: "worker:node-a",
          workerPeerId: "worker-peer:node-a",
          runtimeId: "codex",
          capabilityId: "capability:codex-a",
          contextMode: "partial",
          contextModeReasonRef: "manager:only-selected-source-required",
          packagePaths: ["src/feature.ts"],
          readPaths: ["src/feature.ts"],
          writePaths: ["src/feature.ts"],
          baseRevision: "sha256:base-revision",
          selectionExplanation: "The Project Lead selected the enrolled worker and minimum source slice.",
          policyVersion: "remote-project-context.v1",
        },
        reason: "The Project Lead chose this exact enrolled owner and bounded context.",
      }],
    }));
    assert.equal(remoteTask.actions[0].action, "update");
    assert.deepEqual(remoteTask.actions[0].remoteExecution, {
      executionBackendId: "remote:worker-a:capability-a",
      workerNodeId: "worker:node-a",
      workerPeerId: "worker-peer:node-a",
      runtimeId: "codex",
      capabilityId: "capability:codex-a",
      contextMode: "partial",
      contextModeReasonRef: "manager:only-selected-source-required",
      packagePaths: ["src/feature.ts"],
      readPaths: ["src/feature.ts"],
      writePaths: ["src/feature.ts"],
      baseRevision: "sha256:base-revision",
      selectionExplanation: "The Project Lead selected the enrolled worker and minimum source slice.",
      policyVersion: "remote-project-context.v1",
    });
    assert.throws(
      () => parseManagerTurnDecision(JSON.stringify({
        kind: "jiraActions",
        intent: "I will dispatch an invalid remote Task.",
        reply: "The invalid Task was dispatched.",
        actions: [{
          ...remoteTask.actions[0],
          remoteExecution: {
            ...remoteTask.actions[0].remoteExecution,
            packagePaths: [],
          },
        }],
      })),
      /MANAGER_TURN_JIRA_ACTIONS_INVALID/u,
      "partial remote execution requires an explicit non-empty package slice",
    );
    assert.throws(
      () =>
        parseManagerTurnDecision(
          '{"kind":"jiraActions","intent":"I will cancel the obsolete item.","reply":"I cancelled it.","actions":[{"clientRef":"cancel","action":"cancel","workItemId":"work-item:1","expectedVersion":2,"reason":"No longer needed."}]}',
        ),
      /MANAGER_TURN_JIRA_ACTIONS_INVALID/u,
      "the manager must explicitly attest side-effect reconciliation",
    );
    assert.throws(
      () =>
        parseManagerTurnDecision(
          '{"kind":"projectWork","workKind":"softwareDelivery","intent":"I will coordinate delivery.","reply":"I coordinated delivery.","iteration":{"title":"Delivery","description":"Deliver it."},"features":[{"clientRef":"delivery","action":"work","kind":"implementation","title":"Deliver it","description":"Deliver it.","agentId":"agent-eli","acceptanceCriteria":["It works."],"evidenceRequirements":["Demonstrate it works."],"stopCondition":"Submit after it works."}]}',
        ),
      /MANAGER_TURN_DECISION_INVALID/u,
      "a field outside the selected decision kind is rejected before any command is discarded",
    );
    assert.throws(
      () =>
        parseManagerTurnDecision(
          '{"kind":"projectWork","workKind":"softwareDelivery","reply":""}',
        ),
      /MANAGER_TURN_REPLY_INVALID/u,
    );
    assert.deepEqual(
      parseManagerTurnDecision(
          '{"kind":"projectWork","intent":"I will open delivery and dependent verification work.","reply":"I coordinated the requested work.","iteration":{"title":"Sprint 1","description":"Deliver the requested outcome."},"requirements":{"desiredOutcome":"Deliver and independently verify the requested behavior.","requirements":[{"clientRef":"behavior","text":"The requested output works and is independently verified.","priority":"P1","priorityRationale":"This is the requested project outcome."}],"assumptions":[],"openQuestions":[]},"features":[{"clientRef":"delivery","action":"work","artifactPolicy":"projectOutput","kind":"implementation","title":"Build the requested deliverable","description":"Implement the requested behavior.","agentId":"agent-eli","acceptanceCriteria":["The requested output works."],"requirementRefs":["behavior"],"evidenceRequirements":["Demonstrate the requested behavior."],"stopCondition":"Submit after the requested behavior is demonstrated.","supersedesFeatureId":"feature:accepted-result"},{"clientRef":"verification","action":"work","artifactPolicy":"evidenceOnly","kind":"review","title":"Verify and integrate the deliverable","description":"Independently verify the result.","agentId":"agent-noah","acceptanceCriteria":["The browser checks pass."],"requirementRefs":["behavior"],"evidenceRequirements":["Record the browser check results."],"stopCondition":"Submit after every browser criterion is resolved.","dependsOn":["delivery"]}]}',
      ),
      {
        kind: "projectWork",
        intent: "I will open delivery and dependent verification work.",
        reply: "I coordinated the requested work.",
        iteration: {
          title: "Sprint 1",
          description: "Deliver the requested outcome.",
        },
        requirements: {
          desiredOutcome: "Deliver and independently verify the requested behavior.",
          requirements: [{
            clientRef: "behavior",
            text: "The requested output works and is independently verified.",
            priority: "P1",
            priorityRationale: "This is the requested project outcome.",
          }],
          assumptions: [],
          openQuestions: [],
        },
        features: [
          {
            clientRef: "delivery",
            action: "work",
            artifactPolicy: "projectOutput",
            kind: "implementation",
            title: "Build the requested deliverable",
            description: "Implement the requested behavior.",
            agentId: "agent-eli",
            acceptanceCriteria: ["The requested output works."],
            requirementRefs: ["behavior"],
            evidenceRequirements: ["Demonstrate the requested behavior."],
            stopCondition: "Submit after the requested behavior is demonstrated.",
            supersedesFeatureId: "feature:accepted-result",
          },
          {
            clientRef: "verification",
            action: "work",
            artifactPolicy: "evidenceOnly",
            kind: "review",
            title: "Verify and integrate the deliverable",
            description: "Independently verify the result.",
            agentId: "agent-noah",
            acceptanceCriteria: ["The browser checks pass."],
            requirementRefs: ["behavior"],
            evidenceRequirements: ["Record the browser check results."],
            stopCondition: "Submit after every browser criterion is resolved.",
            dependsOn: ["delivery"],
          },
        ],
      },
    );
    assert.throws(
      () =>
        parseManagerTurnDecision(
          '{"kind":"projectWork","intent":"I will start the work.","reply":"I started the work.","iteration":{"title":"Sprint 1","description":"Deliver it."},"features":[{"clientRef":"delivery","action":"work","kind":"implementation","title":"Build it","description":"Build it.","agentId":"agent-eli","acceptanceCriteria":["It works."],"evidenceRequirements":["Demonstrate it works."],"stopCondition":"Submit after it works.","dependsOn":["missing"]}]}',
        ),
      /MANAGER_TURN_ASSIGNMENTS_INVALID/u,
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"projectWork","intent":"I will open a separate recovery objective.","reply":"I opened the recovery objective.","iteration":{"title":"Recovery","description":"Restore the requested outcome."},"requirements":{"desiredOutcome":"Restore the requested outcome.","requirements":[{"clientRef":"restore","text":"The requested outcome is restored.","priority":"P1","priorityRationale":"Recovery is required before work can continue."}],"assumptions":[],"openQuestions":[]},"features":[{"clientRef":"recover","action":"work","artifactPolicy":"workspaceChanges","kind":"incident","title":"Recover the requested outcome","description":"Perform the bounded recovery work.","agentId":"agent-eli","acceptanceCriteria":["The requested outcome is restored."],"requirementRefs":["restore"],"evidenceRequirements":["Record evidence that the outcome is restored."],"stopCondition":"Submit after the requested outcome is restored."}]}',
        "consultantUpdate",
      ),
      {
        kind: "projectWork",
        intent: "I will open a separate recovery objective.",
        reply: "I opened the recovery objective.",
        iteration: {
          title: "Recovery",
          description: "Restore the requested outcome.",
        },
        requirements: {
          desiredOutcome: "Restore the requested outcome.",
          requirements: [{
            clientRef: "restore",
            text: "The requested outcome is restored.",
            priority: "P1",
            priorityRationale: "Recovery is required before work can continue.",
          }],
          assumptions: [],
          openQuestions: [],
        },
        features: [{
          clientRef: "recover",
          action: "work",
          artifactPolicy: "workspaceChanges",
          kind: "incident",
          title: "Recover the requested outcome",
          description: "Perform the bounded recovery work.",
          agentId: "agent-eli",
          acceptanceCriteria: ["The requested outcome is restored."],
          requirementRefs: ["restore"],
          evidenceRequirements: ["Record evidence that the outcome is restored."],
          stopCondition: "Submit after the requested outcome is restored.",
        }],
      },
    );
    assert.doesNotThrow(
      () => parseManagerTurnDecision(
        '{"kind":"projectWork","intent":"I will publish the accepted output.","reply":"Publication is assigned.","iteration":{"title":"Publication","description":"Publish it."},"requirements":{"desiredOutcome":"Publish the accepted output.","requirements":[{"clientRef":"publish","text":"The accepted output is published.","priority":"P1","priorityRationale":"The user requested Preview."}],"assumptions":[],"openQuestions":[]},"features":[{"clientRef":"publish","action":"publishPreview","artifactPolicy":"workspaceChanges","kind":"release","title":"Publish Preview","description":"Publish accepted output.","agentId":"agent-eli","acceptanceCriteria":["Preview is READY."],"requirementRefs":["publish"],"evidenceRequirements":["Record the READY receipt."],"stopCondition":"Submit after Preview is READY."}]}',
      ),
      "Preview input validation is separate from result policy",
    );
    assert.deepEqual(
      parseManagerTurnDecision(
        '{"kind":"projectWork","intent":"I will file independent verification.","reply":"I filed verification.","iteration":{"title":"Verification","description":"Verify it."},"requirements":{"desiredOutcome":"Independently verify the result.","requirements":[{"clientRef":"verify-result","text":"The result passes independent verification.","priority":"P1","priorityRationale":"Verification is the requested outcome."}],"assumptions":[],"openQuestions":[]},"features":[{"clientRef":"verify","action":"verifyPreview","artifactPolicy":"projectOutput","previewOperationBudget":48,"kind":"test","title":"Verify","description":"Verify.","agentId":"agent-noah","acceptanceCriteria":["Passes."],"requirementRefs":["verify-result"],"evidenceRequirements":["Record the verification result."],"stopCondition":"Submit after the criterion is resolved."}]}',
      ),
      {
        kind: "projectWork",
        intent: "I will file independent verification.",
        reply: "I filed verification.",
        iteration: { title: "Verification", description: "Verify it." },
        requirements: {
          desiredOutcome: "Independently verify the result.",
          requirements: [{
            clientRef: "verify-result",
            text: "The result passes independent verification.",
            priority: "P1",
            priorityRationale: "Verification is the requested outcome.",
          }],
          assumptions: [],
          openQuestions: [],
        },
        features: [
          {
            clientRef: "verify",
            action: "verifyPreview",
            artifactPolicy: "projectOutput",
            previewOperationBudget: 48,
            kind: "test",
            title: "Verify",
            description: "Verify.",
            agentId: "agent-noah",
            acceptanceCriteria: ["Passes."],
            requirementRefs: ["verify-result"],
            evidenceRequirements: ["Record the verification result."],
            stopCondition: "Submit after the criterion is resolved.",
          },
        ],
      },
    );
    const thirtyThreeFeatures = Array.from({ length: 33 }, (_, index) => ({
      clientRef: `feature-${index}`,
      action: "work",
      artifactPolicy: "workspaceChanges",
      kind: "implementation",
      title: `Outcome ${index}`,
      description: `Deliver outcome ${index}.`,
      agentId: "agent-eli",
      acceptanceCriteria: [`Outcome ${index} works.`],
      requirementRefs: ["all-outcomes"],
      evidenceRequirements: [`Record outcome ${index}.`],
      stopCondition: `Submit after outcome ${index} is demonstrated.`,
    }));
    assert.equal(
      parseManagerTurnDecision(JSON.stringify({
        kind: "projectWork",
        intent: "I will open the independently owned outcomes.",
        reply: "I opened the independently owned outcomes.",
        iteration: { title: "Large plan", description: "Deliver all outcomes." },
        requirements: {
          desiredOutcome: "Deliver all independently owned outcomes.",
          requirements: [{
            clientRef: "all-outcomes",
            text: "Every independently owned outcome is delivered.",
            priority: "P1",
            priorityRationale: "The project requires all outcomes.",
          }],
          assumptions: [],
          openQuestions: [],
        },
        features: thirtyThreeFeatures,
      })).features.length,
      33,
      "the command boundary does not impose a Feature count",
    );
  });

  await assertContractCase("ADR-053/PM-107: Manager status answers use closed typed claims and forecasts", () => {
    const forecast = {
      scenarioId: "forecast:release:1",
      version: 1,
      projectId: "project-1",
      inputBoundary: "project-feed:42",
      affectedWorkRefs: ["work-item:task-1:version:3"],
      assumptions: ["capacity remains stable"],
      excludedUncertainties: [],
      methodVersion: "project-lead-forecast-v1",
      confidenceClass: "medium",
      range: {
        earliest: "2026-09-01T00:00:00.000Z",
        latest: "2026-09-05T00:00:00.000Z",
      },
      budgetInputRef: "budget:unavailable:project-status-v1",
      capacityInputRef: "capacity:active:1:assigned:2",
      dependencyInputRefs: [],
      riskRefs: [],
      invalidationSubjects: ["capacity:active:1:assigned:2"],
    };
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify({
      kind: "statusAnswer",
      reply: "renderFromStatusProjection",
      observedClaimKeys: ["work:task-1:active"],
      forecast,
    })), {
      kind: "statusAnswer",
      reply: "renderFromStatusProjection",
      observedClaimKeys: ["work:task-1:active"],
      forecast,
    });
    assert.throws(() => parseManagerTurnDecision(JSON.stringify({
      kind: "statusAnswer",
      reply: "The project will finish Friday.",
      observedClaimKeys: ["work:task-1:active"],
    })), /MANAGER_STATUS_ANSWER_INVALID/u);
    assert.throws(() => parseManagerTurnDecision(JSON.stringify({
      kind: "statusAnswer",
      reply: "renderFromStatusProjection",
      observedClaimKeys: [],
      forecast: { ...forecast, inventedProbability: 0.9 },
    })), /MANAGER_STATUS_ANSWER_INVALID/u);
  });

  await assertContractCase("REQ-110: dispatch before IN_PROGRESS fails closed", () => {
    assert.throws(
      () =>
        taskPrompt(
          "Codex",
          { ...taskContext, lifecycle: "READY" },
          resolved,
        ),
      CodingAgentProtocolError,
    );
  });

}
