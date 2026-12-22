// @vitest-environment node
/**
 * When the client connection drops, a tool handler still waiting on the user
 * must see `extra.signal` abort: that is how AskUserQuestion, RequestUserInput
 * and the commit proposal settle and release their waiter. Uses the real SDK
 * `Server` over an in-memory transport, whose `close()` fires `onclose` exactly
 * as `SSEServerTransport` does when its response stream closes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { connectMcpTransport } from "../connectMcpTransport";
import { cancelOnDisconnect } from "../cancelOnDisconnect";

describe("connectMcpTransport", () => {
  it("aborts an in-flight tool handler when the transport closes, and still runs cleanup", async () => {
    const server = new Server(
      { name: "test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => (handlerStarted = resolve));
    let aborted = false;
    server.setRequestHandler(CallToolRequestSchema, (_request, extra) => {
      handlerStarted();
      return new Promise((resolve) => {
        extra.signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ content: [] });
        });
      });
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let cleanedUp = false;
    await connectMcpTransport(server, serverTransport, () => {
      cleanedUp = true;
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const call = client
      .request({ method: "tools/call", params: { name: "wait", arguments: {} } }, CallToolResultSchema)
      .catch(() => undefined);
    await started;

    await serverTransport.close();

    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 1000 });
    expect(cleanedUp).toBe(true);
    await call;
  });
});

/**
 * Over Streamable HTTP a dead client does not close the transport, so nothing
 * above aborts its pending call. These use real loopback sockets: the behavior
 * under test is what Node reports when a response's connection goes away.
 */
describe("cancelOnDisconnect", () => {
  const cleanups: Array<() => Promise<unknown> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  type Signals = Map<string, AbortSignal>;

  /** A tool named "now" returns at once; any other waits for `release` or an abort. */
  async function startHttpSession() {
    const signals: Signals = new Map();
    const releases = new Map<string, () => void>();
    const responses = new Map<string, ServerResponse>();

    const server = new Server(
      { name: "test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
      const { name } = request.params;
      const result = { content: [{ type: "text" as const, text: "ok" }] };
      signals.set(name, extra.signal);
      if (name === "now") return result;
      return new Promise<typeof result>((resolve) => {
        releases.set(name, () => resolve(result));
        extra.signal.addEventListener("abort", () => resolve(result));
      });
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    await server.connect(transport);
    const onmessage = vi.fn(transport.onmessage!);
    transport.onmessage = onmessage;

    const httpServer = createServer(async (req, res) => {
      const body = req.method === "POST" ? ((await json(req)) as any) : undefined;
      if (body?.method === "tools/call") responses.set(body.params.name, res);
      cancelOnDisconnect(body, res, transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => {
      httpServer.close(resolve);
      httpServer.closeAllConnections();
    }));
    cleanups.push(() => server.close());

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const { port } = httpServer.address() as AddressInfo;
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    cleanups.push(() => client.close());

    const call = (name: string) => client.callTool({ name, arguments: {} });
    return { call, signals, releases, responses, onmessage, httpServer };
  }

  it("aborts a pending call when the client socket is destroyed", async () => {
    const { call, signals, httpServer } = await startHttpSession();
    void call("wait").catch(() => undefined);
    await vi.waitFor(() => expect(signals.has("wait")).toBe(true));

    httpServer.closeAllConnections();

    await vi.waitFor(() => expect(signals.get("wait")!.aborted).toBe(true));
  });

  it("leaves a second call on the same session running when one call drops", async () => {
    const { call, signals, releases, responses } = await startHttpSession();
    void call("first").catch(() => undefined);
    const second = call("second");
    second.catch(() => undefined);
    await vi.waitFor(() => expect([...signals.keys()].sort()).toEqual(["first", "second"]));

    responses.get("first")!.socket!.destroy();

    await vi.waitFor(() => expect(signals.get("first")!.aborted).toBe(true));
    expect(signals.get("second")!.aborted).toBe(false);
    releases.get("second")!();
    await expect(second).resolves.toMatchObject({ content: [{ type: "text", text: "ok" }] });
  });

  it("sends no cancel after a normal finish", async () => {
    const { call, responses, onmessage } = await startHttpSession();
    await call("now");
    await vi.waitFor(() => expect(responses.get("now")!.closed).toBe(true));

    expect(onmessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: "notifications/cancelled" }),
    );
  });
});
