/** Defines the HTTP-facing MCP gateway boundary. Tool discovery and per-call execution share connection context, but each execution must recheck current authority. */

import type { McpConnection } from "../domain/index.js";
import type { McpRequestContext } from "./mcp-connection.js";

/** Supplies protocol identity, request correlation and authority-checking execution; an unavailable bundled tool needs no invented discovery record. */
export interface McpGatewayRequest {
  readonly connection: Pick<McpConnection, "id"> & {
    readonly discovery: Pick<McpConnection["discovery"], "name" | "version" | "capabilities">;
  };
  readonly context: McpRequestContext;
  /** Recheck current authority for each execution, independently of discovery. */
  readonly execute: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>;
}
/** Adapts HTTP request handling to the MCP connection without exposing a concrete server framework in the port. */
export interface McpHttpGatewayPort {
  /** Handles one MCP HTTP exchange using the admitted connection and execution callback. */
  handle(request: unknown, response: unknown, body: unknown, input: McpGatewayRequest): Promise<void>;
}
