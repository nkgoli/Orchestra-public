/** Read bounded Git candidates and history through authenticated HTTP. Merging is the service's own step (ADR-300). */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { GitChangesSummary, GitDiff, ProjectGitChangesPort, RequestUndoResult, TaskUndoResult, TaskUndoPreview } from "../core/project-git-changes.js";
import { gitChangePath as relativePath, validateCommitHistory, validateCommitHistoryDiff } from "../core/project-git-changes.js";
import { serviceRequestFailure } from "./service-request-error.js";
import { parseProjectCheckRun } from "@orchestra/schemas/wire/checks";

const INVALID = "PROJECT_GIT_REVIEW_RESPONSE_INVALID";
const TOO_LARGE = "PROJECT_GIT_REVIEW_TOO_LARGE";

/** UI-159/160: bounded authenticated reads by candidate, never arbitrary revisions. */
export function createProjectGitChangesClient(service: ConnectionBootstrap, fetchPort: typeof fetch = globalThis.fetch.bind(globalThis)): ProjectGitChangesPort {
  const base = new URL(service.serviceBaseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.pathname !== "/" || base.username || base.password || base.search || base.hash ||
      typeof service.sessionAuthorization !== "string" || service.sessionAuthorization.length < 16 || /[\r\n]/u.test(service.sessionAuthorization)) {
    throw new Error("PROJECT_GIT_REVIEW_BOOTSTRAP_INVALID");
  }

  /** Construct a scoped Git route, enforce response limits and retain safe failure coordinates without following redirects. */
  const request = async (projectId: string, candidateId: string, kind: "changes" | "diff" | "checks" | "history" | "historyDiff", signal: AbortSignal, path?: string,
    history?: { readonly revision?: string; readonly offset?: number }): Promise<unknown> => {
    const suffix = kind === "history" ? "history" : kind === "historyDiff" ? `history/${encodeURIComponent(identifier(candidateId))}/diff`
      : `candidates/${encodeURIComponent(identifier(candidateId))}/${kind}`;
    const url = new URL(`projects/${encodeURIComponent(identifier(projectId))}/workspace/${suffix}`, base);
    if (history?.revision !== undefined) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(history.revision)) invalid();
      url.searchParams.set("revision", history.revision);
    }
    if (history?.offset !== undefined) {
      if (!Number.isSafeInteger(history.offset) || history.offset < 0 || history.offset > 1_000_000) invalid();
      url.searchParams.set("offset", String(history.offset));
    }
    if (path !== undefined) url.searchParams.set("path", relativePath(path));
    signal.throwIfAborted();
    const response = await fetchPort(url, { method: "GET",
      headers: { "X-Orchestra-Session": service.sessionAuthorization, Accept: "application/json" },
      signal, cache: "no-store", credentials: "omit", redirect: "error" });
    if (response.status !== 200) {
      let code = response.status === 413 ? TOO_LARGE : [401, 403, 404].includes(response.status) ? "PROJECT_GIT_REVIEW_REFUSED" : "PROJECT_GIT_REVIEW_UNAVAILABLE";
      if (response.status === 409 && response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/problem+json") {
        try {
          const problem = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bounded(response, signal, 4096))) as Record<string, unknown>;
          if (problem?.status === 409 && typeof problem.code === "string" && ["PROJECT_GIT_CHANGESET_LIMIT", "PROJECT_GIT_DIFF_LIMIT"].includes(problem.code)) code = TOO_LARGE;
        } catch { signal.throwIfAborted(); }
      } else await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, code);
    }
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, INVALID);
    }
    const bytes = await bounded(response, signal, (kind === "changes" ? 16 : 8) * 1_048_576);
    signal.throwIfAborted();
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw serviceRequestFailure(response, INVALID); }
  };
  return {
    /** Read a validated history page tied to the optional revision and file filter. */
    async readHistory(projectId, signal, options = {}) {
      return validateCommitHistory(await request(projectId, "history", "history", signal, options.path, options), options);
    },
    /** Require the diff response to match both the selected history revision and commit. */
    async readHistoryDiff(projectId, revision, commitSha, signal, path) {
      return validateCommitHistoryDiff(await request(projectId, commitSha, "historyDiff", signal, path, { revision }),
        { revision, commitSha, ...(path === undefined ? {} : { path }) });
    },

    /** Load candidate file totals and verify their internal consistency. */
    async readSummary(projectId, candidateId, signal) {
      return validateGitChangesSummary(await request(projectId, candidateId, "changes", signal), candidateId);
    },

    /** Read the candidate patch, optionally restricted to one validated relative path. */
    async readDiff(projectId, candidateId, signal, path) {
      return validateGitDiff(await request(projectId, candidateId, "diff", signal, path), candidateId, path);
    },

    /** ADR-344: the result's latest check run, for this result only. */
    async readChecks(projectId, candidateId, signal) {
      try { return parseProjectCheckRun(await request(projectId, candidateId, "checks", signal), candidateId); }
      catch (error) {
        if (error instanceof Error && error.message === "PROJECT_CHECK_RUN_INVALID") invalid();
        throw error;
      }
    },

    /** ADR-343: undo the request's merges; a refusal names only its own typed reason, never other body text. */
    async undoRequest(projectId, requestId, idempotencyKey) {
      const path = `projects/${encodeURIComponent(identifier(projectId))}/requests/${encodeURIComponent(identifier(requestId))}/undo`;
      return validateRequestUndoResult(await postUndo(path, idempotencyKey, {}), requestId);
    },

    async previewTaskUndo(projectId, workItemId, keepCandidateId, signal) {
      const path = "projects/" + encodeURIComponent(identifier(projectId)) + "/tasks/" + encodeURIComponent(identifier(workItemId)) + "/undo-preview";
      return validateTaskUndoPreview(await postUndo(path, "task-preview:" + crypto.randomUUID(),
        keepCandidateId === undefined ? {} : { keepCandidateId: identifier(keepCandidateId) }, signal, 1_048_576), workItemId, keepCandidateId);
    },

    /** ADR-497: undo one Task's merges, or go back to one of its results; refusals name only their own typed reason. */
    async undoTask(projectId, workItemId, keepCandidateId, idempotencyKey, previewKey) {
      if (previewKey !== undefined && !/^[a-f0-9]{64}$/u.test(previewKey)) invalid();
      const path = `projects/${encodeURIComponent(identifier(projectId))}/tasks/${encodeURIComponent(identifier(workItemId))}/undo`;
      return validateTaskUndoResult(await postUndo(path, idempotencyKey, {
        ...(keepCandidateId === undefined ? {} : { keepCandidateId: identifier(keepCandidateId) }),
        ...(previewKey === undefined ? {} : { previewKey }) }), workItemId, keepCandidateId);
    },
  };

  /** Post one undo with its replay key; a refusal keeps only an undo, Task or Git workspace code. */
  async function postUndo(path: string, idempotencyKey: string, fields: Record<string, string>,
    signal = new AbortController().signal, maxBytes = 4096): Promise<unknown> {
    if (!/^[A-Za-z0-9:._-]{1,128}$/u.test(idempotencyKey)) invalid();
    const url = new URL(path, base);
    signal.throwIfAborted();
    const response = await fetchPort(url, { method: "POST", signal,
      headers: { "X-Orchestra-Session": service.sessionAuthorization, Accept: "application/json", "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ idempotencyKey, ...fields }), cache: "no-store", credentials: "omit", redirect: "error" });
    if (response.status !== 200) {
      let code = [401, 403, 404].includes(response.status) ? "REQUEST_UNDO_REFUSED" : "REQUEST_UNDO_UNAVAILABLE";
      try {
        const problem = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bounded(response, signal, 4096))) as Record<string, unknown> | null;
        if (typeof problem?.code === "string" && /^(?:REQUEST_UNDO|TASK_UNDO|PROJECT_GIT_UNDO|PROJECT_GIT_WORKSPACE)_[A-Z_]{2,64}$/u.test(problem.code)) code = problem.code;
      } catch { /* An unreadable body keeps the generic refusal. */ }
      throw serviceRequestFailure(response, code);
    }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bounded(response, signal, maxBytes))); }
    catch { throw serviceRequestFailure(response, INVALID); }
  }
}

