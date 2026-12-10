/** Defines native publication or observation of an exact candidate commit. Repository generation, attempt fence and expected remote state remain explicit preconditions. */
import type { GitHubCredential, ProjectGitHubPublicationNativeReceipt } from "../domain/index.js";

/** Native-only token custody; private paths and opaque handles are never agent fields. */
export interface ProjectGitHubPublicationGatewayPort {
  /** Publishes or observes the addressed branch and commit under native credential custody, returning a typed receipt. */
  execute(input: {
    readonly action: "publish" | "observe";
    readonly operationId: string;
    readonly projectId: string;
    readonly workItemId: string;
    readonly attemptId: string;
    readonly fence: number;
    readonly repositoryId: string;
    readonly repositoryGeneration: number;
    readonly repositoryPath: string;
    readonly commitSha: string;
    readonly branch: string;
    readonly expectedRemoteCommit: string | null;
    readonly expectedDefaultBranch: string;
    readonly repository: { readonly owner: string; readonly name: string };
  } & GitHubCredential): Promise<ProjectGitHubPublicationNativeReceipt>;
}
