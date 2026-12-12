/** Bounded background maintenance of retained Task checkouts; never author work or hold application startup. */

export interface TaskCheckoutMaintenanceOptions {
  readonly now: () => string;
  readonly schedule: (run: () => void, delayMs: number) => unknown;
  readonly unschedule: (handle: unknown) => void;
  readonly projectIds: (signal: AbortSignal) => Promise<readonly string[]>;
  /** Zero disables maintenance without reading project or filesystem state. */
  readonly retentionHours: () => number;
  readonly batchSize: () => number;
  readonly intervalMs: () => number;
  /** Native custody metadata only; this callback must not walk source trees. */
  readonly eligible: (projectId: string, cutoffISO: string, signal: AbortSignal) => Promise<readonly { readonly workspaceId: string }[]>;
  /** Preserve bytes first; invoke validate under the physical custody fence immediately before removal. */
  readonly archive: (projectId: string, workspaceId: string, validate: () => Promise<void>, signal: AbortSignal) => Promise<void>;
  /** Reload current Task, queued-work, runtime and filesystem-use guards. Uncertainty refuses this candidate alone. */
  readonly validate: (projectId: string, workspaceId: string, cutoffISO: string, signal: AbortSignal) => Promise<void>;
  /** Content-free diagnostic reason only; no paths, process arguments or exception prose. */
  readonly warning: (reasonCode: string, checkout?: { readonly projectId: string; readonly workspaceId: string }) => void | Promise<void>;
}

/** Distinguish logical retention fences from a native process/file-use observation. */
export async function validateTaskCheckoutMaintenanceGuards(options: {
  readonly stopped: () => boolean;
  readonly retentionHours: () => number;
  readonly eligible: () => Promise<boolean>;
}): Promise<void> {
  const assertAvailable = (): void => {
    if (options.stopped()) throw new Error("TASK_CHECKOUT_MAINTENANCE_CLOSED");
    if (options.retentionHours() === 0) throw new Error("TASK_CHECKOUT_MAINTENANCE_DISABLED");
  };
  assertAvailable();
  const eligible = await options.eligible();
  assertAvailable();
  if (!eligible) throw new Error("TASK_CHECKOUT_ARCHIVE_NOT_ELIGIBLE");
}

/** One globally serialized worker with a fresh global attempt budget and rotating projects on every pass. */
export class TaskCheckoutMaintenance {
  #started = false;
  #closed = false;
  #timer: { handle: unknown; immediate: boolean } | undefined;
  #immediateAfterRun = false;
  #run: Promise<void> | undefined;
  #controller: AbortController | undefined;
  #nextProjectId: string | undefined;
  readonly #requestedProjects = new Set<string>();
  readonly #lastWorkspace = new Map<string, string>();
  #warned = false;

  constructor(private readonly options: TaskCheckoutMaintenanceOptions) {}

  /** Arm the first delayed pass, returning before any project discovery or archive work begins. */
  start(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#arm();
  }

