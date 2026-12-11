// PM-121/FR-RUNTIME-008: deterministic, offline prompt-byte comparison, not a tokenizer benchmark.
// Run after `npm run build --workspace @orchestra/service` from the repository root. The service regression test
// (task-instruction-protocol.checks.mjs) runs the same comparison with the same budget, so the two cannot drift apart.
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { taskInstructionFixture } from "../../service/src/infrastructure/runtime/tests/fixtures/task-instructions.mjs";
import { taskPrompt } from "../../service/dist/infrastructure/runtime/coding-agent-profile.js";
export const TASK_PROMPT_BUDGETS = [
  ["work", "evidenceOnly", 9351], ["work", "workspaceChanges", 9388], ["work", "projectOutput", 9519],
  ["publishPreview", "projectOutput", 9918], ["verifyPreview", "projectOutput", 10095],
];

const SEPARATELY_BOUNDED_LINES = [
  "Use your own tools first for web search and reading, desktop control and Windows automation;",
  "TOOL STOP |",
  "HELPERS |",
];
/** The prompt's bytes less its separately bounded standing lines and their line breaks. */
export function countedTaskPromptBytes(prompt) {
  return prompt.split("\n").filter((line) => SEPARATELY_BOUNDED_LINES.some((prefix) => line.startsWith(prefix)))
    .reduce((bytes, line) => bytes - Buffer.byteLength(`${line}\n`), Buffer.byteLength(prompt));
}

/** The three common instruction lines have their own independent size and content checks. */
export function taskPromptSizes() {
  return TASK_PROMPT_BUDGETS.map(([operation, policy, budgetBytes]) => {
    const { task, resolved } = taskInstructionFixture(operation, policy);
    const prompt = taskPrompt("Codex", task, resolved);
    return { operation, policy, budgetBytes, countedPromptBytes: countedTaskPromptBytes(prompt), totalBytes: Buffer.byteLength(prompt) };
  });
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  for (const size of taskPromptSizes()) {
    console.log(JSON.stringify(size));
    assert.ok(size.countedPromptBytes <= size.budgetBytes,
      `${size.operation}/${size.policy}: ${size.countedPromptBytes} counted bytes exceed the ${size.budgetBytes}-byte budget`);
  }
}
