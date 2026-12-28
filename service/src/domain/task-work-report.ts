/** PM-125/126, ADR-203: owner observations and file bindings.
 * Contract: schemas/task-working-set/task-working-set-checkpoint.v1.schema.json#/$defs/TaskWorkReport.
 */
import { canonicalize, type CanonicalValue } from "./action-hash.js";

/** Owner-authored check outcome and supporting files; required marks outcomes that prevent successful settlement unless passed. */
export interface TaskCheckObservation {
  readonly name: string;
  readonly outcome: "passed" | "failed" | "inconclusive" | "notRun";
  readonly details: string;
  readonly files: readonly string[];
  readonly required: boolean;
  /** Browser files are screenshots. For fileInputs only, files declares every input of a deterministic file-only check. */
  readonly kind?: "browser" | "fileInputs";
}
/** An exact committed result, or legacy explicit paths and a retain-uncommitted policy. */
export interface TaskRepositoryChanges {
  readonly paths?: readonly string[];
  readonly commitSha?: string;
  readonly mode: "commit" | "keepUncommitted";
}
/** Unbound owner input; file digests and stable references are added after workspace capture. */
export interface TaskWorkReportInput {
  readonly repositoryChanges?: TaskRepositoryChanges;
  readonly reportOnly?: boolean;
  readonly files: readonly string[];
  readonly checks: readonly TaskCheckObservation[];
}
/** This is an owner report, never a certificate that Orchestra ran the checks. */
export interface TaskWorkReport {
  readonly repositoryChanges?: TaskRepositoryChanges;
  readonly reportOnly?: boolean;
  readonly source: "taskOwner";
  readonly taskId: string;
  readonly attemptId: string;
  readonly inputDigest: string;
  readonly workspaceDigest: string;
  readonly files: readonly { readonly path: string; readonly digest: string; readonly referenceId: string }[];
  readonly checks: readonly (TaskCheckObservation & { readonly referenceId: string })[];
}

/** Canonicalizes report data before the injected SHA-256 implementation creates a stable, prefixed digest. */
export function taskReportDigest(value: unknown, digest: (preimage: string) => string): string {
  return `sha256:${digest(canonicalize(value as CanonicalValue))}`;
}
/** Rejects extra fields at each report level so unrecognized claims cannot enter the normalized report. */
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error("TASK_WORK_REPORT_INVALID");
  }
  return value as Record<string, unknown>;
}
/** Keeps bounded nonblank text unchanged and rejects NUL. */
function text(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum || value.includes("\0")) throw new Error("TASK_WORK_REPORT_INVALID");
  return value;
}
/** Bounds report arrays while allowing an empty evidence or check set. */
function list(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new Error("TASK_WORK_REPORT_INVALID");
  return value;
}
/** Match only the workspace-relative picture names issued by generate_image. Callers still verify bytes and containment. */
export function isGeneratedPicturePath(path: string): boolean {
  return /^generated-images\/image-[0-9a-f-]{36}\.(?:png|jpg|webp)$/u.test(path);
}

