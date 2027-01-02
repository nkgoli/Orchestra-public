/** Register Manager read and mutation tools with explicit request identities so uncertain responses can be reconciled before retry. */

import { createHash, randomUUID } from "node:crypto";
import { runtimeLimits } from "../runtime-host/runtime-limits.js";
import { AGENT_READ_COMMANDS } from "../runtime-host/agent-session-tools.js";
import * as z from "zod/v4";
import { DESIGN_SCREEN_EDIT_TEXT, DESIGN_TEMPLATE_IDS, DESIGN_THEME_COLORS, DESIGN_THEME_FITS, DESIGN_THEME_MOODS, designSchemas, designSkillSchema, projectDesignScreenshotBatch } from "./project-designs.mjs";
/** Classify read-only commands for retry guidance and mutation-only requestId schema fields. */
const isRead = command => AGENT_READ_COMMANDS.includes(command);
/** ADR-400: Claude loads a tool carrying this up front instead of behind its tool search; other runtimes ignore it. */
export const ALWAYS_LOAD = Object.freeze({ "anthropic/alwaysLoad": true });
/** ADR-400: the commands each Agent session uses on most turns. */
const ALWAYS_LOADED_COMMANDS = { project: ["delegate_work", "get_work"], human: ["forward_to_project"] };

// ADR-472: keep planning and delegation aligned with the Manager's standing guidance.
const PHASE_GUIDANCE = "After Phase 0, create a phase only for a new feature or a group of related features. Name what the user gains. For non-software projects, group work by requested deliverable. Keep investigations, fixes, tuning and verification with the feature they support. Reuse its active Task when possible.";
const TASK_OUTCOME_GUIDANCE = "Default to one Task per outcome. One subagent implements, verifies and submits it. Split only for independent deliverables, required independent review or a known runtime limit that prevents completion in one Task."
  + " " + PHASE_GUIDANCE;

/** Request identity is stable for transport retries, not inferred from identical user intent. */
export async function managerCommandRequest(command, input, options = {}) {
  const deadlineMs = runtimeLimits(options.environment).toolCallMs;
  const deadline = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const timer = (options.schedule ?? setTimeout)(() => deadline.abort(), deadlineMs);
  const send = (name, args, settings) => exchange(name, args, settings, signal, deadline, deadlineMs);
  try {
    if (command === "design_write" && input.screenshots !== undefined) return await writeAndInspect(input, options, send, signal);
    if (command === "delegate_work" && input.startPlanning !== undefined) return await startDesign(input, options, send, signal);
    if (command === "delegate_work" && input.submitPlanning !== undefined) return await submitThenDelegate(input, options, send, signal);
    return await send(command, input, options);
  } finally {
    (options.unschedule ?? clearTimeout)(timer);
  }
}

/** One authenticated exchange, with its own transport identity and trace. */
async function exchange(command, input, options, signal, deadline, deadlineMs) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  const { requestId: retryRequestId, ...args } = input;
  const requestId = options.requestId ?? retryRequestId ?? randomUUID();
  const callId = typeof options.callId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(options.callId)
    ? options.callId : randomUUID();
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  let delivery = "notDispatched";
  /** Notes contain closed symbols and bounded timings, never arguments, output, credentials or exception text. */
  const trace = (stage, outcome, reasonCode) => {
    const elapsed = now() - startedAt;
    const durationMs = Number.isFinite(elapsed) ? Math.max(0, Math.min(86_400_000, Math.round(elapsed))) : 0;
    const note = { callId, stage, outcome, reasonCode, delivery, durationMs, deadlineMs };
    if (typeof options.onTrace === "function") void Promise.resolve().then(() => options.onTrace(note)).catch(() => undefined);
  };
  trace("started", "started", "MANAGER_TOOL_STARTED");
  try {
    signal.throwIfAborted();
    if (!base || !token) throw new Error("MANAGER_TOOL_BRIDGE_UNAVAILABLE");
    const url = new URL(`/agent/v1/manager/${command}`, base);
    const body = JSON.stringify({ requestId, arguments: args });
    delivery = "unknown";
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Orchestra-Tool-Call-Id": callId },
      // ADR-327/371: delegation may prepare many Tasks; use the configured MCP deadline.
      body, signal,
    });
    const result = await response.json();
    if (result === null || typeof result !== "object" || Array.isArray(result)) throw new Error("MANAGER_TOOL_RESPONSE_INVALID");
    delivery = "observed";
    // A typed 4xx rejection is a completed command outcome. Returning it as an
    // MCP transport error makes some ACP clients replay the same mutation.
    const uncertain = response.status >= 500 || result.status === "unknown";
    const rejected = result.status === "rejected" || response.status >= 400 && response.status < 500;
    const failed = uncertain || rejected;
    trace("completed", failed ? "failed" : "succeeded",
      uncertain ? "MANAGER_TOOL_OUTCOME_UNKNOWN" : rejected ? "MANAGER_TOOL_COMMAND_REJECTED" : "MANAGER_TOOL_COMMAND_SUCCEEDED");
    return { isError: uncertain, content: [{ type: "text", text: JSON.stringify({ ...result,
      ...(rejected && !uncertain ? { status: "rejected" } : {}), requestId, ...(failed ? { callId } : {}) }) }] };
  } catch (error) {
    // The first abort cause wins even if the other signal fires while this failure settles.
    const timedOut = signal.aborted && signal.reason === deadline.signal.reason && deadline.signal.aborted;
    const cancelled = signal.aborted && !timedOut;
    const connectionLost = [error?.cause?.code, error?.code].some(code =>
      ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code));
    const reasonCode = timedOut ? "MANAGER_TOOL_DEADLINE_EXCEEDED" : cancelled ? "MANAGER_TOOL_PROTOCOL_CANCELLED"
      : !base || !token ? "MANAGER_TOOL_BRIDGE_UNAVAILABLE" : connectionLost ? "MANAGER_TOOL_CONNECTION_LOST" : "MANAGER_TOOL_TRANSPORT_ERROR";
    trace("stopped", timedOut ? "timedOut" : cancelled ? "cancelled" : "failed", reasonCode);
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ requestId, callId, status: "unknown", reasonCode, delivery,
      instruction: isRead(command) ? "This read failed; retry it if needed. No project command was submitted."
        : "Read read_project_context(section=receipts, recordId=requestId). If retrying this exact command, reuse requestId and arguments; do not submit it as new work." }) }] };
  }
}

/**
 * The screenshots are optional reads, never part of the journaled mutation. A replay therefore preserves
 * the original request identity and cannot render an unrelated revision after a later design edit.
 */
