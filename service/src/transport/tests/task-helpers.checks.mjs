import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalTaskHelperWorkspace } from "../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { DEFAULT_ENGINEERING_STANDARDS } from "../../../dist/domain/project-checks.js";
import { TaskHelpers, SubagentTurnSlots } from "../../../dist/application/index.js";
import { buildHttpServer, registerTaskHelperRoutes } from "../../../dist/transport/index.js";
import { technicalCollaborationToolResult } from "../../../../integrations/acp/managed-runtime/technical-collaboration.mjs";

const ownerId = "alice.sub-0123456789ab";
const start = { action: "start", key: "risk", nativeFallback: "unavailable", questions: ["Check layout", "Check keyboard"] };
const collect = { action: "collect", key: "risk" };
async function fixture(t, analyze, limit = 3, recruitment, assertBudget) {
  const slots = new SubagentTurnSlots({ limit });
  const helpers = new TaskHelpers(slots, analyze, recruitment, assertBudget);
  const controller = new AbortController();
  const state = { lifecycle: "IN_PROGRESS", enabled: true };
  const packet = { attemptId: "attempt", agentId: ownerId, helperBindingDigest: "digest",
    task: { engineering: recruitment?.engineering, scope: { projectId: "project" }, workItemId: "task", executionContract: recruitment?.contract } };
  const server = await buildHttpServer({
    authenticator: { authenticate: async request => ({ status: "authenticated", subject: {
      tenantId: "local", subjectId: "owner", method: request.authorizationHeader ? "agentAttempt" : "localSession",
    } }) },
    requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
    registerRoutes(instance) {
      registerTaskHelperRoutes(instance, {
        helpers, timeoutMs: () => 5000,
        tasks: { validate: async () => state },
        bridge: { captureExecutionSession: () => ({ packet, revoked: controller.signal, helperWorkspace: recruitment?.workspace,
          assertCurrent: () => controller.signal.throwIfAborted() }) },
        active: async () => state.enabled ? { projectRevision: 4, profiles: recruitment?.profiles } : undefined,
      });
    },
  });
  t.after(async () => { controller.abort(); slots.close(); await server.close(); });
  const send = (payload, auth = true) => server.inject({ method: "POST", url: "/agent/v1/task/helpers",
    headers: auth ? { authorization: "Bearer owner" } : {}, payload });
  return { send, state, slots, controller };
}


async function implementation(t, execute, limit = 3) {
  const base = await mkdtemp(join(tmpdir(), "orchestra-recruit-"));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(base, "checkout"), scratch = join(base, "scratch"), staging = join(base, "staging");
  const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, windowsHide: true });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(scratch);
  git("init", "-q");
  await writeFile(join(root, "src/a.ts"), "const value = 1;\n");
  await writeFile(join(root, "private.txt"), "not selected");
  git("add", "src/a.ts", "private.txt");
  const contract = { action: "work", git: { ownedPaths: ["src"] } };
  const profiles = [{ id: "editor", name: "Editor", runtime: "claude-code-cli", specialty: "designer" },
    { id: "general", name: "General", runtime: "claude-code-cli" },
    { id: "alice", name: "Alice", runtime: "codex-cli" },
    { id: "reader", name: "Reader", runtime: "codex-cli", specialty: "reviewer" }];
  const f = await fixture(t, () => assert.fail("wrong runtime"), limit, { execute, profiles, contract,
    engineering: { ...DEFAULT_ENGINEERING_STANDARDS, documentation: false },
    workspace: async () => ({ root, scratch }), timeoutMs: () => 15000,
    workspaces: new LocalTaskHelperWorkspace(staging, () => ({ file: 65536, total: 262144, gitMs: 10000 })) });
  return { ...f, root, scratch, staging, git, profiles, contract };
}
const edit = { id: "edit", instructions: "Change A.", mode: "implement", paths: ["src/a.ts"] };
const second = { ...edit, id: "second", instructions: "Create B.", paths: ["src/b.ts"] };
const inspect = { ...edit, id: "read", mode: "investigate", after: ["edit"] };
const recruit = jobs => ({ action: "start", key: start.key, nativeFallback: "atCapacity", jobs });

