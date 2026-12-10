// ADR-376 (P10CLI-01; PM-134, UI-105, UI-120, PM-124, PM-125, NFR-SEC-001): the built `orchestra` command against a real sidecar
// over loopback HTTP and SSE. The command finds the service only through the rendezvous record in a temporary data folder, as on a
// development host; only the Agent's model turn is scripted. Windows trusts only the installed sidecar image (ADR-021), so this
// development-path test does not run there.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startSidecar } from "../../service/dist/composition/sidecar/runtime.js";
import { FakeOperationalDiagnostics, FakeProjectRegistryFactory } from "../../testkit/src/index.mjs";

const repository = resolve(import.meta.dirname, "../..");
const binary = join(repository, "target", "debug", process.platform === "win32" ? "orchestra.exe" : "orchestra");
const skip = process.platform === "win32" ? "Windows trusts only the installed sidecar image; the release host qualifies it" : false;
const outputs = [];
let root;
let dataRoot;
let runtime;
const turns = [];

/** Run the command as a person would, with the temporary data folder as this user's Orchestra folder. */
function orchestra(args, { input, env = {} } = {}) {
  const environment = { ...process.env, XDG_DATA_HOME: root, HOME: root, ...env };
  if (!("ORCHESTRA_PROJECT" in env)) delete environment.ORCHESTRA_PROJECT;
  return new Promise((done) => {
    const child = execFile(binary, args, { env: environment, timeout: 90_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      outputs.push(stdout, stderr);
      done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
    });
    child.stdin.end(input ?? "");
  });
}

