import type { ServerResponse } from "http";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";

/**
 * Abort a POST's tool calls when its client goes away before the response is
 * written.
 *
 * Streamable HTTP does not close the transport when a client dies, so a handler
 * waiting on the user would wait forever. Feeding the server the same
 * `notifications/cancelled` a client sends aborts only the calls in this POST;
 * closing the transport would end every other call on the session. No event
 * store is configured, so a dropped response can never be resumed.
 *
 * Call this before `transport.handleRequest`, which does not resolve until the
 * response has ended.
 */
export function cancelOnDisconnect(
  body: unknown,
  res: ServerResponse,
  transport: Pick<Transport, "onmessage">,
): void {
  const calls = [body]
    .flat()
    .filter(isJSONRPCRequest)
    .filter((message) => message.method === "tools/call");
  if (calls.length === 0) return;

  res.once("close", () => {
    if (res.writableFinished) return;
    for (const { id } of calls) {
      transport.onmessage?.({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: id, reason: "client disconnected" },
      });
    }
  });
}
