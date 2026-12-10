/** Optional cleanup is isolated, preemptible and cannot keep the service alive. */
import { getAsset, isSea } from "node:sea";
import { lstat, open, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { CHECKOUT_ARCHIVE_WORKER_KIND, type CheckoutArchiveWorkerInput } from "./task-checkout-archive-worker.js";
import { TaskCheckoutArchiveError, type TaskCheckoutArchiveInput, type TaskCheckoutArchiveOptions, type TaskCheckoutSourceMutation } from "./task-checkout-archive.js";

export const CHECKOUT_ARCHIVE_WORKER_ASSET = "orchestra.checkout-archive-worker.cjs";
type Reply = { readonly type: string; readonly id?: number; readonly value?: unknown; readonly ok?: boolean; readonly code?: string };
export interface BackgroundTaskCheckoutArchiveOptions extends TaskCheckoutArchiveOptions {
  /** Test seam for the release-owned worker boundary, never a model-supplied script. */
  readonly launch?: (source: string | URL, options: WorkerOptions) => Worker;
  /** Existing runtime-stop preference; optional private cleanup never delays foreground cancellation. */
  readonly stopTimeoutMs: () => number;
  readonly schedule?: (run: () => void, delayMs: number) => unknown;
  readonly unschedule?: (handle: unknown) => void;
}

/** Independent parent containment: the child may mutate only this exact source/quarantine pair. */
function sourceEffect(input: TaskCheckoutArchiveInput, value: unknown): TaskCheckoutSourceMutation {
  const invalid = () => { throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_INVALID"); };
  if (value === null || typeof value !== "object") return invalid();
  const effect = value as TaskCheckoutSourceMutation;
  const normalized = (path: unknown): path is string => typeof path === "string" && isAbsolute(path) && resolve(path) === path;
  if (!normalized(effect.from)) return invalid();
  const quarantine = (path: string, nested = false) => {
    const tail = relative(dirname(input.sourceRoot), path), first = tail.split(sep)[0]!;
    const prefix = `.orchestra-checkout-archive-${input.id}-`;
    return !isAbsolute(tail) && first.startsWith(prefix) && /^[A-Za-z0-9_-]{1,128}$/u.test(first.slice(prefix.length)) &&
      (nested || tail === first) && !tail.split(sep).includes("..");
  };
  if (effect.operation === "rename") {
    if (!normalized(effect.to) || !(effect.from === input.sourceRoot && quarantine(effect.to) ||
        effect.to === input.sourceRoot && quarantine(effect.from))) return invalid();
  } else if (!["unlink", "rmdir"].includes(effect.operation) || !quarantine(effect.from, true)) return invalid();
  return effect;
}

/** Each pass owns one worker; interruption retains the journaled archive/quarantine for exact restoration. */
export class BackgroundTaskCheckoutArchive {
  constructor(private readonly options: BackgroundTaskCheckoutArchiveOptions) {}

  async archive(input: TaskCheckoutArchiveInput, validate: () => Promise<void>, signal: AbortSignal): Promise<void> {
    return this.#run(input, validate, signal);
  }

  /** The expensive cross-checkout metadata walk shares the release-owned worker, never the HTTP event loop. */
  async assertNoIncomingLinks(input: TaskCheckoutArchiveInput, projectRoot: string, signal: AbortSignal): Promise<void> {
    return this.#run(input, async () => {}, signal, projectRoot);
  }

  async #run(input: TaskCheckoutArchiveInput, validate: () => Promise<void>, signal: AbortSignal, inspectLinksFrom?: string): Promise<void> {
    if (signal.aborted) throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED");
    const data: CheckoutArchiveWorkerInput = { kind: CHECKOUT_ARCHIVE_WORKER_KIND, root: this.options.root, now: this.options.now(), input,
      ...(inspectLinksFrom === undefined ? {} : { inspectLinksFrom }) };
    const packed = isSea();
    const source = packed ? getAsset(CHECKOUT_ARCHIVE_WORKER_ASSET, "utf8") : new URL("./task-checkout-archive-worker.js", import.meta.url);
    const worker = (this.options.launch ?? ((entry, options) => new Worker(entry, options)))(source,
      { workerData: data, ...(packed ? { eval: true } : {}), name: "checkout-maintenance" });
    await new Promise<void>((resolve, reject) => {
      type Lease = { readonly id: number; readonly release: () => void; done: Promise<void>; granted: boolean; leaving: boolean };
      let ended = false, settled = false, stopping = false, result: Reply | undefined, failure: unknown, stopTimer: unknown;
      let currentLease: Lease | undefined;
      const leases = new Set<Lease>();
      const effects = new Set<Promise<void>>();
      const unschedule = this.options.unschedule ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
      const reply = (id: number, ok: boolean, value?: unknown) => {
        const accepted = ok && !stopping && !signal.aborted && failure === undefined;
        try { if (!ended) worker.postMessage({ id, ok: accepted, ...(accepted && value !== undefined ? { value } : {}) }); }
        catch { /* A closed optional worker never raises an application failure. */ }
      };
      const finish = async (error?: unknown) => {
        // All source writes are owned here, so a terminated/unresponsive worker
        // cannot issue a late rename or unlink after custody has been released.
        await Promise.allSettled([...effects]);
        for (const lease of leases) lease.release();
        await Promise.allSettled([...leases].filter(lease => lease.granted).map(lease => lease.done));
        if (settled) return;
        settled = true;
        if (error !== undefined) reject(error); else resolve();
      };
      const stop = () => {
        if (ended || stopping) return;
        stopping = true;
        failure ??= new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED");
        try {
          worker.postMessage({ type: "abort" });
          const schedule = this.options.schedule ?? ((run: () => void, delay: number) => { const timer = setTimeout(run, delay); timer.unref(); return timer; });
          stopTimer = schedule(() => { void worker.terminate().catch(() => undefined); }, this.options.stopTimeoutMs());
        } catch { /* The exit/error handlers retain the failure and release custody. */ }
        // Let private CAS streams finish their finally cleanup in the background.
        // Source effects are fenced by the aborted signal before returning reuse.
        void finish(failure);
      };
      worker.on("message", (raw: unknown) => {
        if (ended) return;
        if (raw === null || typeof raw !== "object" || typeof (raw as Reply).type !== "string") { stop(); return; }
        const message = raw as Reply;
        if (message.type === "result") { result = message; return; }
        if (message.type === "leave" && Number.isSafeInteger(message.id)) {
          const lease = currentLease;
          if (lease === undefined || lease.id !== message.id || !lease.granted || lease.leaving) { reply(message.id!, false); return; }
          lease.leaving = true;
          void Promise.allSettled([...effects]).then(() => lease.release());
          return;
        }
        if (!Number.isSafeInteger(message.id)) { stop(); return; }
        const id = message.id!;
        if (signal.aborted || failure !== undefined) { reply(id, false); return; }
        // Metadata-only inspection never receives source-write or archive-publication authority.
        if (inspectLinksFrom !== undefined) { stop(); return; }
        if (message.type === "publish") {
          const effect = Promise.resolve().then(async () => {
            const value = message.value as { id?: unknown; contents?: unknown } | null;
            if (value?.id !== input.id || typeof value.contents !== "string" || Buffer.byteLength(value.contents) > 1024) {
              throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_INVALID");
            }
            const pointer = JSON.parse(value.contents) as { version?: unknown; generation?: unknown; readySha256?: unknown };
            if (pointer.version !== 1 || typeof pointer.generation !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(pointer.generation) ||
                typeof pointer.readySha256 !== "string" || !/^[a-f0-9]{64}$/u.test(pointer.readySha256)) throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_INVALID");
            if (signal.aborted || failure !== undefined || ended) throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED");
            const token = this.options.createId();
            if (!/^[A-Za-z0-9_-]{1,128}$/u.test(token)) throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_INVALID");
            const target = join(this.options.root, "archives", input.id, "current.json"), temporary = `${target}.${token}.writing`;
            const file = await open(temporary, "wx", 0o600);
            let owned: { readonly dev: number; readonly ino: number } | undefined;
            try {
              owned = await file.stat();
              await file.writeFile(value.contents); await file.sync(); await file.close();
              if (signal.aborted || failure !== undefined || ended) throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED");
              await rename(temporary, target);
              try { const directory = await open(dirname(target), "r"); try { await directory.sync(); } finally { await directory.close(); } }
              catch (error) { if (!["EISDIR", "EPERM", "EACCES", "ENOTSUP", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
            } finally {
              await file.close().catch(() => undefined);
              const remaining = await lstat(temporary).catch(() => undefined);
              if (owned !== undefined && remaining?.isFile() && remaining.dev === owned.dev && remaining.ino === owned.ino) await unlink(temporary).catch(() => undefined);
            }
          });
          effects.add(effect);
          void effect.then(() => reply(id, true), () => reply(id, false)).finally(() => { effects.delete(effect); });
          return;
        }
        if (message.type === "effect" && currentLease?.granted && !currentLease.leaving) {
          const effect = Promise.resolve().then(async () => {
            if (signal.aborted || failure !== undefined || ended) throw new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED");
            const selected = sourceEffect(input, message.value);
            if (selected.operation === "rename") await rename(selected.from, selected.to);
            else if (selected.operation === "unlink") await unlink(selected.from);
            else await rmdir(selected.from);
          });
          effects.add(effect);
          void effect.then(() => reply(id, true), () => reply(id, false)).finally(() => { effects.delete(effect); });
          return;
        }
        if (message.type === "enter" && message.value === input.sourceRoot) {
          // A queued or leaving lease still owns its place in the parent's
          // physical mutation queue. Never replace it with another request.
          if (currentLease !== undefined) { reply(id, false); return; }
          let release!: () => void;
          const released = new Promise<void>(done => { release = done; });
          const lease: Lease = { id, release, done: Promise.resolve(), granted: false, leaving: false };
          currentLease = lease;
          leases.add(lease);
          const action = async () => { if (ended || signal.aborted || failure !== undefined) return; lease.granted = true; reply(id, true, id); await released; };
          lease.done = Promise.resolve().then(() => this.options.withMutation ? this.options.withMutation(input.sourceRoot, action) : action())
            .catch(() => { reply(id, false); })
            .finally(() => { if (currentLease === lease) currentLease = undefined; });
          return;
        }
        void Promise.resolve().then(async () => {
          if (ended || signal.aborted || failure !== undefined) return;
          if (message.type === "validate") { await validate(); reply(id, true); }
          else if (message.type === "resolve" && typeof message.value === "string") {
            reply(id, true, await (this.options.resolveSourceRoot?.(message.value) ?? message.value));
          } else reply(id, false);
        }).catch(() => { reply(id, false); });
      });
      worker.on("error", () => { failure ??= new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_WORKER_FAILED"); });
      worker.once("exit", exitCode => {
        ended = true;
        signal.removeEventListener("abort", stop);
        if (stopTimer !== undefined) { try { unschedule(stopTimer); } catch { /* Optional timer cleanup. */ } }
        const error = signal.aborted ? new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED") : failure ??
          (exitCode !== 0 || result?.ok !== true ? new TaskCheckoutArchiveError(
            typeof result?.code === "string" && /^TASK_CHECKOUT_ARCHIVE_[A-Z_]+$/u.test(result.code) ? result.code : "TASK_CHECKOUT_ARCHIVE_WORKER_FAILED") : undefined);
        void finish(error);
      });
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      // Message listeners ref the worker's port; unref only after installing
      // them, so optional maintenance cannot hold service process shutdown.
      worker.unref();
    });
  }
}
