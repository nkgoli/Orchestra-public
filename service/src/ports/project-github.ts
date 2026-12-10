/** Provides repository-scoped GitHub discovery and calls through native credential custody. The service passes references and typed arguments rather than usable tokens. */
import type { McpRequestContext } from "./mcp-connection.js";
import type { GitHubCliAccount, GitHubCredential, GitHubRepository, GitHubToolDefinition, JsonObject } from "../domain/index.js";

/** FR-GIT-006: no usable credential crosses this native execution boundary. */
export interface ProjectGitHubGatewayPort {
  /** Observes the account available through the admitted native GitHub CLI integration. */
  cliAccount(): Promise<GitHubCliAccount>;
  /** Distinguishes unavailable credential custody from unavailable provider metadata. */
  metadata(credential: GitHubCredential): Promise<"available" | "credentialUnavailable" | "unavailable">;
  /** Verifies the credential-bound repository and returns its observed default branch. */
  verify(input: GitHubCredential & { readonly repository: GitHubRepository }): Promise<{ readonly defaultBranch: string }>;
  /** Discovers tool definitions under the repository and read-only policy, carrying optional MCP request correlation. */
  listTools(input: GitHubCredential & { readonly repository: GitHubRepository; readonly readOnly: boolean; readonly mcpContext?: McpRequestContext }): Promise<readonly GitHubToolDefinition[]>;
  /** Invokes one repository-bound tool with explicit read-only policy and typed JSON arguments. */
  call(input: GitHubCredential & {
    readonly repository: GitHubRepository;
    readonly readOnly: boolean;
    readonly defaultBranch: string;
    readonly name: string;
    readonly arguments: JsonObject;
    readonly mcpContext?: McpRequestContext;
  }): Promise<JsonObject>;
}
