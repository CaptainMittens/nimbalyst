// @vitest-environment node
/**
 * When the client connection drops, a tool handler still waiting on the user
 * must see `ctx.mcpReq.signal` abort: that is how AskUserQuestion, RequestUserInput
 * and the commit proposal settle and release their waiter. Uses the real SDK
 * `Server` over an in-memory transport, whose `close()` fires `onclose` just as
 * a DELETE or an abandoned session closes the HTTP transport.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { Server } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { connectMcpTransport } from "../connectMcpTransport";
import { cancelOnDisconnect } from "../cancelOnDisconnect";
import { trackSessionActivity } from "../closeAbandonedSession";

describe("connectMcpTransport", () => {
  it("aborts an in-flight tool handler when the transport closes, and still runs cleanup", async () => {
    const server = new Server(
      { name: "test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => (handlerStarted = resolve));
    let aborted = false;
    server.setRequestHandler("tools/call", (_request, ctx) => {
      handlerStarted();
      return new Promise((resolve) => {
        ctx.mcpReq.signal.addEventListener("abort", () => {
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
      .request({ method: "tools/call", params: { name: "wait", arguments: {} } })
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
    server.setRequestHandler("tools/call", (request, ctx) => {
      const { name } = request.params;
      const result = { content: [{ type: "text" as const, text: "ok" }] };
      signals.set(name, ctx.mcpReq.signal);
      if (name === "now") return result;
      return new Promise<typeof result>((resolve) => {
        releases.set(name, () => resolve(result));
        ctx.mcpReq.signal.addEventListener("abort", () => resolve(result));
      });
    });

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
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

  it("cancels each call of a batch", () => {
    const res = Object.assign(new EventEmitter(), { writableFinished: false }) as unknown as ServerResponse;
    const onmessage = vi.fn();
    const toolCall = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "wait" } });
    cancelOnDisconnect([toolCall(1), toolCall(2)], res, { onmessage });

    res.emit("close");

    expect(onmessage.mock.calls.map(([message]) => [message.method, message.params.requestId])).toEqual([
      ["notifications/cancelled", 1],
      ["notifications/cancelled", 2],
    ]);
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

/**
 * Claude sends no DELETE when it exits, so only the closed connections show that
 * the agent is gone. Real loopback sockets, with a grace time short enough to wait out.
 */
describe("trackSessionActivity", () => {
  const GRACE_MS = 500;
  /** Longer than the 1 s default of `waitFor`, which is only twice the grace time. */
  const closes = { timeout: GRACE_MS * 8 };
  const pastGrace = () => new Promise((resolve) => setTimeout(resolve, GRACE_MS * 3));
  const ok = { content: [{ type: "text" as const, text: "ok" }] };

  const cleanups: Array<() => Promise<unknown> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A tool named "wait" returns when `release` is called; any other returns at once. */
  async function startTrackedSession({ refuseGet = false, maxRetries = 2 } = {}) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let waitStarted!: () => void;
    const started = new Promise<void>((resolve) => (waitStarted = resolve));
    const server = new Server(
      { name: "test", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/call", async (request) => {
      if (request.params.name === "wait") {
        waitStarted();
        await released;
      }
      return ok;
    });

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    const onClose = vi.fn();
    await connectMcpTransport(server, transport, onClose);

    const getStreams: ServerResponse[] = [];
    const httpServer = createServer(async (req, res) => {
      const method = req.method as "GET" | "POST";
      const body = method === "POST" ? await json(req) : undefined;
      trackSessionActivity(transport, method, res, GRACE_MS);
      if (method === "GET") {
        getStreams.push(res);
        if (refuseGet) return void res.writeHead(405).end();
      }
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
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      reconnectionOptions: {
        initialReconnectionDelay: 10,
        maxReconnectionDelay: 10,
        reconnectionDelayGrowFactor: 1,
        maxRetries,
      },
    }));
    cleanups.push(() => client.close());
    // The client opens its GET stream after `connect` resolves.
    await vi.waitFor(() => expect(getStreams[0]?.headersSent).toBe(true));

    const call = (name: string) => client.callTool({ name, arguments: {} });
    return { call, client, started, release, onClose, getStreams, httpServer };
  }

  it("closes a session after the agent process goes away", async () => {
    const { client, onClose, httpServer } = await startTrackedSession();

    httpServer.closeAllConnections();
    await client.close();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), closes);
    await pastGrace();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps a session whose client comes back", async () => {
    const { call, onClose, getStreams } = await startTrackedSession();

    getStreams[0].socket!.destroy();
    await vi.waitFor(() => expect(getStreams[1]?.headersSent).toBe(true));
    await pastGrace();

    expect(onClose).not.toHaveBeenCalled();
    await expect(call("now")).resolves.toMatchObject(ok);
  });

  it("keeps a session during a long tool call", async () => {
    // No reconnect, so the pending POST is the only open response.
    const { call, started, release, onClose, getStreams } = await startTrackedSession({ maxRetries: 0 });
    const pending = call("wait");
    pending.catch(() => undefined);
    await started;

    getStreams[0].socket!.destroy();
    await pastGrace();

    expect(onClose).not.toHaveBeenCalled();
    release();
    await expect(pending).resolves.toMatchObject(ok);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), closes);
  });

  it("never closes a client that opened no GET stream", async () => {
    const { call, onClose } = await startTrackedSession({ refuseGet: true });
    await call("now");

    await pastGrace();

    expect(onClose).not.toHaveBeenCalled();
    await expect(call("now")).resolves.toMatchObject(ok);
  });

  it("still closes when a response ended before it was tracked", async () => {
    const transport = { close: vi.fn(async () => {}) };
    const httpServer = createServer(async (req, res) => {
      if (req.method === "GET") {
        trackSessionActivity(transport, "GET", res, GRACE_MS);
        res.writeHead(200).end();
        return;
      }
      // The client drops while the server is still busy with its request.
      res.socket!.destroy();
      await new Promise((resolve) => res.once("close", resolve));
      trackSessionActivity(transport, "POST", res, GRACE_MS);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => {
      httpServer.close(resolve);
      httpServer.closeAllConnections();
    }));
    const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;

    await (await fetch(url)).text();
    await fetch(url, { method: "POST" }).catch(() => undefined);

    await vi.waitFor(() => expect(transport.close).toHaveBeenCalledTimes(1), closes);
  });
});
