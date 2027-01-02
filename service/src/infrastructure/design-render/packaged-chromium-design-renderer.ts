/**
 * ADR-366 decision 3: draws design screens with the packaged Chromium. The render worker ships in the
 * browser runtime pack beside the Playwright launcher; this runs it with the agent Node runtime, one
 * render at a time, with a design view URL for each screen. The worker is stopped when its time is up,
 * and an image is kept only when it is a PNG within its bounds.
 */
import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from "node:child_process";
import { access } from "node:fs/promises";
import { BROWSER_FEATURES, type BrowserTrial, type BrowserTrialObservation, isPngImage, type DesignRenderImage, type DesignRenderShot, type DesignRenderView, type DesignScreenRendererPort, type DesignViewGrantsPort,
  type PointableElement, type PointableElementMap, type PointablePageSnapshot } from "../../ports/index.js";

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
  /** Read at worker launch, after any wait on the shared renderer queue. */
  readonly softwareRendering?: () => boolean;
  /** Check host pressure once the shared render queue admits this revision. */
  readonly allowPairedScreens?: () => boolean;
  /** Allow two offline playtest viewports only on a recent positive resource sample. */
  readonly allowPairedTrials?: () => boolean;
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** Calls back after the given time unless cancelled; a real timer by default. */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

/** ADR-498: the worker's element bounds, checked again here: at most this many elements a page, each path and word within these lengths. */
const MAX_ELEMENTS = 400;
const MAX_PATH = 400;
const MAX_WORDS = 120;
const MAX_SIDE = 8192;
const ELEMENT_STEP = "[a-z][a-z0-9-]{0,31}(?::nth-of-type\\([1-9][0-9]{0,3}\\))?";
const ELEMENT_PATH = new RegExp(`^${ELEMENT_STEP}(?: > ${ELEMENT_STEP}){0,63}$`, "u");
const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/u;
/** A Preview page's path as the worker reports it, before the service takes its capability out. */
const PAGE_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/u;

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
        // Only script-free pages of one revision share the two-page budget.
        // Screens with project images can consume much more memory on decode.
        ...(view.format === "html" && shots.length > 1 && !shown?.size && this.#options.allowPairedScreens?.()
          ? { pairedScreens: true } : {}),
        shots: shots.map(({ screenId, width, height }) => ({ screenId, width, ...(height === undefined ? {} : { height }),
          url: `${grant.url}?screen=${encodeURIComponent(screenId)}` })),
        timeoutMs, maxBytes,
      };
      // Each line carries one PNG in base64, plus its framing.
      const maxOutput = shots.length * (Math.ceil(maxBytes / 3) * 4 + 1024);
      const deadline = performance.now() + timeoutMs;
      let lines = await this.#run(JSON.stringify(request), timeoutMs, maxOutput);
      // A browser can exit before writing even one line. Only a static read
      // with no reply is safe to try once more. Keep the exact grant, use one
      // page at a time and respect the original deadline and worker minimum.
      if (view.format === "html" && !lines.length) {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining >= 1000) {
          const serial = { shots: request.shots, maxBytes, timeoutMs: remaining };
          lines = await this.#run(JSON.stringify(serial), remaining, maxOutput);
        }
      }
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

  /** ADR-498: maps HTML screens' elements once the renders before it are done. */
  elements(input: { readonly view: DesignRenderView; readonly shots: readonly DesignRenderShot[]; readonly timeoutMs: number;
    readonly images?: ReadonlyMap<string, DesignRenderImage> }): Promise<ReadonlyMap<string, PointableElementMap>> {
    const run = this.#queue.then(() => this.#elements(input));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** ADR-498: draws and maps one running loopback page once the renders before it are done. */
  snapshot(input: { readonly url: string; readonly width: number; readonly height: number; readonly timeoutMs: number; readonly maxBytes: number }):
    Promise<PointablePageSnapshot | undefined> {
    const run = this.#queue.then(() => this.#snapshot(input));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Grants a URL for the revision, runs the worker in its elements mode over every shot and keeps each valid map. */
  async #elements({ view, shots, timeoutMs, images: shown }: {
    readonly view: DesignRenderView; readonly shots: readonly DesignRenderShot[]; readonly timeoutMs: number; readonly images?: ReadonlyMap<string, DesignRenderImage>;
  }): Promise<ReadonlyMap<string, PointableElementMap>> {
    if (shots.length === 0) return new Map();
    const grant = await this.#options.grants.grant({ view, ttlMs: timeoutMs + 5_000, ...(shown === undefined ? {} : { images: shown }) });
    try {
      const request = {
        mode: "elements",
        shots: shots.map(({ screenId, width, height }) => ({ screenId, width, ...(height === undefined ? {} : { height }),
          url: `${grant.url}?screen=${encodeURIComponent(screenId)}` })),
        timeoutMs, maxBytes: 1024,
      };
      // Each line carries one screen's map: its elements, each with its path, words and box.
      const lines = await this.#run(JSON.stringify(request), timeoutMs, shots.length * (MAX_ELEMENTS * 1_024 + 1_024));
      const wanted = new Set(shots.map(({ screenId }) => screenId));
      const maps = new Map<string, PointableElementMap>();
      for (const line of lines) {
        let result: Readonly<Record<string, unknown>>;
        try { result = JSON.parse(line) as Readonly<Record<string, unknown>>; } catch { continue; }
        if (typeof result.screenId !== "string" || !wanted.has(result.screenId) || result.ok !== true) continue;
        const map = elementMap(result);
        if (map !== undefined) maps.set(result.screenId, map);
      }
      return maps;
    } finally {
      grant.revoke();
    }
  }

  /** Render a bounded set of model views on the same queue as design renders. No game markup crosses the boundary. */
  models(input: { readonly url: string; readonly timeoutMs: number; readonly maxBytes: number }) {
    const run = this.#queue.then(async () => {
      const { url, timeoutMs, maxBytes } = input;
      const lines = await this.#run(JSON.stringify({ mode: "models", shots: [{ screenId: "models", width: 1280, height: 800, url }],
        timeoutMs, maxBytes }), timeoutMs, Math.ceil(maxBytes / 3) * 4 + 8192);
      const result = JSON.parse(lines[0] ?? "null") as { ok?: boolean; models?: { name: string; count: number; png: string }[] } | null;
      const failed = () => new Error("DESIGN_RENDER_MODELS_FAILED");
      if (!result?.ok || !Array.isArray(result.models) || result.models.length > 12) throw failed();
      let total = 0;
      return result.models.map(model => {
        if (!model || typeof model.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(model.name) ||
            !Number.isSafeInteger(model.count) || model.count < 1 || model.count > 100000 || typeof model.png !== "string") throw failed();
        const png = Buffer.from(model.png, "base64");
        total += png.length;
        if (total > maxBytes || !isPngImage(png) || png.length < 33 || png.readUInt32BE(16) !== 640 || png.readUInt32BE(20) !== 1200) throw failed();
        return { name: model.name, count: model.count, png };
      });
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Runs the worker in its page mode for the one running page and keeps its picture and map when both are valid. */
  async #snapshot({ url, width, height, timeoutMs, maxBytes }: {
    readonly url: string; readonly width: number; readonly height: number; readonly timeoutMs: number; readonly maxBytes: number;
  }): Promise<PointablePageSnapshot | undefined> {
    const request = { mode: "page", shots: [{ screenId: "page", width, height, url }], timeoutMs, maxBytes };
    const lines = await this.#run(JSON.stringify(request), timeoutMs, Math.ceil(maxBytes / 3) * 4 + MAX_ELEMENTS * 1_024 + 4_096);
    for (const line of lines) {
      let result: Readonly<Record<string, unknown>>;
      try { result = JSON.parse(line) as Readonly<Record<string, unknown>>; } catch { continue; }
      if (result.screenId !== "page" || result.ok !== true || typeof result.png !== "string" || typeof result.path !== "string" || !PAGE_PATH.test(result.path)) continue;
      const map = elementMap(result);
      const png = new Uint8Array(Buffer.from(result.png, "base64"));
      if (map === undefined || png.byteLength > maxBytes || !isPngImage(png)) continue;
      return { ...map, path: result.path, png };
    }
    return undefined;
  }

  /** Serialize with design renders. The separate worker channel accepts only in-memory fixtures. */
  playtest(input: BrowserTrial): Promise<readonly BrowserTrialObservation[] | undefined> {
    const run = this.#queue.then(async () => {
      if (await this.unavailable() || input.files.length > 64 || !input.widths.length || input.widths.length > 2 ||
          input.files.reduce((n, [, file]) => n + file.length, 0) > 24 * 1024 * 1024) return;
      // Remain serial if a pressure sensor is absent or fails. Never forward
      // caller-supplied worker flags. The worker rechecks the decoded bundle.
      let pairedTrials = false;
      if (input.widths.length === 2 && input.widths[0] !== input.widths[1] &&
          input.scenario !== "aquarium" && input.scenario !== "koi") {
        try { pairedTrials = this.#options.allowPairedTrials?.() === true; }
        catch { /* Serial verification remains available. */ }
      }
      const request = JSON.stringify({ entry: input.entry, widths: input.widths, scenario: input.scenario,
        ...(pairedTrials ? { pairedTrials: true } : {}),
        files: input.files.map(([path, data]) => [path, Buffer.from(data).toString("base64")]) });
      const expected = input.scenario && BROWSER_FEATURES[input.scenario];
      const lines = await this.#run(request, expected ? 45_000 : 20_000, 4096, true);
      if (lines.length !== 1) return;
      const rows: unknown = JSON.parse(lines[0]!);
      if (!Array.isArray(rows) || rows.length !== input.widths.length || !rows.every((row, i) =>
        row?.width === input.widths[i] && row.serverDigest === undefined &&
        (expected ? Array.isArray(row.features) && row.features.length === expected.length &&
          expected.every((id, index) => row.features[index]?.id === id &&
            ["passed", "failed", "unsupported", "inconclusive"].includes(row.features[index].status)) :
          row.features === undefined) && ["state", "pixels", "missing", "external", "error", "covered", "untested", "unconfirmed"].includes(row.status) &&
        Array.isArray(row.issues) && row.issues.length <= 12 && row.issues.every((issue: unknown) =>
          typeof issue === "string" && /^[a-z-]{1,32}$/u.test(issue)) &&
        [row.edges, row.colors, row.dominant].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 8064))) return;
      return rows as BrowserTrialObservation[];
    }).catch(() => undefined);
    this.#queue = run;
    return run;
  }

  /** Runs the worker with the request on stdin and returns its output lines, or fails when it overruns its time or size. */
  #run(request: string, timeoutMs: number, maxOutputBytes: number, trial = false): Promise<string[]> {
    const environment = Object.fromEntries(WORKER_ENVIRONMENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
    // A service and its runtime pack can be updated separately. Older workers
    // reject new flags, but safely scrub an unknown private environment hint.
    if (!trial && this.#options.softwareRendering?.()) environment["ORCHESTRA_DESIGN_SOFTWARE"] = "1";
    const child = (this.#options.spawn ?? spawnProcess)(this.#options.nodeExecutable,
      [this.#options.workerPath, this.#options.stateRoot, ...(trial ? ["--playtest"] : []), ...(this.#options.developmentArguments ?? [])],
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

/** ADR-498: a worker's element map, checked field by field; anything out of shape leaves the whole map out. */
function elementMap(result: Readonly<Record<string, unknown>>): PointableElementMap | undefined {
  const { width, height, elements } = result;
  if (!side(width) || !side(height) || !Array.isArray(elements) || elements.length > MAX_ELEMENTS) return undefined;
  const kept: PointableElement[] = [];
  for (const entry of elements as readonly unknown[]) {
    const element = pointable(entry);
    if (element === undefined) return undefined;
    kept.push(element);
  }
  return { width, height, elements: kept };
}

/** One element in its exact shape: path, tag, optional words and label on one line, and a box within the picture's bounds. */
function pointable(value: unknown): PointableElement | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { path, tag, text, label, box } = value as Readonly<Record<string, unknown>>;
  if (typeof path !== "string" || path.length > MAX_PATH || !ELEMENT_PATH.test(path) || typeof tag !== "string" || !ELEMENT_TAG.test(tag)
    || path.split(" > ").at(-1)!.replace(/:nth-of-type\(\d+\)$/u, "") !== tag || !words(text) || !words(label)
    || typeof box !== "object" || box === null || Array.isArray(box)) return undefined;
  const { x, y, width, height } = box as Readonly<Record<string, unknown>>;
  if (!coordinate(x) || !coordinate(y) || !side(width) || !side(height) || width < 4 || height < 4) return undefined;
  return { path, tag, ...(text === undefined ? {} : { text: text as string }), ...(label === undefined ? {} : { label: label as string }),
    box: { x, y, width, height } };
}

/** Undefined, or words on one line within the bound. */
function words(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= MAX_WORDS && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)
    && value.trim() === value);
}

/** A whole pixel count from 1 to the largest side. */
function side(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_SIDE;
}

/** A whole pixel position, which may start above or left of the picture. */
function coordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= -4_096 && value <= MAX_SIDE;
}
