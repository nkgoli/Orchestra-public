/** ADR-350: copy the screenshots that browser checks cite from a Task's workspace into the project's evidence store. */
import type { ProjectEvidenceStorePort } from "../../ports/index.js";
import { readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";

/** Keeps cited screenshots one by one; a file that cannot be kept is skipped and never blocks the submission. */
export class BrowserCheckEvidenceKeeper {
  /** Injects the evidence store and the human-set screenshot size limit in bytes (ADR-327). */
  constructor(private readonly store: Pick<ProjectEvidenceStorePort, "keep">, private readonly maxBytes: () => number) {}

  /** Keep each cited image whose bytes still match the digest taken with the report; returns how many were kept. */
  async keep(input: {
    readonly projectId: string;
    readonly workspaceRoot: string;
    readonly files: readonly { readonly path: string; readonly sha256: string }[];
  }): Promise<number> {
    let kept = 0;
    for (const file of input.files) {
      try {
        const maxBytes = this.maxBytes();
        const bytes = await readSelectedWorkspaceFile(input.workspaceRoot, file.path, maxBytes);
        if (bytes !== undefined && await this.store.keep(input.projectId, { sha256: file.sha256, bytes, maxBytes }) !== undefined) kept += 1;
      } catch {
        // A screenshot that cannot be kept leaves the check's own words in the review.
      }
    }
    return kept;
  }
}
