/** Bridge GitHub account/repository operations to native authentication and the shared MCP HTTP client. CLI authentication stays native; vault-backed remote MCP calls use short-lived session bindings. */
import { randomUUID } from "node:crypto";

import { connect } from "node:net";
import { isAbsolute } from "node:path";
import { ProjectGitHubError, GITHUB_READ_TOOLS, GITHUB_TOOL_NAMES, validateGitHubToolCall, gitHubObject, parseGitHubCliAccount, type GitHubCredential, type GitHubToolDefinition, type JsonObject } from "../../domain/index.js";
import type { McpConnectionPort, McpRequestContext, ProjectGitHubGatewayPort } from "../../ports/index.js";

interface Broker { readonly port: number; readonly token: string }

/** Operate with native account bindings or opaque credential references; upstream token custody stays native. */
export class NativeProjectGitHubGateway implements ProjectGitHubGatewayPort {
  /** Retain the broker and optional shared MCP transport without materializing GitHub credentials. */
  constructor(private readonly options: {
    readonly broker: Broker;
    readonly runtimeRoot: string;
    readonly mcp?: McpConnectionPort;
    readonly request?: (payload: object) => Promise<unknown>;
  }) {}

  /** Read and validate the native GitHub CLI account observation. */
  async cliAccount() {
    return parseGitHubCliAccount(await this.request({ operation: "cliStatus" }));
  }

  /** Distinguish unavailable authentication infrastructure from a missing or different configured account. */
  async metadata(credential: GitHubCredential): Promise<"available" | "credentialUnavailable" | "unavailable"> {
    try {
      if (credential.authentication === "githubCli") {
        const account = await this.cliAccount();
        if (account.status === "unavailable") return "unavailable";
        return account.status === "available" && account.accountId === credential.accountId &&
          account.accountLogin.toLowerCase() === credential.accountLogin.toLowerCase() ? "available" : "credentialUnavailable";
      }

      const result = await this.request({ operation: "metadata", ...credential });
      return result["available"] === true ? "available" : "credentialUnavailable";
    } catch (error) {
      return error instanceof ProjectGitHubError && error.code === "GITHUB_CREDENTIAL_UNAVAILABLE"
        ? "credentialUnavailable" : "unavailable";
    }
  }

  /** Ask the native route to verify repository access and require its default-branch observation. */
  async verify(input: Parameters<ProjectGitHubGatewayPort["verify"]>[0]): Promise<{ readonly defaultBranch: string }> {

    const result = await this.request(this.nativeInput("verify", input));
    if (typeof result["defaultBranch"] !== "string") throw unavailable();
    return { defaultBranch: result["defaultBranch"] };
  }
  /** Discover native or remote tools and retain only the allowed read/write names for this request. */
  async listTools(input: Parameters<ProjectGitHubGatewayPort["listTools"]>[0]): Promise<readonly GitHubToolDefinition[]> {
    const result = input.authentication === "githubCli" ? await this.request(this.nativeInput("listTools", input)) : await this.http(input, "tools/list", {});
    if (!Array.isArray(result["tools"])) throw unavailable();
    return (result["tools"] as unknown as readonly GitHubToolDefinition[]).filter(tool => (input.readOnly ? GITHUB_READ_TOOLS : GITHUB_TOOL_NAMES).includes(tool.name));
  }
  /** Use native CLI dispatch or validate the repository-bound remote MCP call before sending it. */
  async call(input: Parameters<ProjectGitHubGatewayPort["call"]>[0]): Promise<JsonObject> {
    if (input.authentication === "githubCli") return await this.request(this.nativeInput("call", input)) as JsonObject;
    const args = validateGitHubToolCall({ ...input, repository: input.repository });
    return await this.http(input, "tools/call", { name: input.name, arguments: args }) as JsonObject;
  }

