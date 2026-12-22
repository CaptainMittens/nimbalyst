// @vitest-environment node
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Client, InMemoryTransport, type Progress } from "@modelcontextprotocol/client";
import { request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import * as workspaceTools from "../mcpWorkspaceResolver";
import * as backendTools from "../tools/backendToolHandler";
import { setActiveExtensionDevTools, validateProxyArguments } from "../mcpToolProxy";
import * as rendererTools from "../tools/extensionToolHandler";
import * as metaAgent from "../metaAgentServer";
import { resolveMcpEndpoint } from "../mcpEndpointRouting";
import type { Server } from "@modelcontextprotocol/server";
import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { countLiveInteractivePrompts } from "../tools/interactivePromptLiveness";
import { ABANDONED_SESSION_GRACE_MS } from "../closeAbandonedSession";
import {
  createSharedMcpServer,
  ensureMcpAcceptHeader,
  shutdownHttpServer,
  startMcpHttpServer,
  updateDocumentState,
} from "../httpServer";
import { setMcpAuthTokenForTest } from "../mcpAuth";
import { shutdownExtensionDevServer, startExtensionDevServer } from "../extensionDevServer";
import { setProgressUpdateFn, shutdownSuperLoopProgressServer, startSuperLoopProgressServer } from "../superLoopProgressServer";
// The agents that call these servers still use SDK v1, so the tests over real HTTP do too.
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { getExtensionLoader } from "@nimbalyst/runtime/extensions/ExtensionLoader";
import { getMCPToolDefinitions } from "@nimbalyst/runtime/extensions/ExtensionAIToolsBridge";
import { setExtensionPlatformService } from "@nimbalyst/runtime/extensions/ExtensionPlatformService";
import { getRegisteredTranscriptToolNames } from "@nimbalyst/runtime/ui/AgentTranscript/contributions/TranscriptToolWidgetContributions";
import { extensionServerConfigKey } from "@nimbalyst/runtime/ai/server/services/mcpTopology";

// The shared Electron stub has no `ipcMain.once` and no `BrowserWindow`. A question needs both to wait and to settle.
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const { testApp } = await import("../../../../test-stubs/privateUserData");
  return {
    app: testApp,
    ipcMain: Object.assign(new EventEmitter(), { handle: () => {} }),
    BrowserWindow: { getAllWindows: () => [] },
  };
});

describe("ensureMcpAcceptHeader", () => {
  it("passes through an already-compliant header", () => {
    expect(ensureMcpAcceptHeader("application/json, text/event-stream")).toBe(
      "application/json, text/event-stream",
    );
  });

  it("passes through a compliant header regardless of order", () => {
    expect(ensureMcpAcceptHeader("text/event-stream, application/json")).toBe(
      "text/event-stream, application/json",
    );
  });

  // Antigravity's Cascade call_mcp_tool bridge sends this -- observed live
  // 2026-09-14, rejected by the SDK transport with a 406.
  it("corrects a missing Accept header", () => {
    expect(ensureMcpAcceptHeader(undefined)).toBe("application/json, text/event-stream");
  });

  it("corrects a header naming only application/json", () => {
    expect(ensureMcpAcceptHeader("application/json")).toBe("application/json, text/event-stream");
  });

  it("corrects a header naming only text/event-stream", () => {
    expect(ensureMcpAcceptHeader("text/event-stream")).toBe("application/json, text/event-stream");
  });

  it("corrects an unrelated Accept header", () => {
    expect(ensureMcpAcceptHeader("*/*")).toBe("application/json, text/event-stream");
  });
});

