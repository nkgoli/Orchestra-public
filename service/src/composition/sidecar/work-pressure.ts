/** Observe resource pressure only while local work is scheduled. This feeds
 * admission and the next renderer launch, never interrupts or replays work. */
import { statfs } from "node:fs/promises";
import { freemem } from "node:os";
import { limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import { observeNativeGpuPressure } from "../../infrastructure/index.js";
import type { OperationalDiagnosticsPort } from "../../ports/index.js";

interface Source {
  readonly memory: () => number;
  readonly disk: () => Promise<number | undefined>;
  readonly gpu: (signal: AbortSignal) => Promise<number | undefined>;
}

/** Read the service's data volume, never files from a user's project. */
export function hostResourceSource(dataRoot: string, supervisor?: string): Source {
  // statfs has no cancellation. A slow disk must not delay all the other
  // sensors or accumulate outstanding filesystem requests on each poll.
  let diskPending = false;
  return {
    memory: freemem,
    disk: async () => {
      if (diskPending) return;
      diskPending = true;
      const free = statfs(dataRoot).then(volume => volume.bavail * volume.bsize)
        .finally(() => { diskPending = false; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 2_000);
        timer.unref();
      });
      try { return await Promise.race([free, timeout]); }
      finally { clearTimeout(timer); }
    },
    gpu: signal => observeNativeGpuPressure(supervisor, signal),
  };
}

// Two concordant samples in either direction filter brief spikes. Release
// needs extra headroom. Missing readings expire a stale hold after two misses.
class PressureLatch {
  active = false;
  #pending = false;

  update(enter: boolean, leave: boolean): void {
    const changing = this.active ? leave : enter;
    if (changing && this.#pending) {
      this.active = !this.active;
      this.#pending = false;
    } else this.#pending = changing;
  }
}

const valid = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;

function freeSpace(latch: PressureLatch, bytes: number | undefined, reserve: number): void {
  latch.update(valid(bytes) && bytes < reserve, !valid(bytes) || bytes >= reserve * 1.25);
}

/** A single poller per sidecar. Results from a previous busy period cannot
 * change admission after idle or shutdown, even when a disk read settles late. */
export class WorkPressure {
  readonly #memory = new PressureLatch();
  readonly #disk = new PressureLatch();
  readonly #gpu = new PressureLatch();
  #gpuKnown = false;
  #trialHeadroomUntil = 0;
  #session: AbortController | undefined;
  #timer?: ReturnType<typeof setInterval>;
  #closed = false;

  /** Supply byte gauges, GPU utilization in percent and a best-effort event sink. */
  constructor(private readonly source: Source, private readonly limits: AdjustableLimitsPort,
    private readonly diagnostics?: OperationalDiagnosticsPort,
    private readonly schedule = (tick: () => void, ms: number) => setInterval(tick, ms),
    private readonly now = () => performance.now()) {}

  /** Hold additional local heavy turns across resource classes while under pressure. */
  get throttled(): boolean {
    return this.#memory.active || this.#disk.active || this.#gpu.active;
  }

  /** Extra pages are optional. Require positive, current readings even while the
   * normal scheduler tolerates a transient low sample or a missing sensor. */
  get canPairBrowserTrials(): boolean {
    return !this.throttled && this.#trialHeadroomUntil > this.now();
  }

  /** Unknown graphics capacity uses a conservative Chromium path, without
   * assuming the host is busy or claiming any native GPU verification. */
  get softwareRendering(): boolean {
    return this.#gpu.active || !this.#gpuKnown;
  }

  /** Start on demand. Revisit the queue after sampling, including when free
   * memory crosses an admission boundary without a running turn finishing. */
  watch(busy: boolean, reconsider: () => void): void {
    if (!busy) {
      this.#stop();
      return;
    }
    if (this.#closed || this.#session) return;
    const session = this.#session = new AbortController();
    let pending = false;
    const tick = () => {
      if (session.signal.aborted || pending) return;
      pending = true;
      void this.#sample(session.signal).then(() => {
        if (!session.signal.aborted) reconsider();
      }).catch(() => undefined).finally(() => { pending = false; });
    };
    try {
      this.#timer = this.schedule(tick, limitAmount(this.limits, "hostSampleSeconds"));
      this.#timer.unref();
    } catch {
      // A failed observer must never leak an already occupied admission slot.
      this.#stop();
      return;
    }
    tick();
  }

  /** Stop the timer and cancel any helper, without disturbing active turns. */
  close(): void {
    this.#closed = true;
    this.#stop();
  }

  #stop(): void {
    if (!this.#session) return;
    clearInterval(this.#timer);
    this.#session.abort();
    this.#session = undefined;
    this.#gpuKnown = false;
    this.#trialHeadroomUntil = 0;
    // Keep a known hold until rechecked, but never combine a transient sample
    // from one busy period with one from a different period.
    for (const latch of [this.#memory, this.#disk, this.#gpu]) latch.update(false, false);
  }

  #flags() {
    return { lowMemory: Number(this.#memory.active), lowDisk: Number(this.#disk.active), busyGpu: Number(this.#gpu.active) };
  }

  async #sample(signal: AbortSignal): Promise<void> {
    const [ram, disk, gpu] = await Promise.all([
      Promise.resolve().then(() => this.source.memory()).catch(() => undefined),
      Promise.resolve().then(() => this.source.disk()).catch(() => undefined),
      Promise.resolve().then(() => this.source.gpu(signal)).catch(() => undefined),
    ]);
    if (signal.aborted) return;
    const before = this.#flags();
    const memoryReserve = limitAmount(this.limits, "hostMemoryReserveMiB");
    const diskReserve = limitAmount(this.limits, "hostDiskReserveMiB");
    freeSpace(this.#memory, ram, memoryReserve);
    freeSpace(this.#disk, disk, diskReserve);
    const threshold = this.limits.value("hostGpuBusyPercent");
    const load = valid(gpu) && gpu <= 100 ? gpu : undefined;
    this.#gpuKnown = load !== undefined;
    // Match the existing release margins. Expire an old positive reading if a
    // later sample hangs or its callback is delayed past two polling intervals.
    this.#trialHeadroomUntil = valid(ram) && ram >= memoryReserve * 1.25 &&
        valid(disk) && disk >= diskReserve * 1.25 && load !== undefined && load <= threshold - 10
      ? this.now() + 2 * limitAmount(this.limits, "hostSampleSeconds") : 0;
    this.#gpu.update(load !== undefined && load >= threshold, load === undefined || load <= threshold - 10);

    const flags = this.#flags();
    if (before.lowMemory === flags.lowMemory && before.lowDisk === flags.lowDisk && before.busyGpu === flags.busyGpu) return;
    void Promise.resolve().then(() => this.diagnostics?.record({
      subsystem: "scheduler", stage: "admission", severity: this.throttled ? "warning" : "info",
      code: this.throttled ? "HOST_HEAVY_WORK_THROTTLED" : "HOST_HEAVY_WORK_RELEASED",
      counters: { ...flags, ...(valid(ram) ? { freeMemoryBytes: ram } : {}),
        ...(valid(disk) ? { freeDiskBytes: disk } : {}), ...(load !== undefined ? { gpuPercent: load } : {}) },
    })).catch(() => undefined);
  }
}
