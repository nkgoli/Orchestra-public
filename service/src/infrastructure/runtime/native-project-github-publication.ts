/** Request exact GitHub publication or observation through the native credential broker. Native receipts reconcile repository/commit/branch coordinates; uncertain transport outcomes are never reported as success. */
import { connect } from "node:net";
import { isAbsolute } from "node:path";
import {
  ProjectGitHubPublicationError, parseProjectGitHubPublicationNativeReceipt, publicationBranch, publicationIdentifier,
  publicationKey, publicationKeys, publicationObject, publicationOid, publicationVersion, parseGitHubCredential, gitHubAuthenticationKeys,
} from "../../domain/index.js";
import type { ProjectGitHubPublicationGatewayPort } from "../../ports/index.js";

interface Broker { readonly port: number; readonly token: string }
type NativeInput = Parameters<ProjectGitHubPublicationGatewayPort["execute"]>[0];

/** Native broker startup capability only. This adapter cannot materialize a PAT. */
export class NativeProjectGitHubPublicationGateway implements ProjectGitHubPublicationGatewayPort {
  /** Validate loopback broker coordinates before accepting publication operations. */
  constructor(private readonly options: { readonly broker: Broker; readonly request?: (payload: object) => Promise<unknown> }) {
    if (!Number.isInteger(options.broker.port) || options.broker.port < 1 || options.broker.port > 65_535 || !/^[a-f0-9]{64}$/u.test(options.broker.token)) throw invalid();
  }

  /** Validate the request, select native CLI or vault authentication and bind the returned receipt to the requested publication. */
  async execute(input: NativeInput) {
    validateInput(input);
    const { credentialRef: _credentialRef, vaultVersion: _vaultVersion, authentication: _authentication,
      accountId: _accountId, accountLogin: _accountLogin, repository, ...publication } = input;
    const { authentication, ...credential } = parseGitHubCredential(input);
    const broker = { ...this.options.broker };
    const payload = { token: broker.token, operation: "github", github: {
      operation: authentication === "githubCli" ? "cliPublish" : "publish", ...credential, repository, publication } };
    const response = publicationObject(await (this.options.request ?? ((value) => exchange(broker, value)))(payload));
    if (response["status"] === "error") {
      publicationKeys(response, ["status", "code"]);
      const code = response["code"];
      throw new ProjectGitHubPublicationError(typeof code === "string" && /^GITHUB_[A-Z0-9_]{1,80}$/u.test(code) ? code : "GITHUB_PUBLICATION_OUTCOME_UNKNOWN", 503);
    }
    publicationKeys(response, ["status", "githubResult"]);
    if (response["status"] !== "ok") throw invalid();
    return parseProjectGitHubPublicationNativeReceipt(response["githubResult"], {
      operationId: input.operationId, expectedConnectionVersion: 1, repositoryId: input.repositoryId, repositoryGeneration: input.repositoryGeneration,
      source: { kind: "integrated", commitSha: input.commitSha }, branch: input.branch, expectedRemoteCommit: input.expectedRemoteCommit,
    });
  }
}

/** Expose publication only when valid native broker coordinates are present. */
export function nativeProjectGitHubPublicationFromEnvironment(environment: Readonly<Record<string, string | undefined>>): ProjectGitHubPublicationGatewayPort | undefined {
  const port = Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]);
  const token = environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"];
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !token || !/^[a-f0-9]{64}$/u.test(token)) return undefined;
  return new NativeProjectGitHubPublicationGateway({ broker: { get port() { return Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]); }, get token() { return environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"]!; } } });
}

/** Require a bounded exact publication contract, including repository identity, commit, generation, fence and allowed target branch. */
function validateInput(input: NativeInput): void {
  publicationKeys(publicationObject(input), ["action", "operationId", "projectId", "workItemId", "attemptId", "fence", "repositoryId", "repositoryGeneration",
    "repositoryPath", "commitSha", "branch", "expectedRemoteCommit", "expectedDefaultBranch", "repository", ...gitHubAuthenticationKeys(publicationObject(input))]);
  if (input.action !== "publish" && input.action !== "observe") throw invalid();
  publicationKey(input.operationId);
  for (const value of [input.projectId, input.workItemId, input.attemptId, input.repositoryId]) publicationIdentifier(value);
  publicationVersion(input.fence, 1); publicationVersion(input.repositoryGeneration, 1);
  try { parseGitHubCredential(input); } catch { throw invalid(); }
  publicationOid(input.commitSha); publicationBranch(input.branch); publicationBranch(input.expectedDefaultBranch);
  if (input.expectedRemoteCommit !== null && publicationOid(input.expectedRemoteCommit).length !== input.commitSha.length) throw invalid();
  const repository = publicationObject(input.repository); publicationKeys(repository, ["owner", "name"]);
  if (typeof repository["owner"] !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/u.test(repository["owner"]) ||
      typeof repository["name"] !== "string" || !/^[a-z0-9_.-]{1,100}$/u.test(repository["name"]) || [".", ".."].includes(repository["name"]) || repository["name"].endsWith(".git") ||
      typeof input.repositoryPath !== "string" || input.repositoryPath.length > 4_096 || !isAbsolute(input.repositoryPath) || /[\x00-\x1f\x7f]/u.test(input.repositoryPath) ||
      ["main", "master", input.expectedDefaultBranch].some((value) => value.toLowerCase() === input.branch.toLowerCase())) throw invalid();
  if (Buffer.byteLength(JSON.stringify(input)) > 16 * 1024) throw invalid();
}

/** Read one bounded native receipt under the publication deadline; transport/parse failures retain unknown-outcome semantics. */
async function exchange(broker: Broker, payload: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: broker.port });
    let response = "";
    let settled = false;

    /** Reject an unsettled publication exchange without implying the external write was rolled back. */
    const fail = () => { if (!settled) { settled = true; reject(new ProjectGitHubPublicationError("GITHUB_PUBLICATION_OUTCOME_UNKNOWN", 503)); } };
    const timeout = setTimeout(() => { socket.destroy(); fail(); }, 200_000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk: string) => { response += chunk; if (Buffer.byteLength(response) > 32 * 1024) { socket.destroy(); fail(); } });
    socket.on("error", fail);
    socket.on("close", () => {
      clearTimeout(timeout);
      if (settled) return;
      try { const value: unknown = JSON.parse(response); settled = true; resolve(value); }
      catch { fail(); }
    });
  });
}

/** Return a typed bad-request failure before native publication begins. */
function invalid(): ProjectGitHubPublicationError { return new ProjectGitHubPublicationError("GITHUB_PUBLICATION_REQUEST_INVALID", 400); }
