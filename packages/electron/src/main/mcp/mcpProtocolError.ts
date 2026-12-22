import { ProtocolError, type ProtocolErrorCode } from "@modelcontextprotocol/server";

/**
 * A protocol error with the `MCP error <code>: ` prefix in its message. SDK v1
 * added the prefix itself and clients already receive it; v2 does not add it.
 */
export function mcpProtocolError(code: ProtocolErrorCode, message: string): ProtocolError {
  return new ProtocolError(code, `MCP error ${code}: ${message}`);
}
