/** P10CHECKOUTGC-02: place generated Task scratch under existing physical custody, outside Git source. */
import { createHash } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ProjectGitWorkspaceAttempt } from "../../ports/index.js";

type ScratchInput = {
  readonly projectId: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly workspace: string;
  readonly gitAttempt?: ProjectGitWorkspaceAttempt;
};
const OWNER = ".orchestra-scratch-owner.json";
const VERSION = "orchestra.task-scratch.v1";
const MAX_MARKER_BYTES = 4096;

/** An optional scratch refusal carries no filesystem path or authored contents. */
export class TaskScratchDirectoryError extends Error {
  constructor() { super("TASK_SCRATCH_DIRECTORY_UNAVAILABLE"); }
}

/** Serialize namespace publication within the existing project workspace pool, without retaining completed work. */
export class TaskScratchDirectories {
  readonly #pending = new Map<string, Promise<string>>();

  /** The caller already holds an activated local workspace lease; this never grants a different repository. */
  prepare(input: ScratchInput, existingOnly = false): Promise<string> {
    const key = resolve(input.workspace);
    const previous = this.#pending.get(key);
    const result = Promise.resolve(previous).catch(() => undefined).then(() => prepare(input, existingOnly));
    this.#pending.set(key, result);
    void result.finally(() => { if (this.#pending.get(key) === result) this.#pending.delete(key); }).catch(() => undefined);
    return result;
  }
}

/** Reject linked ancestors, path aliases and non-directories before creating or admitting anything. */
async function directory(path: string): Promise<string> {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f]/u.test(path)) throw new TaskScratchDirectoryError();
  const parts: string[] = [];
  for (let cursor = resolve(path);;) {
    parts.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const part of parts.reverse()) {
    const info = await lstat(part);
    if (!info.isDirectory() || info.isSymbolicLink() || relative(part, await realpath(part)) !== "") {
      throw new TaskScratchDirectoryError();
    }
  }
  return realpath(path);
}

/** Only a directory exclusively created here, or carrying this exact service marker, is scratch. */
async function markedDirectory(parent: string, name: string, owner: object, existingOnly: boolean): Promise<string> {
  await directory(parent);
  const path = join(parent, name);
  let created = false;
  if (!existingOnly) {
    try { await mkdir(path); created = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  await directory(path);
  const marker = join(path, OWNER);
  const expected = JSON.stringify({ schemaVersion: VERSION, ...owner });
  if (created) {
    const file = await open(marker, "wx", 0o600);
    try { await file.writeFile(expected); await file.sync(); }
    finally { await file.close(); }
  }
  // An existing unmarked directory, a marker link or changed binding is retained.
  const metadata = await lstat(marker);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_MARKER_BYTES || metadata.nlink !== 1) {
    throw new TaskScratchDirectoryError();
  }
  const file = await open(marker, "r");
  try {
    const observed = await file.stat();
    if (!observed.isFile() || observed.dev !== metadata.dev || observed.ino !== metadata.ino || observed.size !== metadata.size) {
      throw new TaskScratchDirectoryError();
    }
    const bytes = Buffer.alloc(MAX_MARKER_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await file.stat();
    if (bytesRead !== observed.size || bytesRead > MAX_MARKER_BYTES || bytes.subarray(0, bytesRead).toString("utf8") !== expected ||
        after.size !== observed.size || after.mtimeMs !== observed.mtimeMs || after.ctimeMs !== observed.ctimeMs) {
      throw new TaskScratchDirectoryError();
    }
  } finally { await file.close(); }
  return directory(path);
}

/** Git siblings join whole-group lossless capture; ordinary scratch stays in the attempt's excluded runtime controls. */
async function prepare(input: ScratchInput, existingOnly: boolean): Promise<string> {
  if (![input.projectId, input.workItemId, input.attemptId].every(value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/u.test(value)) ||
      !Number.isSafeInteger(input.fence) || input.fence < 1) throw new TaskScratchDirectoryError();
  const workspace = await directory(input.workspace);
  let parent: string;
  if (input.gitAttempt !== undefined) {
    const attempt = input.gitAttempt;
    if (attempt.projectId !== input.projectId || attempt.workItemId !== input.workItemId || attempt.attemptId !== input.attemptId ||
        attempt.fence !== input.fence || relative(workspace, resolve(attempt.workspace)) !== "" ||
        attempt.gitDirectory === undefined || attempt.gitCommonDirectory === undefined || basename(workspace) !== "repository" ||
        !/^@[a-z0-9]{19}$/u.test(basename(dirname(workspace))) || basename(dirname(dirname(workspace))) !== "workspaces" ||
        basename(dirname(dirname(dirname(workspace)))) !== ".orchestra") throw new TaskScratchDirectoryError();
    parent = await directory(dirname(workspace));
  } else {
    parent = join(workspace, ".orchestra");
    if (!existingOnly) await mkdir(parent).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await directory(parent);
  }
  const namespace = await markedDirectory(parent, "scratch", { projectId: input.projectId, workspace }, existingOnly);
  const task = await markedDirectory(namespace, key(input.workItemId), { projectId: input.projectId, workItemId: input.workItemId }, existingOnly);
  return markedDirectory(task, key(input.attemptId), { projectId: input.projectId, workItemId: input.workItemId,
    attemptId: input.attemptId, fence: input.fence }, existingOnly);
}

/** Opaque bounded names never contain agent-authored path segments. */
function key(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 24); }