export async function verifyContract() {
  await assertContractCase("a project budget refusal leaves helper admission unused and never hides completed work", async t => {
    let reached = true, checks = 0, calls = 0;
    const f = await fixture(t, async () => { calls++; return { answer: "done" }; }, 3, undefined, async (projectId, taskId) => {
      checks++;
      assert.equal(projectId, "project");
      assert.equal(taskId, "task");
      if (reached) throw new Error("PROJECT_BUDGET_REACHED");
    });
    assert.deepEqual((await f.send(start)).json(), { status: "refused", reason: "PROJECT_BUDGET_REACHED" });
    assert.equal(calls, 0);
    reached = false;
    assert.equal((await f.send(start)).json().status, "started");
    reached = true;
    assert.equal((await f.send(start)).json().status, "started");
    assert.equal((await f.send(collect)).json().results.length, 2);
    assert.equal(calls, 2);
    assert.equal(checks, 2);
  });
  await assertContractCase("native helpers come first without spending a slot, and a lost reply cannot send work back to native", async t => {
    let calls = 0;
    const f = await fixture(t, async () => { calls++; return { answer: "done" }; });
    const native = { action: "start", key: start.key, questions: start.questions };
    assert.equal((await f.send(native)).json().status, "nativeFirst");
    for (const nativeFallback of ["denied", "uncertain", "failed", "timeout"]) {
      assert.equal((await f.send({ ...native, nativeFallback })).statusCode, 409);
    }
    assert.equal((await f.send(collect)).json().status, "unavailable");
    assert.equal(f.slots.observe("project").running, 0);
    assert.equal(calls, 0);
    assert.equal((await f.send(start)).json().admitted, 2);
    assert.equal((await f.send(native)).json().admitted, 2);
    assert.equal((await f.send(collect)).json().status, "complete");
    assert.equal(calls, 2);
  });
  await assertContractCase("another profile requires a configured specialty or an exact Task request, even on the same provider", async t => {
    const called = [];
    const f = await implementation(t, async input => { called.push(input.profileId); return { answer: "done" }; });
    const general = { ...edit, mode: "investigate", profileId: "general" };
    for (const job of [general, { ...general, requested: true }, { ...general, specialty: "designer" },
      { ...general, profileId: "reader" }, { ...general, profileId: "editor", specialty: "reviewer" },
      { ...general, profileId: "editor" }, { ...edit, specialty: "designer" }]) {
      assert.equal((await f.send(recruit([job]))).statusCode, 409, JSON.stringify(job));
    }
    assert.deepEqual(called, []);
    f.contract.helperProfileIds = ["general"];
    const listed = (await f.send({ action: "profiles" })).json();
    assert.equal(listed.profiles.find(p => p.id === "general").selection, "requested");
    const jobs = [general, { ...general, id: "design", profileId: "editor", specialty: "designer", instructions: "Review the layout." }];
    assert.equal((await f.send({ action: "start", key: start.key, jobs })).json().scheduled, 2);
    assert.deepEqual((await f.send(collect)).json().results.map(job => job.status), ["done", "done"]);
    assert.deepEqual(called.sort(), ["editor", "general"]);
  });
  await assertContractCase("an unavailable owner profile never causes provider substitution", async t => {
    const f = await implementation(t, () => assert.fail("unexpected provider"));
    f.profiles.splice(f.profiles.findIndex(p => p.id === "alice"), 1);
    assert.equal((await f.send(recruit([edit]))).statusCode, 409);
    assert.equal((await f.send(collect)).json().status, "unavailable");
  });
  await assertContractCase("same-profile helpers overlap, inspect prerequisite edits and return patches the owner applies once", async t => {
    const ready = Promise.withResolvers(), reviewed = Promise.withResolvers(), allowSecond = Promise.withResolvers();
    const sessions = [];
    const f = await implementation(t, async input => {
      sessions.push(input);
      assert.equal(input.instructions.includes("creative-3d"), input.mode === "implement");
      assert.doesNotMatch(input.instructions, /notify_completion/u);
      assert.deepEqual(input.engineering, input.mode === "implement" ? { ...DEFAULT_ENGINEERING_STANDARDS, documentation: false } : undefined);
      assert.equal(input.bindingDigest, "digest");
      assert.ok(!input.cwd.includes("checkout"));
      assert.ok(!(await readdir(input.cwd)).includes(".git"));
      await assert.rejects(readFile(join(input.cwd, "private.txt")), { code: "ENOENT" });
      if (input.position === 0) {
        await ready.promise;
        await writeFile(join(input.cwd, "src/a.ts"), "const value = 2;\n");
        await writeFile(join(input.cwd, "unrequested.txt"), "must not escape");
      } else if (input.position === 1) {
        ready.resolve();
        await allowSecond.promise;
        await mkdir(join(input.cwd, "src"), { recursive: true });
        await writeFile(join(input.cwd, "src/b.ts"), "export {};\n");
      } else {
        assert.equal(input.profileId, "alice");
        assert.match(input.instructions, /reply-0/);
        assert.equal(await readFile(join(input.cwd, "src/a.ts"), "utf8"), "const value = 2;\n");
        reviewed.resolve();
      }
      return { answer: "reply-" + input.position };
    });
    Object.assign(f.contract, { artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Show the 3D turtle model in game."] });
    const choices = (await f.send({ action: "profiles" })).json();
    assert.equal(choices.defaultProfileId, "alice");
    assert.equal(choices.nativeFirst, true);
    assert.deepEqual(choices.profiles.map(p => [p.id, p.selection, p.specialty]), [
      ["alice", "owner", undefined], ["editor", "specialist", "designer"], ["reader", "specialist", "reviewer"],
    ]);
    const plan = recruit([edit, second, inspect]);
    assert.equal((await f.send({ action: "start", key: plan.key, jobs: plan.jobs })).json().status, "nativeFirst");
    assert.equal(sessions.length, 0);
    assert.deepEqual((await f.send(plan)).json(), { status: "scheduled", scheduled: 3 });
    assert.deepEqual((await f.send(recruit(plan.jobs.map(job => ({ ...job, profileId: "alice" }))))).json(),
      { status: "scheduled", scheduled: 3 });
    let timer;
    try {
      await Promise.race([reviewed.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("dependent should not wait for the second writer")), 4500);
      })]);
    } finally { clearTimeout(timer); allowSecond.resolve(); }
    const result = (await f.send(collect)).json();
    assert.equal(result.status, "complete");
    assert.deepEqual(result.results.map(item => item.answer), ["reply-0", "reply-1", "reply-2"]);
    assert.equal(sessions.length, 3);
    assert.ok(sessions.every(s => s.profileId === "alice" && s.ownerId === ownerId));
    assert.equal(new Set(sessions.map(s => s.cwd)).size, 3);
    assert.deepEqual(await readdir(f.staging), []);
    assert.equal(await readFile(join(f.root, "src/a.ts"), "utf8"), "const value = 1;\n");
    for (const { patch } of result.results.slice(0, 2)) {
      const file = join(f.scratch, patch.scratchFile);
      const content = await readFile(file);
      assert.equal(createHash("sha256").update(content).digest("hex"), patch.sha256);
      assert.doesNotMatch(content.toString(), /unrequested|private\.txt/);
      f.git("apply", "--check", file);
      f.git("apply", file);
    }
    assert.equal(await readFile(join(f.root, "src/a.ts"), "utf8"), "const value = 2;\n");
    assert.equal(await readFile(join(f.root, "src/b.ts"), "utf8"), "export {};\n");
    assert.deepEqual((await f.send(collect)).json(), result);
  });
  await assertContractCase("identical read-only jobs share evidence only inside their batch and profile", async t => {
    const calls = [];
    const f = await implementation(t, async input => {
      calls.push(input.profileId);
      return { answer: "checked by " + input.profileId };
    });
    const first = { ...inspect, after: [] };
    const jobs = [first, { ...first, id: "second" },
      { ...first, id: "review", profileId: "reader", specialty: "reviewer" }];
    assert.equal((await f.send(recruit(jobs))).json().status, "scheduled");
    const { results } = (await f.send(collect)).json();
    assert.deepEqual(calls.sort(), ["alice", "reader"]);
    assert.equal(results[1].reusedFrom, first.id);
    assert.equal(results[1].answer, results[0].answer);
    assert.equal(results[2].reusedFrom, undefined);
  });
  await assertContractCase("isolated alternatives compare identical inputs without writing to the owner's checkout", async t => {
    const f = await implementation(t, async input => {
      assert.match(input.instructions, /Compare render time/u);
      assert.equal(await readFile(join(input.cwd, "src/a.ts"), "utf8"), "const value = 1;\n");
      await writeFile(join(input.cwd, "src/a.ts"), "const value = " + (2 + input.position) + ";\n");
      return { answer: "candidate-" + input.position };
    });
    const alt = { ...second, paths: edit.paths };
    const request = { ...recruit([edit, alt]), compare: "Compare render time" };
    for (const jobs of [[edit], [edit, second], [edit, inspect], [edit, { ...alt, after: ["edit"] }],
      [edit, { ...alt, context: ["private.txt"] }]]) {
      assert.equal((await f.send({ ...request, jobs })).statusCode, 409);
    }
    assert.equal((await f.send(recruit([edit, alt]))).statusCode, 409);
    assert.equal((await f.send(request)).json().status, "scheduled");
    assert.equal((await f.send({ ...request, compare: "Different" })).json().status, "refused");
    const result = (await f.send(collect)).json();
    assert.equal(result.comparison.status, "ready");
    assert.equal(result.results[0].baseline, result.results[1].baseline);
    assert.notEqual(result.results[0].patch.sha256, result.results[1].patch.sha256);
    for (const { patch } of result.results) f.git("apply", "--check", join(f.scratch, patch.scratchFile));
    assert.equal(await readFile(join(f.root, "src/a.ts"), "utf8"), "const value = 1;\n");
    assert.deepEqual(await readdir(f.staging), []);
  });
  await assertContractCase("changed read-only inputs invalidate the comparison", async t => {
    const f = await implementation(t, async input => {
      if (input.position === 0) await writeFile(join(f.root, "private.txt"), "changed");
      await writeFile(join(input.cwd, "src/a.ts"), "updated\n");
      return { answer: "alternative" };
    }, 1);
    const candidate = { ...edit, context: ["private.txt"] };
    const request = { ...recruit([candidate, { ...candidate, id: "alt" }]), compare: "Compare time" };
    assert.equal((await f.send(request)).json().status, "scheduled");
    const result = (await f.send(collect)).json();
    assert.equal(result.comparison.status, "inconclusive");
    assert.ok(result.results.every(item => item.status === "done" && !item.patch));
    assert.notEqual(result.results[0].baseline, result.results[1].baseline);
    assert.deepEqual(await readdir(f.scratch), []);
  });
  await assertContractCase("helper jobs reject unconfigured profiles, authority drift, path escapes and scheduling hazards", async t => {
    let calls = 0;
    const f = await implementation(t, async () => { calls++; return { answer: "no" }; });
    for (const jobs of [[{ ...edit, profileId: "unknown" }], [edit, { ...second, paths: ["src/A.ts"] }],
      [inspect], [edit, { ...inspect, after: [] }], [edit, { ...second, context: edit.paths }],
      ...["../escape", "src/.git/index", "src/a:other", "private.txt", "src/*.ts", "src/NUL.txt"]
        .map(path => [{ ...edit, paths: [path] }])]) {
      assert.equal((await f.send(recruit(jobs))).statusCode, 409, JSON.stringify(jobs));
    }
    f.contract.reviewTask = {};
    assert.equal((await f.send(recruit([edit]))).statusCode, 409);
    assert.equal(calls, 0);
  });
  await assertContractCase("a failed helper skips only descendants and does not let untracked input cross providers", async t => {
    const called = [];
    const f = await implementation(t, async input => { called.push(input.position); return { answer: "checked" }; }, 1);
    await writeFile(join(f.root, "src/untracked.ts"), "local");
    const plan = [{ ...edit, context: ["src/untracked.ts"] }, inspect,
      { ...inspect, id: "other", after: [], paths: ["private.txt"] }];
    assert.equal((await f.send(recruit(plan))).json().status, "scheduled");
    const result = (await f.send(collect)).json();
    assert.deepEqual(result.results.map(job => job.reason ?? job.status),
      ["TASK_HELPER_UNTRACKED_INPUT", "TASK_HELPER_PREREQUISITE_FAILED", "done"]);
    assert.deepEqual(called, [2]);
  });
  await assertContractCase("pausing a recruited profile cancels only that profile and discards its patch", async t => {
    const started = Promise.withResolvers();
    const f = await implementation(t, async input => {
      if (input.profileId === "editor") {
        await writeFile(join(input.cwd, "src/a.ts"), "unverified edit");
        started.resolve();
        await new Promise(resolve => input.signal.addEventListener("abort", resolve, { once: true }));
      }
      return { answer: "observed" };
    });
    const other = { ...inspect, after: [], paths: ["private.txt"] };
    const design = { ...edit, profileId: "editor", specialty: "designer" };
    assert.equal((await f.send(recruit([design, other]))).json().status, "scheduled");
    await started.promise;
    f.slots.pause("project", new Set(), "editor");
    const result = (await f.send(collect)).json();
    assert.deepEqual(result.results.map(job => job.status), ["failed", "done"]);
    assert.equal(f.controller.signal.aborted, false);
    assert.deepEqual(await readdir(f.scratch), []);
    assert.equal(await readFile(join(f.root, "src/a.ts"), "utf8"), "const value = 1;\n");
  });
  await assertContractCase("owner starts once, keeps working, collects in request order and never starts readers twice", async t => {
    const calls = [];
    const f = await fixture(t, input => new Promise(resolve => calls.push({ input, resolve })));
    await f.slots.run("project", "task", "start", async () => {
      const launch = await f.send(start);
      assert.equal(launch.statusCode, 200, launch.body);
      assert.deepEqual(launch.json(), { status: "started", admitted: 2 });
      assert.equal(f.slots.observe("project").running, 3);
      assert.equal(calls[0].input.ownerId, ownerId);
      assert.equal(calls[1].input.bindingDigest, "digest");
      assert.deepEqual((await f.send(start)).json(), launch.json());
      assert.equal((await f.send({ ...start, questions: ["Changed"] })).json().status, "refused");
      calls[1].resolve({ answer: "keyboard" });
      calls[0].resolve({ answer: "layout" });
      const results = (await f.send(collect)).json();
      assert.deepEqual(results.results.map(r => r.answer), ["layout", "keyboard"]);
      assert.deepEqual((await f.send(collect)).json(), results);
      assert.equal(calls.length, 2);
      assert.equal(f.slots.observe("project").running, 1);
      f.state.lifecycle = "VERIFYING";
      assert.equal((await f.send(collect)).statusCode, 409);
    });
  });

  await assertContractCase("helper calls reject caller-chosen providers, invalid payloads, inactive project and non-Task sessions", async t => {
    let calls = 0;
    const f = await fixture(t, async () => { calls++; return { answer: "unexpected" }; });
    for (const input of [{ ...start, profile: "other" }, { ...start, questions: ["a", "a"] },
      { ...start, questions: ["a", "b", "c", "d"] }, { ...start, questions: [] }]) {
      assert.equal((await f.send(input)).statusCode, 409);
    }
    assert.equal((await f.send(start, false)).statusCode, 409);
    f.state.enabled = false;
    assert.equal((await f.send(start)).statusCode, 409);
    assert.equal(calls, 0);
  });

  await assertContractCase("helpers never queue behind their own parent or a busy model and abort on revocation", async t => {
    let aborted = 0;
    const f = await fixture(t, ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => {
      aborted++; reject(new Error("closed"));
    })), 2);
    await f.slots.run("project", "task", "start", async () => {
      assert.equal(f.slots.tryHelper("project", "task", "local", async () => {}), undefined);
      assert.equal((await f.send(start)).json().admitted, 1);
      assert.equal(f.slots.tryHelper("project", "task", undefined, async () => {}), undefined);
      assert.deepEqual(f.slots.observe("project").queued, []);
      f.controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(aborted, 1);
      assert.equal(f.slots.observe("project").running, 1);
    }, "local");
  });

  await assertContractCase("pausing a Task cancels its helpers even when the owner bridge stays open", async t => {
    const f = await fixture(t, ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }), 3);
    await f.slots.run("project", "task", "start", async () => {
      assert.equal((await f.send(start)).json().admitted, 2);
      f.slots.pause("project", new Set(["unrelated"]));
      assert.equal(f.slots.observe("project").running, 3);
      f.slots.pause("project", new Set(["task"]));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.controller.signal.aborted, false);
      assert.equal(f.slots.observe("project").running, 1, "the retained owner is unaffected");
      const result = (await f.send(collect)).json();
      assert.deepEqual(result.results.map(item => item.status), ["failed", "failed"]);
    });
    assert.equal(f.slots.observe("project").running, 0);
  });

  await assertContractCase("a refreshed session cannot collect a previous packet's findings, even when the key matches", async () => {
    let current = true;
    const helpers = new TaskHelpers(new SubagentTurnSlots(), async () => ({ answer: "first task" }));
    const controller = new AbortController();
    const request = { projectId: "project", workItemId: "task", ownerId: "owner", attemptId: "one", key: "test",
      bindingDigest: "profile", projectRevision: 1, revoked: controller.signal, collectSignal: controller.signal,
      assertCurrent() { if (!current) throw new Error("STALE"); }, timeoutMs: 5000 };
    await helpers.request({ ...request, start: { questions: ["first"], digest: "one", nativeFirst: false } });
    assert.equal((await helpers.request(request)).results[0].answer, "first task");
    current = false;
    await assert.rejects(helpers.request({ ...request, workItemId: "other", assertCurrent() {} }), /STALE/u);
    controller.abort();
  });

  await assertContractCase("MCP sends only the helper body and never requests a peer exchange", async () => {
    const result = await technicalCollaborationToolResult("helpers", start, {
      base: "http://127.0.0.1:4321", token: "fixture",
      fetchImpl: async (url, options) => {
        assert.equal(url.pathname, "/agent/v1/task/helpers");
        assert.deepEqual(JSON.parse(options.body), start);
        assert.equal(options.headers.Authorization, "Bearer fixture");
        return Response.json({ status: "started", admitted: 2 });
      },
    });
    assert.equal(JSON.parse(result.content[0].text).admitted, 2);
  });
}