/** Never confirm a preview from a different Task or go-back selection. */
function validateTaskUndoPreview(value: unknown, workItemId: string, keepCandidateId: string | undefined): TaskUndoPreview {
  const item = object(value, ["workItemId", "keepCandidateId", "previewKey", "targetCommit", "fileCount", "files", "taskCount", "tasks"]);
  if (item.workItemId !== workItemId || item.keepCandidateId !== keepCandidateId ||
      typeof item.previewKey !== "string" || !/^[a-f0-9]{64}$/u.test(item.previewKey) ||
      typeof item.targetCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(item.targetCommit) ||
      !Array.isArray(item.files) || !item.files.length || item.files.length !== Math.min(count(item.fileCount), 100) ||
      !Array.isArray(item.tasks) || item.tasks.length !== Math.min(count(item.taskCount), 50)) invalid();
  for (const file of item.files) relativePath(file);
  for (const raw of item.tasks) {
    const task = object(raw, ["workItemId", "title"]);
    if (identifier(task.workItemId) === workItemId || typeof task.title !== "string" || task.title.length > 256) invalid();
  }
  return item as unknown as TaskUndoPreview;
}

/** ADR-497: the Task undo answer names this Task, the kept result it was asked for and only a well-formed commit or reason. */
export function validateTaskUndoResult(value: unknown, workItemId: string, keepCandidateId: string | undefined): TaskUndoResult {
  const item = object(value, ["workItemId", "keepCandidateId", "status", "commitSha", "reasonCode"]);
  if (item.workItemId !== workItemId || item.keepCandidateId !== keepCandidateId || typeof item.status !== "string" ||
    !["ready", "undoing", "undone", "blocked"].includes(item.status)) invalid();
  if (item.commitSha !== undefined && (typeof item.commitSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(item.commitSha))) invalid();
  if (item.reasonCode !== undefined && (typeof item.reasonCode !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(item.reasonCode))) invalid();
  if ((item.status === "undone") !== (item.commitSha !== undefined) || (item.status === "blocked") !== (item.reasonCode !== undefined)) invalid();
  return item as unknown as TaskUndoResult;
}

