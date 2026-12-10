/** MCP sign-in projections contain opaque native references and public browser URLs only. */
import validate from './mcp-oauth.v1.validator.mjs';
export function parseMcpOAuthFlow(value) {
  if (!validate(value)) throw new Error('MCP_OAUTH_RECEIPT_INVALID');
  if (value.authorizationUrl !== undefined) {
    const url = new URL(value.authorizationUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('MCP_OAUTH_RECEIPT_INVALID');
  }
  return structuredClone(value);
}
