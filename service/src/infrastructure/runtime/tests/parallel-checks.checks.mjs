import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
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
    const scoped = fileScope => parse([{ ...commands[0], fileScope }]);
    const valid = { feature: "Deck", inputs: ["src/deck.js", "test/deck.js"] };
    assert.deepEqual(scoped(valid).commands[0].fileScope, valid);
    for (const inputs of [[], [".."], ["."], ["/absolute"], ["C:/outside.js"], ["folder/*.js"], ["x.js", "X.js"], [".git/HEAD"], ["a//b"], ["dir/../x.js"]]) {
      assert.throws(() => scoped({ ...valid, inputs }), /SCOPE_INVALID/u);
    }
    assert.throws(() => scoped({ ...valid, feature: " " }), /SCOPE_INVALID/u);
    assert.throws(() => parse([commands[0], { ...commands[1], parallelWithPrevious: "true" }]));
    for (const after of [["lint"], ["build"], ["missing"], ["setup", "setup"], [0], "setup", null]) {
      assert.throws(() => parse([commands[0], { ...commands[1], after }, commands[3]]));
    }
    assert.throws(() => parse([commands[0], { ...commands[2], after: [] }]));
    assert.deepEqual(parse([commands[0], { ...commands[1], after: [] }, { ...commands[3], after: ["lint"] }])
      .commands[2].after, ["lint"]);
  });

  await assertContractCase("incremental checks match a fresh suite across feature changes, global edits, failures and uncertain inputs", async t => {
    const root = await mkdtemp(join(tmpdir(), "feature-checks-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Each of these is declared by just one feature. Its name still makes it global.
    const globalInputs = ["package-lock.json", "src/shared.ts", "common.js", "app.configs.json", "settings.gradle.kts",
      "setup.py", "appsettings.json", "server/appsettings.Development.json", "src/sharedUtils.ts", "src/appSettings.js",
      "client/runtimeConfiguration.ts", "services/application.properties", "server/setup.cfg", "build.sbt"];
    const files = new Map(["boat.js", "tilt.js", "audio.js", "dock.js", "water.js", "vite.config.ts",
      ...globalInputs, "unclaimed.js"].map(path => [path, "original"]));
    const check = (name, feature, inputs, after = []) => ({ name, command: name, after, fileScope: { feature, inputs } });
    const commands = [
      check("Sail", "Boat", ["boat.js", "water.js", "vite.config.ts"]),
      check("Tilt", "Boat", ["tilt.js"]),
      check("Sound", "Audio", ["audio.js", ...globalInputs]),
      check("Dock", "Pier", ["dock.js", "water.js"]),
      check("Launch", "Launch", ["dock.js"], ["Sail"]),
    ];
    let generation = 1, sequence = 0, available = true, inventoryError = false, dirtyAfterRun = false;
    const launches = [];
    const runner = () => new LocalProjectCheckRunner({
      folders: { withCheckFolder: async (_, run) => {
        let visits = 0;
        return run(root, available ? {
          files: async () => {
            if (inventoryError) throw new Error("inventory unavailable");
            return [...files].map(([path, text]) => ({ path, mode: "100644", objectId: createHash("sha256").update(text).digest("hex") }));
          },
          unchanged: async () => !dirtyAfterRun || ++visits === 1,
        } : undefined);
      } },
      launcher: async () => ({ command }) => {
        launches.push(command);
        const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
        const inputs = commands.find(row => row.command === command).fileScope.inputs;
        setImmediate(() => child.emit("exit", inputs.every(path => files.has(path) && files.get(path) !== "fault") ? 0 : 1));
        return { child, stop: async () => {} };
      },
      parentEnvironment: {}, receiptRoot: root,
    });
    const incremental = runner();
    async function compare(expected, overrides = {}) {
      const request = { runId: "test-" + ++sequence, projectId: "project", repositoryId: "repo", repositoryGeneration: generation,
        commands, timeoutMs: 2000, ...overrides };
      launches.length = 0;
      const selected = await incremental.run(request);
      assert.deepEqual([...launches].sort(), [...expected].sort());
      assert.deepEqual(selected.filter(row => row.reasonCode === "PROJECT_CHECKS_INPUTS_UNCHANGED").map(row => row.name),
        selected.filter(row => !launches.includes(row.name) && row.status !== "skipped").map(row => row.name));
      const full = await runner().run({ ...request, runId: request.runId + "-full" });
      assert.deepEqual(selected.map(row => row.status), full.map(row => row.status));
      return selected;
    }
    const all = commands.map(row => row.name);
    await compare(all);
    files.set("audio.js", "quiet");
    await compare(["Sound"]);
    files.set("boat.js", "heading");
    await compare(["Sail", "Tilt", "Launch"]);
    for (const path of ["water.js", "vite.config.ts", ...globalInputs, "unclaimed.js", "new.js"]) {
      files.set(path, "changed");
      await compare(all);
    }
    files.delete("new.js");
    await compare(all);
    files.set("boat.js", "fault");
    const failure = await compare(["Sail", "Tilt"]);
    assert.equal(failure[0].status, "failed");
    assert.equal(failure[4].status, "skipped");
    files.set("boat.js", "fixed");
    await compare(all);
    generation++;
    await compare(all);
    await compare(all, { timeoutMs: 4000 });
    await compare(all);
    available = false;
    await compare(all);
    available = true;
    await compare(all);
    inventoryError = true;
    await compare(all);
    inventoryError = false;
    await compare(all);
    dirtyAfterRun = true;
    files.set("audio.js", "changed");
    const uncertain = await incremental.run({ runId: "uncertain", projectId: "project", repositoryId: "repo",
      repositoryGeneration: generation, commands, timeoutMs: 2000 });
    assert.equal(uncertain[0].reasonCode, "PROJECT_CHECKS_INPUTS_UNCONFIRMED");
    assert.equal(uncertain[0].status, "error");
    dirtyAfterRun = false;
    await compare(all);
    files.delete("audio.js");
    assert.equal((await compare(all))[2].status, "failed");
    files.set("audio.js", "restored");
    await compare(all);
    await compare(all, { commands: commands.map(({ fileScope, ...entry }) => entry) });
  });

  for (const fail of [false, true]) await assertContractCase("only declared predecessors gate a branch, failure = " + fail, async t => {
    const root = await mkdtemp(join(tmpdir(), "scheduled-checks-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const events = [];
    const graph = [
      { name: "install" }, { name: "audit", after: [] },
      { name: "build", after: ["install"] }, { name: "lint", parallelWithPrevious: true },
      { name: "preview", after: ["build"] }, { name: "report", after: ["preview", "audit"] },
      { name: "independent", after: ["audit"] }, { name: "all" },
    ].map(row => ({ ...row, command: row.name }));
    const releaseAudit = Promise.withResolvers();
    const runner = new LocalProjectCheckRunner({
      folders: { withCheckFolder: async (_, run) => run(root) },
      launcher: async () => ({ command }) => {
        const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
        events.push("start " + command);
        const finish = () => {
          events.push("end " + command);
          child.emit("exit", command === "build" && fail ? 1 : 0);
        };
        if (command === "audit") releaseAudit.promise.then(finish);
        else setImmediate(() => {
          finish();
          if (command === (fail ? "build" : "preview")) releaseAudit.resolve();
        });
        return { child, stop: async () => {} };
      },
      parentEnvironment: {}, receiptRoot: root,
    });
    const results = await runner.run({ runId: "check", timeoutMs: 2000, commands: graph });
    const before = (first, second) => assert.ok(events.includes(first) && events.indexOf(first) < events.indexOf(second), events.join(", "));
    assert.deepEqual(results.map(row => row.name), graph.map(row => row.name));
    assert.deepEqual(results.map(row => row.status), fail
      ? ["passed", "passed", "failed", "passed", "skipped", "skipped", "passed", "skipped"]
      : graph.map(() => "passed"));
    before("end install", "start build");
    before("end install", "start lint");
    before("end build", "end audit");
    before("end audit", "start independent");
    if (!fail) {
      before("end build", "start preview");
      before("end preview", "end audit");
      before("end audit", "start report");
      before("end report", "start all");
      before("end independent", "start all");
    }
  });

  await assertContractCase("a failed first check does not block an independent branch or cause a failed step to repeat", async t => {
    const root = await mkdtemp(join(tmpdir(), "scheduled-checks-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const started = [];
    const runner = new LocalProjectCheckRunner({
      folders: { withCheckFolder: async (_, run) => run(root) },
      launcher: async () => ({ command }) => {
        started.push(command);
        const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
        setImmediate(() => child.emit("exit", command === "broken" ? 1 : 0));
        return { child, stop: async () => {} };
      },
      parentEnvironment: {}, receiptRoot: root,
    });
    const graph = [{ name: "broken" }, { name: "stop" }, { name: "inspect", after: [] },
      { name: "report", after: ["inspect"] }, { name: "barrier" }].map(row => ({ ...row, command: row.name }));
    const results = await runner.run({ runId: "check", timeoutMs: 2000, commands: graph });
    assert.deepEqual(results.map(row => row.status), ["failed", "skipped", "passed", "passed", "skipped"]);
    assert.deepEqual(started.sort(), ["broken", "inspect", "report"]);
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
