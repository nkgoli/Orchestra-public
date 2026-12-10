/** Reconcile attempt-owned ACP process receipts through the native supervisor before recovery. Files select bounded receipts; only the native helper determines whether the recorded process has stopped. */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { AgentProcessOwnershipPort, OperationalDiagnosticsPort } from "../../ports/index.js";
import { reportAttemptOperationReceipts, type RuntimeTerminalSubmissionLookup } from "./runtime-service-recovery-receipts.js";

const MAX_RECEIPTS = 128;
const MAX_RECEIPT_OUTPUT = 4_096;
const COMMAND_TIMEOUT_MS = 15_000;
const REASONS = new Set([
  "ACP_PROCESS_OWNERSHIP_UNAVAILABLE", "ACP_PROCESS_OWNERSHIP_INVALID",
  "ACP_PROCESS_STATE_UNAVAILABLE", "ACP_PROCESS_IDENTITY_UNAVAILABLE",
  "ACP_PROCESS_OWNER_STILL_RUNNING", "ACP_PROCESS_STOP_FAILED",
  "ACP_PROCESS_STOP_UNCONFIRMED", "ACP_PROCESS_SUPERVISION_UNAVAILABLE",
]);

/** Carry the process-ownership reason needed to refuse unsafe attempt recovery. */
export class AgentProcessOwnershipError extends Error {

  /** Preserve the native ownership failure code without embedding process output. */
  constructor(readonly reasonCode: string) { super(reasonCode); }
}

/** OS operations stay in the native helper. This adapter consumes its bounded receipt. */
export class NativeAgentProcessOwnership implements AgentProcessOwnershipPort {
  /** Require absolute supervisor and receipt-root paths before native reconciliation is available. */
  constructor(private readonly options: {
    readonly executable: string;
    readonly ownershipRoot: string;
    readonly runtimeAttemptsRoot?: string;
    readonly diagnostics?: OperationalDiagnosticsPort;
    readonly terminalSubmissions?: RuntimeTerminalSubmissionLookup;
    readonly spawnProcess?: typeof spawn;
  }) {
    if (!isAbsolute(options.executable) || !isAbsolute(options.ownershipRoot)) {
      throw new AgentProcessOwnershipError("ACP_PROCESS_SUPERVISION_CONFIGURATION_INVALID");
    }
  }

  /** A caller-proved prehost failure admits checked absent custody; existing receipts retain ordinary native stop proof. */
  async reconcileUnstarted(attemptId: string): Promise<void> {
    return this.#reconcileAbsentCustody(attemptId);
  }

  /** Explicit operator reconciliation records absence without claiming the provider never started. */
  async reconcileOperatorCustody(attemptId: string): Promise<void> {
    return this.#reconcileAbsentCustody(attemptId);
  }

  /** Validate private custody twice; present receipts always use ordinary native stop proof. */
  async #reconcileAbsentCustody(attemptId: string): Promise<void> {
    const directory = this.#attemptDirectory(attemptId);
    /** Require a real custody directory, and keep its resolved coordinate stable between both checks. */
    const validateRoot = async () => {
      try {
        const root = await realpath(this.options.ownershipRoot);
        const metadata = await lstat(this.options.ownershipRoot);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("scope");
        return root;
      } catch {
        throw new AgentProcessOwnershipError("ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
      }
    };
    const root = await validateRoot();
    /** Only ENOENT proves absence; unreadable custody is never treated as an unlaunched process. */
    const absent = () => lstat(directory).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return true;
      throw new AgentProcessOwnershipError("ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
    });
    if (!await absent()) return this.quiesce(attemptId);
    // ADR-388: sent operations without an observed result no longer decide absence; the next dispatch reports them.
    // Recheck in case conflicting custody appeared meanwhile.
    if (await validateRoot() !== root) throw new AgentProcessOwnershipError("ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
    if (!await absent()) await this.quiesce(attemptId);
  }

