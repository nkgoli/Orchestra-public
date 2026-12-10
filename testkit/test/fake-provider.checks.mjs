/** Contract cases for scripted provider streaming, including omitted usage and uncertain disconnects. */

import assert from "node:assert/strict";
import {
  FakeCancellationError,
  FakeClock,
  FakeProvider,
  ScriptExhaustedError,
  ScriptedFault,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks event ordering, duplication, script exhaustion, and fake-clock delay/cancellation with typed fault metadata. */
export async function verifyContract() {

  /** Drains the scripted stream in order and lets iteration failures reach the caller assertion. */
  async function collect(stream) {
    const events = [];
    for await (const event of stream) {
      events.push(event);
    }
    return events;
  }
  await assertContractCase("baseline 22.2: FakeProvider scripts deltas, tools, and token usage", async () => {
    const clock = new FakeClock();
    const provider = new FakeProvider({
      clock,
      scripts: [
        [
          { kind: "emit", event: { type: "delta", text: "hello" } },
          {
            kind: "emit",
            event: {
              type: "tool_call",
              id: "tool-1",
              name: "read_file",
              arguments: { path: "README.md" },
            },
          },
          {
            kind: "emit",
            event: {
              type: "usage",
              inputTokens: 12,
              outputTokens: 3,
            },
          },
        ],
      ],
    });
    const request = {
      model: "fake-model",
      messages: [{ role: "user", text: "hi" }],
    };

    const events = await collect(provider.stream(request));

    assert.deepEqual(events, [
      { type: "delta", text: "hello" },
      {
        type: "tool_call",
        id: "tool-1",
        name: "read_file",
        arguments: { path: "README.md" },
      },
      { type: "usage", inputTokens: 12, outputTokens: 3 },
    ]);
    assert.deepEqual(provider.requests, [request]);
    assert.equal(provider.queuedScripts, 0);
    await assert.rejects(

      async () => collect(provider.stream(request)),
      ScriptExhaustedError,
    );
  });

  await assertContractCase("baseline 22.2: FakeProvider scripts duplicates and missing usage honestly", async () => {
    const provider = new FakeProvider({
      clock: new FakeClock(),
      scripts: [
        [
          { kind: "emit", event: { type: "delta", text: "once" } },
          { kind: "duplicate" },
        ],
      ],
    });

    const events = await collect(provider.stream({ requestId: "duplicate" }));

    assert.deepEqual(events, [
      { type: "delta", text: "once" },
      { type: "delta", text: "once" },
    ]);
    assert.equal(
      events.some((event) => event.type === "usage"),
      false,
      "omitted usage must stay omitted rather than becoming zero",
    );
  });

  await assertContractCase("baseline 22.2: FakeProvider waits only on FakeClock and can disconnect mid-stream", async () => {
    const clock = new FakeClock();
    const provider = new FakeProvider({
      clock,
      scripts: [
        [
          { kind: "emit", event: { type: "delta", text: "before" } },
          { kind: "wait", durationMs: 25 },
          { kind: "disconnect", message: "connection reset" },
        ],
      ],
    });
    const stream = provider.stream({ requestId: "disconnect" });

    assert.deepEqual(await stream.next(), {
      done: false,
      value: { type: "delta", text: "before" },
    });
    const pending = stream.next();
    assert.equal(clock.pendingSleeps, 1);

    clock.advanceBy(25);
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof ScriptedFault);
      assert.equal(error.code, "PROVIDER_DISCONNECTED");
      assert.equal(error.retryable, true);
      assert.equal(error.outcomeKnown, false);
      return true;
    });
  });

  await assertContractCase("baseline 22.2: FakeProvider cancellation does not require real time", async () => {
    const clock = new FakeClock();
    const provider = new FakeProvider({
      clock,
      scripts: [[{ kind: "wait", durationMs: 100 }]],
    });
    const controller = new AbortController();
    const pending = provider
      .stream({ requestId: "cancel" }, { signal: controller.signal })
      .next();

    controller.abort("stop requested");

    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof FakeCancellationError);
      assert.equal(error.reason, "stop requested");
      return true;
    });
    assert.equal(clock.pendingSleeps, 0);
  });
}
