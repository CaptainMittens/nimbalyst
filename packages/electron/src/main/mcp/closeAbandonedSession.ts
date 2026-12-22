import type { ServerResponse } from "http";
import { finished } from "node:stream";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

export const ABANDONED_SESSION_GRACE_MS = 30 * 60 * 1000;

interface SessionActivity {
  openResponses: number;
  openedGetStream: boolean;
  timer?: NodeJS.Timeout;
}

const sessions = new WeakMap<object, SessionActivity>();

/**
 * Close a session whose agent went away without sending DELETE, as Claude does
 * at exit. Streamable HTTP does not close the transport then.
 *
 * The session closes only if it opened a GET stream, has no open response, and
 * gets no new request for `graceMs`. A client without a GET stream can be alive
 * and quiet, so it is never closed.
 *
 * Call this before `transport.handleRequest`, which does not resolve until the
 * response has ended.
 */
export function trackSessionActivity(
  transport: Pick<Transport, "close">,
  method: "GET" | "POST",
  res: ServerResponse,
  graceMs: number = ABANDONED_SESSION_GRACE_MS,
): void {
  const activity = sessions.get(transport) ?? { openResponses: 0, openedGetStream: false };
  sessions.set(transport, activity);
  clearTimeout(activity.timer);
  activity.openResponses++;

  // `finished` also reports a response that closed before this call.
  finished(res, () => {
    activity.openResponses--;
    // A refused GET opened no stream.
    if (method === "GET" && res.headersSent && res.statusCode === 200) {
      activity.openedGetStream = true;
    }
    if (activity.openResponses > 0 || !activity.openedGetStream) return;

    activity.timer = setTimeout(() => {
      // Safe on a transport that already closed: the SDK ignores a second close.
      transport.close().catch((error) => {
        console.error("[MCP] Error closing an abandoned session:", error);
      });
    }, graceMs);
    activity.timer.unref();
  });
}
