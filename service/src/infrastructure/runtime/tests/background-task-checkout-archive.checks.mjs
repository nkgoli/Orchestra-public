/** Optional checkout cleanup must not own foreground execution or the HTTP event loop. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { watch } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { BackgroundTaskCheckoutArchive } from "../../../../dist/infrastructure/runtime/background-task-checkout-archive.js";
import { TaskCheckoutArchive } from "../../../../dist/infrastructure/runtime/task-checkout-archive.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const ID = createHash("sha256").update("background-checkout").digest("hex");
const NOW = "2026-10-25T06:00:00.000Z";
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function protocolWorker() {
  const worker = new EventEmitter(), sent = []; let exited = false;
  worker.postMessage = message => { sent.push(message); worker.emit("parentReply", message); };
  worker.unref = () => {};
  worker.exit = (code = 0) => { if (!exited) { exited = true; worker.emit("exit", code); } };
  worker.terminate = async () => { worker.exit(1); return 1; };
  worker.request = message => { worker.emit("message", message); };
  worker.reply = (id, index = 0) => {
    const existing = sent.filter(message => message.id === id)[index];
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise(done => {
      const observe = () => {
        const received = sent.filter(message => message.id === id)[index];
        if (received !== undefined) { worker.removeListener("parentReply", observe); done(received); }
      };
      worker.on("parentReply", observe);
    });
  };
  return worker;
}
async function fixture(body) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-background-archive-"));
  const sourceRoot = join(root, "workspaces", "@saved"), archiveRoot = join(root, "private");
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(join(sourceRoot, "dirty.txt"), "uncommitted and ignored bytes\n");
  const timers = new Set(), exits = [];
  const launchWorker = (source, options) => {
    const worker = new Worker(source, options);
    exits.push(new Promise(done => worker.once("exit", done)));
    return worker;
  };
  const configuration = { root: archiveRoot, now: () => NOW, createId: () => "fixture", stopTimeoutMs: () => 30_000,
    launch: launchWorker, schedule: run => { timers.add(run); return run; }, unschedule: run => { timers.delete(run); } };
  // Production deliberately unrefs optional workers. The fixture owns a message
  // port to keep its test process alive without a wall-clock wait or real timer.
  const keepAlive = new MessageChannel(); keepAlive.port1.on("message", () => {});
  try { await body({ root, sourceRoot, archiveRoot, configuration, launchWorker, timers, exits, input: { id: ID, sourceRoot } }); }
  finally {
    for (const run of timers) run();
    await Promise.all(exits);
    keepAlive.port1.close(); keepAlive.port2.close();
    assert.equal(resolve(root), root); assert.match(relative(tmpdir(), root), /^orchestra-background-archive-[^\\/]+$/u);
    await rm(root, { recursive: true, force: true });
  }
}

export async function verifyContract() {
  await assertContractCase("FR-GIT-004/NFR-SEC-001: isolated incoming-link inspection never follows external links or grants source mutations", async () => {
    await fixture(async ({ configuration, root, sourceRoot, archiveRoot, input }) => {
      const external = join(root, "external"), project = join(root, "workspaces");
      await mkdir(external);
      await writeFile(join(external, "keep.txt"), "external saved bytes");
      await symlink(sourceRoot, join(external, "not-scanned"), "junction");
      await symlink(external, join(project, "outward"), "junction");
      let mutations = 0;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        withMutation: async () => { mutations++; throw new Error("inspection cannot mutate"); } });
      await archive.assertNoIncomingLinks(input, project, new AbortController().signal);
      await assert.rejects(lstat(archiveRoot), { code: "ENOENT" });
      await symlink(sourceRoot, join(project, "incoming"), "junction");
      await assert.rejects(archive.assertNoIncomingLinks(input, project, new AbortController().signal),
        { code: "TASK_CHECKOUT_ARCHIVE_REFERENCED" });
      assert.equal(mutations, 0);
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
      assert.equal(await readFile(join(external, "keep.txt"), "utf8"), "external saved bytes");
    });
  });

  await assertContractCase("NFR-PERF-001/NFR-REL-001: a stalled metadata-only worker releases cancellation and cannot obtain a source-write lease", async () => {
    await fixture(async ({ configuration, input, root, sourceRoot }) => {
      const worker = protocolWorker(), controller = new AbortController();
      let mutations = 0, launched;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        launch: (_source, options) => { launched = options.workerData; return worker; },
        withMutation: async () => { mutations++; } });
      const operation = archive.assertNoIncomingLinks(input, join(root, "workspaces"), controller.signal);
      const rejected = assert.rejects(operation, { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      assert.equal(launched.inspectLinksFrom, join(root, "workspaces"));
      await new Promise(done => setImmediate(done));
      worker.request({ type: "enter", id: 1, value: sourceRoot });
      await rejected;
      worker.exit();
      assert.equal(mutations, 0);
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-PERF-001/FR-GIT-004: isolated worker preserves and restores dirty saved files under the parent custody fence", async () => {
    await fixture(async ({ configuration, sourceRoot, input }) => {
      let entered = 0, released = 0, validation = 0;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        withMutation: async (_root, action) => { entered++; try { return await action(); } finally { released++; } } });
      await archive.archive(input, async () => { validation++; }, new AbortController().signal);
      assert.equal(entered, 1); assert.equal(released, 1); assert.ok(validation >= 3);
      await assert.rejects(lstat(sourceRoot), { code: "ENOENT" });
      assert.equal(await new TaskCheckoutArchive(configuration).restore(input), true);
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-REL-001: a stalled preparation validator is preempted without waiting for its callback or deleting source", async () => {
    await fixture(async ({ configuration, sourceRoot, input }) => {
      const entered = deferred(), controller = new AbortController();
      const operation = new BackgroundTaskCheckoutArchive(configuration).archive(input,
        async () => { entered.resolve(); await new Promise(() => {}); }, controller.signal);
      const rejected = assert.rejects(operation, { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      await entered.promise; controller.abort(); await rejected;
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("FR-GIT-004/NFR-REL-001: cancellation during detached validation releases custody with exact archived bytes ready for reuse", async () => {
    await fixture(async ({ configuration, sourceRoot, input }) => {
      const detached = deferred(), controller = new AbortController(); let entered = 0, released = 0;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        withMutation: async (_root, action) => { entered++; try { return await action(); } finally { released++; } } });
      const operation = archive.archive(input, async () => {
        try { await lstat(sourceRoot); }
        catch (error) { if (error.code !== "ENOENT") throw error; detached.resolve(); await new Promise(() => {}); }
      }, controller.signal);
      const rejected = assert.rejects(operation, { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      await detached.promise; controller.abort(); await rejected;
      assert.equal(entered, 1); assert.equal(released, 1);
      assert.equal(await new TaskCheckoutArchive(configuration).restore(input), true);
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-PERF-001: a queued physical lease which never starts cannot hold cancelled preparation", async () => {
    await fixture(async ({ configuration, input, sourceRoot }) => {
      const queued = deferred(), controller = new AbortController(); let pendingAction;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        withMutation: async (_root, action) => { pendingAction = action; queued.resolve(); await new Promise(() => {}); } });
      const rejected = assert.rejects(archive.archive(input, async () => {}, controller.signal), { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      await queued.promise; controller.abort(); await rejected;
      // A previously queued callback can arrive after cancellation without
      // granting custody or issuing a message to the dead worker.
      await pendingAction();
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("FR-GIT-004/NFR-REL-001: duplicate enters and unrelated leaves cannot replace or release exact physical custody", async () => {
    await fixture(async ({ configuration, input, sourceRoot }) => {
      const worker = protocolWorker(), queued = deferred(), grant = deferred(), leaving = deferred(), complete = deferred();
      let entered = 0, released = 0;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration, launch: () => worker,
        withMutation: async (_root, action) => {
          entered++; queued.resolve(); await grant.promise;
          try { await action(); } finally { leaving.resolve(); await complete.promise; released++; }
        } });
      const operation = archive.archive(input, async () => {}, new AbortController().signal);
      worker.request({ type: "enter", id: 1, value: sourceRoot }); await queued.promise;
      worker.request({ type: "enter", id: 2, value: sourceRoot });
      worker.request({ type: "enter", id: 1, value: sourceRoot });
      assert.equal((await worker.reply(2)).ok, false);
      assert.equal((await worker.reply(1)).ok, false);
      assert.equal(entered, 1);
      grant.resolve(); assert.deepEqual(await worker.reply(1, 1), { id: 1, ok: true, value: 1 });
      worker.request({ type: "leave", id: 999 });
      assert.equal((await worker.reply(999)).ok, false);
      const quarantine = join(resolve(sourceRoot, ".."), `.orchestra-checkout-archive-${ID}-fixture`);
      worker.request({ type: "effect", id: 3, value: { operation: "rename", from: sourceRoot, to: quarantine } });
      assert.equal((await worker.reply(3)).ok, true, "unknown leave must not revoke the actual lease");
      worker.request({ type: "leave", id: 1 }); await leaving.promise;
      worker.request({ type: "enter", id: 4, value: sourceRoot });
      assert.equal((await worker.reply(4)).ok, false, "parent callback must finish before another lease can enter");
      worker.request({ type: "effect", id: 5, value: { operation: "rename", from: quarantine, to: sourceRoot } });
      assert.equal((await worker.reply(5)).ok, false, "a leaving lease cannot issue additional source effects");
      complete.resolve();
      await new Promise(done => setImmediate(done));
      worker.request({ type: "enter", id: 6, value: sourceRoot });
      assert.equal((await worker.reply(6)).ok, true, "completed custody permits a later legitimate lease");
      worker.request({ type: "leave", id: 1 });
      assert.equal((await worker.reply(1, 2)).ok, false);
      worker.request({ type: "effect", id: 7, value: { operation: "rename", from: quarantine, to: sourceRoot } });
      assert.equal((await worker.reply(7)).ok, true, "old lease identity cannot revoke newer custody");
      worker.request({ type: "leave", id: 6 });
      worker.request({ type: "result", ok: true }); worker.exit(); await operation;
      assert.equal(entered, 2); assert.equal(released, 2);
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-REL-001/FR-GIT-004: cancellation denies late validator and resolver grants and drains only already granted custody", async () => {
    await fixture(async ({ configuration, input, sourceRoot }) => {
      const worker = protocolWorker(), controller = new AbortController(), validating = deferred(), resolving = deferred();
      const validation = deferred(), resolution = deferred(), leaving = deferred(), complete = deferred(); let settled = false;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration, launch: () => worker,
        resolveSourceRoot: async value => { resolving.resolve(); await resolution.promise; return value; },
        withMutation: async (_root, action) => { try { await action(); } finally { leaving.resolve(); await complete.promise; } } });
      const operation = archive.archive(input, async () => { validating.resolve(); await validation.promise; }, controller.signal);
      const rejected = assert.rejects(operation, { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" }).then(() => { settled = true; });
      worker.request({ type: "enter", id: 1, value: sourceRoot }); assert.equal((await worker.reply(1)).ok, true);
      worker.request({ type: "validate", id: 2 }); worker.request({ type: "resolve", id: 3, value: sourceRoot });
      await Promise.all([validating.promise, resolving.promise]); controller.abort(); await leaving.promise;
      await new Promise(done => setImmediate(done)); assert.equal(settled, false, "granted parent callback still owns physical custody");
      validation.resolve(); resolution.resolve();
      assert.deepEqual(await worker.reply(2), { id: 2, ok: false });
      assert.deepEqual(await worker.reply(3), { id: 3, ok: false });
      worker.request({ type: "effect", id: 4, value: { operation: "rename", from: sourceRoot,
        to: join(resolve(sourceRoot, ".."), `.orchestra-checkout-archive-${ID}-fixture`) } });
      assert.equal((await worker.reply(4)).ok, false);
      complete.resolve(); await rejected;
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-REL-001: repeated malformed worker messages schedule only one bounded stop", async () => {
    await fixture(async ({ configuration, input, timers }) => {
      const worker = protocolWorker();
      const rejected = assert.rejects(new BackgroundTaskCheckoutArchive({ ...configuration, launch: () => worker })
        .archive(input, async () => {}, new AbortController().signal), { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      worker.request(null); worker.request({}); worker.request({ type: "enter" });
      await rejected; assert.equal(timers.size, 1);
      worker.exit(); assert.equal(timers.size, 0);
    });
  });

  await assertContractCase("NFR-PERF-001: worker CPU cannot stall foreground callbacks and read-only preparation can be terminated", async () => {
    await fixture(async ({ configuration, input, sourceRoot, launchWorker }) => {
      const online = deferred(), controller = new AbortController();
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        launch: (_source, options) => {
          const worker = launchWorker('const {parentPort}=require("node:worker_threads"); parentPort.postMessage({type:"validate",id:1}); for(;;) {}', { ...options, eval: true });
          worker.on("message", message => { if (message.type === "validate") online.resolve(); });
          return worker;
        } });
      const rejected = assert.rejects(archive.archive(input, async () => {}, controller.signal), { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      await online.promise;
      let turns = 0;
      for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(() => { turns++; done(); }));
      assert.equal(turns, 5); controller.abort(); await rejected;
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-REL-001: worker crash is a bounded maintenance failure and cannot mutate retained source", async () => {
    await fixture(async ({ configuration, input, sourceRoot, launchWorker }) => {
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        launch: (_source, options) => launchWorker('throw new Error("sensitive worker detail")', { ...options, eval: true }) });
      await assert.rejects(archive.archive(input, async () => {}, new AbortController().signal),
        { code: "TASK_CHECKOUT_ARCHIVE_WORKER_FAILED", message: "TASK_CHECKOUT_ARCHIVE_WORKER_FAILED" });
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-PERF-001: a worker stuck after acquiring custody releases foreground reuse and cannot issue late source effects", async () => {
    await fixture(async ({ configuration, input, sourceRoot, launchWorker }) => {
      const working = deferred(), controller = new AbortController(); let released = false;
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        withMutation: async (_root, action) => { try { return await action(); } finally { released = true; } },
        launch: (_source, options) => {
          const worker = launchWorker(`const{parentPort,workerData}=require("node:worker_threads");
            parentPort.on("message",message=>{if(message.id===1&&message.ok){parentPort.postMessage({type:"validate",id:2});for(;;){}}});
            parentPort.postMessage({type:"enter",id:1,value:workerData.input.sourceRoot});`, { ...options, eval: true });
          worker.on("message", message => { if (message.id === 2) working.resolve(); });
          return worker;
        } });
      const rejected = assert.rejects(archive.archive(input, async () => {}, controller.signal), { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
      await working.promise; controller.abort(); await rejected;
      assert.equal(released, true);
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("FR-GIT-004/NFR-SEC-001: parent refuses a worker source mutation outside its exact quarantine custody", async () => {
    await fixture(async ({ configuration, input, sourceRoot, launchWorker }) => {
      const archive = new BackgroundTaskCheckoutArchive({ ...configuration,
        launch: (_source, options) => launchWorker(`const{parentPort,workerData}=require("node:worker_threads");const{join}=require("node:path");
          parentPort.on("message",message=>{if(message.id===1&&message.ok)parentPort.postMessage({type:"effect",id:2,value:{operation:"unlink",from:join(workerData.input.sourceRoot,"dirty.txt")}});
          else if(message.id===2){parentPort.postMessage({type:"result",ok:false});parentPort.close();}});
          parentPort.postMessage({type:"enter",id:1,value:workerData.input.sourceRoot});`, { ...options, eval: true }) });
      await assert.rejects(archive.archive(input, async () => {}, new AbortController().signal), { code: "TASK_CHECKOUT_ARCHIVE_WORKER_FAILED" });
      assert.equal(await readFile(join(sourceRoot, "dirty.txt"), "utf8"), "uncommitted and ignored bytes\n");
    });
  });

  await assertContractCase("NFR-REL-001: regular cancellation leaves source usable while private capture finally removes its owned temporary bytes", async () => {
    await fixture(async ({ root, configuration, input, sourceRoot, archiveRoot, exits }) => {
      await writeFile(join(sourceRoot, "large.bin"), randomBytes(16 * 1024 * 1024));
      const writing = deferred(), controller = new AbortController();
      const watcher = watch(root, { recursive: true }, (_event, name) => {
        if (name?.toString().endsWith(".writing") && name.toString().includes("objects")) { controller.abort(); writing.resolve(); }
      });
      try {
        const rejected = assert.rejects(new BackgroundTaskCheckoutArchive(configuration).archive(input, async () => {}, controller.signal), { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
        await writing.promise; await rejected;
        assert.equal((await lstat(join(sourceRoot, "large.bin"))).size, 16 * 1024 * 1024);
        // No force-stop or timer advancement: ordinary cooperative cancellation
        // must finish its small private cleanup on its own.
        await Promise.all(exits);
        const { readdir } = await import("node:fs/promises");
        for (const prefix of await readdir(join(archiveRoot, "objects"))) {
          assert.equal((await readdir(join(archiveRoot, "objects", prefix))).some(name => name.endsWith(".writing")), false);
        }
      } finally { watcher.close(); }
    });
  });

  await assertContractCase("NFR-REL-001: pre-cancelled maintenance never starts a worker", async () => {
    const controller = new AbortController(); controller.abort(); let launched = false;
    const archive = new BackgroundTaskCheckoutArchive({ root: resolve("private"), now: () => NOW, createId: () => "fixture", stopTimeoutMs: () => 30_000,
      launch: () => { launched = true; throw new Error("must not run"); } });
    await assert.rejects(archive.archive({ id: ID, sourceRoot: resolve("@unused") }, async () => {}, controller.signal), { code: "TASK_CHECKOUT_ARCHIVE_ABORTED" });
    assert.equal(launched, false);
  });
}
