/** Private output custody. The application authorizes the exact Task submission first. */
export interface ProjectOutputCustodyPort {
  /** Reads the retained revision coordinate for output that predates explicit submission binding. */
  legacyRevision(projectId: string): Promise<string | null>;
  /** Recorded file names only. Older outputs may have no manifest; never scan as a fallback. */
  recordedRevision?(projectId: string, revision: string): Promise<{ readonly revision: string; readonly files: readonly string[] } | undefined>;

  /** Resolves the exact privately held output revision and its file manifest after caller authorization. */
  revision(projectId: string, revision: string): Promise<{
    readonly revision: string;
    readonly files: readonly string[];
    readonly root: string;
    /** Verify private static admission only when a human opens Preview or game assets. */
    readonly canPreview?: () => boolean;
  }>;
}
