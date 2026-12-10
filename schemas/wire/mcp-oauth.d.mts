/** Human sign-in metadata. Never contains an OAuth token or client secret. */
export type { McpOAuthFlow } from './mcp-oauth.v1.js';
import type { McpOAuthFlow } from './mcp-oauth.v1.js';
export function parseMcpOAuthFlow(value: unknown): McpOAuthFlow;
