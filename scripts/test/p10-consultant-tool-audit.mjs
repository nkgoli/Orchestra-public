// Audits the consultant tool surface for exact names, read/write authority and terminal-notification availability.
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

// Read only public tool executions from the exact synthetic native session.
// Never copy thinking, prompts, tool credentials, arbitrary shell commands or output.
export async function nativeConsultantAudit(sessionId, seen, allowedIds) {
  assert.match(sessionId, /^[a-f0-9-]{36}$/u);
  const path = join(process.env.USERPROFILE, ".copilot/session-state", sessionId, "events.jsonl");
  assert.ok((await stat(path)).size <= 16 * 1024 * 1024);

  const events = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const tools = publicToolAudit(events, seen, allowedIds);
  const checkpoint = events.find(({ type }) => type === "session.usage_checkpoint");
  const prompt = checkpoint?.data.promptCacheBreakState?.[0]?.models?.["gpt-5.6-luna"];
  return { tools, nativeToolCount: prompt?.tool_count, nativeToolSchemaTokens: prompt?.tool_tokens,
    nativeToolSchemas: prompt?.tools?.map(({ name, schema_hash }) => ({ name, schemaHash: schema_hash })),
    nativeToolSchemasTruncated: prompt?.tools_truncated,
    reportedPromptTokens: prompt?.prompt_tokens,
    customInstructionTokens: prompt?.system_segments?.find(({ segment }) => segment === "custom_instructions")?.tokens };
}

