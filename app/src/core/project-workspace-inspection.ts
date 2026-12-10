/** Redacted setup observations shared by native selection and project projections. */
export interface ProjectWorkspaceInspection {
  readonly observedAt: string;
  readonly hasFiles: boolean;
  readonly git: "none" | "clean" | "dirty" | "unborn" | "unavailable" | "unchecked";
  readonly branch?: string;
  readonly headCommit?: string;
}

/** Validate the closed inspection shape, accepting unchecked Git state without triggering a source scan. */
export function validateProjectWorkspaceInspection(value: unknown): ProjectWorkspaceInspection {

  /** Reject malformed inspection data with a fixed code rather than including the rejected value. */
  const fail = (): never => { throw new Error("PROJECT_WORKSPACE_INSPECTION_INVALID"); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail();
  const item = value as Record<string, unknown>;
  if (Object.keys(item).some((key) => !["observedAt", "hasFiles", "git", "branch", "headCommit"].includes(key)) ||
    typeof item.observedAt !== "string" || !Number.isFinite(Date.parse(item.observedAt)) || typeof item.hasFiles !== "boolean" ||
    !["none", "clean", "dirty", "unborn", "unavailable", "unchecked"].includes(item.git as string) ||
    (item.branch !== undefined && (typeof item.branch !== "string" || item.branch.length > 255 ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(item.branch) || item.branch.includes(".."))) ||
    (item.headCommit !== undefined && (typeof item.headCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(item.headCommit)))) return fail();
  return item as unknown as ProjectWorkspaceInspection;
}
