/** Private output custody. The application authorizes the exact Task submission first. */
export type ProjectOutputReadPurpose = "files" | "snapshot";

/** Keep submitted files separate from the current workspace selection. */
export interface ProjectOutputCustodyPort {
  /** Reads the retained revision coordinate for output that predates explicit submission binding. */
  legacyRevision(projectId: string): Promise<string | null>;
  /** Recorded file names only. Older outputs may have no manifest; never scan as a fallback. */
  recordedRevision?(projectId: string, revision: string): Promise<{ readonly revision: string; readonly files: readonly string[] } | undefined>;

  /** Verify the entire seal after authorization. Selection and static Preview additionally
   * require a revision that fits a workspace snapshot. File reads need only the verified inventory. */
  revision(projectId: string, revision: string, purpose?: ProjectOutputReadPurpose): Promise<{
    readonly revision: string;
    readonly files: readonly string[];
    readonly root: string;
    /** Verify private static admission only when a human opens Preview or game assets. */
    readonly canPreview?: () => boolean;
  }>;
}
