/** Persist private per-turn execution packets and a replaceable current pointer. Recovery validates project, Task and attempt custody; retained packets do not themselves authorize another execution. */
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  link,
  mkdir,
  open,
  opendir,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type {
  TaskRuntimeRecoveryRecord,
  TaskRuntimeRecoveryStorePort,
} from "../../ports/index.js";
import { parseExecutionFailure } from "@orchestra/schemas/wire";
import { warnRecoveryInventory, type RuntimeRecoveryWarningCallback } from "./runtime-service-recovery-receipts.js";
import { operatorDigest, readOperatorFile } from "./operator-continuation-record.js";

const LIMIT = 2 * 1024 * 1024;

/** Bounded private recovery packets; never writes execution content to operational logs. */
export class LocalTaskRuntimeRecoveryStore implements TaskRuntimeRecoveryStorePort {
  #scratchWarningSent = false;
  /** Require an absolute private storage root and an explicit project binding. */
  constructor(
    private readonly root: string,
    private readonly projectId: string,
    private readonly onWarning?: RuntimeRecoveryWarningCallback,
    private readonly openFile: typeof open = open,
  ) {
    if (!isAbsolute(root) || !projectId.trim())
      throw new Error("TASK_RECOVERY_STORE_CONFIGURATION_INVALID");
  }