/** Normalizes slash direction and rejects absolute or traversing paths; physical containment remains the workspace adapter's responsibility. */
export function taskReportPath(value: unknown): string {
  const path = text(value, 1_024).replaceAll("\\", "/");
  if (path.startsWith("/") || /^[A-Za-z]:/u.test(path) || /[\r\n]/u.test(path) ||
    path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
  return path;
}
/** An immutable commit identifies source without a file inventory; older path-based reports remain valid. */
export function parseTaskRepositoryChanges(value: unknown): TaskRepositoryChanges {
  const input = object(value, ["paths", "mode", "commitSha"]);
  if (input.mode !== "commit" && input.mode !== "keepUncommitted") throw new Error("TASK_WORK_REPORT_INVALID");
  if (input.commitSha !== undefined && (input.mode !== "commit" || typeof input.commitSha !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(input.commitSha))) throw new Error("TASK_WORK_REPORT_INVALID");
  const paths = input.paths === undefined ? undefined : [...new Set(list(input.paths, 64).map(taskReportPath))];
  if (paths?.length === 0 || paths === undefined && input.commitSha === undefined) throw new Error("TASK_WORK_REPORT_INVALID");
  return { mode: input.mode, ...(paths === undefined ? {} : { paths }),
    ...(input.commitSha === undefined ? {} : { commitSha: input.commitSha as string }) };
}
/** Normalizes optional file/check lists and validates owner observations before binding them to an attempt. */
export function parseTaskWorkReportInput(value: unknown): TaskWorkReportInput {
  const input = object(value, ["files", "checks", "reportOnly", "repositoryChanges"]);
  if (input.reportOnly !== undefined && typeof input.reportOnly !== "boolean") throw new Error("TASK_WORK_REPORT_INVALID");
  return {
    ...(input.repositoryChanges === undefined ? {} : { repositoryChanges: parseTaskRepositoryChanges(input.repositoryChanges) }),
    ...(input.reportOnly === undefined ? {} : { reportOnly: input.reportOnly }),
    files: [...new Set(list(input.files === undefined ? [] : input.files, 64).map(taskReportPath))],
    checks: list(input.checks === undefined ? [] : input.checks, 32).map(value => {
      const check = object(value, ["name", "outcome", "details", "files", "required", "kind"]);
      if (!["passed", "failed", "inconclusive", "notRun"].includes(String(check.outcome)) ||
        (check.required !== undefined && typeof check.required !== "boolean") ||
        (check.kind !== undefined && check.kind !== "browser" && check.kind !== "fileInputs")) throw new Error("TASK_WORK_REPORT_INVALID");
      const files = [...new Set(list(check.files === undefined ? [] : check.files, 64).map(taskReportPath))];
      if (check.kind === "fileInputs" && !files.length) throw new Error("TASK_WORK_REPORT_INVALID");
      return { name: text(check.name, 256), outcome: check.outcome as TaskCheckObservation["outcome"],
        details: text(check.details, 2_048), files, required: check.required === true,
        ...(check.kind === undefined ? {} : { kind: check.kind }) };
    }),
  };
}
/** Binds reported files to captured digests and checks to attempt-specific references; missing captured files reject the entire report. */
export function bindTaskWorkReport(input: TaskWorkReportInput, scope: {
  readonly taskId: string; readonly attemptId: string; readonly workspaceDigest: string;
  readonly digest: (preimage: string) => string;
  readonly files: readonly { readonly relativePath: string; readonly digest: string }[];
}): TaskWorkReport {
  const available = new Map(scope.files.map(file => [file.relativePath, file.digest]));
  const paths = [...new Set([...input.files, ...input.checks.flatMap(check => check.files)])];
  if (paths.length > 64) throw new Error("TASK_REPORT_FILES_LIMIT_EXCEEDED");
  return {
    source: "taskOwner", taskId: scope.taskId, attemptId: scope.attemptId,
    ...(input.repositoryChanges === undefined ? {} : { repositoryChanges: input.repositoryChanges }),
    ...(input.reportOnly === undefined ? {} : { reportOnly: input.reportOnly }),
    inputDigest: taskReportDigest(input, scope.digest), workspaceDigest: scope.workspaceDigest,
    files: paths.map((path, index) => {
      const digest = available.get(path);
      if (!digest) throw new Error(`TASK_REPORT_FILE_${index}_NOT_FOUND`);
      return { path, digest, referenceId: `file:${taskReportDigest([scope.taskId, path, digest], scope.digest).slice(7)}` };
    }),
    checks: input.checks.map((check, index) => ({ ...check,
      referenceId: `owner-check:${taskReportDigest([scope.taskId, scope.attemptId, index, check], scope.digest).slice(7)}` })),
  };
}
/** Validates a stored report's shape, digest syntax and reference syntax; it does not recompute content hashes. */
export function parseTaskWorkReport(value: unknown): TaskWorkReport {
  const report = object(value, ["source", "taskId", "attemptId", "inputDigest", "workspaceDigest", "files", "checks", "reportOnly", "repositoryChanges"]);
  if (report.reportOnly !== undefined && typeof report.reportOnly !== "boolean") throw new Error("TASK_WORK_REPORT_INVALID");
  if (report.source !== "taskOwner") throw new Error("TASK_WORK_REPORT_INVALID");
  const hash = (value: unknown) => { const result = text(value, 71); if (!/^sha256:[a-f0-9]{64}$/u.test(result)) throw new Error("TASK_WORK_REPORT_INVALID"); return result; };
  const reference = (value: unknown) => { const result = text(value, 512); if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/u.test(result)) throw new Error("TASK_WORK_REPORT_INVALID"); return result; };
  const checks = list(report.checks, 32).map(value => {
    const check = object(value, ["name", "outcome", "details", "files", "required", "kind", "referenceId"]);
    if (!Array.isArray(check.files) || typeof check.required !== "boolean") throw new Error("TASK_WORK_REPORT_INVALID");
    const { referenceId, ...observation } = check;
    return { ...parseTaskWorkReportInput({ checks: [observation] }).checks[0]!, referenceId: reference(referenceId) };
  });
  return { source: "taskOwner", taskId: reference(report.taskId), attemptId: reference(report.attemptId),
    ...(report.repositoryChanges === undefined ? {} : { repositoryChanges: parseTaskRepositoryChanges(report.repositoryChanges) }),
    ...(report.reportOnly === undefined ? {} : { reportOnly: report.reportOnly }),
    inputDigest: hash(report.inputDigest), workspaceDigest: hash(report.workspaceDigest), checks,
    files: list(report.files, 64).map(value => { const file = object(value, ["path", "digest", "referenceId"]);
      return { path: taskReportPath(file.path), digest: hash(file.digest), referenceId: reference(file.referenceId) }; }) };
}

/** ADR-350: at most this many screenshots of one browser check are kept and shown. */
export const BROWSER_CHECK_SCREENSHOTS = 4;
const SCREENSHOT_FILE = /\.(?:png|jpe?g|webp|gif)$/iu;

/** ADR-350: the image files one browser check cites, with the SHA-256 (hex) captured with the report, in citation order. */
export function browserCheckScreenshots(report: TaskWorkReport, check: TaskWorkReport["checks"][number]):
  readonly { readonly path: string; readonly sha256: string }[] {
  if (check.kind !== "browser") return [];
  const digests = new Map(report.files.map(file => [file.path, file.digest]));
  return check.files.filter(path => SCREENSHOT_FILE.test(path)).flatMap(path => {
    const digest = digests.get(path);
    return digest === undefined ? [] : [{ path, sha256: digest.slice("sha256:".length) }];
  }).slice(0, BROWSER_CHECK_SCREENSHOTS);
}

/** Rejects explicitly required checks that did not pass; absent reports and optional checks do not fail this guard. */
export function requireReportedChecks(report: TaskWorkReport | undefined): void {
  if (report?.checks.some(check => check.required && check.outcome !== "passed")) throw new Error("TASK_REQUIRED_REPORTED_CHECK_NOT_PASSED");
}