async function writeAndInspect(input, options, send, signal) {
  const { screenshots, ...write } = input;
  const screens = write.design?.screens;
  if (options.sessionKind === "human" || !Array.isArray(screens) || !Array.isArray(screenshots) ||
      screenshots.length < 1 || screenshots.length > 2 || new Set(screenshots).size !== screenshots.length ||
      !screenshots.every(id => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(id) && screens.some(s => s?.id === id))) {
    return { isError: false, content: [{ type: "text", text: JSON.stringify({ status: "rejected", code: "DESIGN_SCREENSHOTS_INVALID",
      instruction: "No command submitted. Supply one or two distinct screen ids from this design or omit screenshots." }) }] };
  }
  const saved = await send("design_write", write, options);
  const receipt = JSON.parse(saved.content[0].text);
  if (saved.isError || receipt.status !== "recorded") return saved;
  const { name, revision } = receipt.design ?? {};
  if (name !== write.name || !Number.isSafeInteger(revision) || revision < 1 || revision !== write.expectedRevision + 1) {
    return { ...saved, content: [...saved.content, { type: "text",
      text: "Save recorded. Revision unconfirmed. Read the design before inspecting it. Do not repeat the save." }] };
  }

  // The original tool deadline bounds the whole operation, including rendering. The shorter design
  // timeout still applies to the concurrent reads. Losing an image must never invalidate the save.
  const drawing = new AbortController();
  const timer = (options.schedule ?? setTimeout)(() => drawing.abort(), runtimeLimits(options.environment).designToolMs);
  try {
    const results = await projectDesignScreenshotBatch({ name, revision, screenshots },
      { ...options, signal: AbortSignal.any([signal, drawing.signal]) });
    const missing = results.images.length !== screenshots.length;
    const summary = { ...receipt, screenshots: results.screenshots, ...(missing ? {
      inspect: "Save recorded. Retry only missing images with design_screenshot at this revision. For oversized images use design_target. Do not repeat the save.",
    } : {}) };
    return { ...saved, content: [{ type: "text", text: JSON.stringify(summary) }, ...results.images] };
  } finally {
    (options.unschedule ?? clearTimeout)(timer);
  }
}

/** Draft only the authored goal, then start an independent design while the
 * Manager draws. No phase advances and both commands keep separate receipts. */
async function startDesign(input, options, send, signal) {
  const { startPlanning, ...work } = input;
  const requestId = options.requestId ?? work.requestId ?? randomUUID();
  const item = work.assignments?.[0];
  if (options.sessionKind === "human" || work.submitPlanning !== undefined || work.stageId !== "phase-0" ||
      work.fixes || work.replaces || work.assignments?.length !== 1 || item?.kind !== "design" ||
      item.artifactPolicy !== "projectOutput" || (item.action ?? "work") !== "work" || item.planTaskId ||
      item.publishToProject || item.historyPolicy === "rewrite" || item.reviewedAssets || item.dependsOn?.length ||
      item.taskDependencyWorkItemIds?.length || !Array.isArray(item.acceptanceCriteria) || !item.acceptanceCriteria.length) {
    return { isError: false, content: [{ type: "text", text: JSON.stringify({ status: "rejected", requestId,
      code: "MANAGER_TOOL_HANDOFF_INVALID", instruction: "Nothing sent. Use startPlanning only for one independent private asset design in phase-0." }) }] };
  }
  const planId = "design-plan-" + createHash("sha256").update(requestId).digest("hex");
  const first = await send("plan_edit", { expectedVersion: 0, openDesign: true,
    ops: [{ op: "setGoal", goal: startPlanning.goal, guardrails: startPlanning.guardrails }] },
    { ...options, requestId: planId, callId: randomUUID() });
  const receipt = JSON.parse(first.content[0].text);
  if (first.isError || receipt.status !== "recorded" || receipt.action !== "created" || receipt.designOpening !== true ||
      receipt.plan?.version !== 1 || receipt.plan.accepted !== false || receipt.planning?.stageId !== "phase-0" ||
      receipt.planning.explicitReview !== false || signal.aborted) {
    return { isError: first.isError, content: [{ type: "text", text: JSON.stringify({ ...receipt,
      delegation: "notDispatched", delegationRequestId: requestId,
      delegationInstruction: "No Task sent. Reconcile the plan receipt before proceeding." }) }] };
  }
  const next = await send("delegate_work", { ...work, designPlanVersion: 1 }, { ...options, requestId });
  const delegation = JSON.parse(next.content[0].text);
  return { isError: next.isError, content: [{ type: "text", text: JSON.stringify({
    ...delegation, planningReceipt: { requestId: planId, version: 1, planning: receipt.planning },
    ...(delegation.status === "committed" && !next.isError
      ? { next: "The draft contains the goal only. Complete the map, design and plan. Verify the asset before submitting phase-0." }
      : { delegationInstruction: "The goal was saved. Check the assignment receipt before proceeding. Reuse requestId only for an identical retry." }),
  }) }] };
}

/** A combined opening can send a batch only when every outcome stands alone.
 * The service still applies roster, access, plan and scheduling checks to the entire request. */
function privateOpening(assignments) {
  if (!Array.isArray(assignments) || !assignments.length || assignments.length > 16) return false;
  const refs = new Set();
  for (const item of assignments) {
    if (item?.kind !== "implementation" || item.artifactPolicy !== "projectOutput" || item.reviewedAssets ||
        item.publishToProject || item.historyPolicy === "rewrite" || (item.action ?? "work") !== "work") return false;
    if (item.acceptanceCriteria === "stage.doneWhen" && (assignments.length !== 1 || item.planTaskId)) return false;
    if (assignments.length > 1) {
      const ref = typeof item.ref === "string" && item.ref.trim();
      if (!ref || refs.has(ref) || item.dependsOn?.length || item.taskDependencyWorkItemIds?.length) return false;
      refs.add(ref);
    }
  }
  return true;
}

/** Send two independently journaled Manager decisions within one tool deadline.
 * Only the service can confirm advancement. Never speculate on a lost receipt. */
async function submitThenDelegate(input, options, send, signal) {
  const { submitPlanning: planning, ...work } = input;
  const inherit = work.assignments?.[0]?.acceptanceCriteria === "stage.doneWhen";
  const requestId = options.requestId ?? work.requestId ?? randomUUID();
  if (!work.stageId || work.stageId === "phase-0" || work.replaces || work.fixes ||
      !privateOpening(work.assignments) ||
      !planning?.criteria?.length || planning.criteria.some(item => item.met !== true) || !planning.artifacts?.length) {
    return { isError: false, content: [{ type: "text", text: JSON.stringify({ status: "rejected", requestId,
      code: "MANAGER_TOOL_HANDOFF_INVALID", instruction: "No command submitted. Use separate calls for other work or incomplete planning." }) }] };
  }
  const planningId = "planning-" + createHash("sha256").update(requestId).digest("hex");
  const first = await send("submit_stage", {
    ...planning, stageId: "phase-0", handoffStageId: work.stageId,
  }, { ...options, requestId: planningId, callId: randomUUID() });
  const receipt = JSON.parse(first.content[0].text);
  const plan = receipt.plan;
  const inherited = receipt.handoffCriteria;
  // The saved, automatically advanced revision is the only source of whole-stage criteria.
  const missingCriteria = inherit && (!Array.isArray(inherited) || !inherited.length || inherited.length > 8 ||
    inherited.some(line => typeof line !== "string" || !line.trim() || line.length > 80));
  if (missingCriteria || first.isError || receipt.status !== "recorded" || receipt.action !== "stageApproved" || receipt.oneShotHandoff !== true ||
      plan?.accepted !== true || plan.version !== planning.expectedVersion + 2 ||
      !Array.isArray(plan.activeStageIds) || !plan.activeStageIds.includes(work.stageId) ||
      !Array.isArray(plan.waitingOnYou) || plan.waitingOnYou.length || signal.aborted) {
    return { isError: first.isError, content: [{ type: "text", text: JSON.stringify({
      ...receipt, delegation: "notDispatched", delegationRequestId: requestId,
      delegationInstruction: missingCriteria && receipt.oneShotHandoff === true
        ? "No Task sent. Check the active phase and delegate with explicit acceptance criteria."
        : "No Task sent. Check the planning receipt with requestId before proceeding. Reuse delegationRequestId only for an identical combined retry.",
    }) }] };
  }
  const assignments = inherit ? [{ ...work.assignments[0], acceptanceCriteria: inherited }] : work.assignments;
  const second = await send("delegate_work", { ...work, assignments, openingPlanVersion: plan.version }, { ...options, requestId });
  return { isError: second.isError, content: [{ type: "text", text: JSON.stringify({
    ...JSON.parse(second.content[0].text), planningReceipt: { requestId: planningId, action: receipt.action, version: plan.version },
  }) }] };
}

