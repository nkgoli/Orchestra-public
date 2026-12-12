import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { LocalProjectCheckRunner } from "../../../../dist/infrastructure/runtime/local-project-check-runner.js";
import { parseProjectCheckSettings } from "../../../../dist/domain/project-checks.js";

const commands = ["setup", "lint", "types", "build"].map(name => ({
  name, command: name, ...(name === "types" ? { parallelWithPrevious: true } : {}),
}));

export async function verifyContract() {
  await assertContractCase("check settings retain opt-in links and reject a first link or an ambiguous flag", async () => {
    const parse = commands => parseProjectCheckSettings({ commands, holdMerge: true });
    assert.deepEqual(parse(commands).commands, commands);
    assert.throws(() => parse(commands.slice(2)));
    assert.throws(() => parse([commands[0], { ...commands[1], parallelWithPrevious: "true" }]));
  });

  for (const fail of [false, true]) await assertContractCase("check group drains before next step or folder release, failure = " + fail, async t => {
    const root = await mkdtemp(join(tmpdir(), "parallel-checks-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const started = new Map(), receipts = new Set(), finished = [];
    const runner = new LocalProjectCheckRunner({
      folders: { withCheckFolder: async (_, run) => {
        const results = await run(root);
        assert.deepEqual(finished, ["setup", "types", "lint", ...(fail ? [] : ["build"])]);
        return results;
      } },
      launcher: async () => ({ command, receiptPath }) => {
        const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
        receipts.add(receiptPath);
        started.set(command, (code) => { finished.push(command); child.emit("exit", code); });
        if (command === "setup" || command === "build") setImmediate(() => started.get(command)(0));
        else if (started.has("lint") && started.has("types")) {
          assert.deepEqual(finished, ["setup"]);
          setImmediate(() => {
            started.get("types")(fail ? 1 : 0);
            setImmediate(() => started.get("lint")(0));
          });
        }
        return { child, stop: async () => {} };
      },
      parentEnvironment: {}, receiptRoot: root,
    });
    const results = await runner.run({ runId: "check", timeoutMs: 2000, commands });
    assert.deepEqual(results.map(row => row.name), commands.map(row => row.name));
    assert.deepEqual(results.map(row => row.status), ["passed", "passed", ...(fail ? ["failed", "skipped"] : ["passed", "passed"])]);
    assert.equal(receipts.size, fail ? 3 : 4);
  });
}
