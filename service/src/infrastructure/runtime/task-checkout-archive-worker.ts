/** Release-owned archive entry point. Filesystem/codec work never runs on the HTTP event loop. */
import { randomUUID } from "node:crypto";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { assertNoIncomingTaskCheckoutLinks, TaskCheckoutArchive, type TaskCheckoutArchiveInput } from "./task-checkout-archive.js";

export const CHECKOUT_ARCHIVE_WORKER_KIND = "orchestra.checkout-archive-worker.v1";
export interface CheckoutArchiveWorkerInput {
  readonly kind: typeof CHECKOUT_ARCHIVE_WORKER_KIND;
  readonly root: string;
  readonly now: string;
  readonly input: TaskCheckoutArchiveInput;
  readonly inspectLinksFrom?: string;
}

/** Private messages carry only native custody coordinates; never model content or credentials. */
async function run(data: CheckoutArchiveWorkerInput): Promise<void> {
  const port = parentPort!;
  const controller = new AbortController();
  let sequence = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const request = (type: string, value?: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    if (controller.signal.aborted) { reject(new Error("TASK_CHECKOUT_ARCHIVE_ABORTED")); return; }
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    port.postMessage({ type, id, ...(value === undefined ? {} : { value }) });
  });
  port.on("message", (message: { type?: string; id: number; ok: boolean; value?: unknown }) => {
    if (message.type === "abort") {
      controller.abort();
      for (const current of pending.values()) current.reject(new Error("TASK_CHECKOUT_ARCHIVE_ABORTED"));
      pending.clear();
      return;
    }
    const current = pending.get(message.id);
    if (current === undefined) return;
    pending.delete(message.id);
    if (message.ok) current.resolve(message.value);
    else current.reject(new Error("TASK_CHECKOUT_ARCHIVE_DEFERRED"));
  });
  const archive = new TaskCheckoutArchive({ root: data.root, now: () => data.now, createId: randomUUID,
    mutateSource: async effect => { await request("effect", effect); },
    publishCurrent: async (id, contents) => { await request("publish", { id, contents }); },
    resolveSourceRoot: async value => {
      const resolved = await request("resolve", value);
      if (typeof resolved !== "string") throw new Error("TASK_CHECKOUT_ARCHIVE_INVALID");
      return resolved;
    },
    withMutation: async (source, action) => {
      const lease = await request("enter", source);
      try { return await action(); }
      finally { port.postMessage({ type: "leave", id: lease }); }
    } });
  try {
    if (data.inspectLinksFrom !== undefined) {
      await assertNoIncomingTaskCheckoutLinks(data.inspectLinksFrom, data.input.sourceRoot, controller.signal);
    } else await archive.archive(data.input, async () => { await request("validate"); }, controller.signal);
    port.postMessage({ type: "result", ok: true });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    port.postMessage({ type: "result", ok: false,
      code: typeof code === "string" && /^TASK_CHECKOUT_ARCHIVE_[A-Z_]+$/u.test(code) ? code : "TASK_CHECKOUT_ARCHIVE_DEFERRED" });
  } finally { port.close(); }
}

// Importing the protocol from the parent does not start work. SEA packaging bundles
// this exact entry as an asset; development uses the emitted sibling module.
if (!isMainThread && parentPort !== null && (workerData as CheckoutArchiveWorkerInput | undefined)?.kind === CHECKOUT_ARCHIVE_WORKER_KIND) {
  void run(workerData as CheckoutArchiveWorkerInput);
}
