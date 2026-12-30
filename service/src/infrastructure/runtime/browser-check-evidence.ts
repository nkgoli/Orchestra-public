/** ADR-350: copy the screenshots that browser checks cite from a Task's workspace into the project's evidence store. */
import type { ProjectEvidenceStorePort } from "../../ports/index.js";
import { createHash } from "node:crypto";
import { comparePngRegion } from "./compare-png-region.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

// Permit a full 4096 × 2160 RGBA frame and PNG overhead, independent of how much the user wants to retain.
const MAX_COMPARISON_BYTES = 36 * 1024 * 1024;

/** Keeps cited screenshots one by one; a file that cannot be kept is skipped and never blocks the submission. */
export class BrowserCheckEvidenceKeeper {
  /** Injects the evidence store and the human-set screenshot size limit in bytes (ADR-327). */
  constructor(private readonly store: Pick<ProjectEvidenceStorePort, "keep">, private readonly maxBytes: () => number,
    private readonly workingOutputRoot?: (projectId: string, attemptId: string) => Promise<string | undefined>) {}

  /** Read only the two cited screenshot bytes, rechecking the Task snapshot digests before pixel comparison. */
  async compare(projectId: string, attemptId: string, root: string, pair: readonly { readonly path: string; readonly sha256: string }[],
    region: readonly [number, number, number, number]): Promise<"changed" | "unchanged" | "unreadable"> {
    if (pair.length !== 2) return "unreadable";
    const output = pair.some(shot => shot.path.startsWith("output/"))
      ? await this.workingOutputRoot?.(projectId, attemptId) : undefined;
    const frames: Uint8Array[] = [];
    for (const shot of pair) {
      const bytes = await readSelectedWorkspaceFile(root, shot.path, MAX_COMPARISON_BYTES, output);
      if (!bytes || createHash("sha256").update(bytes).digest("hex") !== shot.sha256) return "unreadable";
      frames.push(bytes);
    }
    return comparePngRegion(frames[0]!, frames[1]!, region);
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
