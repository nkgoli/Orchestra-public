/** Provider-neutral MCP transport contracts shared by external and Orchestra-launched servers; project/session coordinates keep credentials and protocol state isolated. */
import type { McpConnection, McpCredentialReference, McpDiscovery } from "../domain/index.js";

/** Ephemeral upstream authentication belongs only to a live process binding, never stored configuration. */
export type McpTransportConnection = McpConnection & { readonly runtimeAuthorization?: string };
export type McpTransportBinding = Pick<McpTransportConnection, "id" | "url" | "credential" | "authentication" | "runtimeAuthorization">;

/** Human-initiated sign-in returns references and browser URLs, never token material. */
import type { McpOAuthFlow } from "@orchestra/schemas/wire";
export type { McpOAuthFlow } from "@orchestra/schemas/wire";
export interface McpOAuthPort {
  start(input: { url: string; clientId?: string; account?: McpCredentialReference; requestId: string }, context: McpRequestContext): Promise<McpOAuthFlow>;
  status(flowId: string): Promise<McpOAuthFlow>;
  cancel(flowId: string): Promise<void>;
  disconnect(connection: McpTransportBinding, context: McpRequestContext): Promise<void>;
  open(connection: McpTransportBinding, context: McpRequestContext): Promise<{ url: string; authorization: string; close(): Promise<void> }>;
  close(): Promise<void>;
}

/** Native custody: upstream keys are materialized only in a scoped adapter process. */
export interface McpCredentialPort {
  open(connection: Pick<McpConnection, "id" | "url"> & { credential: McpCredentialReference }, context: McpRequestContext): Promise<{
    url: string; authorization: string; close(): Promise<void>;
  }>;
}

/** Authoritative execution coordinates captured by the service, including the configuration snapshot version. */
export interface McpRequestContext {
  readonly projectId?: string;
  readonly runtimeSessionId?: string;
  readonly workItemId?: string;
  readonly attemptId?: string;
  readonly correlationId: string;
  readonly configurationVersion: number;
  /** Exact server-derived execution checkout; never accepted from tool arguments. */
  readonly workspaceRoot?: string;
  /** Private launch input for the bundled renderer only. Excluded from transport diagnostics. */
  readonly videoInputs?: readonly {
    readonly assetId: string; readonly revision: number; readonly sha256: string;
    readonly format: "glb" | "png" | "jpg" | "jpeg" | "wav" | "ogg"; readonly path: string;
  }[];
}

/** Own discovery, protocol requests and session disposal independently of server process launch. */
export interface McpConnectionPort {
  discover(connection: McpTransportBinding, context: McpRequestContext): Promise<McpDiscovery>;
  request(connection: McpTransportConnection, context: McpRequestContext, method: string,
    params: Record<string, unknown>, signal?: AbortSignal, admittedAfterMs?: number): Promise<Record<string, unknown>>;
  closeSession(runtimeSessionId: string): Promise<void>;
  close(): Promise<void>;
}
