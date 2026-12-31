/** ADR-350: copy the screenshots that browser checks cite from a Task's workspace into the project's evidence store. */
import type { BrowserScenario, BrowserTrialObservation, DeliveryPreviewSupervisorPort,
  DesignScreenRendererPort, ProjectEvidenceStorePort } from "../../ports/index.js";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { captureReplayReads, replayReads } from "./browser-preview-reads.js";
import { comparePngRegion } from "./compare-png-region.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

// Permit a full 4096 × 2160 RGBA frame and PNG overhead, independent of how much the user wants to retain.
const MAX_COMPARISON_BYTES = 36 * 1024 * 1024;

/** Keeps cited screenshots one by one; a file that cannot be kept is skipped and never blocks the submission. */
export class BrowserCheckEvidenceKeeper {
  /** Injects the evidence store and the human-set screenshot size limit in bytes (ADR-327). */
  constructor(private readonly store: Pick<ProjectEvidenceStorePort, "keep">, private readonly maxBytes: () => number,
    private readonly workingOutputRoot?: (projectId: string, attemptId: string) => Promise<string | undefined>,
    private readonly renderer?: Pick<DesignScreenRendererPort, "playtest">,
    private readonly enabled?: (projectId: string) => Promise<boolean>,
    private readonly previews?: Pick<DeliveryPreviewSupervisorPort, "observe">) {}

  /** Replay verified submitted files, optionally with service-captured data. Never give the renderer a private URL. */
  async playtest(projectId: string, attemptId: string, root: string, entry: string, widths: readonly number[],
    files: readonly { readonly path: string; readonly digest: string }[],
    intent?: { readonly scenario: BrowserScenario; readonly taskId: string }): Promise<readonly BrowserTrialObservation[] | undefined> {
    if (!this.renderer?.playtest || !await this.enabled?.(projectId)) return;
    const output = entry.startsWith("output/");
    const location = output ? await this.workingOutputRoot?.(projectId, attemptId) : undefined;
    // A Git checkout can contain its own regular output directory. Only a managed junction
    // requires an attempt binding. The shared reader rechecks containment for every file.
    if (output && !location && !(await lstat(join(root, "output")).catch(() => undefined))?.isDirectory()) return;
    const relative = (path: string) => output ? path.slice(7) : path;
    const bundle: [string, Uint8Array][] = [];
    let remaining = 24 * 1024 * 1024;
    for (const { path, digest } of files) {
      if (path.startsWith("output/") !== output || /(?:^|\/)\./u.test(path) ||
          /(?:^|\/)(?:evidence|screenshots)\//iu.test(path) ||
          (path !== entry && !/\.(?:m?js|css|svg|png|jpe?g|webp|gif|avif|ico|json|wasm|glb|gltf|bin|woff2?|ttf|wav|ogg|mp3|mp4)$/iu.test(path))) continue;
      const bytes = await readSelectedWorkspaceFile(root, path, remaining, location);
      if (!bytes || bytes.length > remaining || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== digest) return;
      remaining -= bytes.length;
      bundle.push([relative(path), bytes]);
    }
    if (!bundle.some(([path]) => path === relative(entry))) return;
    const requests = intent ? replayReads(intent.scenario, bundle) : [];
    let snapshot;
    if (requests.length && intent) {
      const supervisor = this.previews;
      if (!supervisor || !intent.taskId || !attemptId || bundle.length + requests.length > 64) return;
      const observe = () => supervisor.observe(projectId, { workItemId: intent.taskId, attemptId });
      const verified = new Map(bundle);
      for (const { path, digest } of files) {
        if (path.startsWith("output/") !== output) continue;
        if (requests.some(route => route === relative(path).toLowerCase())) return;
        // Server-only modules count toward the Preview's revision but never enter the browser bundle.
        if (!/\.cjs$/iu.test(path) || /(?:^|\/)\./u.test(path)) continue;
        const bytes = await readSelectedWorkspaceFile(root, path, remaining, location);
        if (!bytes || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== digest) return;
        remaining -= bytes.length;
        verified.set(relative(path), bytes);
      }
      snapshot = await captureReplayReads(projectId, observe, verified, requests, remaining);
      if (!snapshot) return;
      bundle.push(...snapshot.files);
    }
    const rows = await this.renderer.playtest({ entry: relative(entry), files: bundle, widths,
      ...(intent && { scenario: intent.scenario }) });
    if (!rows || rows.some(row => row.serverDigest !== undefined)) return;
    if (!snapshot) return rows;
    const { serverDigest, current } = snapshot;
    return current() ? rows.map(row => ({ ...row, serverDigest })) : undefined;
  }

  /** Read only the two cited screenshot bytes, rechecking the Task snapshot digests before pixel comparison. */
  async compare(projectId: string, attemptId: string, root: string, pair: readonly { readonly path: string; readonly sha256: string }[],
    region: readonly [number, number, number, number], kind: "interaction" | "motion" = "interaction"):
    Promise<"changed" | "unchanged" | "unreadable"> {
    if (pair.length !== 2) return "unreadable";
    const output = pair.some(shot => shot.path.startsWith("output/"))
      ? await this.workingOutputRoot?.(projectId, attemptId) : undefined;
    const frames: Uint8Array[] = [];
    for (const shot of pair) {
      const bytes = await readSelectedWorkspaceFile(root, shot.path, MAX_COMPARISON_BYTES, output);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== shot.sha256) return "unreadable";
      frames.push(bytes);
    }
    return comparePngRegion(frames[0]!, frames[1]!, region, kind);
  }

  /** Keep each cited image whose bytes still match the digest taken with the report; returns how many were kept. */
  async keep(input: {
    readonly projectId: string;
    readonly attemptId: string;
    readonly workspaceRoot: string;
    readonly files: readonly { readonly path: string; readonly sha256: string }[];
  }): Promise<number> {
    const output = input.files.some(file => file.path.startsWith("output/"))
      ? await this.workingOutputRoot?.(input.projectId, input.attemptId).catch(() => undefined) : undefined;
    let kept = 0;
    for (const file of input.files) {
      try {
        const maxBytes = this.maxBytes();
        const bytes = await readSelectedWorkspaceFile(input.workspaceRoot, file.path, maxBytes, output);
        if (bytes !== undefined && await this.store.keep(input.projectId, { sha256: file.sha256, bytes, maxBytes }) !== undefined) kept += 1;
      } catch {
        // A screenshot that cannot be kept leaves the check's own words in the review.
      }
    }
    return kept;
  }
}