/** Register bounded command schemas, exposing optional replay identities on mutations and preserving service receipt failures. */
export function registerManagerCommandTools(server, options = {}) {
  const humanSession = options.sessionKind === "human";
  const text = z.string().min(1).max(4096);
  // ADR-397: a Task's criteria and checks are concise bullet points; the service keeps its wider bounds so journaled commands replay unchanged.
  const bullet = z.string().min(1).max(300);
  const id = z.string().min(1).max(512);
  const cursor = z.string().max(100).optional().describe("Use the returned nextCursor. If context changed, restart this read without a cursor.");
  // ADR-311/312: plan edits speak in project terms; Orchestra validates them and draws the board.
  const planId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u).describe("Short lowercase id, such as phase-1 or ash-sheet.");
  const planOp = z.object({
    op: z.enum(["applyPlaybook", "switchPlaybook", "setGoal", "addStage", "updateStage", "moveStage", "removeStage", "setGate", "setLoop", "addTask", "updateTask", "moveTask", "removeTask", "recordDecision"]),
    playbookId: planId.optional().describe("applyPlaybook or switchPlaybook: the playbook to copy, from get_playbook."),
    goal: z.string().max(600).optional(), guardrails: z.array(z.string().min(1).max(160)).max(8).optional().describe("Up to 8 guardrails of at most 160 characters each."),
    id: planId.optional().describe("The new phase's or task's id."), stageId: planId.optional(), taskId: planId.optional(),
    title: z.string().min(1).max(32).optional().describe("At most 32 characters."),
    doneWhen: z.union([z.string().max(80), z.array(z.string().min(1).max(80)).max(8)]).optional().describe("A phase takes up to 8 lines, a task one line; each at most 80 characters."),
    gate: z.enum(["human", "agent"]).optional().describe("Omit on routine addStage operations, including final private preview and feedback. In One shot an explicit human gate pauses for approval and requires approvalBasis. Use setGate with human for an existing phase only when a stop is required, including Phase 0. Never switch to agent to skip review."),
    approvalBasis: z.enum(["userRequestedStop", "requiredAuthorization"]).optional().describe("Only with gate human. Use userRequestedStop when the user explicitly says to wait for their decision, or requiredAuthorization when an action requires separate authorization. Making work available for review, playtesting or feedback does not require either. This never grants permission."),
    roundLimit: z.number().int().min(1).max(10).optional(), before: planId.optional().describe("moveStage/addStage: place the phase before this later phase. moveTask: place the task before this task of the target phase. Omit to append."),
    owner: z.enum(["you", "agent", "team"]).optional().describe("you is the human; team is subagents."),
    after: z.array(planId).optional().describe("addStage/updateStage: the earlier phases this phase comes after; it starts once they are done ([] right after Phase 0; omitted, the phase before it). Name only the phases it needs, so unrelated phases run side by side. addTask/updateTask: up to 15 tasks of the same phase this task comes after."),
    choices: z.array(z.string().min(1).max(48)).max(6).optional().describe("A You task's 2 to 6 options for the human to pick from; [] removes them."),
    text: z.string().min(1).max(280).optional().describe("The decision to record, at most 280 characters."),
  }).describe("One plan change: applyPlaybook{playbookId} copies a playbook's phases and tasks into a plan that holds only Phase 0, switchPlaybook{playbookId} replaces a draft plan's phases and tasks with another playbook's (when plan_read says the plan changed since its playbook, confirm with the human first: those changes are lost), setGoal{goal,guardrails?} addStage{id,title,goal?,doneWhen?,gate?,approvalBasis?,roundLimit?,before?,after?} updateStage{stageId,title?,goal?,doneWhen?,after?} moveStage{stageId,before?} removeStage{stageId} setGate{stageId,gate,approvalBasis?} setLoop{stageId,roundLimit} addTask{stageId,id,title,owner?,doneWhen?,after?,choices?} updateTask{taskId,title?,owner?,doneWhen?,after?,choices?} moveTask{taskId,stageId,before?} removeTask{taskId} recordDecision{text}. Only the human completes a You task.");
  // ADR-315: the Agent draws flowcharts, mind maps, architecture and sequence diagrams; Orchestra validates, lays out and keeps every revision.
  const diagramName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u).describe("Short lowercase name, such as checkout-flow; cite it as Diagrams/<name>.");
  const diagramTone = z.enum(["neutral", "info", "positive", "warning", "danger"]);
  const diagramNode = z.object({
    id: planId.describe("Unique within the diagram; edges name it in from and to."), label: z.string().min(1).max(80),
    shape: z.enum(["start", "end", "step", "decision", "input", "note", "service", "client", "database", "queue", "external", "person"]).optional()
      .describe("What the node is. Each shape draws its own outline, so give every node the one that fits instead of leaving them all boxes. "
        + "Flowchart: start, end, step (default), decision (a diamond: a question its labeled edges answer), input, database (a cylinder: data a step reads or writes) or note. "
        + "Architecture: service (default), client (an app or UI), database (a cylinder), queue (a pipe), external (outside the system), person, decision (a diamond: where a flow branches) or note. "
        + "Sequence: the architecture shapes but decision and note. A mind map's nodes have none."),
    tone: diagramTone.optional(),
    group: z.string().min(1).max(24).optional().describe("Architecture only: the layer or area it belongs to, such as Clients, Services or Data. Each group gets its own color; at most six."),
    ref: z.object({ path: z.string().min(1).max(240), line: z.number().int().min(1).max(1000000).optional() }).optional()
      .describe("The project file, and line, that this node explains; the human opens it in Code mode."),
  });
  // Initial maps may omit generated node ids. Edits use the explicit graph to preserve references.
  const openingMap = z.strictObject({
    kind: z.literal("mindmap"), title: z.string().min(1).max(80), summary: z.string().min(1).max(280).optional(),
    branches: z.array(z.array(z.string().min(1).max(80)).min(1).max(79)).min(1).max(79)
      .describe('Only at expectedRevision 0. The title is the topic. Each row is [branch, ...leaves]. Up to 79 labels total.'),
  });
  const diagram = z.object({
    kind: z.enum(["flowchart", "mindmap", "architecture", "sequence"]), title: z.string().min(1).max(80), summary: z.string().min(1).max(280).optional(),
    nodes: z.array(diagramNode).min(1).max(80),
    edges: z.array(z.object({
      from: planId.describe("The id of the node the edge leaves: in a mind map, the parent."),
      to: planId.describe("The id of the node the edge reaches: in a mind map, the child."),
      label: z.string().min(1).max(48).optional().describe("Not in a mind map. At most 24 characters, such as Yes or tool calls; a sequence's message up to 48."),
      style: z.enum(["solid", "dashed"]).optional().describe("dashed: a reply in a sequence, or a flow that does not wait, such as an event."),
      tone: diagramTone.optional().describe("Colors the line, such as positive for the approval."),
    })).max(160).describe("How the nodes connect, the only way they do: nodes have no children or parent fields. Required; send [] when nothing connects. In a mind map every node but the topic has exactly one edge, from its parent to it."),
  }).strict().describe("A flowchart reads top to bottom: a start, steps, decisions with labeled branches, data stores, loops back where the flow repeats, and an end. A mind map's first node is its topic, and each branch is an edge from a parent to its child: every other node has exactly one edge into it, at most six levels below the topic, and no edge ends at the topic or carries a label, style or tone. For example, nodes [{\"id\": \"ideas\", \"label\": \"Product ideas\"}, {\"id\": \"mobile\", \"label\": \"Mobile app\"}, {\"id\": \"offline\", \"label\": \"Offline mode\"}] with edges [{\"from\": \"ideas\", \"to\": \"mobile\"}, {\"from\": \"mobile\", \"to\": \"offline\"}]. An architecture shows a system's components left to right, grouped and colored, with edges for calls and data flows: a client, database, queue, external system or person takes that shape, a check that branches the flow is a decision, and a note connects to what it explains. A sequence lists up to 12 participants left to right and its messages in time order as edges; a participant may message itself.");
  // ADR-360: the Agent designs screens from a fixed catalog of blocks on the design's tokens; Orchestra validates and keeps every revision.
  // ADR-389: the catalog's schema is shared with the subagents' design tools.
  const { designName, design, screen: designScreen, stylesheet: designStylesheet, themeId, themeSuggestion, edit: designEdit } = designSchemas();
  const tokenPatch = design.shape.tokens.unwrap();
  const schema = {
    get_project_context: { description: "Read a small project overview: counts, subagent profiles and a bounded active-work window. Use the supplied overview first; refresh only for missing or changed facts. Omitted entries remain retrievable.", inputSchema: {} },
    list_work: { description: "Find work only when needed. Returns bounded summaries, exact IDs/versions and a nextCursor; history is excluded by default.", inputSchema: {
      scope: z.enum(["active", "closed", "attention", "all"]).optional(), query: z.string().max(512).optional(),
      ownerId: id.optional(), parentId: id.optional(), requestId: id.optional().describe("Only Tasks filed by this delegation's requestId."),
      limit: z.number().int().min(1).optional().describe("Requested page size. Orchestra caps each page at 20 items and warns when a larger positive integer is supplied; use nextCursor for the remaining items."), cursor,
    } },
    read_project_context: { description: "Read only the needed section. Collections return a small record index; use recordId to fetch an exact record (or receipt requestId). Large records return JSON fragments: join text in cursor order from the same snapshot before interpreting. For memory use the selected component from mcp_connections, or memory_search/memory_fetch with the built-in.", inputSchema: {
      section: z.enum(["team", "repository", "updates", "receipts", "requirements", "plans", "outputs", "consultations", "rooms", "failures"]),
      recordId: id.optional(), cursor,
    } },
    get_work: { description: "Read a Task's recorded owner, status, revision and recovery step. If execution.signInRequired, ask the user to sign in to the affected provider in Settings → Agents then select Resume after sign-in in Work. Never ask for passwords, codes, keys or tokens. If execution.usageLimit is present, preserve saved work for the user to decide in Work under Token usage for Task tokens or Recovery options for provider quota. Request the checkout section for its current local branch, commit and uncommitted changes. Large sections return JSON fragments with nextCursor.", inputSchema: {
      workItemId: id, section: z.enum(["contract", "submission", "resolution", "history", "checkout"]).optional(), cursor,
    } },
    plan_read: { description: "Read the shared project plan: goal, phases with status, rounds and the phases each comes after, planned tasks, the Tasks filed under each phase, pending reviews or a proposal and recent decisions. The overview's plan block already covers the active phases.", inputSchema: {} },
    get_playbook: { description: "List the built-in playbooks (Game, App, Research report), or read one: its phases with their goals, done-when and planned tasks. Start a plan from one with plan_edit's applyPlaybook, then group phases by feature or requested deliverable. Keep investigation and polish in their Tasks. In One shot adapt sample choices and criteria to the brief. Leave You tasks only for decisions the user must make or reserved. A playbook only plans work.", inputSchema: {
      playbookId: planId.optional().describe("Omit to list the playbooks."),
    } },
    plan_edit: { description: `Change the shared plan in one atomic batch; expectedVersion 0 creates it with Phase 0 Planning active. During Phase 0 edit it directly and incorporate feedback as it arrives. After Phase 0 is accepted you may still add, change, move and remove tasks and record decisions; propose every other change with plan_propose. Done phases never change. Titles have at most 32 characters, done-when lines at most 80; each phase holds up to 16 tasks. There is no phase-count limit. ${TASK_OUTCOME_GUIDANCE} A planned task is only a plan: file it with delegate_work(stageId, planTaskId) while its phase is active.`, inputSchema: {
      expectedVersion: z.number().int().nonnegative(), ops: z.array(planOp).min(1).max(64),
    } },
    plan_propose: { description: `Propose changes to an accepted plan's goal, phases, criteria, gates, round limits or prerequisites. ${PHASE_GUIDANCE} Use addStage for new features in this project. Preserve completed phases. For ordinary follow-ups to completed features use delegate_work without stageId or planTaskId. Wait for the recorded decision before starting proposed work.`, inputSchema: {
      expectedVersion: z.number().int().positive(), summary: z.string().min(1).max(280), ops: z.array(planOp).min(1).max(64),
    } },
    submit_stage: { description: "Submit an active phase when its done-when criteria are met or its rounds are used up, with an honest check of each criterion. Include the actual deliverables in artifacts. For a single submitted static game, verify and cite its index.html entry. For an app needing a server or build, cite 'Preview: what to play' only after confirming the reviewed build opens in the READY project Preview. Task previews expire. Never include Preview URLs. For video or images list the exact submitted Output files such as output/trailer.mp4 or output/art/cover.png. Report missing access explicitly. One shot advances routine phases immediately, including Phase 0. Before reporting missing asset approvals, refresh review_assets and use eligible oneShotRevision files in private work. Private asset access never grants final phase approval. Offer the final private build for feedback and continue unless a decision is required. Assess plan readiness honestly. Orchestra records the decision. Explicit human approval, unmet criteria or unresolved You tasks require review. In Guided wait for human review of Phase 0 and human-gated phases, and for direction before submitting agent-gated work. Follow the receipt and work only in active phases. Other active phases keep taking work meanwhile. The review also shows the human every browser check the phase's Tasks reported, with their screenshots, so check each criterion against them honestly. Refused while a Task filed for the phase is still open: wait for it to end, or stop_work what you drop.", inputSchema: {
      expectedVersion: z.number().int().positive(), stageId: planId, summary: z.string().min(1).max(2000),
      criteria: z.array(z.object({ criterion: z.string().min(1).max(200), met: z.boolean(), note: z.string().max(280).optional().describe("Evidence summary, at most 280 characters. Cite the supporting delivery Task key. Use its linked repair key only for missing proof. Put supplementary test Task keys in the phase summary.") })).max(16),
      artifacts: z.array(z.string().min(1).max(256)).max(16).optional(),
    } },
    delegate_work: { description: `Delegate Tasks to subagents. Each assignment names a subagent profile ID from the team (your own ID only when the team has no subagent profile); Orchestra spawns a new subagent for that Task. The Tasks of one call that change files share one repository checkout and branch, so later Tasks see earlier results; the conversation stays read-only. Local Git does not require a GitHub connection. Orchestra starts ready work, settles ordinary submissions, merges each finished result's changes into the project branch (local, no push) and releases dependencies. Each call files flat Tasks as one request and returns its requestId; use dependsOn for prerequisites in this call and taskDependencyWorkItemIds for earlier Tasks whose results the assignment needs. ${TASK_OUTCOME_GUIDANCE} Use the current overview first. Delegate directly when the outcome, scope, owner and dependencies are clear. Read details only when they change the assignment. Write a one-sentence goal and concise bullet points. For a standalone creative artifact, delegate the outcome directly. Specify user constraints and observable results. Let the owner choose the design and tools, inspect the result and deliver a usable file. Scope Tasks before assigning profiles. File independent Tasks in parallel. Spread them across every subagent profile that fits the work, one Task each and fewest activeTasks first, before any profile gets a second, so several models and their subagents work at once; keep a model the human chose. The overview's work.subagents.limit run at once per project, and later Tasks start in order as slots free. Results settle on submission: their changes merge and their Tasks close without waiting for you. Review each request once, when it ends: if something must change, file one fix Task with every finding for one subagent (fixes set to that requestId, one assignment), and never review that fix again. Results that asked for review (awaitingReview) wait for accept_work or request_changes. Preserve required review.`, inputSchema: {
      title: z.string().min(1).max(256), objective: z.string().min(1).max(1000).describe("The request's goal in one or two sentences."), assumptions: z.array(text).max(64).optional(),
      replaces: z.object({ workItemId: id, expectedVersion: z.number().int().positive() }).optional().describe("One replacement Task for an Orchestra bookkeeping/runtime bind. First end the old execution, reconcile effects and stop_work; then name its observed CLOSED revision here. Author exactly one assignment with the saved file/commit paths, remaining work and checks. The old Task remains a historical tombstone linked by supersedes; its work is not deleted or reported successful. The Tasks that waited on the old Task wait on this replacement. Preserve required review. Never use replacement to evade limits or replay uncertain effects."),
      stageId: planId.optional().describe("Only an active phase takes work, not during its review. For standalone follow-ups to completed features omit both stageId and planTaskId. Never bypass a review, dependency or round limit."),
      fixes: id.optional().describe("The requestId of a request you reviewed when it ended: this call files its one fix, a single assignment that lists every finding for one subagent. The fix joins that request's plan phase and round (leave stageId out), and its own end is not reviewed again. A request has one fix, and a fix has none; not with replaces."),
      assignments: z.array(z.object({ ref: z.string().min(1).max(128), profileId: id.describe("Subagent profile to spawn this Task's subagent from (your own ID only when the team has no subagent profile). Each Task gets a new subagent; spread a request's Tasks across the fitting profiles."), title: z.string().min(1).max(256),
        instructions: z.string().min(1).max(3000).describe("A one-sentence goal, then concise bullet points (\"- \") with the expected change, constraints and any file or screen hints you already know. For follow-on work, state what remains and which decisions still apply, including any publication hold or required review. Use the latest applicable human direction and cite its source when known. Linked results travel with the Task. The subagent can locate code and investigate gaps. Put criteria and checks in their own fields. Cite Diagrams/<name> and its nodes, or Designs/<name> and its screens, when the Task builds from one; the subagent reads them with diagram_read or design_read. Cite each image or file the human gave that the Task needs as Artifacts/input:<id>, as the conversation's attachments and artifact_list name it; its subagent receives the file."), kind: z.enum(["story", "implementation", "bug", "investigation", "design", "review", "test", "security", "documentation", "release", "incident", "decision", "approval", "chore"]),
        reviewedAssets: z.array(z.object({
          assetId: id, revision: z.number().int().positive(), purpose: z.enum(["implementation", "revision"]).optional(),
        }).strict()).min(1).max(64).optional().describe("Bind exact IDs and revisions from review_assets. For private local implementation, use kind implementation with workspaceChanges and select approvedRevision or oneShotRevision. Orchestra installs the selected media in assets/ for the owner to reference, verify and commit (64 files maximum). Explicit selections replace automatic bindings from named producer Task dependencies. Other Tasks accept up to 16 inputs in inputs/reviewed/. Use revision only for a local projectOutput design Task to edit a draft."),
        designSkill: designSkillSchema.optional().describe("For UI work choose interface-design for a product workflow, frontend-design for a branded or public page, or impeccable to improve an existing interface. Omit for other work."),
        helperProfileIds: z.array(id).min(1).max(3).optional().describe("Only when the human explicitly requests other helpers for this Task, list their distinct configured subagent profile IDs. Omit for native subagents, additional instances of the owner's profile and configured specialists. This does not assign Tasks or change the owner."),
        artifactPolicy: z.enum(["evidenceOnly", "workspaceChanges", "projectOutput"]).describe("Required result: findings, source changes, or managed Output. Use projectOutput for standalone 3D scenes or videos. Choose a local owner for built-in creation tools. evidenceOnly work reads the project in place, read-only, without its own checkout. Repository work always uses the project's selected checkout; this policy does not select a repository or expand the assigned scope."),
        acceptanceCriteria: z.union([z.array(bullet).min(1).max(64), z.literal("stage.doneWhen")]).describe("One checkable outcome per bullet, at most 300 characters. With submitPlanning only, one owner taking the entire next phase without planned tasks can use 'stage.doneWhen' for its complete nonempty criteria."), evidenceRequirements: z.array(bullet).min(1).max(64).describe("Checks the subagent must show, as bullets of at most 300 characters each. Ask for targeted checks on what the Task changes; in a request with several Tasks, ask for the full test suite only in the Task that finishes or combines the work. For a page, app or game, ask for browser checks of each flow with a screenshot. For review, have the builder verify a self-contained static game and cite its submitted index.html (Output for projectOutput, committed entry for repository changes), or leave the authorized private project Preview playable and confirm it opens. Use publishPreview for an existing build only. Have media owners open the exported video or images and return exact file paths."),
        paths: z.array(z.string().min(1).max(512)).min(1).max(64).optional().describe("Repository-relative files or folders this Task may change, for example src/api/. Required for Tasks that change files and can run at the same time; their paths must not overlap. Tasks ordered by dependsOn may share paths."),
        historyPolicy: z.enum(["preserve", "rewrite"]).optional().describe("Git history policy for bounded local writable, nonpublishing work. Omit to preserve ancestry. rewrite requires publishToProject:false and an explicit history-repair scope; preserve old refs and published history. Issue one standalone recovery Task and first stop other writers of the same retained checkout; unrelated work may continue. This names only the policy, not repository or commit coordinates."),
        dependsOn: z.array(id).max(64).optional().describe("Assignment refs from this call whose results this Task needs. Writers in one call share a checkout."),
        taskDependencyWorkItemIds: z.array(id).max(32).optional().describe("Exact workItemIds of existing Tasks in this project whose results this assignment needs. The subagent receives their recorded handoff. Use dependsOn for assignments in this call. Across both lists, at most 32 dependencies."),
        attachmentIds: z.array(id).max(64).optional().describe("Attachment IDs of files in the messages this turn carries. Cite any file the human gave the project as Artifacts/input:<id> in instructions instead."),
        action: z.enum(["work", "publishPreview", "verifyPreview"]).optional().describe("Use verifyPreview only for a READY Preview generation. For missing checks on submitted files, use work with evidenceOnly and the exact Task dependency. Reuse current evidence where sufficient. An inconclusive replay alone proves neither success nor failure. Preserve required independent verification."),
        completion: z.enum(["ownerSubmission", "managerReview"]).optional().describe("Use managerReview when the user or accepted plan requires a review decision; ordinary owner submissions settle automatically."),
        planTaskId: planId.optional().describe("The planned task of stageId that this Task files."),
        publishToProject: z.boolean().optional().describe("Finished results already merge into the project branch automatically. Omit for ordinary workspace changes and browser/test evidence. Set only when the Task explicitly requires delivery of exact source history into the project branch; Orchestra supplies the repository and commit fence. Submit the valid source first; settlement or acceptance integrates it before closure. This flag does not require the subagent to merge independently or authorize a push."),
      })).min(1).max(16),
    } },
    diagram_list: { description: "List the project's diagrams (flowcharts, mind maps, architecture and sequence diagrams): name, kind, title, revision and who saved each.", inputSchema: {} },
    diagram_read: { description: "Read one diagram at its latest revision, or an earlier one, with an outline of it in words: a design to build from and file Tasks from.", inputSchema: { name: diagramName, revision: z.number().int().positive().optional() } },
    diagram_write: { description: "Draw a diagram when a picture helps the human: to design a concept together, or to explain code with nodes that point to its files. A flowchart for a process, a mind map for ideas, an architecture for a system's parts and how they connect, a sequence for who calls whom in what order. A new mind map can use branches instead of nodes and edges. In the full form, every connection is an edge {from, to} between node ids. expectedRevision 0 creates one; to change one, read it, then send the whole diagram with its current revision. Orchestra validates it, lays it out and keeps every revision. The human sees a mind map in the Mind map step and the others in Plan mode, on the tab of their kind (Architecture, Flowchart or Sequence); tell them its name.", inputSchema: {
      name: diagramName, expectedRevision: z.number().int().nonnegative(), diagram: z.union([diagram, openingMap]),
    } },
    diagram_remove: { description: "Remove a diagram that is no longer wanted, at its current revision. Its earlier revisions stay on record.", inputSchema: {
      name: diagramName, expectedRevision: z.number().int().positive(),
    } },
    design_list: { description: "List the project's designs: name, title, how many screens, revision and who saved each last: you, a subagent or the human.", inputSchema: {} },
    design_read: { description: "Read one design at its latest revision, or an earlier one, with an outline of it in words: the screens to build from and file Tasks from. Read it before changing it: the human may have edited it in Design mode. For an HTML design, name a screen to read its markup with the stylesheet; without one you get every screen's markup while the design is small, and otherwise its outline, stylesheet and screen list.", inputSchema: {
      name: designName, revision: z.number().int().positive().optional(),
      screen: z.string().min(1).max(200).optional().describe("An HTML design's screen, by id or title, whose markup to read with the stylesheet."),
      tokens: z.boolean().optional().describe("true returns the design's look as one standard token file (Design Tokens 2025.10) with a Style Dictionary configuration that builds the project's CSS variables or Tailwind theme from it, instead of the design."),
    } },
    design_write: { description: "Design what people will see: an app's or a game's screens. Write new designs in HTML and CSS (format html): each screen's markup on one stylesheet that uses the design's tokens, shown without scripts in an isolated view, with links between screens and the project's own pictures. Draw it in its full look from the start. Reuse the project's saved visual direction, tokens and components. When establishing a direction, record who uses it, their main action, and the choices that support it in the design summary. Draw a wireframe when the human asks for one or to settle a structure first. A design written in blocks keeps the block catalog: put parts several screens share, such as a header, under components and place them with Component blocks; an Image, or a Stack or Card behind its blocks, can show one of the project's own pictures (an Input or a delivered file, as artifact_list lists them). expectedRevision 0 creates one. For targeted changes use design_screen_edit. To replace a design, read it first and send the whole design with its current revision. Orchestra validates it and keeps every revision. The human sees it in Design mode, edits it there, and their saves are the next revisions; tell them its name. Subagents design too: to design several screens at once, write the design with its title, look and a stub for each screen, then file one Task per design outcome, citing Designs/<name> and the screens each subagent writes with design_screen_write.", inputSchema: {
      name: designName, expectedRevision: z.number().int().nonnegative(), design,
      screenshots: z.array(designName.describe("Screen id in this design.")).min(1).max(2).optional()
        .describe("Inspect one or two distinct screen ids in the save result. Images follow in the listed order. Retry missing images with design_screenshot only."),
      htmlParts: z.array(z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u), html: z.string().min(1).max(98_304),
        values: z.array(z.string().min(1).max(256)).min(1).max(128).optional(),
        rows: z.array(z.array(z.union([z.string().min(1).max(256), z.number()])).min(1).max(8)).min(1).max(128).optional(),
      }).strict()).min(1).max(20).optional().describe("Insert {{part:id}} in sharedHtml or screen html. Repeat one {{value}} with values, or fill numbered slots {{0}}, {{1}}, ... per row in rows. Use plain text, SVG paths, colors or numbers. No nesting."),
      sharedHtml: z.string().min(1).max(98_304).optional().describe("For HTML screens sharing a scene, send its markup once here. Place {{shared}} once in each of at least two screens' html. Style states with classes. Each expanded screen is saved independently. The usual markup and size limits apply."),
    } },
    // ADR-389: one screen against the revision read, so writers of different screens never refuse each other.
    design_screen_write: { description: "Write one screen of an existing design without sending the whole design: it replaces the screen with that id, or joins the end; an HTML design's stylesheet (css) may go with it or alone. baseRevision is the revision you read. Orchestra applies the screen to the latest revision and refuses only when this same screen changed after baseRevision (DESIGN_SCREEN_CONFLICT: read the design again, keep those changes and write the screen again), or the stylesheet did (DESIGN_CSS_CONFLICT). The title, look, components and other screens stay; the screen may place the design's components with Component blocks.", inputSchema: {
      name: designName, baseRevision: z.number().int().positive(), screen: designScreen.optional(), css: designStylesheet.optional(),
    } },
    // ADR-487: exact edits to a screen and the stylesheet on the latest revision; ADR-488: pictures for the screen's slots.
    design_screen_edit: { description: DESIGN_SCREEN_EDIT_TEXT
      + " Send only changed tokens or batch several screens in one revision using expectedRevision. If stale, read the design again.", inputSchema: {
      expectedRevision: z.number().int().positive().optional().describe("Required with tokens or screens. All changes must match this exact revision."),
      tokens: tokenPatch.strict().extend({ colors: tokenPatch.shape.colors.unwrap().strict().optional() }).optional()
        .describe("Only changed fields, e.g. {colors:{text:'#17212b'}}. Unspecified colors and other tokens stay as saved."),
      screens: z.array(z.object({ screen: designEdit.screenId, edits: designEdit.edits }).strict()).min(1).max(40).optional()
        .describe("One entry per screen, 64 markup edits total. Use instead of screen, edits and pictures. May include top-level cssEdits."),
      name: designName, screen: designEdit.screenId.optional(), edits: designEdit.edits.optional(), cssEdits: designEdit.cssEdits.optional(),
      pictures: designEdit.pictures.optional(),
    } },
    design_remove: { description: "Remove a design that is no longer wanted, at its current revision. Its earlier revisions stay on record.", inputSchema: {
      name: designName, expectedRevision: z.number().int().positive(),
    } },
    // ADR-484: the theme catalog, and a design's theme and suggested themes without its screens.
    review_assets: { description: "Read saved art, models, audio, video and style. Final media cited by successful Output Tasks enters Assets automatically. Follow nextCursor. Bind only needed files via reviewedAssets. For integration use a local implementation Task with workspaceChanges. Use approvedRevision or, for private local implementation, use oneShotRevision without waiting for approval. Feedback invitations do not require a pause. Keep explicit asset approvals in plan guardrails and require managerReview on their Tasks. If neither revision is available, use Assets for human review. Never ask for a ZIP or re-upload of delivered files. Continue unrelated work.", inputSchema: {
      assetId: id.optional(), revision: z.number().int().positive().optional(), cursor,
    } },
    design_themes: { description: "Browse the design theme catalog: about seventy open-source themes from daisyUI and tweakcn, in light and dark, each with its look as a design's tokens (colors, fonts, corners, spacing), its mood, the kinds of project it fits, its primary's color family and its measured text contrast. Filter by mode, mood, fits and color; a reply lists at most 20.", inputSchema: {
      mode: z.enum(["light", "dark"]).optional(), mood: z.enum(DESIGN_THEME_MOODS).optional(), fits: z.enum(DESIGN_THEME_FITS).optional().describe("The kind of project it suits."),
      color: z.enum(DESIGN_THEME_COLORS).optional().describe("The color family of its primary."),
    } },
    design_theme_write: { description: "Give a design its look from the theme catalog without sending its screens, as its next revision: theme applies a theme (the design's tokens become the theme's) and suggestions records up to three themes for it, your first choice first, each with why in one line. For a first design, respect the human's selection. In One shot, Guided or an explicit single step, fill gaps without prompting. Otherwise pick three themes from design_themes that fit its people, purpose and mood, write them with your first applied, then ask_human which to keep, with the three names as choices, and apply the one picked; unanswered, the first stays. The human sees the suggestions in Design mode's Themes, where they may apply any theme and adjust the look; read the design before changing its look again.", inputSchema: {
      name: designName, expectedRevision: z.number().int().positive().describe("The design's current revision."), theme: themeId.optional(),
      suggestions: z.array(themeSuggestion).max(3).optional().describe("Up to three themes, your first choice first; an empty list clears them."),
    } },
    // ADR-485: ready-made HTML designs a new design starts from.
    design_templates: { description: "List the design templates: ready-made HTML designs of linked screens for common kinds of product (dashboards, travel, housing, culture, music, outdoor guides, marketing, sign-in, shops, editorial, mobile apps and games), each with its screens, device, starting theme and, when adapted from an open-source template, its source. Their stylesheets use only the design's token variables, so any theme restyles them. Filter by fits, the kind of project.", inputSchema: {
      fits: z.enum(DESIGN_THEME_FITS).optional().describe("The kind of project it suits."),
    } },
    design_from_template: { description: "Start a new design from a template: its screens and stylesheet as revision 1 of Designs/<name>, on the template's theme or the one named. Its words, data and pictures are placeholders: make every screen the product's own before you show it, with design_screen_edit, design_screen_write or design Tasks that cite its screens, adding and dropping screens as the product needs; the reply lists its picture slots for a design Task to fill with generated pictures. Use one when the product is one of its kinds; otherwise design with design_write.", inputSchema: {
      name: designName, template: z.enum(DESIGN_TEMPLATE_IDS).describe("A template's id, as design_templates lists it."),
      theme: themeId.optional().describe("A theme's id, as design_themes lists it; the template's own theme by default."),
      title: z.string().min(1).max(80).optional().describe("The design's title; the template's name by default."),
      summary: z.string().min(1).max(280).optional().describe("What the design is for; the template's summary by default."),
    } },
    // ADR-323: questions for the human wait in the flyout on their message box, with the answer one click away.
    ask_human: { description: "Ask the human for missing information, access or a decision you cannot resolve yourself. In One shot ask only for genuine blockers or required decisions. Never ask to continue a routine One shot phase or duplicate a pending approval. Give two to six short choices when the answer is one of a few, such as Approve and Don't approve; leave them out for a written answer. The human can answer in Progress or Chat, so do not also ask it in your reply. Then end your turn: the human's answer comes back as their message, replying to your question, and wakes you. Ask one thing per call.", inputSchema: {
      question: z.string().min(1).max(1000).describe("The question in plain words, with what it decides."),
      choices: z.array(z.string().min(1).max(60)).min(2).max(6).optional().describe("Two to six short answers to pick from; leave out for a written answer."),
    } },
    respond_to_agent: { description: "Answer a subagent's question using its Task's current work revision. Keeps the same subagent; does not spawn another.", inputSchema: { workItemId: id, expectedVersion: z.number().int().nonnegative(), message: text } },
    repair_work: { description: "Repair Orchestra's retained custody for this exact Task without asking the human to restart the app. Read get_work first. action dependencies brings a clean retained checkout forward to the bound project branch only when it already contains this Task's commit and every exact sourceCandidates dependency; divergence, dirty files or missing sources return needsWork for the same subagent to merge its admitted dependencies. action runtime closes only this Task's finished idle runtime and requires positive native stop proof. A running turn and uncertain effects stay protected. This keeps the Task, owner, checkout, review and limits; it does not retry, accept or close the Task. Explicitly retry_work afterward when appropriate. Human-directed work retains human authority.", inputSchema: { workItemId: id, expectedVersion: z.number().int().positive(), action: z.enum(["dependencies", "runtime"]), reason: text } },
    retry_work: { description: "Continue stopped or failed execution of the same Task with its saved checkout. Without profileId the same subagent continues in its retained conversation; Orchestra restores current context and renews its execution authority. For a routine file-scope correction, supply paths as the complete allowed list for the next retry; the same owner, checkout and other contract fields stay. Do not recreate unchanged failing work to reset retry, token or takeover limits. Use after resolving the reported obstacle; inspect uncertain effects before repeating them. At most two consecutive retries per subagent are accepted without a submission (get_work reports retries). If sign-in is required, ask the user to reconnect the affected provider in Settings → Agents then select Resume after sign-in in Work. Do not retry, reset, reassign, take over or ask for secrets. Provider quota or Task token budget exhausted? Ask the user to decide in Work only if still pending. Leave the saved Task alone, even after reset. Otherwise, recover a stalled Task in order. First retry the same subagent. If it still fails, pass profileId to hand this Task and its checkout at once to a fresh subagent, a profile of another model first, since subagents of one model tend to fail a Task the same way; a model that already failed it is allowed with a warning. Your own ID requests a rescue once every subagent model has failed or takeovers have run out. This requires the user’s project opt-in or their explicit approval. Wait for the decision. At most two takeovers per Task without a submission (get_work reports takeovers); then restart_work, and once restarts are used up the human decides. get_work and every refusal name the next step. For a materially corrected replacement contract, wait for its execution to end and reconcile effects before stop_work cancels and closes it; plan saved-work preservation and affected dependencies before filing the replacement. Cancelled work does not satisfy its dependents. A rejected retry means no continuation was scheduled, not that another actor took over. If the subagent's turn is still running, the retry waits in its inbox (status queued) and applies when that turn ends; do not send it again, and a receipt wakes you if it cannot apply.", inputSchema: { workItemId: id, expectedVersion: z.number().int().positive(), reason: text.describe("Why you retry or hand the Task over; for your own rescue, one plain sentence the human reads on the card."),
      profileId: id.optional().describe("Hand the Task, in its saved checkout, to a fresh subagent from this profile at once; prefer a model that has not failed this Task since its last submission, as one that has is allowed with a warning. Your own ID requires the user’s consent. Omit to continue the same subagent."),
      paths: z.array(z.string().min(1).max(512)).min(1).max(64).optional().describe("Replace only this Task's allowed repository paths for the next same-subagent retry, such as correcting a migration filename. Supply the complete intended list; omit profileId. The current turn must have ended, saved work and all other contract fields stay, and parallel writers must retain separate paths."),
      historyPolicy: z.enum(["preserve", "rewrite"]).optional().describe("Replace only the saved Git history policy for this next same-subagent retry; omit profileId. Bounded local writable, nonpublishing work only. rewrite requires the Task's publishToProject:false history-repair scope; preserve old refs and published history. Issue one standalone recovery Task and first stop other writers of the same retained checkout; unrelated work may continue. Omit to retain the saved policy (ordinary Tasks preserve ancestry). restart_work inherits the contract and does not edit this policy.") } },
    accept_work: { description: "Accept a submitted result when an Agent review was required. Read get_work first and honor any explicit independent or human review requirement. Accepting first merges the result's changes into the project branch (local, no push); if that merge is blocked, nothing closes and the reply gives the reason. Ordinary submissions settle and merge automatically.", inputSchema: { workItemId: id, expectedVersion: z.number().int().positive(), reason: text } },
    request_changes: { description: "Send a submitted result that has not closed (awaitingReview, or a merge that was blocked) back to the same subagent with every finding in one call. The subagent fixes them in its same checkout and resubmits; a result that asked for review comes back to you, any other settles on its own. For an ordinary merge conflict, give the conflicting files and target commit in findings; if repair needs paths outside the saved scope, supply paths as the complete intended list, checking other active writers first. That scope and the findings reach the same subagent together, before it resumes. For a request whose results already closed, file one fix Task with delegate_work(fixes) instead. If its turn is still winding down, the findings and paths wait in its inbox (status queued) and reach it when the turn ends; do not send them again.", inputSchema: { workItemId: id, expectedVersion: z.number().int().positive(), findings: z.array(z.string().min(1).max(2000)).min(1).max(16).describe("Each concrete problem and the expected fix, with file paths where known."), reason: text.optional(),
      paths: z.array(z.string().min(1).max(512)).min(1).max(64).optional().describe("Complete allowed repository-path list for this same-subagent repair, including existing paths to retain and the conflict files it must edit. Omit to preserve scope. Applied with findings after saved-custody checks; active parallel writers must retain separate paths.") } },
    // ADR-373: the break glass.
    restart_work: { description: "Never restart to bypass a provider quota or Task token budget. For sign-in failures, keep the Task until the user reconnects the provider and selects Resume after sign-in. The user decides how to proceed. Break glass for a Task stuck in a state that retry_work and takeovers cannot clear: a turn that never ends, a runtime hold, an exhausted retry ladder, or a Task that can never start because a Task it depends on ended. Orchestra stops its turn and waits for it to end, files a fresh copy of the same contract (same request checkout and paths; it waits on the dependencies that can still complete, or on their replacements) for a new subagent with fresh limits, moves the Tasks that waited on it to the copy, and keeps the old Task as a tombstone closed as not completed. A refusal changes nothing; a restart cut short resumes when called again. Every recovery step starts over on the copy. You may restart a Task's line as often as Settings allows (once by default); after that the human decides. Without profileId the copy goes to the same profile; name another profile to change the model. Completed work, results waiting for review, chatroom rounds, research runs and review Tasks are not restarted. Not for routine failures: use retry_work first. Tell the user in a sentence what you restarted and why.", inputSchema: { workItemId: id, expectedVersion: z.number().int().positive(), reason: text.describe("Why the Task is stuck and is restarted."),
      profileId: id.optional().describe("The profile whose fresh subagent does the copy; omit for the Task's own profile.") } },
    stop_work: { description: "Cancel and close the specified Task when authorized; this records cancellation, not success. Supply its observed revision and whether external effects have been reconciled; unknown effects are not success. Prefer retry_work(paths) for a routine allowed-file correction. Wait for prior execution to end and reconcile its effects before cancellation or a materially corrected replacement with delegate_work; deliberately preserve saved work and plan affected dependencies; cancellation does not satisfy dependents. Do not replace unchanged failing work to reset retry, token or takeover limits. To keep the same Task but replace its stalled subagent, use retry_work(profileId) with a profile of another model.", inputSchema: { workItemId: id, expectedVersion: z.number().int().nonnegative(), reason: text, effectsReconciled: z.boolean() } },
  };
  const { expectedVersion, summary, criteria, artifacts } = schema.submit_stage.inputSchema;
  schema.delegate_work.inputSchema.startPlanning = z.object({
    goal: z.string().min(1).max(600), guardrails: z.array(z.string().min(1).max(160)).max(8).optional(),
  }).strict().optional().describe("New One shot only. Draft the goal and start one independent private design Task on phase-0 before drawing. No implementation or approval. Add phases with plan_edit afterwards.");
  schema.delegate_work.inputSchema.submitPlanning = z.object({ expectedVersion, summary, criteria, artifacts: artifacts.unwrap() })
    .strict().optional().describe("One shot only. For a private projectOutput implementation or independent private implementations in the same phase without dependencies, include verified Phase 0 evidence here instead of calling submit_stage separately. stageId targets the next phase. Wait for saved planning artifacts first.");
  schema.forward_to_project = {
    description: "Forward a human message received in this turn to the project's coordinator for planning or changes. Omit messageId for this turn's original human input; name messageId only for another human message delivered through steering into this same turn. Older unrelated messages are refused. The original human message, attachments and design focus remain authoritative; supply summary only to clarify what should happen. Returns queued after durable admission, without waiting for project execution. Each human input is forwarded once. Tell the human it is queued; claim a change completed only when the project reports its result. Reuse requestId only for the identical uncertain call.",
    inputSchema: { summary: text.optional().describe("Optional concise interpretation of the current human request; it grants no additional authority."),
      messageId: z.string().min(1).max(128).optional().describe("A human message delivered through steering into this same turn; omit for its original input.") },
  };
  for (const [command, definition] of Object.entries(schema)) {
    if (humanSession ? !isRead(command) && command !== "forward_to_project" : command === "forward_to_project") continue;
    if (isRead(command)) definition.annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    if (!isRead(command)) definition.inputSchema.requestId = z.string().min(1).max(128).optional().describe("Reuse only to retry the identical command after an uncertain reply.");
    if (ALWAYS_LOADED_COMMANDS[humanSession ? "human" : "project"].includes(command)) definition._meta = ALWAYS_LOAD;
    server.registerTool(command, definition, async (input, extra) => {
      try { return await managerCommandRequest(command, input, { ...options,
        ...(extra?.signal === undefined ? {} : { signal: options.signal ? AbortSignal.any([options.signal, extra.signal]) : extra.signal }) }); }
      catch {
        return { isError: true, content: [{ type: "text", text: isRead(command) ? "MANAGER_TOOL_READ_UNAVAILABLE: This read failed; retry it if needed."
          : "MANAGER_TOOL_OUTCOME_UNKNOWN: Read read_project_context(section=receipts) before submitting another mutation. A committed action may have completed even when its reply was lost." }] };
      }
    });
  }
}
