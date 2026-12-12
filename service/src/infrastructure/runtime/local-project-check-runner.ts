/**
 * ADR-344/P10CHECKS-01: run the human's checks in ordered groups, stopping after the first failed group.
 * Each command runs through the native command owner (PowerShell under the supervisor's Job Object
 * on Windows, `sh` in its own process group elsewhere), so a timeout stops its whole process tree.
 */
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PROJECT_CHECK_LIMITS, type ProjectCheckResult } from "../../domain/index.js";
import type { ProjectCheckRunRequest, ProjectCheckRunnerPort, ProjectGitWorkspacePort } from "../../ports/index.js";

/** The readable side of a launched command, as Node's child process exposes it. */
interface CheckCommandChild {
  readonly stdout: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  readonly stderr: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  once(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

/** A launched command and the stop that ends its whole process tree, as the native command owner returns them. */
export interface CheckCommandProcess {
  readonly child: CheckCommandChild;
  stop(): Promise<void>;
}

/** Launch one command line in a folder with an explicit environment; the receipt path is the native owner's stop proof. */
export type CheckCommandLauncher = (input: {
  readonly command: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly receiptPath: string;
}) => CheckCommandProcess;

/** The operating system's basic variables, the same names agents' commands receive; never Orchestra's or a provider's credentials. */
const CHECK_ENVIRONMENT = [
  "APPDATA", "COMSPEC", "HOME", "LANG", "LC_ALL", "LOCALAPPDATA", "LOGNAME", "PATH", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES",
  "PROGRAMFILES(X86)", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "USER", "USERPROFILE", "WINDIR",
] as const;

/** Run checks one result at a time per project through Git custody's check folder. */
export class LocalProjectCheckRunner implements ProjectCheckRunnerPort {
  constructor(private readonly options: {
    readonly folders: Required<Pick<ProjectGitWorkspacePort, "withCheckFolder">>;
    /** The native command owner, loaded on first use. */
    readonly launcher: () => Promise<CheckCommandLauncher>;
    readonly parentEnvironment: Readonly<Record<string, string | undefined>>;
    /** Where the native owner writes each command's stop proof. */
    readonly receiptRoot: string;
    readonly now?: () => number;
    readonly schedule?: (callback: () => void, delayMs: number) => unknown;
    readonly unschedule?: (handle: unknown) => void;
  }) {}

  /** Only explicitly independent neighbours overlap. Drain every launched command before releasing the folder. */
  run(request: ProjectCheckRunRequest): Promise<readonly ProjectCheckResult[]> {
    return this.options.folders.withCheckFolder({ projectId: request.projectId, repositoryId: request.repositoryId,
      repositoryGeneration: request.repositoryGeneration, candidateId: request.candidateId, commitSha: request.commitSha,
      ...(request.merge === undefined ? {} : { merge: request.merge }) }, async (root) => {
      const results: ProjectCheckResult[] = [];
      let stopped = false;
      for (let start = 0; start < request.commands.length;) {
        let end = start + 1;
        while (request.commands[end]?.parallelWithPrevious) end++;
        const group = await Promise.all(request.commands.slice(start, end).map(async ({ name, command }, offset): Promise<ProjectCheckResult> => {
          if (stopped) return { name, command, status: "skipped" };
          try {
            return { name, command, ...await this.#runOne(request, start + offset, command, root) };
          } catch {
            return { name, command, status: "error", reasonCode: "PROJECT_CHECKS_COMMAND_FAILED" };
          }
        }));
        results.push(...group);
        stopped = group.some(result => result.status !== "passed");
        start = end;
      }
      return results;
    });
  }

  /** Run one command to its exit or its timeout and keep the end of its output. */
  async #runOne(request: ProjectCheckRunRequest, index: number, command: string, cwd: string): Promise<Omit<ProjectCheckResult, "name" | "command">> {
    const now = this.options.now ?? Date.now;
    const schedule = this.options.schedule ?? ((callback: () => void, delay: number) => setTimeout(callback, delay));
    const unschedule = this.options.unschedule ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
    const started = now();
    let launcher: CheckCommandLauncher;
    try { launcher = await this.options.launcher(); }
    catch { return { status: "error", reasonCode: "PROJECT_CHECKS_COMMAND_OWNER_UNAVAILABLE" }; }
    await mkdir(this.options.receiptRoot, { recursive: true });
    const receiptPath = join(this.options.receiptRoot,
      createHash("sha256").update(`${request.runId}\0${index}`).digest("hex").slice(0, 32) + ".json");
    const output = new OutputTail(PROJECT_CHECK_LIMITS.outputBytes);
    let owned: CheckCommandProcess;
    try {
      owned = launcher({ command, cwd, environment: checkEnvironment(this.options.parentEnvironment), receiptPath });
    } catch {
      return { status: "error", reasonCode: "PROJECT_CHECKS_COMMAND_OWNER_UNAVAILABLE" };
    }
    owned.child.stdout?.on("data", chunk => output.push(chunk));
    owned.child.stderr?.on("data", chunk => output.push(chunk));
    const outcome = await new Promise<{ readonly kind: "exit"; readonly code: number | null } | { readonly kind: "error" } | { readonly kind: "timeout" }>(
      (resolve) => {
        const timer = schedule(() => resolve({ kind: "timeout" }), request.timeoutMs);
        owned.child.once("exit", (code) => { unschedule(timer); resolve({ kind: "exit", code }); });
        owned.child.once("error", () => { unschedule(timer); resolve({ kind: "error" }); });
      });
    let stopUnconfirmed = false;
    if (outcome.kind !== "exit") await owned.stop().catch(() => { stopUnconfirmed = true; });
    await rm(receiptPath, { force: true }).catch(() => undefined);
    const tail = output.text();
    const common = { durationMs: Math.max(0, now() - started), ...(tail.text === "" ? {} : { output: tail.text }),
      ...(tail.truncated ? { outputTruncated: true } : {}) };
    if (outcome.kind === "timeout") return { status: "timedOut", ...common, ...(stopUnconfirmed ? { reasonCode: "PROJECT_CHECKS_STOP_UNCONFIRMED" } : {}) };
    if (outcome.kind === "error") return { status: "error", ...common, reasonCode: "PROJECT_CHECKS_COMMAND_UNAVAILABLE" };
    return outcome.code === 0 ? { status: "passed", exitCode: 0, ...common }
      : { status: "failed", ...(outcome.code === null ? {} : { exitCode: outcome.code }), ...common };
  }
}

/** The basic variables of the person's environment and `CI=true`, so test tools run once without prompting. */
export function checkEnvironment(parent: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const byUpperName = new Map(Object.entries(parent).map(([name, value]) => [name.toUpperCase(), value]));
  return { ...Object.fromEntries(CHECK_ENVIRONMENT.flatMap((name) => {
    const value = byUpperName.get(name);
    return value === undefined ? [] : [[name, value]];
  })), CI: "true" };
}

/** Keep only the last `limit` bytes of a command's output, as readable text without terminal escapes. */
class OutputTail {
  #chunks: Buffer[] = [];
  #size = 0;
  #dropped = false;
  constructor(private readonly limit: number) {}
  push(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#size += chunk.byteLength;
    if (this.#size > this.limit * 2) {
      const kept = Buffer.concat(this.#chunks).subarray(-this.limit);
      this.#chunks = [kept];
      this.#size = kept.byteLength;
      this.#dropped = true;
    }
  }
  text(): { readonly text: string; readonly truncated: boolean } {
    const all = Buffer.concat(this.#chunks);
    const kept = all.byteLength > this.limit ? all.subarray(-this.limit) : all;
    const text = kept.toString("utf8")
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/gu, "")
      .replace(/\r\n/gu, "\n").split("\n").map(line => line.slice(line.lastIndexOf("\r") + 1)).join("\n")
      .replace(/\u0000/gu, "");
    return { text, truncated: this.#dropped || all.byteLength > this.limit };
  }
}
