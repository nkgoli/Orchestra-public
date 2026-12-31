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

/** Service-derived input to one local renderer. Never expose workspace paths in tool responses or diagnostics. */
interface RendererInput<Format extends string> {
  readonly assetId: string;
  readonly revision: number;
  readonly sha256: string;
  readonly format: Format;
  readonly path: string;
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
  /** Approved video layers, private to the bundled video renderer. */
  readonly videoInputs?: readonly RendererInput<"glb" | "png" | "jpg" | "jpeg" | "wav" | "ogg">[];
  /** Assigned project images and approved textures, private to the bundled 3D renderer. */
  readonly sceneInputs?: readonly RendererInput<"png" | "jpg" | "jpeg">[];
}

/** Own discovery, protocol requests and session disposal independently of server process launch. */
export interface McpConnectionPort {
  /** A live managed browser launch can retain the verified transport for its own revision. Other probes are temporary. */
  discover(connection: McpTransportBinding, context: McpRequestContext, browserRevision?: number): Promise<McpDiscovery>;
  request(connection: McpTransportConnection, context: McpRequestContext, method: string,
    params: Record<string, unknown>, signal?: AbortSignal, admittedAfterMs?: number): Promise<Record<string, unknown>>;
  closeSession(runtimeSessionId: string): Promise<void>;
  close(): Promise<void>;
}
