/** Checks the interactive Manager probe retains one process and thread across conversation turns. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  CONVERSATION_ONLY_MANAGER_SCHEMA,
  runScriptedManagerInteraction,
} from "../../../../scripts/interactive-codex-manager.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Uses a framed fake child to verify read-only launch options, typed replies, and exact thread reuse. */
export async function verifyContract() {

  /** Parses newline-delimited requests and simulates child exit on kill or stdin completion. */
  function fakeChild(onMessage) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      child.exitCode = 0;

      queueMicrotask(() => child.emit("close", 0));
      return true;
    };
    let buffered = "";
    child.stdin.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      for (;;) {
        const newline = buffered.indexOf("\n");
        if (newline < 0) break;
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim()) onMessage(JSON.parse(line), child);
      }
    });
    child.stdin.once("finish", () => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;

      queueMicrotask(() => child.emit("close", 0));
    });
    return child;
  }

  /** Writes one JSON response or notification to the fake child output stream. */
  function emit(child, value) {
    child.stdout.write(`${JSON.stringify(value)}\n`);
  }

  await assertContractCase("P7-40/PM-108: interaction probe keeps one Codex process and thread across Manager turns", async () => {
    const spawns = [];
    const requests = [];
    let turnNumber = 0;
    const replies = await runScriptedManagerInteraction({
      messages: ["Hello", "What was my first message?"],
      program: "codex-fake",
      cwd: "C:\\work",
      env: { PATH: "C:\\bin" },

      /** Records launch arguments and scripts initialization, thread creation, and two completed turns. */
      spawnProcess(program, args, options) {
        spawns.push({ program, args, options });
        return fakeChild((message, child) => {
          requests.push(message);
          if (message.method === "initialize") {
            emit(child, { id: message.id, result: {} });
          } else if (message.method === "thread/start") {
            emit(child, {
              id: message.id,
              result: { thread: { id: "thread-manager-probe" } },
            });
          } else if (message.method === "turn/start") {
            turnNumber += 1;
            const turnId = `turn-${turnNumber}`;
            emit(child, {
              id: message.id,
              result: { turn: { id: turnId, status: "inProgress", items: [] } },
            });
            emit(child, {
              method: "item/completed",
              params: {
                threadId: "thread-manager-probe",
                turnId,
                item: {
                  id: `message-${turnNumber}`,
                  type: "agentMessage",
                  text: JSON.stringify({
                    kind: "conversation",
                    reply: turnNumber === 1 ? "Hello." : "Your first message was Hello.",
                  }),
                },
              },
            });
            emit(child, {
              method: "turn/completed",
              params: {
                threadId: "thread-manager-probe",
                turn: { id: turnId, status: "completed", items: [] },
              },
            });
          }
        });
      },
    });

    assert.equal(spawns.length, 1);
    assert.equal(requests.filter(({ method }) => method === "thread/start").length, 1);
    const turns = requests.filter(({ method }) => method === "turn/start");
    assert.equal(turns.length, 2);
    assert.equal(turns[0].params.threadId, "thread-manager-probe");
    assert.equal(turns[1].params.threadId, "thread-manager-probe");
    assert.deepEqual(turns[0].params.outputSchema, CONVERSATION_ONLY_MANAGER_SCHEMA);
    assert.deepEqual(replies.map(({ reply }) => reply), [
      "Hello.",
      "Your first message was Hello.",
    ]);
    assert.ok(spawns[0].args.includes("read-only"));
    assert.ok(spawns[0].args.includes("never"));
  });
}
