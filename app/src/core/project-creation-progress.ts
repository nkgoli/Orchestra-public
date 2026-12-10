/** UI-106/120: validates the additive project-creation-progress.v1 wire contract. */
export const PROJECT_CREATION_STAGE_LABELS = {
  validating: "Checking project settings…",
  inspecting: "Inspecting the project folder…",
  copying: "Preparing repository data…",
  checking: "Checking project files…",
  preparing: "Setting up the project workspace…",
  materializing: "Copying files into the workspace…",
  saving: "Saving the project…",
  opening: "Opening the project…",
  complete: "Opening the project…",
  failed: "Waiting for creation error details…",
} as const;

/** Carry a service stage and counts only for the two counted stages; other stages remain indeterminate. */
export interface ProjectCreationProgress {
  readonly stage: keyof typeof PROJECT_CREATION_STAGE_LABELS;
  readonly completedFiles?: number;
  readonly totalFiles?: number;
}

/** Validate the closed progress envelope and count bounds, treating future stage names as unavailable rather than displaying arbitrary text. */
export function parseProjectCreationProgress(value: unknown): ProjectCreationProgress | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("PROJECT_CREATION_PROGRESS_INVALID");
  if (Object.keys(value).some((key) => key !== "progress")) throw new Error("PROJECT_CREATION_PROGRESS_INVALID");
  const progress: unknown = (value as Record<string, unknown>)["progress"];
  if (progress === null) return null;
  if (typeof progress !== "object" || progress === null || Array.isArray(progress)) throw new Error("PROJECT_CREATION_PROGRESS_INVALID");
  const candidate = progress as Record<string, unknown>;
  const stage = candidate["stage"];
  if (typeof stage !== "string" || stage.length === 0 || stage.length > 64) throw new Error("PROJECT_CREATION_PROGRESS_INVALID");
  const counted = stage === "checking" || stage === "materializing";
  if (Object.keys(candidate).some((key) => !(counted ? ["stage", "completedFiles", "totalFiles"] : ["stage"]).includes(key))) {
    throw new Error("PROJECT_CREATION_PROGRESS_INVALID");
  }
  // Future stages stay indeterminate; untrusted server text never becomes UI copy.
  if (!Object.hasOwn(PROJECT_CREATION_STAGE_LABELS, stage)) return null;
  if (stage === "checking" || stage === "materializing") {
    const completedFiles = candidate["completedFiles"], totalFiles = candidate["totalFiles"];
    if (!Number.isSafeInteger(completedFiles) || !Number.isSafeInteger(totalFiles) ||
      (completedFiles as number) < 0 || (totalFiles as number) < (completedFiles as number) ||
      (totalFiles as number) > 10_000) throw new Error("PROJECT_CREATION_PROGRESS_INVALID");
    return { stage, completedFiles: completedFiles as number, totalFiles: totalFiles as number };
  }
  return { stage: stage as ProjectCreationProgress["stage"] };
}
