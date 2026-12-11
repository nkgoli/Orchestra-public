/** ADR-344/P10CHECKS-01: runs the human's check commands on one submitted result. */
import type { ProjectCheckCommand, ProjectCheckResult } from "../domain/index.js";
import type { ProjectGitCheckTree } from "./project-git-workspace.js";

/** One run: the result's commit and the checks saved when the run started. */
export interface ProjectCheckRunRequest {
  readonly runId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly candidateId: string;
  readonly commitSha: string;
  readonly merge?: ProjectGitCheckTree;
  readonly commands: readonly ProjectCheckCommand[];
  /** Each command is stopped, with its whole process tree, after this long. */
  readonly timeoutMs: number;
}

/** Runs the commands in order in the project's check folder and stops at the first that does not pass. */
export interface ProjectCheckRunnerPort {
  /** One result per command, in order; a refusal to prepare the folder throws a typed reason code. */
  run(request: ProjectCheckRunRequest): Promise<readonly ProjectCheckResult[]>;
}