async function withMcpClient<T>(server: Server, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gemini-test", version: "1" });
  try {
    await server.connect(serverWire);
    await client.connect(clientWire);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function searchTools(client: Client, query: string): Promise<Array<{ name: string; inputSchema: object }>> {
  const result = await client.callTool({ name: "tool_search", arguments: { query } });
  return JSON.parse((result.content as Array<{ text: string }>)[0].text);
}

function callTool(client: Client, name: string, args: object = {}, meta?: Record<string, string>) {
  return client.callTool({ name: "call_tool", arguments: { name, arguments_json: JSON.stringify(args) }, _meta: meta });
}

it.each([undefined, { timeoutMs: 25_000 }])(
  "advertises a renderer tool's widget to main and uses the endpoint's MCP name (interactive: %o)", async interactive => {
  const loader = getExtensionLoader();
  const id = "example.fixture";
  setExtensionPlatformService({
    getExtensionsDirectory: async () => "/extensions",
    getAllExtensionsDirectories: async () => ["/extensions"],
    listDirectories: async () => [],
    readFile: async () => "",
    writeFile: async () => {},
    fileExists: async () => true,
    loadModule: async () => ({
      aiTools: [{
        name: "inspect",
        description: "Fixture tool",
        handler: async () => ({ success: true }),
        transcriptWidget: () => null,
        interactive,
      }],
    }),
    injectStyles: () => () => {},
    resolvePath: (root, relative) => `${root}/${relative}`,
    findFiles: async () => [],
    isExtensionVisibleForChannel: async () => true,
  });
  const prior = getRegisteredTranscriptToolNames();
  try {
    expect((await loader.loadExtension({
      path: "/extensions/fixture",
      manifest: { id, name: "Fixture", version: "1.0.0", main: "index.js" },
    })).success).toBe(true);
    const definitions = getMCPToolDefinitions();
    expect(definitions).toContainEqual(expect.objectContaining({ extensionId: id, hasTranscriptWidget: true }));
    expect(definitions.find(definition => definition.extensionId === id)?.interactive).toEqual(interactive);
    vi.spyOn(workspaceTools, "getAvailableExtensionTools").mockResolvedValue(definitions);
    const server = createSharedMcpServer("/project", undefined, { kind: "extension", extensionShortName: "fixture" });
    const { tools } = await withMcpClient(server, client => client.listTools());
    expect(tools).toHaveLength(1);
    expect(getRegisteredTranscriptToolNames().filter(name => !prior.includes(name))).toEqual(
      tools.map(tool => `mcp__${extensionServerConfigKey("fixture")}__${tool.name}`),
    );
  } finally {
    await loader.unloadExtension(id);
    vi.restoreAllMocks();
  }
});

it("forwards provider call metadata and abort to the direct extension tool handler", async () => {
  const dispatch = vi.spyOn(rendererTools, "handleExtensionTool")
    .mockResolvedValue({ content: [{ type: "text", text: "done" }], isError: false });
  const server = createSharedMcpServer("/project", "origin", { kind: "extension", extensionShortName: "fixture" });
  const meta = { "claudecode/toolUseId": "toolu_direct", progressToken: "progress-direct" };
  try {
    await withMcpClient(server, async client => {
      await client.callTool({ name: "fixture_choose", arguments: {}, _meta: meta });
    });
    expect(dispatch).toHaveBeenCalledWith(
      "fixture_choose", "fixture_choose", {}, "origin", "/project", undefined,
      expect.objectContaining({ method: "tools/call", params: expect.objectContaining({ _meta: meta }) }),
      expect.objectContaining({ signal: expect.anything(), sendNotification: expect.any(Function) }),
    );
  } finally {
    dispatch.mockRestore();
  }
});

// The interactive tools lose their heartbeat and their cancel without an error
// if the call context does not reach them.
it("a pending question through createSharedMcpServer sends progress and aborts", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(AISessionsRepository, "get").mockResolvedValue({ provider: "claude-code" } as never);
  const server = createSharedMcpServer("/project", "asking", { kind: "firstParty", configKey: "nimbalyst" });
  try {
    await withMcpClient(server, async client => {
      const progress: Progress[] = [];
      const cancel = new AbortController();
      const call = client.callTool({ name: "AskUserQuestion", arguments: { questions: [
        { header: "Choice", question: "Select", options: [{ label: "A", description: "Option A" }] },
      ] } }, { onprogress: update => progress.push(update), signal: cancel.signal });
      call.catch(() => undefined);
      await vi.waitFor(() => expect(countLiveInteractivePrompts("asking")).toBe(1));

      vi.advanceTimersByTime(60_000);
      await vi.waitFor(() => expect(progress).toHaveLength(1));

      cancel.abort();
      await vi.waitFor(() => expect(countLiveInteractivePrompts("asking")).toBe(0));
    });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

// SDK v1 put this prefix in the message itself, and agents already see it.
it("keeps the error code prefix in the text of a protocol error", async () => {
  vi.spyOn(workspaceTools, "getAvailableExtensionTools").mockResolvedValue([]);
  const server = createSharedMcpServer("/project", undefined, { kind: "extension", extensionShortName: "fixture" });
  try {
    await withMcpClient(server, client => expect(client.callTool({ name: "missing", arguments: {} }))
      .rejects.toMatchObject({ code: -32601, message: "MCP error -32601: Unknown tool: missing" }));
  } finally {
    vi.restoreAllMocks();
  }
});

it("tracker_ready accepts a call with no arguments", async () => {
  const server = createSharedMcpServer(undefined, undefined, { kind: "firstParty", configKey: "nimbalyst-trackers" });
  const result = await withMcpClient(server, client => client.callTool({ name: "tracker_ready" }));
  expect(result.isError).toBe(false);
});

// The catch block logs the arguments. A call with no arguments must not fail in that log line.
it("returns a tool's own error when a call with no arguments throws", async () => {
  vi.spyOn(metaAgent, "dispatchMetaAgentTool").mockRejectedValue(new Error("the real tool error"));
  const server = createSharedMcpServer("/project", "asking", { kind: "firstParty", configKey: "nimbalyst" });
  try {
    await withMcpClient(server, client => expect(client.callTool({ name: "list_worktrees" }))
      .rejects.toThrow("the real tool error"));
  } finally {
    vi.restoreAllMocks();
  }
});

// Schemas from extensions that SDK v1 accepted.
describe("validateProxyArguments", () => {
  it("accepts a draft-04 schema", () => {
    const schema = { $schema: "http://json-schema.org/draft-04/schema#", type: "object" as const };
    expect(validateProxyArguments(schema, {}).valid).toBe(true);
  });

  it("checks each position of an array-form items schema", () => {
    const schema = { type: "object", properties: {
      pair: { type: "array", items: [{ type: "string" }, { type: "number" }] },
    } } as unknown as Parameters<typeof validateProxyArguments>[0];
    expect(validateProxyArguments(schema, { pair: ["a", "b"] }).valid).toBe(false);
    expect(validateProxyArguments(schema, { pair: ["a", 1] }).valid).toBe(true);
  });
});

describe("Gemini tool proxy", () => {
  afterEach(() => {
    setActiveExtensionDevTools(undefined);
    vi.restoreAllMocks();
  });

  it.each([true, false])("discovers the direct first-party catalogs with tracker and settings access %s", async enabled => {
    const keys = ["nimbalyst", "nimbalyst-host", "nimbalyst-situational"];
    if (enabled) keys.push("nimbalyst-trackers");
    const proxy = createSharedMcpServer("/project", "origin", { kind: "proxy" }, !enabled, undefined, new Set(keys));
    await withMcpClient(proxy, async client => {
      for (const configKey of keys) {
        const direct = createSharedMcpServer("/project", "origin", { kind: "firstParty", configKey }, !enabled);
        const { tools } = await withMcpClient(direct, endpoint => endpoint.listTools());
        expect(tools.length).toBeGreaterThan(0);
        for (const { name, inputSchema } of tools) {
          const matches = await searchTools(client, name);
          expect(matches, name).toEqual([expect.objectContaining({ name, inputSchema })]);
        }
      }
      if (!enabled) {
        for (const name of ["tracker_ready", "settings_get_overview"]) {
          const denied = await callTool(client, name);
          expect(denied.isError).toBe(true);
        }
      }
    });
  });

  it("discovers enabled host and extension tools and routes by their advertised owner", async () => {
    const fixture = (extensionId: string) => ({
      name: "send_prompt", description: "Fixture", extensionId, scope: "global" as const,
      inputSchema: { type: "object" as const, properties: {} },
    });
    const listed = vi.spyOn(workspaceTools, "getAvailableExtensionTools")
      .mockResolvedValue([fixture("example.first"), fixture("example.second")]);
    const dispatch = vi.spyOn(rendererTools, "handleExtensionTool")
      .mockResolvedValue({ content: [{ type: "text", text: "done" }], isError: false });
    const server = createSharedMcpServer("/project", "origin", { kind: "proxy" }, true, undefined,
      new Set(["nimbalyst-host", "nimbalyst-second"]));
    const name = "mcp__nimbalyst-second__send_prompt";
    await withMcpClient(server, async client => {
      const search = async (query: string) => (await searchTools(client, query)).map(tool => tool.name);
      expect(await search("get_session_coaching_signals")).toEqual(["get_session_coaching_signals"]);
      expect(await search(name)).toEqual([name]);
      expect(await search("mcp__nimbalyst-first__send_prompt")).toEqual([]);
      expect(await search("tracker_ready")).toEqual([]);
      expect(await search("settings_get_overview")).toEqual([]);
      const meta = { "claudecode/toolUseId": "toolu_fixture", progressToken: "progress-fixture" };
      expect((await callTool(client, name, {}, meta)).isError).toBe(false);
      expect(dispatch).toHaveBeenCalledWith(
        "send_prompt", name, {}, "origin", "/project", "example.second",
        expect.objectContaining({ method: "tools/call", params: expect.objectContaining({ _meta: meta }) }),
        expect.objectContaining({ signal: expect.anything(), sendNotification: expect.any(Function) }),
      );
      listed.mockResolvedValue([]);
      expect((await callTool(client, name)).isError).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  it("uses the running dev server's schemas and rechecks availability on invocation", async () => {
    const callDev = vi.fn(async () => ({ content: [{ type: "text" as const, text: "done" }] }));
    const list = async () => ({ tools: [{
      name: "fixture_dev", inputSchema: { type: "object" as const, required: ["value"], properties: { value: { type: "string" } } },
    }] });
    const factory = vi.fn(() => ({ list, call: callDev }));
    const server = createSharedMcpServer("/project", "origin", { kind: "proxy" }, false, undefined,
      new Set(["nimbalyst-extension-dev"]));
    const name = "mcp__nimbalyst-extension-dev__fixture_dev";
    await withMcpClient(server, async client => {
      setActiveExtensionDevTools(factory);
      expect(await searchTools(client, "fixture_dev")).toEqual([expect.objectContaining({ name })]);
      expect((await callTool(client, name)).isError).toBe(true);
      expect((await callTool(client, name, { value: "test" })).content).toEqual([{ type: "text", text: "done" }]);
      expect(factory).toHaveBeenCalledWith("/project");
      expect(callDev).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({
        name: "fixture_dev", arguments: { value: "test" },
      }) }));
      setActiveExtensionDevTools(undefined);
      expect((await callTool(client, name, { value: "test" })).isError).toBe(true);
      expect(callDev).toHaveBeenCalledTimes(1);
    });
  });

  it("uses session visibility for backend discovery and routes a visible tool to its owning module", async () => {
    const ext = {
      name: "notes.lookup", method: "lookup", moduleId: "worker", extensionId: "example.notes", description: "Lookup",
      inputSchema: { type: "object" as const, properties: {} },
    };
    const listed = vi.spyOn(workspaceTools, "getAvailableBackendTools").mockResolvedValue([ext, {
      ...ext, name: "notes.private", audience: "owned-sessions",
    }]);
    vi.spyOn(workspaceTools, "getAvailableExtensionTools").mockResolvedValue([]);
    vi.spyOn(workspaceTools, "resolveBackendWorkspacePath").mockResolvedValue("/project");
    const dispatch = vi.spyOn(backendTools, "handleBackendTool")
      .mockResolvedValue({ content: [{ type: "text", text: "done" }], isError: false });
    const server = createSharedMcpServer("/worktree", undefined, { kind: "proxy" }, false, undefined, new Set(["nimbalyst-notes"]));
    const name = "mcp__nimbalyst-notes__notes_lookup";
    await withMcpClient(server, async client => {
      expect((await callTool(client, "mcp__nimbalyst-notes__notes_private")).isError).toBe(true);
      expect((await callTool(client, name)).isError).toBe(false);
      expect(dispatch).toHaveBeenCalledWith("notes.lookup", name, {}, "/project", {
        sessionId: null, caller: "agent", extensionId: "example.notes",
      });
      listed.mockResolvedValue([ext, { ...ext, extensionId: "other.notes" }]);
      expect((await callTool(client, name)).isError).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  it("lists two small tools and dispatches only discoverable targets with the connection's identity", async () => {
    const endpoint = resolveMcpEndpoint("/mcp/proxy");
    expect(endpoint).toEqual({ kind: "proxy" });
    const dispatch = vi.spyOn(metaAgent, "dispatchMetaAgentTool").mockResolvedValue("queued");
    const server = createSharedMcpServer("/project", "origin", endpoint!, true,
      new Set(["send_prompt", "list_recent_sessions", "settings_get_overview", "applyDiff"]));
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "gemini-test", version: "1" });
    try {
      await server.connect(serverWire);
      await client.connect(clientWire);
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["tool_search", "call_tool"]);
      const search = await client.callTool({ name: "tool_search", arguments: { query: "send_prompt" } });
      expect(search.content).toEqual([{ type: "text", text: expect.stringContaining('"inputSchema"') }]);
      expect(search.content).toEqual([{ type: "text", text: expect.stringContaining('"send_prompt"') }]);
      const args = { sessionId: "sibling", prompt: "status" };
      const result = await client.callTool({ name: "call_tool", arguments: { name: "send_prompt", arguments_json: JSON.stringify(args) } });
      expect(result.content).toEqual([{ type: "text", text: "queued" }]);
      expect(dispatch).toHaveBeenCalledWith("send_prompt", "origin", "/project", args);
      for (const name of ["send_prompt", "settings_get_overview", "applyDiff", "tracker_list", "call_tool"]) {
        const call = name === "send_prompt" ? { name, arguments: args } : { name: "call_tool", arguments: { name, arguments_json: "{}" } };
        expect((await client.callTool(call)).isError).toBe(true);
      }
      for (const arguments_json of ["[]", "{", "{}", '{"prompt":99,"sessionId":"sibling"}']) {
        expect((await client.callTool({ name: "call_tool", arguments: { name: "send_prompt", arguments_json } })).isError).toBe(true);
      }
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
      dispatch.mockRestore();
    }
  });
});

// A late close of an old connection, such as an abandoned one, must not take the newer one's place in the map.
it("keeps a newer connection of a session reachable when an older one closes", async () => {
  setMcpAuthTokenForTest("test-token");
  const { port } = await startMcpHttpServer(39460);
  const connect = async () => {
    const client = new V1Client({ name: "test-client", version: "1" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp?sessionId=shared&workspacePath=/project`),
      { requestInit: { headers: { Authorization: "Bearer test-token" } } },
    );
    await client.connect(transport);
    return { client, transport };
  };
  const older = await connect();
  const newer = await connect();
  try {
    let notified = false;
    newer.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notified = true;
    });

    await older.transport.terminateSession();

    let file = 0;
    await vi.waitFor(() => {
      // A changed file path sends the notification to the session's mapped server.
      updateDocumentState({ workspacePath: "/project", filePath: `/project/${file++}` }, "shared");
      expect(notified).toBe(true);
    });
  } finally {
    await older.client.close();
    await newer.client.close();
    await shutdownHttpServer();
    setMcpAuthTokenForTest(null);
  }
});

describe("Streamable HTTP over real sockets", () => {
  const AUTH = { Authorization: "Bearer test-token" };
  let port: number;
  let httpServer: { on: Function; closeAllConnections: () => void };
  /** The server side of each GET stream, in order. */
  let getStreams: ServerResponse[];

  beforeEach(async () => {
    setMcpAuthTokenForTest("test-token");
    ({ httpServer, port } = await startMcpHttpServer(39460));
    getStreams = [];
    httpServer.on("request", (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "GET") getStreams.push(res);
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await shutdownHttpServer();
    setMcpAuthTokenForTest(null);
  });

  /** A tool call that waits until `finish`, and shows the signal it got. */
  function holdExtensionTool() {
    const held: { signal?: AbortSignal; finish?: () => void } = {};
    vi.spyOn(rendererTools, "handleExtensionTool").mockImplementation((...args) => new Promise(resolve => {
      held.signal = args[7]?.signal as AbortSignal | undefined;
      held.finish = () => resolve({ content: [{ type: "text", text: "answered" }], isError: false });
    }));
    return held;
  }

  it("aborts a pending call when the agent's connection drops", async () => {
    const held = holdExtensionTool();
    const client = new V1Client({ name: "test-client", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp/ext/fixture?workspacePath=/project`), { requestInit: { headers: AUTH } },
    ));
    try {
      void client.callTool({ name: "fixture_wait", arguments: {} }).catch(() => undefined);
      await vi.waitFor(() => expect(held.finish).toBeDefined());

      httpServer.closeAllConnections();

      await vi.waitFor(() => expect(held.signal?.aborted).toBe(true));
    } finally {
      await client.close();
    }
  });

  it("answers 405 to a GET without a session", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp/core?workspacePath=/project&sessionId=s`, {
      headers: { ...AUTH, Accept: "text/event-stream" },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, DELETE");
    expect(await response.text()).toContain("Streamable HTTP");
  });

  // Raw requests: `fetch` and the SDK client have their own timers, which the fake clock would fire.
  it("closes a quiet session after 30 minutes, but not one with a waiting tool call", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = holdExtensionTool();
    const send = async (method: string, headers: OutgoingHttpHeaders, body?: object) => {
      let request!: ClientRequest;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        request = httpRequest({
          host: "127.0.0.1", port, method, path: "/mcp/ext/fixture?workspacePath=/project", agent: false,
          headers: { ...AUTH, Accept: "application/json, text/event-stream", "Content-Type": "application/json", ...headers },
        }, resolve).on("error", reject);
        request.end(body && JSON.stringify({ jsonrpc: "2.0", ...body }));
      });
      return { request, response };
    };
    const call = (id: number) => ({ id, method: "tools/call", params: { name: "fixture_wait", arguments: {} } });
    const openSession = async () => {
      const { response } = await send("POST", {}, { id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" },
      } });
      await text(response);
      const session = { "mcp-session-id": response.headers["mcp-session-id"] as string };
      const stream = await send("GET", session);
      expect(stream.response.statusCode).toBe(200);
      return { session, stream };
    };
    const quiet = await openSession();
    const waiting = await openSession();
    const pending = await send("POST", waiting.session, call(2));
    await vi.waitFor(() => expect(held.finish).toBeDefined());

    quiet.stream.request.destroy();
    waiting.stream.request.destroy();
    await vi.waitFor(() => expect(getStreams.map(stream => stream.closed)).toEqual([true, true]));
    await vi.advanceTimersByTimeAsync(ABANDONED_SESSION_GRACE_MS);

    const refused = await send("POST", quiet.session, call(3));
    expect(refused.response.statusCode).toBe(404);
    held.finish!();
    expect(await text(pending.response)).toContain("answered");
  });
});

// One port each: `fetch` keeps the first server's sockets open, and a reused one is already closed.
describe.each([
  { name: "extensionDevServer", startPort: 39560, start: startExtensionDevServer, stop: shutdownExtensionDevServer, tool: "extension_reload" },
  { name: "superLoopProgressServer", startPort: 39660, start: startSuperLoopProgressServer, stop: shutdownSuperLoopProgressServer, tool: "super_loop_progress_update" },
])("$name", ({ startPort, start, stop, tool }) => {
  it("asks for the token, lists its tools over Streamable HTTP and answers 405 to a GET without a session", async () => {
    setMcpAuthTokenForTest("test-token");
    setProgressUpdateFn(async () => {});
    const headers = { Authorization: "Bearer test-token" };
    const client = new V1Client({ name: "test-client", version: "1" });
    try {
      const { port } = await start(startPort);
      const url = new URL(`http://127.0.0.1:${port}/mcp?sessionId=s`);
      const anonymous = await Promise.all([
        fetch(url, { headers: { Accept: "text/event-stream" } }),
        fetch(url, { method: "POST", body: "{}" }),
      ]);
      expect(anonymous.map(({ status }) => status)).toEqual([401, 401]);
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain(tool);

      const response = await fetch(url, { headers: { ...headers, Accept: "text/event-stream" } });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, DELETE");
    } finally {
      await client.close();
      await stop();
      setMcpAuthTokenForTest(null);
    }
  });
});
