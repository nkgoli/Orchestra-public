/** Keep GitHub MCP discovery static and perform repository-aware discovery and calls only through the attempt bridge. Canonical write identities deduplicate equivalent relay forms. */
import { createHash, randomUUID } from "node:crypto";
import {
  githubConnectionTool,
  githubPublicationTools,
  githubPublicationRequest,
} from "./github-publication-tools.js";

// FR-GIT-006: these are dispatch names, not copies of upstream argument schemas.
export const githubUpstreamToolNames = [
  "get_file_contents",
  "get_commit",
  "list_commits",
  "list_branches",
  "issue_read",
  "list_issues",
  "pull_request_read",
  "list_pull_requests",
  "issue_write",
  "add_issue_comment",
  "create_pull_request",
  "update_pull_request",
];
const writes = [
  "issue_write",
  "add_issue_comment",
  "create_pull_request",
  "update_pull_request",
];
const availability =
  " Tool visibility is not authorization. Each call requires the current active turn and is revalidated by Orchestra; writes and publication require their exact Task grants.";
const emptyArguments = {
  type: "object",
  additionalProperties: false,
  properties: {},
};
const discoveryTool = {
  name: "orchestra_github_tools",
  description:
    "During an authorized turn, discover this project's currently permitted GitHub tool names and input schemas through its connected CLI account or optional MCP adapter. Then call orchestra_github_call with an exact returned name and its arguments. No schemas or results are cached by this relay." +
    availability,
  inputSchema: emptyArguments,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
};
const dispatchTool = {
  name: "orchestra_github_call",
  description:
    "Invoke one exact GitHub tool discovered with orchestra_github_tools, using its returned input schema. Read the current project repository with orchestra_github_connection; never infer the target. Unknown write outcomes are not success and must not be blindly retried." +
    availability,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "arguments"],
    properties: {
      name: { type: "string", enum: githubUpstreamToolNames },
      arguments: { type: "object" },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
};

/** Static discoverability is deliberately separate from the existing per-call authority. */
export function githubBootstrapTools() {
  return structuredClone([
    {
      ...githubConnectionTool,
      description: githubConnectionTool.description + availability,
    },
    discoveryTool,
    dispatchTool,
    ...githubPublicationTools.map((tool) => ({
      ...tool,
      description: tool.description + availability,
    })),
  ]);
}

/** Existing relay behavior, with injectable transport for deterministic lifecycle checks. */
export function createGitHubRelayHandlers({
  request,
  token,
  randomId = randomUUID,
}) {
  return {
    // No service, native broker, vault, or upstream work is permitted during MCP discovery.
    async listTools() {
      return { tools: githubBootstrapTools() };
    },
    /** Dispatch the selected discovery, publication or upstream call and return only a bounded symbolic reason on failure. */
    async callTool({ params }) {
      try {
        if (
          params.name === githubConnectionTool.name ||
          params.name === discoveryTool.name
        ) {
          const args = object(
            params.arguments === undefined ? {} : params.arguments,
          );
          if (Object.keys(args).length !== 0)
            throw new Error("GITHUB_REQUEST_INVALID");
          const result = await request(
            params.name === githubConnectionTool.name
              ? "/agent/v1/github/connection"
              : "/agent/v1/github/tools",
          );
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }
        if (githubPublicationTools.some(({ name }) => name === params.name)) {
          const operation = githubPublicationRequest(
            params.name,
            params.arguments ?? {},
          );
          const result = await request(
            operation.path,
            operation.body,
            operation.key,
            210_000,
          );
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        }
        const call = upstreamCall(params);
        // Normalize wrapper and compatibility aliases to the same attempt-scoped write receipt.
        const idempotencyKey = writes.includes(call.name)
          ? `github-${createHash("sha256")
              .update(`${token}\0${canonical(call)}`)
              .digest("hex")}`
          : `github-read-${randomId()}`;
        return await request("/agent/v1/github/call", {
          ...call,
          idempotencyKey,
        });
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: githubRelayReason(error) }],
        };
      }
    },
  };
}

/** Normalize the wrapper and admitted compatibility names without forwarding arbitrary upstream tools. */
function upstreamCall(params) {
  let call = params;
  if (params.name === dispatchTool.name) {
    call = object(params.arguments);
    if (Object.keys(call).sort().join(",") !== "arguments,name")
      throw new Error("GITHUB_REQUEST_INVALID");
  }
  // The original twelve exact names remain compatibility aliases, but nothing else is forwarded.
  if (!githubUpstreamToolNames.includes(call.name))
    throw new Error("GITHUB_OPERATION_FORBIDDEN");
  return {
    name: call.name,
    arguments: object(call.arguments === undefined ? {} : call.arguments),
  };
}

/** Require an argument object before inspecting or forwarding a tool call. */
function object(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("GITHUB_REQUEST_INVALID");
  return value;
}

/** Expose only the GitHub reason-code vocabulary; unclassified failures leave the operation outcome unknown. */
export function githubRelayReason(error) {
  return /^GITHUB_[A-Z0-9_]{1,80}$/u.test(error?.message ?? "")
    ? error.message
    : "GITHUB_OPERATION_OUTCOME_UNKNOWN";
}

/** Sort object keys recursively while preserving array order so equivalent write arguments share a receipt identity. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
