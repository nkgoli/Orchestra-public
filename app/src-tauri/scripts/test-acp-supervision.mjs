// Native NFR-REL-001/FR-RUNTIME-008 qualification. Run with the built desktop
// executable; all processes and scratch files belong to this synthetic fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";

const executable = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), "orchestra-acp-supervision-"));
const hostFile = join(root, "host.mjs");
await writeFile(hostFile, `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
console.log(JSON.stringify({ host: process.pid, child: child.pid }));
process.stdin.on('data', data => process.stdout.write(data));
setInterval(() => {}, 1000);
`);

/** Starts a hidden fixture process with caller-selected arguments and pipe configuration. */
function launch(program, args, stdio = ["pipe", "pipe", "pipe"]) {
  return spawn(program, args, { windowsHide: true, stdio });
}

/** Checks whether the child has reported an exit code or termination signal. */
function ended(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Waits for an unfinished child to close within the native cleanup deadline. */
async function waitExit(child) {
  if (ended(child)) return;
  await Promise.race([once(child, "close"), new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("native exit deadline")), 15_000);
    timer.unref();
  })]);
}

/** Invokes native ACP quiescence for the ownership receipt and captures its exit and response. */
async function observe(receipt) {
  const child = launch(executable, ["--quiesce-acp-runtime", receipt]);
  let stdout = "", stderr = "";
  child.stdout.on("data", value => { stdout += value; });
  child.stderr.on("data", value => { stderr += value; });
  child.stdin.end();
  await waitExit(child);
  return { code: child.exitCode, stdout, stderr };
}

/** Requires the fixture process to be absent from the operating system process table. */
function assertStopped(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

for (const boundary of ["owner", "supervisor", "host"]) {
  const owner = launch(process.execPath, ["-e", "setInterval(() => {}, 1000)"], "ignore");
  const receipt = join(root, `${boundary}.json`);
  const supervisor = launch(executable, ["--supervise-acp-runtime", process.execPath, hostFile, receipt, String(owner.pid)]);
  let stderr = "";
  supervisor.stderr.on("data", chunk => { stderr += chunk; });
  try {
    const ready = await Promise.race([

      once(supervisor.stdout, "data").then(([bytes]) => JSON.parse(bytes.toString("utf8"))),

      once(supervisor, "close").then(() => { throw new Error(`supervisor ended before ready: ${stderr}`); }),
    ]);
    const identity = JSON.parse(await readFile(receipt, "utf8"));
    assert.equal(identity.schemaVersion, "orchestra.acp-process-ownership.v1");
    const refused = await observe(receipt);
    assert.notEqual(refused.code, 0, "live owner cannot be replaced");
    assert.equal(refused.stderr.trim(), "ACP_PROCESS_OWNER_STILL_RUNNING");
    const echo = once(supervisor.stdout, "data");
    supervisor.stdin.write('synthetic-frame\n');
    assert.equal((await echo)[0].toString("utf8"), 'synthetic-frame\n');
    if (boundary === "owner") owner.kill("SIGKILL");
    else if (boundary === "supervisor") supervisor.kill("SIGKILL");
    else process.kill(ready.host, "SIGKILL");
    await waitExit(supervisor);
    const stopped = await observe(receipt);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.equal(JSON.parse(stopped.stdout).state, "stopped");
    assertStopped(ready.host);
    assertStopped(ready.child);
    console.log(`NFR-REL-001 ${boundary} hard exit: execution tree stopped; stdio preserved`);
  } finally {
    if (!ended(supervisor)) supervisor.kill("SIGKILL");
    if (!ended(owner)) owner.kill("SIGKILL");
    await Promise.all([waitExit(supervisor), waitExit(owner)]);
  }
}