  /** Ordinary hints keep cadence. An explicit human hint schedules one early pass, never a second worker. */
  requestSweep(options: { readonly immediate?: boolean; readonly projectId?: string } = {}): void {
    if (this.#closed) return;
    if (options.immediate && options.projectId !== undefined) this.#requestedProjects.add(options.projectId);
    this.#started = true;
    if (!options.immediate) { this.#arm(); return; }
    if (this.#run !== undefined) { this.#immediateAfterRun = true; return; }
    if (this.#timer?.immediate) return;
    if (this.#timer !== undefined) {
      const timer = this.#timer;
      this.#timer = undefined;
      // Even an uncancellable old callback is fenced by its timer identity.
      try { this.options.unschedule(timer.handle); } catch (error) { this.#warn(error); }
    }
    this.#arm(true);
  }

  /** Observe the owned maintenance pass; optional maintenance never gates application shutdown. */
  pending(): readonly Promise<void>[] { return this.#run === undefined ? [] : [this.#run]; }

  /** Fence future effects and cancel the optional operation without awaiting an unresponsive callback. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#immediateAfterRun = false;
    if (this.#timer !== undefined) {
      const timer = this.#timer;
      this.#timer = undefined;
      try { this.options.unschedule(timer.handle); } catch { /* A late callback is fenced by #closed. */ }
    }
    this.#controller?.abort();
    // #launch owns the eventual rejection and fences every later callback. The
    // archive adapter owns its cancelled helper; a broken read must not hold Quit.
  }

  /** Keep one timer between passes rather than a fixed interval that accumulates work behind slow archives. */
  #arm(immediate = false): void {
    if (this.#closed || !this.#started || this.#timer !== undefined || this.#run !== undefined) return;
    try {
      const delayMs = immediate ? 0 : this.options.intervalMs();
      if (!Number.isSafeInteger(delayMs) || delayMs < (immediate ? 0 : 1)) throw new Error("TASK_CHECKOUT_MAINTENANCE_INTERVAL_INVALID");
      const timer = { handle: undefined as unknown, immediate };
      this.#timer = timer;
      timer.handle = this.options.schedule(() => {
        if (this.#closed || this.#timer !== timer) return;
        this.#timer = undefined;
        this.#launch();
      }, delayMs);
    } catch (error) {
      this.#timer = undefined;
      this.#warn(error);
    }
  }

  /** Retain one joinable promise before invoking callbacks, and contain every background failure. */
  #launch(): void {
    if (this.#closed || this.#run !== undefined) return;
    this.#warned = false;
    const controller = new AbortController();
    this.#controller = controller;
    const project = this.#requestedProjects.values().next().value;
    if (project !== undefined) this.#requestedProjects.delete(project);
    const run: Promise<void> = Promise.resolve().then(() => this.#pass(controller.signal, project)).catch(error => {
      if (!controller.signal.aborted) this.#warn(error);
    }).finally(() => {
      if (this.#run !== run) return;
      this.#run = undefined;
      this.#controller = undefined;
      const immediate = this.#immediateAfterRun;
      this.#immediateAfterRun = false;
      this.#arm(immediate || this.#requestedProjects.size > 0);
    });
    this.#run = run;
  }

  /** Read current preferences without a wall-clock dependency or an arbitrary fallback retention policy. */
  #cutoff(): string | undefined {
    const hours = this.options.retentionHours();
    if (!Number.isFinite(hours) || hours < 0) throw new Error("TASK_CHECKOUT_MAINTENANCE_RETENTION_INVALID");
    if (hours === 0) return undefined;
    const cutoff = Date.parse(this.options.now()) - hours * 3_600_000;
    if (!Number.isFinite(cutoff) || Math.abs(cutoff) > 8_640_000_000_000_000) throw new Error("TASK_CHECKOUT_MAINTENANCE_CLOCK_INVALID");
    return new Date(cutoff).toISOString();
  }

  /** Recheck shutdown and preference changes before and after each asynchronous guard. */
  async #validate(projectId: string, workspaceId: string, cutoff: string, signal: AbortSignal): Promise<void> {
    this.#assertOpen(signal);
    const current = this.#cutoff();
    if (current === undefined) throw new Error("TASK_CHECKOUT_MAINTENANCE_DISABLED");
    const selected = Date.parse(current) < Date.parse(cutoff) ? current : cutoff;
    await this.options.validate(projectId, workspaceId, selected, signal);
    this.#assertOpen(signal);
    const after = this.#cutoff();
    if (after === undefined || Date.parse(after) < Date.parse(selected)) throw new Error("TASK_CHECKOUT_MAINTENANCE_POLICY_CHANGED");
  }

  async #pass(signal: AbortSignal, requestedProject?: string): Promise<void> {
    if (signal.aborted) return;
    const cutoff = this.#cutoff();
    if (cutoff === undefined) return;
    const budget = this.options.batchSize();
    if (!Number.isSafeInteger(budget) || budget < 1) throw new Error("TASK_CHECKOUT_MAINTENANCE_BATCH_INVALID");
    const registered = [...new Set(await this.options.projectIds(signal))];
    const projects = requestedProject === undefined ? registered : registered.filter(id => id === requestedProject);
    if (signal.aborted || projects.length === 0) return;
    for (const key of this.#lastWorkspace.keys()) if (!registered.includes(key)) this.#lastWorkspace.delete(key);
    const first = Math.max(0, projects.indexOf(this.#nextProjectId ?? ""));
    let attempts = 0;
    for (let offset = 0; offset < projects.length && attempts < budget; offset++) {
      if (signal.aborted) return;
      const index = (first + offset) % projects.length;
      const projectId = projects[index]!;
      if (requestedProject === undefined) this.#nextProjectId = projects[(index + 1) % projects.length];
      let workspaces: readonly { readonly workspaceId: string }[];
      try { workspaces = await this.options.eligible(projectId, cutoff, signal); }
      catch (error) { if (!signal.aborted) this.#warn(error); continue; }
      if (signal.aborted) return;
      const ids = [...new Set(workspaces.map(({ workspaceId }) => workspaceId))];
      const previous = this.#lastWorkspace.get(projectId);
      const start = previous !== undefined && ids.includes(previous) ? (ids.indexOf(previous) + 1) % ids.length : 0;
      for (let position = 0; position < ids.length && attempts < budget; position++) {
        if (signal.aborted) return;
        const workspaceId = ids[(start + position) % ids.length]!;
        // Refusals count too: one uncertain candidate cannot create an unbounded retry or starve its siblings.
        attempts++;
        this.#lastWorkspace.set(projectId, workspaceId);
        try {
          await this.#validate(projectId, workspaceId, cutoff, signal);
          this.#assertOpen(signal);
          await this.options.archive(projectId, workspaceId,
            () => this.#validate(projectId, workspaceId, cutoff, signal), signal);
        } catch (error) { if (!signal.aborted) this.#warn(error, { projectId, workspaceId }); }
      }
    }
  }

  #assertOpen(signal: AbortSignal): void {
    if (this.#closed || signal.aborted) throw new Error("TASK_CHECKOUT_MAINTENANCE_CLOSED");
  }

  /** At most one warning per pass; a broken diagnostic callback cannot break maintenance or shutdown. */
  #warn(error: unknown, checkout?: { readonly projectId: string; readonly workspaceId: string }): void {
    if (this.#closed || this.#warned) return;
    this.#warned = true;
    const value = error as { readonly reasonCode?: unknown; readonly code?: unknown; readonly message?: unknown } | null;
    const reason = [value?.reasonCode, value?.code, value?.message].find(candidate =>
      typeof candidate === "string" && /^[A-Z][A-Z0-9_]{2,63}$/u.test(candidate));
    try {
      const saved = this.options.warning(typeof reason === "string" ? reason : "TASK_CHECKOUT_MAINTENANCE_SKIPPED", checkout);
      if (saved !== undefined) void Promise.resolve(saved).catch(() => undefined);
    }
    catch { /* Maintenance is advisory and never propagates diagnostic failures. */ }
  }
}
