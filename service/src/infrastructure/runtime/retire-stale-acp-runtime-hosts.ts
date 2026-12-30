/** Retire idle ACP hosts while this sidecar owns the data-root lease. Warm sessions survive normal startup. */
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readDescriptor, type RuntimeDescriptor } from "./reconnectable-acp-runtime-host-client.js";

const MAX_ATTEMPTS = 2048;
const DEADLINE_MS = 2500;
const RETIRE_CONFIRM_MS = 6000;

export interface AcpHostRetirementSummary {
  readonly inspected: number;
  readonly retired: number;
  readonly active: number;
  readonly unavailable: number;
  readonly truncated: boolean;
}

/** Scan Orchestra-owned descriptors only; never inspect a project checkout or infer work state from Task text. */
export async function retireStaleAcpRuntimeHosts(options: {
  readonly attemptsRoot: string;
  readonly runtimeReleaseDigest: string;
  /** Only the draining owner may retire its own release. Bound the sweep by the configured stop budget. */
  readonly shutdownBudgetMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly isProcessAlive?: (pid: number) => boolean;
}): Promise<AcpHostRetirementSummary> {
  const until = options.shutdownBudgetMs === undefined ? Infinity : performance.now() + options.shutdownBudgetMs;
  let entries;
  try {
    if (!(await lstat(options.attemptsRoot)).isDirectory() ||
        (await lstat(options.attemptsRoot)).isSymbolicLink()) throw new Error("invalid root");
    entries = await readdir(options.attemptsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { inspected: 0, retired: 0, active: 0, unavailable: 0, truncated: false };
    }
    throw error;
  }
  const root = await realpath(options.attemptsRoot);
  const attempts = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{32,64}$/u.test(entry.name));
  let inspected = 0, retired = 0, active = 0, unavailable = 0;
  const selected = attempts.slice(0, MAX_ATTEMPTS);
  let cursor = 0;
  /** Bound concurrent disk and loopback reads without serially delaying ACP readiness for every retained attempt. */
  const worker = async (): Promise<void> => {
    while (cursor < selected.length && performance.now() < until) {
      const entry = selected[cursor++];
      if (entry === undefined) break;
      const directory = join(root, entry.name, "runtime-service");
      try {
        const stat = await lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) continue;
        const descriptor = await readDescriptor(join(directory, "connection.json"));
        if (descriptor === undefined || descriptor.stopped ||
            (options.shutdownBudgetMs === undefined && descriptor.runtimeReleaseDigest === options.runtimeReleaseDigest)) continue;
        inspected += 1;
        if (!Number.isSafeInteger(descriptor.pid) || descriptor.pid! < 1 ||
            !(options.isProcessAlive ?? processAlive)(descriptor.pid!)) { unavailable += 1; continue; }
        // ADR-388: an idle host retires even with unobserved tool calls; its receipts stay and its Task's next start reports them.
        const outcome = await retireOne(descriptor, directory, options.fetchImpl ?? fetch, until);
        if (outcome === "active") { active += 1; continue; }
        if (outcome === "unavailable") { unavailable += 1; continue; }
        retired += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unavailable += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, selected.length) }, () => worker()));
  return { inspected, retired, active, unavailable, truncated: cursor < attempts.length };
}

/** Ask the host to atomically retire itself; a legacy host without the atomic operation remains for exact-project recovery. */
async function retireOne(descriptor: RuntimeDescriptor, directory: string, fetchImpl: typeof fetch, until: number): Promise<"retired" | "active" | "unavailable"> {
  const timeout = Math.ceil(Math.min(DEADLINE_MS, until - performance.now()));
  if (timeout <= 0) return "unavailable";
  const retirement = await request(fetchImpl, descriptor, "/runtime/v1/retire-idle", timeout, {
    binding: descriptor.binding, configurationDigest: descriptor.configurationDigest,
  });
  if (retirement.status === 202) return await stopped(directory, descriptor, until) ? "retired" : "unavailable";
  if (retirement.code === "ACP_RUNTIME_RETIRE_NOT_IDLE") return "active";
  return "unavailable";
}

/** Bound every local control call and decode only its small protocol receipt. */
async function request(fetchImpl: typeof fetch, descriptor: RuntimeDescriptor, path: string, timeout: number, body?: object):
    Promise<{ status: number; code?: string; body: Record<string, unknown> }> {
  try {
    const response = await fetchImpl(new URL(path, descriptor.baseUrl), {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: { Authorization: `Bearer ${descriptor.token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.body) throw new Error("missing receipt");
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > 16_384) throw new Error("oversized receipt");
      chunks.push(Buffer.from(chunk));
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!record(value)) throw new Error("invalid receipt");
    const error = value["error"];
    return { status: response.status, body: value,
      ...(record(error) && typeof error["code"] === "string" ? { code: error["code"] } : {}) };
  } catch { return { status: 0, body: {} }; }
}

/** Require the stopped descriptor, which is written only after native child-stop proof. */
async function stopped(directory: string, expected: RuntimeDescriptor, until: number): Promise<boolean> {
  const deadline = Math.min(until, performance.now() + RETIRE_CONFIRM_MS);
  while (performance.now() < deadline) {
    const current = await readDescriptor(join(directory, "connection.json"));
    if (current?.instanceId !== expected.instanceId || current.pid !== expected.pid ||
        current.configurationDigest !== expected.configurationDigest) return false;
    if (current.stopped === true) return true;
    const delay = Math.min(100, deadline - performance.now());
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  }
  return false;
}

/** A reused PID is only a discovery hint: endpoint authentication and binding still fence retirement. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Reject arrays and primitives before using a protocol record. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
