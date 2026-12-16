/** Project-owned previews and model reviews share the same sealed, playtested submissions.
 * This index grants no approval, promotion, Task completion or access to a live checkout. */
import type { WorkItemState } from "../domain/index.js";
import type { ProjectOutputService } from "./project-output-service.js";

interface Build {
  readonly workItemId: string;
  readonly submissionId: string;
  readonly outputRevision: string;
  readonly submittedAt: string;
  readonly title: string;
  readonly version: number;
}

/** Read recorded evidence only. Chooser history includes earlier playtests of the same Task;
 * cancelled Tasks, test captures, failed checks and remote reports never launch automatically. */
export function verifiedGameBuilds(tasks: readonly WorkItemState[], tenantId: string, projectId: string): Build[] {
  const candidates: Build[] = [];
  for (const task of tasks) {
    const contract = task.executionContract;
    if (task.tenantId !== tenantId || task.projectId !== projectId || task.reconciliationRequired ||
        !["IN_PROGRESS", "CLOSED", "VERIFYING"].includes(task.lifecycle) ||
        ["test", "approval", "review", "feature", "epic"].includes(task.kind) ||
        contract?.action !== "work" || contract.artifactPolicy !== "projectOutput" || contract.remoteExecution ||
        (task.lifecycle === "CLOSED" && !["COMPLETED", "FIXED", "VERIFIED"].includes(task.resolutions.at(-1)?.code ?? ""))) continue;
    for (const [i, submission] of task.submissions.entries()) {
      const report = submission.workReport;
      if (submission.submittedBy.kind !== "agent" || !report || report.source !== "taskOwner" ||
          report.taskId !== task.id || report.reportOnly ||
          !report.files.some(file => file.path === "output/index.html" && /^sha256:[a-f0-9]{64}$/u.test(file.digest)) ||
          !report.checks.some(check => check.kind === "browser" && check.outcome === "passed") ||
          report.checks.some(check => (check.required || check.kind === "browser") && check.outcome !== "passed")) continue;
      const references = submission.artifactRefs.filter(ref => ref.startsWith("artifact:project-output-revision:"));
      const revision = references.length === 1 && /^artifact:project-output-revision:([a-f0-9]{64})$/u.exec(references[0]!)?.[1];
      if (!revision) continue;
      candidates.push({ workItemId: task.id, submissionId: submission.id, outputRevision: revision,
        submittedAt: submission.submittedAt, title: task.titleRef.replace(/^title:/u, ""), version: i + 1 });
    }
  }
  candidates.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || b.version - a.version || b.submissionId.localeCompare(a.submissionId));
  const seen = new Set<string>();
  return candidates.filter(({ outputRevision }) => !seen.has(outputRevision) && seen.add(outputRevision));
}

/** Recheck ownership, custody and the entire static tree on demand, including after a service restart.
 * The browser cannot nominate a path, URL, command or unverified submission. */
export class VerifiedGameBuilds {
  /** Bind the tenant and existing read-only project authorities. */
  constructor(private readonly tenantId: string, private readonly tasks: (id: string) => Promise<readonly WorkItemState[]>,
    private readonly outputs: Pick<ProjectOutputService, "read">) {}

  /** Newest playtests first. No game executes and no file tree is scanned when listing. */
  async list(projectId: string) {
    return verifiedGameBuilds(await this.tasks(projectId), this.tenantId, projectId).slice(0, 128);
  }

  /** An exact comparison never falls back to another build. Missing older receipts are recoverable on default launch. */
  async resolve(projectId: string, revision?: string) {
    for (const build of await this.list(projectId)) {
      if (revision && build.outputRevision !== revision) continue;
      try {
        const output = await this.outputs.read(this.tenantId, projectId, build, "snapshot");
        if (output.revision === build.outputRevision && output.canPreview?.()) return { root: output.root, build };
      } catch (error) {
        if (revision || !(error instanceof Error) || !/^PROJECT_OUTPUT_(?:REVISION|REVIEW|SUBMISSION)_/u.test(error.message)) throw error;
      }
      if (revision) break;
    }
    return undefined;
  }
}