  /** ADR-388: count the attempt's sent operations whose outcome was never observed, with a content-free warning; never a refusal. */
  async unknownOperationOutcomes(attemptId: string): Promise<number> {
    if (this.options.runtimeAttemptsRoot === undefined) return 0;
    return reportAttemptOperationReceipts(this.options.runtimeAttemptsRoot, attemptId, this.#inventoryWarning(attemptId), this.options.terminalSubmissions);
  }

  /** Validate the opaque attempt identity before resolving its ownership coordinate. */
  #attemptDirectory(attemptId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(attemptId)) {
      throw new AgentProcessOwnershipError("ACP_PROCESS_OWNERSHIP_INVALID");
    }
    return join(this.options.ownershipRoot, createHash("sha256").update(attemptId).digest("hex"));
  }

  /** Validate the attempt’s bounded receipt directory and quiesce every recorded process. */
  async quiesce(attemptId: string): Promise<void> {
    const directory = this.#attemptDirectory(attemptId);
    let entries;
    try {
      const root = await realpath(this.options.ownershipRoot);
      const actual = await realpath(directory);
      const distance = relative(root, actual);
      if (distance.startsWith(`..${sep}`) || isAbsolute(distance) || distance.includes(sep) ||
          (await lstat(directory)).isSymbolicLink()) throw new Error("scope");
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      throw new AgentProcessOwnershipError("ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
    }
    if (entries.length > MAX_RECEIPTS) {
      await this.#inventoryWarning(attemptId)("ACP_PROCESS_RECEIPT_INVENTORY_WARNING",
        { receiptCount: entries.length, advisoryThreshold: MAX_RECEIPTS });
    }
    if (entries.length === 0 || entries.some((entry) =>
      !entry.isFile() || !/^[0-9a-f-]{36}\.json$/u.test(entry.name))) {
      throw new AgentProcessOwnershipError("ACP_PROCESS_OWNERSHIP_INVALID");
    }
    for (const entry of entries) await this.#quiesceReceipt(join(directory, entry.name));
  }

  /** Inventory counts describe accumulated bookkeeping, not a reason to refuse selected recovery. */
  #inventoryWarning(attemptId: string) {
    return async (code: string, counters: Readonly<Record<string, number>>) => {
      await this.options.diagnostics?.record({ severity: "warning", code, counters,
        subsystem: "runtime", stage: "recoveryInventory", attemptId }).catch(() => undefined);
    };
  }

  /** Run the native stop/reconcile command with bounded output and require an explicit stopped observation. */
  #quiesceReceipt(path: string): Promise<void> {
    return new Promise((resolve, reject) => {

      const child = (this.options.spawnProcess ?? spawn)(this.options.executable,
        ["--quiesce-acp-runtime", path], {
          cwd: dirname(this.options.executable), windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      let settled = false;
      let size = 0;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];

      /** Settle this native command once and release its deadline timer. */
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error === undefined) resolve(); else reject(error);
      };

      /** Convert a bounded refusal reason into an ownership error. */
      const fail = (reason: string): void => finish(new AgentProcessOwnershipError(reason));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail("ACP_PROCESS_STOP_UNCONFIRMED");
      }, COMMAND_TIMEOUT_MS);

      /** Count combined stdout/stderr bytes and terminate the helper if its receipt exceeds the bound. */
      const read = (target: Buffer[], chunk: Buffer): void => {
        size += chunk.length;
        if (size > MAX_RECEIPT_OUTPUT) {
          child.kill("SIGKILL");
          fail("ACP_PROCESS_OWNERSHIP_INVALID");
        } else target.push(chunk);
      };
      child.stdout.on("data", (chunk: Buffer) => read(stdout, chunk));
      child.stderr.on("data", (chunk: Buffer) => read(stderr, chunk));
      child.stdout.on("error", () => fail("ACP_PROCESS_STATE_UNAVAILABLE"));
      child.stderr.on("error", () => fail("ACP_PROCESS_STATE_UNAVAILABLE"));
      child.once("error", () => fail("ACP_PROCESS_SUPERVISION_UNAVAILABLE"));
      child.once("close", (code) => {
        if (settled) return;
        if (code !== 0) {
          const reason = Buffer.concat(stderr).toString("utf8").trim();
          fail(REASONS.has(reason) ? reason : "ACP_PROCESS_STOP_UNCONFIRMED");
          return;
        }
        try {
          const observation = JSON.parse(Buffer.concat(stdout).toString("utf8")) as Record<string, unknown>;
          if (observation["schemaVersion"] !== "orchestra.acp-process-observation.v1" ||
              observation["state"] !== "stopped") throw new Error("observation");
          finish();
        } catch { fail("ACP_PROCESS_STOP_UNCONFIRMED"); }
      });
    });
  }
}