/** ADR-343: the undo answer names this request and only a well-formed commit or reason. */
export function validateRequestUndoResult(value: unknown, requestId: string): RequestUndoResult {
  const item = object(value, ["requestId", "status", "commitSha", "reasonCode"]);
  if (item.requestId !== requestId || typeof item.status !== "string" || !["ready", "undoing", "undone", "blocked"].includes(item.status)) invalid();
  if (item.commitSha !== undefined && (typeof item.commitSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(item.commitSha))) invalid();
  if (item.reasonCode !== undefined && (typeof item.reasonCode !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(item.reasonCode))) invalid();
  if ((item.status === "undone") !== (item.commitSha !== undefined) || (item.status === "blocked") !== (item.reasonCode !== undefined)) invalid();
  return item as unknown as RequestUndoResult;
}

/** Reject duplicate paths, inconsistent totals and malformed rename/binary metadata before rendering. */
export function validateGitChangesSummary(value: unknown, candidateId: string): GitChangesSummary {
  const item = object(value, ["candidateId", "baseCommit", "commitSha", "filesChanged", "additions", "deletions", "binaryFiles", "files"]);
  identity(item, candidateId);
  for (const key of ["filesChanged", "additions", "deletions", "binaryFiles"]) count(item[key]);
  if (!Array.isArray(item.files) || item.files.length > 10_000 || item.files.length !== item.filesChanged) invalid();
  const paths = new Set<string>();
  let additions = 0, deletions = 0, binaryFiles = 0;
  for (const value of item.files) {
    const file = object(value, ["path", "previousPath", "status", "additions", "deletions", "binary"]);
    const path = relativePath(file.path);
    if (paths.has(path) || typeof file.status !== "string" || !["added", "modified", "deleted", "renamed", "typeChanged"].includes(file.status) || typeof file.binary !== "boolean") invalid();
    paths.add(path);
    if (file.status === "renamed") {
      if (relativePath(file.previousPath) === path) invalid();
    } else if (file.previousPath !== undefined) invalid();
    if (file.binary) {
      if (file.additions !== null || file.deletions !== null) invalid();
      binaryFiles += 1;
    } else {
      additions += count(file.additions); deletions += count(file.deletions);
    }
  }
  // Consistency validation only; display the server's totals, never derived ones.
  if (additions !== item.additions || deletions !== item.deletions || binaryFiles !== item.binaryFiles) invalid();
  return item as unknown as GitChangesSummary;
}

/** Match the requested candidate/path and enforce patch byte and line limits. */
export function validateGitDiff(value: unknown, candidateId: string, path?: string): GitDiff {
  const item = object(value, ["candidateId", "baseCommit", "commitSha", "path", "patch"]);
  identity(item, candidateId);
  if (item.path !== path || typeof item.patch !== "string") invalid();
  if (path !== undefined) relativePath(path);
  const lines = item.patch === "" ? 0 : item.patch.split("\n").length - (item.patch.endsWith("\n") ? 1 : 0);
  if (new TextEncoder().encode(item.patch).byteLength > 1_048_576 || lines > 20_000) throw new Error(TOO_LARGE);
  return item as unknown as GitDiff;
}

/** Bind a response to the requested candidate and require base/head hashes of the same Git object format. */
function identity(item: Record<string, unknown>, candidateId: string): void {
  if (item.candidateId !== identifier(candidateId)) invalid();
  for (const key of ["baseCommit", "commitSha"]) if (typeof item[key] !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(item[key])) invalid();
  if ((item.baseCommit as string).length !== (item.commitSha as string).length) invalid();
}

/** Admit only bounded symbolic identifiers before embedding them in a route. */
function identifier(value: unknown): string { if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) invalid(); return value; }

/** Reject negative, fractional and unsafe totals in the service response. */
function count(value: unknown): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(); return value; }

/** Require a record with only the allowed response fields. */
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}

/** Use the stable Git-review validation code instead of including untrusted payload details. */
function invalid(): never { throw new Error(INVALID); }

/** Enforce declared and observed byte counts, then cancel/release the stream on success or failure. */
async function bounded(response: Response, signal: AbortSignal, limit: number): Promise<Uint8Array> {
  const header = response.headers.get("content-length");
  if (header !== null && (!/^\d+$/u.test(header) || !Number.isSafeInteger(Number(header)) || Number(header) > limit)) {
    await response.body?.cancel().catch(() => undefined); throw serviceRequestFailure(response, TOO_LARGE);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) throw serviceRequestFailure(response, INVALID);
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      signal.throwIfAborted(); const result = await reader.read(); if (result.done) break;
      length += result.value.byteLength;
      if (length > limit) throw serviceRequestFailure(response, TOO_LARGE);
      chunks.push(result.value);
    }
    if (header !== null && Number(header) !== length) throw serviceRequestFailure(response, INVALID);
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