async function local(path, method = "GET", body) {
  const response = await fetch(new URL(path, `http://127.0.0.1:${runtime.port}`), {
    method,
    headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.ok(response.ok, `${method} ${path} answered ${response.status}`);
  return response.json();
}

/** Read Project Chat through the command until `predicate` holds; the scripted Agent answers within moments. */
async function untilMessages(predicate, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await orchestra(["messages", "--json", "-n", "200"]);
    assert.equal(result.code, 0, result.stderr);
    const messages = JSON.parse(result.stdout).messages;
    if (predicate(messages)) return messages;
    await wait(100);
  }
  throw new Error(`Project Chat never showed ${label}`);
}

const bodies = (messages) => messages.filter((entry) => entry.kind === "message").map((entry) => entry.body);

before(async () => {
  if (skip) return;
  assert.ok(existsSync(binary), "build the command first: cargo build -p orchestra-cli");
  root = await mkdtemp(join(tmpdir(), "orchestra-cli-"));
  dataRoot = join(root, "Orchestra");
});

after(async () => {
  await runtime?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

test("without a running service the command says so and exits 3", { skip }, async () => {
  const result = await orchestra(["status"]);
  assert.equal(result.code, 3);
  assert.match(result.stderr, /Orchestra is not running/u);
  const json = await orchestra(["projects", "--json"]);
  assert.equal(json.code, 3);
  assert.equal(JSON.parse(json.stdout).error.code, "ORCHESTRA_NOT_RUNNING");
});

test("help, version and usage mistakes need no service", { skip }, async () => {
  const help = await orchestra(["help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: orchestra \[--project <name>\] \[--json\] <command>/u);
  assert.match((await orchestra(["--version"])).stdout, /^orchestra \d+\.\d+\.\d+\n$/u);
  const mistake = await orchestra(["frobnicate"]);
  assert.equal(mistake.code, 2);
  assert.match(mistake.stderr, /unknown command `frobnicate`/u);
});

test("the command reaches the running service through its rendezvous record", { skip }, async () => {
  await mkdir(dataRoot, { recursive: true });
  runtime = await startSidecar({
    dataRoot,
    diagnostics: new FakeOperationalDiagnostics(),
    workExecutorFactory: async () => ({
      executor: { async execute() { assert.fail("chat and recovery author no Task here"); } },
      managerTurns: {
        async prepare() {},
        async decide(input) {
          turns.push(input.projectId);
          return { kind: "conversation", reply: `Agent reply: ${input.conversation.at(-1)?.content ?? ""}` };
        },
      },
    }),
  });
  const factory = new FakeProjectRegistryFactory();
  let registry = (await local("/projects")).registry;
  registry = (await local("/projects", "POST", { project: factory.project({ id: "emberfall", name: "Emberfall" }),
    expectedVersion: registry.version, idempotencyKey: "cli-create-emberfall" })).registry;
  await local("/projects", "POST", { project: factory.project({ id: "notes-app", name: "Notes" }),
    expectedVersion: registry.version, idempotencyKey: "cli-create-notes" });

  const projects = await orchestra(["projects"]);
  assert.equal(projects.code, 0, projects.stderr);
  assert.match(projects.stdout, /Emberfall\s+emberfall/u);
  assert.match(projects.stdout, /Notes\s+notes-app/u);
  // The service seeds its Welcome project beside the two made here.
  assert.deepEqual(JSON.parse((await orchestra(["projects", "--json"])).stdout).projects.map((project) => project.id).sort(),
    ["emberfall", "notes-app", "welcome"]);
  assert.equal((await orchestra(["open"])).stdout, "Orchestra is already running.\n");
});

test("a project is chosen by flag, environment, remembered default or as the only one", { skip }, async () => {
  const several = await orchestra(["status"]);
  assert.equal(several.code, 2);
  assert.match(several.stderr, /Orchestra has 3 projects: Welcome \(welcome\), Emberfall \(emberfall\), Notes \(notes-app\)\. Choose one/u);
  const chosen = await orchestra(["use", "ember"]);
  assert.equal(chosen.code, 0, chosen.stderr);
  assert.equal(chosen.stdout, "Using Emberfall (emberfall) by default.\n");
  assert.deepEqual(JSON.parse(await readFile(join(dataRoot, "cli.json"), "utf8")), { version: 1, project: "emberfall" });
  const status = await orchestra(["status"]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /^Orchestra \S+ is running\.\nProject: Emberfall \(emberfall\), paused\. Resume it with `orchestra resume`\./u);
  assert.match((await orchestra(["--project", "notes", "status"])).stdout, /Project: Notes \(notes-app\), paused/u);
  assert.match((await orchestra(["status"], { env: { ORCHESTRA_PROJECT: "notes-app" } })).stdout, /Project: Notes \(notes-app\)/u);
  const unknown = await orchestra(["status", "-p", "zzz"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /No project matches “zzz”/u);
});

test("a paused project keeps the message, and resuming lets the Agent answer it", { skip }, async () => {
  const sent = await orchestra(["chat", "Hello while paused"]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stderr, /The project is paused, so the Agent reads it when you resume the project/u);
  assert.equal(turns.length, 0, "a paused project starts no Agent turn");
  const resumed = await orchestra(["resume"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.stdout, "Resumed Emberfall (emberfall). The Agent reads what is waiting for it.\n");
  await untilMessages((messages) => bodies(messages).includes("Agent reply: Hello while paused"), "the Agent's answer");
  assert.match((await orchestra(["status"])).stdout, /Project: Emberfall \(emberfall\), running/u);
});

test("chat prints the Agent's reply as it is committed", { skip }, async () => {
  const chat = await orchestra(["chat", "Build", "a", "snake", "game"]);
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(chat.stdout, /^Maya: Agent reply: Build a snake game$/mu);
  assert.doesNotMatch(chat.stdout, /You: Build a snake game/u, "the person's own message is not printed back");

  const json = await orchestra(["chat", "--json", "Status please"]);
  assert.equal(json.code, 0, json.stderr);
  const reply = JSON.parse(json.stdout);
  assert.equal(typeof reply.messageId, "string");
  assert.equal(reply.active, true);
  assert.ok(reply.entries.some((entry) => entry.kind === "message" && entry.body === "Agent reply: Status please"));

  const quick = await orchestra(["chat", "--no-wait", "Fire and forget"]);
  assert.equal(quick.code, 0, quick.stderr);
  assert.equal(quick.stderr, "Sent.\n");
  await untilMessages((messages) => bodies(messages).includes("Agent reply: Fire and forget"), "the reply to a message sent without waiting");
});

test("chat without a message sends piped lines one reply at a time", { skip }, async () => {
  const conversation = await orchestra(["chat"], { input: "First line\n\nSecond line\n" });
  assert.equal(conversation.code, 0, conversation.stderr);
  const first = conversation.stdout.indexOf("Maya: Agent reply: First line");
  const second = conversation.stdout.indexOf("Maya: Agent reply: Second line");
  assert.ok(first >= 0 && second > first, conversation.stdout);
});

test("messages show the outcome conversation, newest last", { skip }, async () => {
  const messages = await orchestra(["messages", "-n", "200"]);
  assert.equal(messages.code, 0, messages.stderr);
  const asked = messages.stdout.indexOf("You: Build a snake game");
  const answered = messages.stdout.indexOf("Maya: Agent reply: Build a snake game");
  assert.ok(asked >= 0 && answered > asked, messages.stdout);
  const page = JSON.parse((await orchestra(["messages", "--json", "-n", "3"])).stdout);
  assert.ok(page.messages.length <= 3 && page.messages.length > 0);
});

test("status, agents and tasks read the bounded cockpit", { skip }, async () => {
  const status = JSON.parse((await orchestra(["status", "--json"])).stdout);
  assert.deepEqual(status.project, { id: "emberfall", name: "Emberfall", active: true });
  assert.equal(status.openTasks, 0);
  const agents = await orchestra(["agents"]);
  assert.equal(agents.code, 0, agents.stderr);
  assert.match(agents.stdout, /^Maya \(Agent\): /mu);
  assert.match(agents.stdout, /^Eli \(subagent\): /mu);
  assert.equal(JSON.parse((await orchestra(["agents", "--json"])).stdout).agents.length, 2);
  assert.equal((await orchestra(["tasks"])).stdout, "No open Tasks. `orchestra tasks --all` shows finished ones.\n");
  assert.deepEqual(JSON.parse((await orchestra(["tasks", "--json"])).stdout).tasks, []);
  const missing = await orchestra(["task", "EMB-404"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No Task “EMB-404” in Emberfall \(emberfall\)/u);
});

test("recovery commands are the human's own: stop, retry and reset", { skip }, async () => {
  const stop = await orchestra(["stop", "agent"]);
  assert.equal(stop.code, 1);
  assert.match(stop.stderr, /Maya has no running turn to stop\./u);
  assert.equal((await orchestra(["stop", "Zed"])).code, 2);
  const retry = await orchestra(["retry"]);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(retry.stdout, "Nothing to retry: the Agent has no stopped turn.\n");
  const unasked = await orchestra(["reset"]);
  assert.equal(unasked.code, 2);
  assert.match(unasked.stderr, /add --yes to reset without asking/u);
  const reset = await orchestra(["reset", "--yes", "--json"]);
  assert.equal(reset.code, 0, reset.stderr);
  const result = JSON.parse(reset.stdout);
  assert.equal(result.status, "reset");
  assert.deepEqual([result.restarted, result.failed], [[], []]);
  assert.equal((await orchestra(["reset", "EMB-404", "--yes"])).code, 2);
});

test("a rendezvous record another user could write is never used", { skip: skip || process.platform === "win32" }, async () => {
  await chmod(runtime.rendezvousPath, 0o644);
  try {
    const result = await orchestra(["status"]);
    assert.equal(result.code, 3);
    assert.match(result.stderr, /RENDEZVOUS_UNTRUSTED_OWNER/u);
  } finally {
    await chmod(runtime.rendezvousPath, 0o600);
  }
  assert.equal((await orchestra(["status"])).code, 0);
});

test("the session never appears in output, and a stopped service reads as not running", { skip }, async () => {
  assert.ok(outputs.length > 0);
  for (const output of outputs) assert.equal(output.includes(runtime.sessionToken), false, "the session stays out of output");
  await runtime.close();
  runtime = undefined;
  const result = await orchestra(["status"]);
  assert.equal(result.code, 3);
  assert.match(result.stderr, /Orchestra is not running/u);
});
