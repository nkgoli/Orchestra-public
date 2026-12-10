/** Keep the configured tool allowance inside receipt draining and native transport response windows. */
export const MCP_RECEIPT_RESPONSE_MARGIN_MS = 5_000;
export const MCP_NATIVE_RESPONSE_MARGIN_MS = 10_000;

/** A dispatched mutation gets time to observe its one service response after the tool's own deadline. */
export const mcpReceiptDeadlineMs = allowanceMs => allowanceMs + MCP_RECEIPT_RESPONSE_MARGIN_MS;

/** The native MCP client must still be listening when the tool or receipt proxy returns its failure. */
export const mcpNativeDeadlineMs = allowanceMs => allowanceMs + MCP_NATIVE_RESPONSE_MARGIN_MS;