/** Builds the public consultant tool inventory for audit. */ export function publicToolAudit(events, seen, allowedIds) {
  const starts = events.filter(({ type, data }) => type === "tool.execution_start" && !seen.has(data.toolCallId) &&
    (allowedIds === undefined || allowedIds.has(data.toolCallId)));
  const tools = starts.map(({ data }) => {
    seen.add(data.toolCallId);
    const finish = events.find((event) => event.type === "tool.execution_complete" && event.data.toolCallId === data.toolCallId)?.data;
    const text = typeof finish?.result?.content === "string" ? finish.result.content :
      typeof finish?.error?.message === "string" ? finish.error.message : "";
    const terminal = /^orchestra-notify_(completion|question|blocked)$/u.test(data.toolName);
    return { id: data.toolCallId, name: data.toolName, completed: Boolean(finish), success: finish?.success,
      ...(data.toolName === "powershell" ? { validatesTaskLiveness:
        /orchestra-agent\s+task\s+validate/u.test(data.arguments?.command ?? "") && finish?.success === true &&
        /"lifecycle"\s*:\s*"IN_PROGRESS"/u.test(text),
        nodeTestsPassed: /\bnode\s+--test\b/u.test(data.arguments?.command ?? "") && finish?.success === true &&
          /# fail 0\b/u.test(text) && /# pass [1-9][0-9]*\b/u.test(text) } : {}),
      ...(terminal ? { arguments: data.arguments, resultText: text } : {}),
      ...(data.toolName === "orchestra-checkpoint_working_set" ? {
        checkpointAccepted: finish?.success === true && /Working-set checkpoint \S+ sequence [1-9][0-9]* is durable\./u.test(text),
        checkpointSequence: Number(text.match(/Working-set checkpoint \S+ sequence ([1-9][0-9]*) is durable\./u)?.[1]) || undefined,
      } : {}),
      ...(data.toolName === "orchestra-corpus_search" || data.toolName === "orchestra-corpus_fetch"
        ? { arguments: data.arguments, resultCharacters: text.length,
          corpusSearch: text.includes("corpus-search:"), corpusResult: text.includes("corpus-result:"),
          containsTask: text.includes("Bounded consultant tool qualification"),
          resultCode: text.match(/\b(?:PROJECT_CORPUS|AGENT_BRIDGE)_[A-Z_]+\b/u)?.[0] } : {}),
    };
  });
  return tools;
}

/** Asserts that consultant tools match the qualified inventory. */ export function assertConsultantTools(scenario, turns, updates) {
  assert.deepEqual(updates.map(({ kind }) => kind), scenario.expected, "exact decision-bearing notifications");
  for (const turn of turns) {
    assert.equal(turn.audit.tools[0]?.validatesTaskLiveness, true, "validate exact Task before work and after continuation");
    const accepted = turn.audit.tools.findIndex(({ resultText }) => /(?:Completion|Question|Blocked) notification accepted\./u.test(resultText ?? ""));
    assert.ok(accepted >= 0, "each completed consultant turn has an accepted typed terminal tool");
    assert.equal(accepted, turn.audit.tools.length - 1, "no tool work after accepted terminal notification");
  }
  const tools = turns.flatMap(({ audit }) => audit.tools);
  const terminals = tools.filter(({ name }) => /^orchestra-notify_/u.test(name));
  assert.ok(terminals.every(({ arguments: args }) => args.summary.includes("@manager")), "stable role address");
  const valid = terminals.filter(({ resultText }) => /notification accepted\./u.test(resultText ?? ""));
  assert.ok(valid.every(({ arguments: args }) => ["artifactRefs", "checkRefs", "evidenceRefs"].every((key) => (args[key] ?? []).length === 0)), "no fabricated persisted references");
  if (scenario.id === "completion") {
    // An empty initial search is permitted. The exact Task must actually be found
    // and then fetched; do not mistake the first empty result for model failure.
    const searchIndex = tools.findIndex(({ name, corpusResult, resultCode }) =>
      name === "orchestra-corpus_search" && corpusResult && !resultCode);
    const fetchedIndex = tools.findIndex(({ name, containsTask, resultCode }, index) =>
      index > searchIndex && name === "orchestra-corpus_fetch" && containsTask && !resultCode);
    assert.ok(searchIndex >= 0, "real bounded corpus search returned an authorized result");
    assert.ok(fetchedIndex > searchIndex, "real exact canonical Task body was fetched after search");
    assert.match(updates[0].summary, /56/u);
  }
  if (scenario.id === "question") {
    assert.equal(turns.length, 2, "exact clarification then continuation");
    assert.equal(turns[0].sessionId, turns[1].sessionId, "same native attempt session resumes");
    assert.equal(updates[0].workItemId, updates[1].workItemId, "same exact Jira Task");
    assert.match(updates[1].summary, /compact/iu);
  }
  if (scenario.id === "blocked") assert.match(updates[0].summary, /missing-measurements\.csv/u);
  if (scenario.id === "workspace") assert.ok(tools.some(({ nodeTestsPassed }) => nodeTestsPassed), "actual built-in Node tests passed");
  if (scenario.id === "checkpoint") {
    const checkpoints = tools.filter(({ checkpointAccepted }) => checkpointAccepted);
    assert.equal(checkpoints.length, 1, "one actual durable non-terminal checkpoint");
    assert.equal(checkpoints[0].checkpointSequence, 1);
    assert.ok(tools.indexOf(checkpoints[0]) < tools.indexOf(valid[0]), "checkpoint does not replace or follow completion");
    assert.match(updates[0].summary, /5/u);
  }
  if (scenario.id === "rejection") {
    assert.equal(terminals.length, 2, "one rejected schema probe then one valid completion");
    assert.deepEqual(terminals[0].arguments.artifactRefs, ["invalid ref with spaces"]);
    assert.doesNotMatch(terminals[0].resultText, /notification accepted\./u);
    assert.match(terminals[0].resultText, /invalid|validation|schema|pattern|regex/iu);
    assert.match(terminals[1].resultText, /Completion notification accepted\./u);
    const rejectedIndex = tools.indexOf(terminals[0]);
    const acceptedIndex = tools.indexOf(terminals[1]);
    assert.ok(tools.slice(rejectedIndex + 1, acceptedIndex).some(({ validatesTaskLiveness }) => validatesTaskLiveness),
      "revalidate exact Task after rejected command");
  }
}