  /** Load the bounded current packet, reconstructing only a missing pointer; corrupt or misbound data remains an error. */
  async read(
    workItemId: string,
  ): Promise<TaskRuntimeRecoveryRecord | undefined> {
    const path = join(this.root, digest(workItemId), "current.json");
    try {
      await this.#directory(dirname(path), false);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT)
        throw new Error("TASK_RECOVERY_PACKET_INVALID");
      const bytes = await readFile(path);
      if (bytes.length > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
      const record = JSON.parse(
        bytes.toString("utf8"),
      ) as TaskRuntimeRecoveryRecord;
      this.#validate(record, workItemId);
      return this.#withoutInvalidScratchGrant(record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return this.#reconstruct(workItemId);
    }
  }

  /** Find only immutable packets of one exact attempt; history lookup never reads, reconstructs or writes a current pointer. */
  async readByAttempt(attemptId: string): Promise<TaskRuntimeRecoveryRecord | undefined> {
    if (typeof attemptId !== "string" || !attemptId.trim()) throw new Error("TASK_RECOVERY_PACKET_INVALID");
    let tasks;
    try {
      await this.#directory(this.root, false);
      tasks = await opendir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const prefix = `${digest(attemptId)}-`;
    let latest: TaskRuntimeRecoveryRecord | undefined;
    for await (const task of tasks) {
      if (!/^[a-f0-9]{64}$/u.test(task.name) || !task.isDirectory() || task.isSymbolicLink()) continue;
      const directory = join(this.root, task.name);
      await this.#directory(directory, false);
      for await (const entry of await opendir(directory)) {
        if (!entry.name.startsWith(prefix) || !/^[a-f0-9]{64}-[a-f0-9]{64}\.json$/u.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const before = await lstat(path);
        if (!before.isFile() || before.isSymbolicLink() || before.size > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
        const handle = await this.openFile(path, "r");
        let record: TaskRuntimeRecoveryRecord;
        try {
          const owned = await handle.stat();
          if (!owned.isFile() || owned.dev !== before.dev || owned.ino !== before.ino || owned.size !== before.size || owned.size > LIMIT)
            throw new Error("TASK_RECOVERY_PACKET_INVALID");
          const bytes = Buffer.alloc(Math.min(before.size + 1, LIMIT + 1));
          let count = 0;
          while (count < bytes.length) {
            const read = await handle.read(bytes, count, bytes.length - count, null);
            if (read.bytesRead === 0) break;
            count += read.bytesRead;
          }
          const after = await lstat(path);
          if (count > LIMIT || count !== before.size || !after.isFile() || after.isSymbolicLink() || after.dev !== before.dev ||
              after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
            throw new Error("TASK_RECOVERY_PACKET_INVALID");
          try { record = JSON.parse(bytes.subarray(0, count).toString("utf8")) as TaskRuntimeRecoveryRecord; }
          catch { throw new Error("TASK_RECOVERY_PACKET_INVALID"); }
        } finally { await handle.close(); }
        await this.#directory(directory, false);
        if (typeof record?.workItemId !== "string") throw new Error("TASK_RECOVERY_PACKET_INVALID");
        this.#validate(record, record.workItemId);
        if (record.assignment.attemptId !== attemptId || digest(record.workItemId) !== task.name ||
            entry.name !== `${prefix}${digest(record.prepared.clientTurnId)}.json`) throw new Error("TASK_RECOVERY_PACKET_INVALID");
        if (latest !== undefined && (latest.workItemId !== record.workItemId || latest.workspace.path !== record.workspace.path))
          throw new Error("TASK_RECOVERY_ORDER_UNAVAILABLE");
        // This is file custody, not execution recovery: fences, clocks and turn order grant no read authority.
        if (latest === undefined || record.prepared.clientTurnId > latest.prepared.clientTurnId) latest = record;
      }
    }
    return latest === undefined ? undefined : this.#withoutInvalidScratchGrant(latest);
  }

  /** Read an exact operator snapshot without reconstructing or changing the current pointer or retained records. */
  async operatorSnapshot(workItemId: string): Promise<{ readonly record: TaskRuntimeRecoveryRecord;
    readonly packetSha256: string; readonly manifest: unknown; readonly manifestSha256: string } | undefined> {
    const directory = join(this.root, digest(workItemId));
    const manifestBytes = await readOperatorFile(directory, "operator-continuation.json", 32_768);
    if (manifestBytes === undefined) return undefined;
    await this.#directory(directory, false);
    const path = join(directory, "current.json"), stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
    const bytes = await readFile(path);
    if (bytes.length > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
    const record = JSON.parse(bytes.toString("utf8")) as TaskRuntimeRecoveryRecord;
    this.#validate(record, workItemId);
    return { record: this.#withoutInvalidScratchGrant(record), packetSha256: operatorDigest(bytes), manifest: JSON.parse(manifestBytes.toString("utf8")),
      manifestSha256: operatorDigest(manifestBytes) };
  }

  /** The current pointer is disposable; immutable turn records retain execution custody. */
  async #reconstruct(
    workItemId: string,
  ): Promise<TaskRuntimeRecoveryRecord | undefined> {
    const directory = join(this.root, digest(workItemId));
    let entries: string[];
    try {
      await this.#directory(directory, false);
      entries = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const names = entries.filter((name) =>
      /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/u.test(name),
    );
    if (names.length > 1024) await warnRecoveryInventory(this.onWarning, "TASK_RECOVERY_HISTORY_LIMIT",
      { checkpointCount: names.length, advisoryThreshold: 1024 });
    let latest: TaskRuntimeRecoveryRecord | undefined;
    let conflictingAttempt = false,
      ambiguousTime = false;
    for (const name of names) {
      const path = join(directory, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT)
        throw new Error("TASK_RECOVERY_PACKET_INVALID");
      const bytes = await readFile(path);
      if (bytes.length > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
      const record = JSON.parse(
        bytes.toString("utf8"),
      ) as TaskRuntimeRecoveryRecord;
      this.#validate(record, workItemId);
      if (
        name !==
        `${digest(record.assignment.attemptId)}-${digest(record.prepared.clientTurnId)}.json`
      )
        throw new Error("TASK_RECOVERY_PACKET_INVALID");
      // Keep one bounded packet in memory even when a Task has a long history.
      if (!latest || record.assignment.fence > latest.assignment.fence) {
        latest = record;
        conflictingAttempt = false;
        ambiguousTime = false;
      } else if (record.assignment.fence === latest.assignment.fence) {
        conflictingAttempt ||=
          record.assignment.attemptId !== latest.assignment.attemptId;
        const order =
          Date.parse(record.updatedAt) - Date.parse(latest.updatedAt);
        if (order > 0) {
          latest = record;
          ambiguousTime = false;
        } else if (
          order === 0 &&
          record.prepared.clientTurnId !== latest.prepared.clientTurnId
        )
          ambiguousTime = true;
      }
    }
    if (conflictingAttempt || ambiguousTime)
      throw new Error("TASK_RECOVERY_ORDER_UNAVAILABLE");
    // A prepared immutable record may have run after it was saved. Reattach or
    // quiesce that exact writer before recovery; never treat it as unexecuted.
    return latest === undefined ? undefined : { ...this.#withoutInvalidScratchGrant(latest), phase: "executing" };
  }

  /** Fence stale predecessors, retain the first packet for this turn, then flush and atomically rename the current pointer. */
  async write(record: TaskRuntimeRecoveryRecord): Promise<void> {
    this.#validate(record, record.workItemId);
    const bytes = Buffer.from(JSON.stringify(this.#withoutInvalidScratchGrant(record)));
    if (bytes.length > LIMIT) throw new Error("TASK_RECOVERY_PACKET_TOO_LARGE");
    const directory = join(this.root, digest(record.workItemId));
    await this.#directory(directory, true);
    const checkpoint = join(
      directory,
      `${digest(record.assignment.attemptId)}-${digest(record.prepared.clientTurnId)}.json`,
    );
    const current = await this.read(record.workItemId);
    const priorTurn = await lstat(checkpoint).then(
      () => true,
      (error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      },
    );
    if (
      current !== undefined &&
      (current.assignment.fence > record.assignment.fence ||
        (current.assignment.fence === record.assignment.fence &&
          (current.assignment.attemptId !== record.assignment.attemptId ||
            (priorTurn &&
              current.prepared.clientTurnId !== record.prepared.clientTurnId) ||
            (current.prepared.clientTurnId === record.prepared.clientTurnId &&
              ["waiting", "terminal"].includes(current.phase) &&
              ["executing", "failed"].includes(record.phase)))))
    ) {
      throw new Error("TASK_RECOVERY_PREDECESSOR_FENCED");
    }
    // Publish only a fully flushed first packet. Failed writes leave an ignored
    // temporary file, never a partial immutable checkpoint.
    const checkpointTemporary = await this.#writeTemporary(directory, bytes);
    try {
      await link(checkpointTemporary, checkpoint);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Existing immutable records are never replaced or silently blessed.
      const stat = await lstat(checkpoint);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
      const existingBytes = await readFile(checkpoint);
      if (existingBytes.length > LIMIT) throw new Error("TASK_RECOVERY_PACKET_INVALID");
      const existing = JSON.parse(existingBytes.toString("utf8")) as TaskRuntimeRecoveryRecord;
      this.#validate(existing, record.workItemId);
      if (existing.assignment.attemptId !== record.assignment.attemptId || existing.assignment.fence !== record.assignment.fence ||
          existing.prepared.clientTurnId !== record.prepared.clientTurnId) throw new Error("TASK_RECOVERY_PACKET_INVALID");
    } finally {
      await unlink(checkpointTemporary).catch(() => warnRecoveryInventory(this.onWarning,
        "TASK_RECOVERY_TEMPORARY_CLEANUP_UNAVAILABLE", { temporaryFiles: 1 }));
    }
    // The current pointer owns a separate inode from the immutable checkpoint.
    const temporary = await this.#writeTemporary(directory, bytes);
    await rename(temporary, join(directory, "current.json"));
  }

  /** Flush bytes before exposing any recovery record; an interrupted temporary is not execution custody. */
  async #writeTemporary(directory: string, bytes: Buffer): Promise<string> {
    const temporary = join(directory, `${randomUUID()}.tmp`);
    const file = await this.openFile(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    return temporary;
  }

  /** Reject linked or unexpectedly resolved storage directories before reading or publishing recovery packets. */
  async #directory(directory: string, create: boolean): Promise<void> {
    if (create) await mkdir(directory, { recursive: true });
    for (const path of [this.root, directory]) {
      if (
        (await lstat(path)).isSymbolicLink() ||
        (await realpath(path)) !==
          join(
            await realpath(dirname(path)),
            path === this.root
              ? "task-recovery"
              : directory.slice(dirname(directory).length + 1),
          )
      ) {
        throw new Error("TASK_RECOVERY_STORE_DIRECTORY_INVALID");
      }
    }
  }

  /** Optional housekeeping grants never invalidate core custody or rewrite bytes read for an operator's exact digest. */
  #withoutInvalidScratchGrant(record: TaskRuntimeRecoveryRecord): TaskRuntimeRecoveryRecord {
    const scratch = record.workspace.scratchDirectory;
    if (scratch === undefined || typeof scratch === "string" && isAbsolute(scratch) && scratch.length <= 32700 && !/[\x00-\x1f\x7f]/u.test(scratch)) return record;
    if (!this.#scratchWarningSent) {
      this.#scratchWarningSent = true;
      void warnRecoveryInventory(this.onWarning, "TASK_SCRATCH_GRANT_IGNORED", { invalidScratchGrants: 1 }).catch(() => undefined);
    }
    const { scratchDirectory: _ignored, ...workspace } = record.workspace;
    return { ...record, workspace };
  }

  /** Check packet ownership, failure identity, conversation coordinates and basic execution bounds before trusting recovery state. */
  #validate(record: TaskRuntimeRecoveryRecord, workItemId: string): void {
    if (record?.failure !== undefined) {
      const failure = parseExecutionFailure(record.failure);
      if (
        failure.identity.taskId !== workItemId ||
        failure.identity.attemptId !== record.assignment?.attemptId
      )
        throw new Error("TASK_RECOVERY_FAILURE_BINDING_INVALID");
    }
    const conversation = record?.providerConversation;
    if (
      conversation !== undefined &&
      (!conversation ||
        typeof conversation.attemptId !== "string" ||
        !conversation.attemptId.trim() ||
        conversation.attemptId.length > 256 ||
        typeof conversation.workReceiptId !== "string" ||
        !conversation.workReceiptId.trim() ||
        conversation.workReceiptId.length > 256 ||
        !/^sha256:[a-f0-9]{64}$/u.test(conversation.profileDigest) ||
        (conversation.conversationIdentity !== undefined && !/^[a-f0-9]{64}$/u.test(String(conversation.conversationIdentity))))
    ) {
      throw new Error("TASK_RECOVERY_PACKET_INVALID");
    }
    if (record?.prepared?.repositoryDigest !== undefined && !/^[a-f0-9]{64}$/u.test(String(record.prepared.repositoryDigest))) {
      throw new Error("TASK_RECOVERY_PACKET_INVALID");
    }
    if (
      record?.schemaVersion !== "orchestra.task-runtime-recovery.v1" ||
      record.projectId !== this.projectId ||
      record.workItemId !== workItemId ||
      record.input?.projectId !== this.projectId ||
      record.input.workItemId !== workItemId ||
      record.prepared?.task.workItemId !== workItemId ||
      record.prepared.task.scope.projectId !== this.projectId ||
      typeof record.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(record.updatedAt)) ||
      !record.assignment?.attemptId ||
      !record.assignment.agentId ||
      !Number.isSafeInteger(record.assignment.fence) ||
      record.assignment.fence < 1 ||
      record.input.assignment?.attemptId !== record.assignment.attemptId ||
      !["prepared", "executing", "waiting", "terminal", "failed"].includes(
        record.phase,
      ) ||
      !isAbsolute(record.workspace?.path) ||
      !record.workspace.leaseId ||
      typeof record.prepared.prompt !== "string" ||
      !record.prepared.clientTurnId ||
      !Number.isSafeInteger(record.prepared.wallClockMs) ||
      record.prepared.wallClockMs <= 0
    ) {
      throw new Error("TASK_RECOVERY_PACKET_INVALID");
    }
  }
}

/** Map opaque work and turn identities to fixed-length storage names without interpreting them as paths. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
