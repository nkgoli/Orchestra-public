/**
 * ADR-366 decision 3: draws design screens with the packaged Chromium. The render worker ships in the
 * browser runtime pack beside the Playwright launcher; this runs it with the agent Node runtime, one
 * render at a time, with a design view URL for each screen. The worker is stopped when its time is up,
 * and an image is kept only when it is a PNG within its bounds.
 */
import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from "node:child_process";
import { access } from "node:fs/promises";
import { isPngImage, type DesignRenderImage, type DesignRenderShot, type DesignRenderView, type DesignScreenRendererPort, type DesignViewGrantsPort }
  from "../../ports/index.js";

/** The only environment the worker starts with; it scrubs even these to its own list. */
const WORKER_ENVIRONMENT = ["COMSPEC", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE", "SYSTEMROOT", "WINDIR"];

export interface PackagedChromiumDesignRendererOptions {
  /** The agent Node runtime that runs the worker. */
  readonly nodeExecutable: string;
  /** `browser-runtime/launchers/design-render.mjs` under the runtime root. */
  readonly workerPath: string;
  /** A private folder for the browser's state. */
  readonly stateRoot: string;
  readonly grants: DesignViewGrantsPort;
  /** Settles once the runtime pack is verified; a rejection makes rendering unavailable. */
  readonly ready?: () => Promise<void>;
  /** Development only: arguments naming a Chromium and a Playwright core outside a prepared runtime. */
  readonly developmentArguments?: readonly string[];
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** Calls back after the given time unless cancelled; a real timer by default. */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

/** A real timer that never keeps the service alive on its own. */
function realTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

/** Runs the render worker for one revision's screens at a time. */
export class PackagedChromiumDesignRenderer implements DesignScreenRendererPort {
  readonly #options: PackagedChromiumDesignRendererOptions;
  #queue: Promise<unknown> = Promise.resolve();

  /** Keep the worker's coordinates; nothing runs until a screen is asked for. */
  constructor(options: PackagedChromiumDesignRendererOptions) {
    this.#options = options;
  }

  /** Why screens cannot be drawn: an unverified runtime or a missing worker; undefined when they can. */
  async unavailable(): Promise<string | undefined> {
    try {
      await this.#options.ready?.();
      await access(this.#options.workerPath);
      return undefined;
    } catch {
      return "DESIGN_RENDER_UNAVAILABLE";
    }
  }

  /** Draws the shots once the renders before it are done. */
  render(input: { readonly view: DesignRenderView; readonly shots: readonly DesignRenderShot[]; readonly timeoutMs: number; readonly maxBytes: number;
    readonly images?: ReadonlyMap<string, DesignRenderImage> }): Promise<ReadonlyMap<string, Uint8Array>> {
    const run = this.#queue.then(() => this.#render(input));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Grants a URL for the revision and its images, runs the worker over every shot and keeps each valid PNG. */
  async #render({ view, shots, timeoutMs, maxBytes, images: shown }: {
    readonly view: DesignRenderView; readonly shots: readonly DesignRenderShot[]; readonly timeoutMs: number; readonly maxBytes: number;
    readonly images?: ReadonlyMap<string, DesignRenderImage>;
  }): Promise<ReadonlyMap<string, Uint8Array>> {
    if (shots.length === 0) return new Map();
    const grant = await this.#options.grants.grant({ view, ttlMs: timeoutMs + 5_000, ...(shown === undefined ? {} : { images: shown }) });
    try {
      const request = {
        shots: shots.map(({ screenId, width, height }) => ({ screenId, width, ...(height === undefined ? {} : { height }),
          url: `${grant.url}?screen=${encodeURIComponent(screenId)}` })),
        timeoutMs, maxBytes,
      };
      // Each line carries one PNG in base64, plus its framing.
      const lines = await this.#run(JSON.stringify(request), timeoutMs, shots.length * (Math.ceil(maxBytes / 3) * 4 + 1024));
      const wanted = new Set(shots.map(({ screenId }) => screenId));
      const images = new Map<string, Uint8Array>();
      for (const line of lines) {
        let result: { readonly screenId?: unknown; readonly ok?: unknown; readonly png?: unknown };
        try { result = JSON.parse(line) as typeof result; } catch { continue; }
        if (typeof result.screenId !== "string" || !wanted.has(result.screenId) || result.ok !== true || typeof result.png !== "string") continue;
        const bytes = new Uint8Array(Buffer.from(result.png, "base64"));
        if (bytes.byteLength <= maxBytes && isPngImage(bytes)) images.set(result.screenId, bytes);
      }
      return images;
    } finally {
      grant.revoke();
    }
  }

  /** Runs the worker with the request on stdin and returns its output lines, or fails when it overruns its time or size. */
  #run(request: string, timeoutMs: number, maxOutputBytes: number): Promise<string[]> {
    const environment = Object.fromEntries(WORKER_ENVIRONMENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
    const child = (this.#options.spawn ?? spawnProcess)(this.#options.nodeExecutable,
      [this.#options.workerPath, this.#options.stateRoot, ...(this.#options.developmentArguments ?? [])],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: environment });
    return new Promise<string[]>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let length = 0;
      let settled = false;
      const finish = (error: Error | undefined) => {
        if (settled) return;
        settled = true;
        cancel();
        if (error !== undefined) {
          child.kill();
          reject(error);
          return;
        }
        resolve(Buffer.concat(chunks).toString("utf8").split("\n").filter((line) => line.length > 0));
      };
      const cancel = (this.#options.schedule ?? realTimer)(() => finish(new Error("DESIGN_RENDER_TIMED_OUT")), timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        length += chunk.byteLength;
        if (length > maxOutputBytes) finish(new Error("DESIGN_RENDER_OUTPUT_TOO_LARGE"));
        else chunks.push(chunk);
      });
      child.once("error", () => finish(new Error("DESIGN_RENDER_UNAVAILABLE")));
      child.once("close", () => finish(undefined));
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(request);
    });
  }
}
