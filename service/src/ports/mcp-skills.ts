/** External skill guidance is attributed, untrusted content; it grants no execution authority. */
import type { McpTransportBinding, McpRequestContext } from "./mcp-connection.js";
export interface McpSkillSummary { readonly id: string; readonly name: string; readonly description: string; readonly source: string; readonly version: string }
export type McpSkillUpstream = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
export interface McpSkillsPort {
  list(connection: McpTransportBinding, context: McpRequestContext, upstream: McpSkillUpstream, refresh?: boolean): Promise<{ skills: readonly McpSkillSummary[]; warning?: string }>;
  read(connection: McpTransportBinding, context: McpRequestContext, input: { id: string; path?: string }, upstream: McpSkillUpstream): Promise<Record<string, unknown>>;
}
