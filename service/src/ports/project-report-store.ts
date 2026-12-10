/** MEM-101/PM-133: Markdown bodies live outside the memory/event feed. */
export interface ProjectReportReference {
  readonly kind: "projectReport";
  readonly path: string;
  readonly title: string;
  /** Bounded source excerpt, never an inferred conclusion. */
  readonly summary?: string;
  readonly sha256: string;
  readonly byteLength: number;
}

/** Stores full report bodies separately while returning integrity-bound references suitable for memory. */
export interface ProjectReportStorePort {
  /** Prepares the project report location and returns its storage coordinate. */
  ensureProject(projectId: string): Promise<string>;
  /** Writes a report body and returns its reference, digest and byte count. */
  write(projectId: string, content: string): Promise<ProjectReportReference>;
  /** Loads the body identified by the project-scoped report reference. */
  read(projectId: string, reference: ProjectReportReference): Promise<string>;
  /** Removes report storage as part of explicit project deletion. */
  deleteProject(projectId: string): Promise<void>;
}
