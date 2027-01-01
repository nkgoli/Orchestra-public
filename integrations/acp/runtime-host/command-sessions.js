/** Execution-scoped, pollable commands. Persist admission before launch; a lost
 * process owner is an uncertain outcome, never permission to replay its effects. */
import { randomUUID, createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { startManagedCommand } from "./managed-command-process.js";

const VERSION = "orchestra.command-session.v1";
const MAX_RECEIPT = 4096;
const keyHash = value => createHash("sha256").update(value).digest("hex");
const fail = code => Object.assign(new Error(code), { code });

/** One manager belongs to one authenticated ACP host, not one stateless MCP request. */
export class CommandSessions {
  #jobs = new Map();
  #admissions = new Map();
  #closed = false;
  #generation = 0;
  #cancelling;
  constructor({ root, cwd, environment, limits, launch = startManagedCommand,
    newId = randomUUID, schedule = setTimeout, unschedule = clearTimeout }) {
    Object.assign(this, { root, cwd, environment, limits, launch, newId, schedule, unschedule });
  }
  async execute(input) {
    if (this.#closed) throw fail("COMMAND_SESSIONS_CLOSED");
    if (this.#cancelling) throw fail("COMMAND_SESSIONS_CANCELLING");
    if ([...this.#jobs.values()].some(job => job.state === "stopUnconfirmed")) throw fail("COMMAND_PROCESS_STOP_UNCONFIRMED");
    if (this.environment.ORCHESTRA_ACP_WORKSPACE_ACCESS !== "readWrite") throw fail("ACP_RUNTIME_WORKSPACE_READ_ONLY");
    if (typeof input.command !== "string" || !input.command.trim() || Buffer.byteLength(input.command) > 65536 ||
        typeof input.requestKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.requestKey)) throw fail("COMMAND_INPUT_INVALID");
    const timeoutMs = input.timeoutMs ?? this.limits.backgroundCommandMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > this.limits.backgroundCommandMs) throw fail("COMMAND_TIMEOUT_INVALID");
    const yieldMs = this.#waitMs(input.yieldMs);
    const key = keyHash(input.requestKey), fingerprint = keyHash(JSON.stringify([input.command, this.cwd, timeoutMs]));
    let admission = this.#admissions.get(key);
    if (admission && admission.fingerprint !== fingerprint) throw fail("COMMAND_REQUEST_KEY_CONFLICT");
    if (!admission) {
      admission = { fingerprint, run: this.#admit(key, fingerprint, input.command, timeoutMs, this.#generation) };
      this.#admissions.set(key, admission);
      // Known refusals have no admitted effect; do not retain unlimited failed
      // keys in memory. Admitted uncertain outcomes keep their durable receipt.
      admission.run.catch(() => { if (this.#admissions.get(key) === admission) this.#admissions.delete(key); });
    }
    const job = await admission.run;
    await this.#wait(job, yieldMs);
    return this.#snapshot(job);
  }
  async #admit(key, fingerprint, command, timeoutMs, generation) {
    if (this.#jobs.size >= this.limits.commandSessionCount) throw fail("COMMAND_SESSION_LIMIT");
    await mkdir(this.root, { recursive: true });
    if ((await lstat(this.root)).isSymbolicLink() || await realpath(this.root) !== path.join(await realpath(path.dirname(this.root)), path.basename(this.root))) {
      throw fail("COMMAND_STATE_DIRECTORY_INVALID");
    }
    const admissionPath = path.join(this.root, `request-${key}.json`);
    try {
      const stat = await lstat(admissionPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECEIPT) throw fail("COMMAND_RECEIPT_INVALID");
      const receipt = JSON.parse(await readFile(admissionPath, "utf8"));
      if (receipt.schemaVersion !== VERSION || receipt.fingerprint !== fingerprint || !/^[a-f0-9-]{36}$/u.test(receipt.commandId)) throw fail("COMMAND_REQUEST_KEY_CONFLICT");
      // An earlier host may have finished or crashed. Its process/output state
      // cannot be inferred here, so retain the ID and require reconciliation.
      if (this.#jobs.size >= this.limits.commandSessionCount) throw fail("COMMAND_SESSION_LIMIT");
      const job = { commandId: receipt.commandId, state: "outcomeUncertain", output: Buffer.alloc(0), total: 0, listeners: new Set() };
      this.#jobs.set(job.commandId, job);
      return job;
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (this.#closed) throw fail("COMMAND_SESSIONS_CLOSED");
    if ([...this.#jobs.values()].filter(job => job.state === "running" || job.state === "stopping").length >= this.limits.backgroundCommandCount ||
        this.#jobs.size >= this.limits.commandSessionCount) throw fail("COMMAND_SESSION_LIMIT");
    const commandId = this.newId();
    const job = { commandId, state: "running", output: Buffer.alloc(0), total: 0, listeners: new Set() };
    this.#jobs.set(commandId, job);
    try {
      const file = await open(admissionPath, "wx", 0o600);
      try { await file.writeFile(JSON.stringify({ schemaVersion: VERSION, commandId, fingerprint })); await file.sync(); }
      finally { await file.close(); }
    } catch (error) { this.#jobs.delete(commandId); throw error; }
    // Shutdown may have won while fsync waited. The receipt remains uncertain;
    // no launch occurs after the execution was closed.
    if (this.#closed || generation !== this.#generation) { job.state = "outcomeUncertain"; return job; }
    try {
      job.process = this.launch({ command, cwd: this.cwd, environment: this.environment,
        receiptPath: path.join(this.root, `process-${commandId}.json`) });
      const child = job.process.child;
      const output = chunk => {
        const bytes = Buffer.from(chunk);
        job.total += bytes.length;
        const maximum = this.limits.commandOutputBytes;
        job.output = Buffer.concat([job.output, bytes.subarray(-maximum)]).subarray(-maximum);
        for (const listener of job.listeners) listener(true);
      };
      child.stdout.on("data", output); child.stderr.on("data", output);
      child.once("error", () => { job.spawnFailed = true; });
      child.once("close", (code, signal) => {
        this.unschedule(job.timer);
        if (job.state === "running") {
          job.state = job.spawnFailed || code !== 0 ? "failed" : "completed";
          job.exitCode = Number.isInteger(code) ? code : null;
          if (signal) job.signal = signal;
        }
        for (const listener of job.listeners) listener();
      });
      job.timer = this.schedule(() => { void this.#stop(job, "timedOut"); }, timeoutMs);
    } catch (error) {
      job.state = "outcomeUncertain";
      job.reasonCode = /^[A-Z][A-Z0-9_]+$/u.test(error.code ?? "") ? error.code : "COMMAND_START_FAILED";
    }
    return job;
  }
  /** Polling never starts another command and never extends its absolute deadline. */
  async poll({ commandId, waitMs = this.limits.commandYieldMs, offset }) {
    const job = this.#require(commandId);
    if (offset !== undefined) this.#checkOffset(job, offset);
    await this.#wait(job, this.#waitMs(waitMs), offset);
    return offset === undefined ? this.#snapshot(job) : { ...this.#snapshot(job), log: this.log({ commandId, offset }) };
  }
  #checkOffset(job, offset) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > job.total) throw fail("COMMAND_LOG_OFFSET_INVALID");
  }
  /** The byte cursor makes a bounded tail explicit, including output already discarded. */
  log({ commandId, offset = 0 }) {
    const job = this.#require(commandId);
    this.#checkOffset(job, offset);
    const first = job.total - job.output.length, start = Math.max(first, offset);
    return { commandId, offset: start, nextOffset: job.total, lostBytes: Math.max(0, first - offset),
      text: job.output.subarray(start - first).toString("utf8") };
  }
  async kill({ commandId }) { const job = this.#require(commandId); await this.#stop(job, "cancelled"); return this.#snapshot(job); }
  #require(id) { const job = this.#jobs.get(id); if (!job) throw fail("COMMAND_SESSION_NOT_FOUND"); return job; }
  #waitMs(value = this.limits.commandYieldMs) {
    if (!Number.isSafeInteger(value) || value < 0 || value > this.limits.commandYieldMs) throw fail("COMMAND_WAIT_INVALID");
    return value;
  }
  #wait(job, milliseconds, offset) {
    if (job.state !== "running" || milliseconds === 0 || (offset !== undefined && job.total > offset)) return Promise.resolve();
    return new Promise(resolve => {
      let timer;
      // Only log readers wake on output. A normal build poll still waits for exit or the requested timeout.
      const done = (output = false) => {
        if (output && (offset === undefined || job.total <= offset)) return;
        this.unschedule(timer);
        job.listeners.delete(done);
        resolve();
      };
      job.listeners.add(done);
      timer = this.schedule(done, milliseconds);
    });
  }
  #snapshot(job) { return { commandId: job.commandId, state: job.state, outputBytes: job.total,
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }), ...(job.reasonCode === undefined ? {} : { reasonCode: job.reasonCode }) }; }
  async #stop(job, reason) {
    if (job.stopping) return job.stopping;
    if (job.state !== "running") return;
    job.state = "stopping";
    this.unschedule(job.timer);
    job.stopping = (async () => {
      try { await job.process.stop(); job.state = reason; }
      catch { job.state = "stopUnconfirmed"; job.reasonCode = "COMMAND_PROCESS_STOP_UNCONFIRMED"; }
      for (const listener of job.listeners) listener();
    })();
    return job.stopping;
  }
  /** A Task cancellation drains commands; closing also forbids new admissions. */
  cancel() {
    if (this.#cancelling) return this.#cancelling;
    this.#generation += 1;
    this.#cancelling = (async () => {
      await Promise.allSettled([...this.#admissions.values()].map(entry => entry.run));
      await Promise.allSettled([...this.#jobs.values()].map(job => this.#stop(job, "cancelled")));
      if ([...this.#jobs.values()].some(job => job.state === "stopUnconfirmed")) throw fail("COMMAND_PROCESS_STOP_UNCONFIRMED");
    })().finally(() => { this.#cancelling = undefined; });
    return this.#cancelling;
  }
  async close() { this.#closed = true; await this.cancel(); }
}
