import type { ServerResponse } from "http";

/**
 * Answer a GET that names no MCP session. It is how the retired HTTP+SSE
 * transport opened its connection; in Streamable HTTP a session starts with POST.
 */
export function refuseSessionlessGet(res: ServerResponse): void {
  res.writeHead(405, { Allow: "POST, DELETE" });
  res.end("Use Streamable HTTP: start a session with a POST initialize request");
}