  /** Select the native operation spelling and omit HTTP-session context from broker metadata. */
  private nativeInput(operation: "verify" | "listTools" | "call", input: GitHubCredential & { readonly mcpContext?: McpRequestContext }): object {
    const { authentication, mcpContext: _context, ...metadata } = input;
    return { operation: authentication === "githubCli" ? `cli${operation[0]!.toUpperCase()}${operation.slice(1)}` : operation, ...metadata };
  }
  /** Open a request-scoped GitHub MCP session, bound tool pagination and release it after the operation. */
  private async http(input: GitHubCredential & { readonly mcpContext?: McpRequestContext }, method: string, params: Record<string, unknown>) {
    if (input.authentication === "githubCli" || !this.options.mcp) throw unavailable();
    const runtimeSessionId = "github:" + randomUUID();
    const context = { configurationVersion: input.vaultVersion, correlationId: runtimeSessionId, ...input.mcpContext, runtimeSessionId };
    const connection = { id: runtimeSessionId, url: "https://api.githubcopilot.com/mcp/", enabled: true, revision: input.vaultVersion,
      credential: { credentialRef: input.credentialRef, vaultVersion: input.vaultVersion },
      discovery: { name: "GitHub", version: "remote", observedAt: "", tools: 0, resources: 0, resourceTemplates: 0, prompts: 0,
        capabilities: { tools: true, resources: false, prompts: false } } };
    try {
      if (method !== "tools/list") return await this.options.mcp.request(connection, context, method, params);
      const tools: unknown[] = []; let cursor: string | undefined;
      for (let page = 0; page < 32; page++) {
        const result = await this.options.mcp.request(connection, context, method, cursor ? { cursor } : {});
        if (!Array.isArray(result["tools"]) || tools.length + result["tools"].length > 4096) throw unavailable();
        tools.push(...result["tools"]);
        if (result["nextCursor"] === undefined) return { tools };
        if (typeof result["nextCursor"] !== "string") throw unavailable();
        cursor = result["nextCursor"];
      }
      throw unavailable();
    } finally { await this.options.mcp.closeSession(runtimeSessionId); }
  }
  /** Require a successful native GitHub envelope and preserve recognized typed refusal codes. */
  private async request(github: object): Promise<Record<string, unknown>> {
    const broker = { ...this.options.broker };
    const response = gitHubObject(await (this.options.request ?? ((payload) => brokerRequest(broker, payload)))({
      token: broker.token, operation: "github", github,
    }));
    if (response["status"] !== "ok") {
      const code = typeof response["code"] === "string" && /^GITHUB_[A-Z0-9_]{1,80}$/u.test(response["code"])
        ? response["code"] : "GITHUB_OPERATION_OUTCOME_UNKNOWN";
      throw new ProjectGitHubError(code, 503);
    }
    return gitHubObject(response["githubResult"]);
  }
}

/** Expose GitHub integration only when broker coordinates and runtime-root configuration are valid. */
export function nativeProjectGitHubFromEnvironment(environment: Readonly<Record<string, string | undefined>>, runtimeRoot: string, mcp?: McpConnectionPort): ProjectGitHubGatewayPort | undefined {
  const port = Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]);
  const token = environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"];
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !token || !/^[a-f0-9]{64}$/u.test(token) || !isAbsolute(runtimeRoot)) return undefined;
  return new NativeProjectGitHubGateway({ broker: { get port() { return Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]); }, get token() { return environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"]!; } }, runtimeRoot, ...(mcp ? { mcp } : {}) });
}

/** Report an unavailable GitHub capability without substituting another route. */
function unavailable(): ProjectGitHubError { return new ProjectGitHubError("GITHUB_CAPABILITY_UNAVAILABLE", 503); }

/** Exchange one bounded loopback broker receipt, preserving unknown outcomes on transport or JSON failure. */
async function brokerRequest(broker: Broker, payload: object): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: broker.port });
    let response = "";
    let settled = false;

    /** Settle a failed native exchange once without asserting that a requested external effect did not occur. */
    const fail = () => { if (!settled) { settled = true; reject(new ProjectGitHubError("GITHUB_OPERATION_OUTCOME_UNKNOWN", 503)); } };
    const timeout = setTimeout(() => { socket.destroy(); fail(); }, 45_000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (Buffer.byteLength(response) > 600 * 1024) { socket.destroy(); fail(); }
    });
    socket.on("error", fail);
    socket.on("close", () => {
      clearTimeout(timeout);
      if (settled) return;
      try { const value: unknown = JSON.parse(response); settled = true; resolve(value); }
      catch { fail(); }
    });
  });
}
