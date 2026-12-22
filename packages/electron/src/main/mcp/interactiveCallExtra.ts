import type { ServerContext } from "@modelcontextprotocol/server";
import type { InteractivePromptCallExtra } from "./tools/interactivePromptKeepalive";

/**
 * Give the interactive tools the parts of an SDK v2 call context that they need.
 *
 * The tool helpers treat both fields as optional and do nothing when one is
 * missing. So a raw `ctx` passed in their place would remove the heartbeat and
 * the cancel of a pending question (#1341) without any error.
 */
export function toInteractiveCallExtra(ctx: ServerContext): InteractivePromptCallExtra {
  return {
    signal: ctx.mcpReq.signal,
    sendNotification: (notification) => ctx.mcpReq.notify(notification),
  };
}
