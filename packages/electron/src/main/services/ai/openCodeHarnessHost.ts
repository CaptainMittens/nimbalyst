import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { OpenCodeProvider } from '@nimbalyst/runtime/ai/server';
import {
  decideWithGate,
  getSessionHarness,
  normalizeToolCall,
  readOpenCodeSession,
  type OpenCodeHarnessHost,
} from '@nimbalyst/runtime/ai/server/harness';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { logger } from '../../utils/logger';
import { setOpenCodeSessionResolver } from '../../mcp/openCodeCallSession';
import { openCodePluginPath } from './harnessProtectedPaths';
import { isHarnessStopped } from './harnessStop';
import { harnessInputHash, requestHarnessApproval, takeOneTimeAllow } from './harnessOneTimeAllow';
import { harnessDenyReason, readCappedBody } from './harnessEndpointShared';

/** The most steps the endpoint follows up a chain of parent sessions. */
const MAX_PARENT_STEPS = 16;

/** The words the agent reads when a human has to approve its call first. */
const WAITING_FOR_HUMAN_TEXT = 'Waiting for a human. Try again after approval.';

/** The words a user reads when the server runs without the harness plugin. */
const PLUGIN_MISSING_TEXT =
  'The OpenCode server runs without the harness plugin, so this session cannot start with a harness.';

/**
 * What the endpoint sends back to the plugin. `deny` stops the call. `no-decision` and
 * `allow-once` let the call go on. `allow-once` means a person approved this exact call before,
 * and the approval is now used up. `ruleId` names the rule that denied the call.
 */
type EndpointAnswer = { decision: 'deny' | 'no-decision' | 'allow-once'; reason?: string; ruleId?: string };

/** The answer that lets the call go on. */
const NO_DECISION_ANSWER: EndpointAnswer = { decision: 'no-decision' };

/** One tool call as the plugin sent it, after the checks of its shape. */
type PluginCall = { sessionID: string; tool: string; args: Record<string, unknown> };

/** What the host needs from outside. A test passes fakes. */
export interface OpenCodeHarnessHostDeps {
  /** Reads one OpenCode session. The default calls the OpenCode server. */
  getOpenCodeSession?: (openCodeSessionId: string) => Promise<{ id: string; parentID?: string }>;
}

/**
 * Builds a deny answer in the words the agent reads: `Harness rule <id>: <reason>`.
 *
 * Args:
 *     ruleId::string
 *         The rule id, for example `harness:error`.
 *     reason::string
 *         What went wrong, in plain words.
 *
 * Returns:
 *     EndpointAnswer
 *         A deny answer that also carries the rule id.
 */
function denyAnswer(ruleId: string, reason: string): EndpointAnswer {
  return { decision: 'deny', ruleId, reason: harnessDenyReason(ruleId, reason) };
}

/**
 * Turns anything that was thrown into text.
 *
 * Args:
 *     error::unknown
 *         The thrown value.
 *
 * Returns:
 *     string
 *         The message of an `Error`, or the value as text.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads the JSON that the plugin sent. It does not throw.
 *
 * Args:
 *     raw::string
 *         The request body text.
 *
 * Returns:
 *     Record<string, unknown> | null
 *         The parsed object, or `null` when the text is not a JSON object.
 */
function parseObject(raw: string): Record<string, unknown> | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

/**
 * Checks the shape of a tool call from the plugin: a `sessionID` string, a `tool` string of
 * 256 characters or fewer, and `args` as a plain object.
 *
 * Args:
 *     body::Record<string, unknown>
 *         The parsed request body.
 *
 * Returns:
 *     PluginCall | null
 *         The call, or `null` when a field is missing or has the wrong type.
 */
function readPluginCall(body: Record<string, unknown>): PluginCall | null {
  const { sessionID, tool, args } = body;
  if (typeof sessionID !== 'string' || !sessionID) return null;
  if (typeof tool !== 'string' || !tool || tool.length > 256) return null;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  return { sessionID, tool, args: args as Record<string, unknown> };
}

/**
 * The one app-wide harness host for OpenCode. It runs a loopback endpoint that the harness
 * plugin calls before each tool call, and it answers the runtime calls of `OpenCodeHarnessHost`.
 */
export class OpenCodeHarnessHostImpl implements OpenCodeHarnessHost {
  private readonly token = randomBytes(24).toString('hex');
  private readonly server: http.Server;
  private port = 0;
  /** OpenCode session id to the Nimbalyst session that owns its root. Filled by registration and by parent reads. */
  private readonly rootByOpenCodeId = new Map<string, string>();
  /** The Nimbalyst root sessions that this host saw with at least one harness layer. */
  private readonly harnessedRoots = new Set<string>();
  /** The server process ids from which a plugin load call arrived. */
  private readonly loadedPids = new Set<number>();
  private readonly readSession: NonNullable<OpenCodeHarnessHostDeps['getOpenCodeSession']>;

  /**
   * Args:
   *     deps::OpenCodeHarnessHostDeps
   *         Optional fakes for a test.
   */
  constructor(deps?: OpenCodeHarnessHostDeps) {
    this.readSession = deps?.getOpenCodeSession ?? ((id) => readOpenCodeSession(id));
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  /**
   * Opens the loopback port. The port is chosen by the system.
   *
   * Returns:
   *     Promise<void>
   *         Resolves when the endpoint listens.
   *
   * Throws:
   *     Error
   *         When the port cannot open.
   */
  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server.unref();
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback address');
    this.port = address.port;
  }

  /** Closes the endpoint. A test calls it. */
  close(): void {
    this.server.close();
  }

  /**
   * Remembers that an OpenCode session is the root session of a Nimbalyst session.
   *
   * Args:
   *     sessionId::string
   *         The Nimbalyst session id.
   *     openCodeSessionId::string
   *         The id of the root OpenCode session made for it.
   *
   * Throws:
   *     Error
   *         When either id is empty.
   */
  registerRootSession(sessionId: string, openCodeSessionId: string): void {
    if (!sessionId || !openCodeSessionId) throw new Error('registerRootSession needs both session ids');
    this.rootByOpenCodeId.set(openCodeSessionId, sessionId);
  }

  /**
   * Reads one OpenCode session, to learn its parent.
   *
   * Args:
   *     openCodeSessionId::string
   *         The OpenCode session id.
   *
   * Returns:
   *     Promise<{ id: string; parentID?: string }>
   *         The id and the parent id. A root session has no parent id.
   */
  getOpenCodeSession(openCodeSessionId: string): Promise<{ id: string; parentID?: string }> {
    return this.readSession(openCodeSessionId);
  }

  /**
   * Gives the values that the OpenCode server needs to load the plugin and reach the endpoint.
   *
   * Returns:
   *     { pluginPath: string; endpointUrl: string; token: string }
   *         The plugin file path, the endpoint address (without the token) and the secret token.
   *
   * Throws:
   *     Error
   *         When the endpoint is not listening yet.
   */
  getPluginLaunchConfig(): { pluginPath: string; endpointUrl: string; token: string } {
    if (this.port === 0) throw new Error('The harness endpoint is not listening yet');
    return { pluginPath: openCodePluginPath(), endpointUrl: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  /**
   * Refuses a session that has a harness when the running server did not post a plugin load call.
   * A load call counts only when its process id equals `serverPid`, so a record from an older
   * server process does not count. The server is never restarted.
   *
   * Args:
   *     sessionId::string
   *         The Nimbalyst session id.
   *     serverPid::number | undefined
   *         The process id of the `opencode serve` process that runs now.
   *
   * Returns:
   *     Promise<void>
   *         Resolves when the session has no harness, or when the plugin of this server loaded.
   *
   * Throws:
   *     Error
   *         When the session has a harness and its stack cannot be read, or the session has a
   *         harness and no load call matches. A session never seen with a harness is not refused
   *         when its stack cannot be read.
   */
  async assertPluginLoaded(sessionId: string, serverPid: number | undefined): Promise<void> {
    let layerCount: number;
    try {
      layerCount = (await getSessionHarness(sessionId)).layers.length;
    } catch (error) {
      if (!this.harnessedRoots.has(sessionId)) return;
      throw new Error(`The harness stack could not be read: ${messageOf(error)}`);
    }
    if (layerCount === 0) return;
    this.harnessedRoots.add(sessionId);
    if (!this.isPluginLoaded(serverPid)) throw new Error(PLUGIN_MISSING_TEXT);
  }

  /**
   * Tells if a server process posted the plugin load call.
   *
   * Args:
   *     serverPid::number | undefined
   *         The process id of the `opencode serve` process that runs now.
   *
   * Returns:
   *     boolean
   *         True when the plugin runs in that process.
   */
  isPluginLoaded(serverPid: number | undefined): boolean {
    return serverPid !== undefined && this.loadedPids.has(serverPid);
  }

  /**
   * Answers one HTTP request. Only a POST to `/<token>` gets an answer.
   *
   * Args:
   *     req::http.IncomingMessage
   *         The request.
   *     res::http.ServerResponse
   *         The response.
   */
  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/' + this.token) {
      res.writeHead(404).end();
      return;
    }
    try {
      const raw = await readCappedBody(req);
      if (raw === null) {
        res.writeHead(413).end();
        return;
      }
      const answer = await this.answerBody(raw);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer));
    } catch (error) {
      logger.main.warn('[OpenCodeHarness] Request failed:', error);
      res.writeHead(500).end();
    }
  }

  /**
   * Handles one request body: a plugin load call, or a tool call to check. It does not throw
   * for a bad body; that gets a deny answer.
   *
   * Args:
   *     raw::string
   *         The request body text.
   *
   * Returns:
   *     Promise<EndpointAnswer>
   *         The answer for the plugin.
   */
  private async answerBody(raw: string): Promise<EndpointAnswer> {
    const body = parseObject(raw);
    if (body === null) return denyAnswer('harness:error', 'The request is not a JSON object.');
    if (body.kind === 'plugin-loaded') {
      if (!Number.isInteger(body.pid)) return denyAnswer('harness:error', 'The load call has no process id.');
      this.loadedPids.add(body.pid as number);
      return NO_DECISION_ANSWER;
    }
    const call = readPluginCall(body);
    if (call === null) return denyAnswer('harness:error', 'The request is not a valid tool call.');
    return this.decide(call);
  }

  /**
   * Runs the harness checks for one call in the fixed order (D1): map to the root session,
   * stopped, empty stack, then the stack checks. It does not throw. A session with no harness
   * gets no-decision, so its call goes on through the normal path. That holds for an empty stack,
   * for a stack that cannot be read (when the session was never seen with a harness) and for an
   * OpenCode session id that no root owns (when no registered root has a harness). A session with
   * a harness gets deny `harness:error` for a stack that cannot be read or a check that throws.
   *
   * Args:
   *     call::PluginCall
   *         The call that OpenCode wants to run.
   *
   * Returns:
   *     Promise<EndpointAnswer>
   *         The answer for the plugin.
   */
  private async decide(call: PluginCall): Promise<EndpointAnswer> {
    const rootId = await this.resolveRoot(call.sessionID);
    if (rootId === null) {
      if (!(await this.anyRootHarnessed())) return NO_DECISION_ANSWER;
      return denyAnswer('harness:error', 'The harness cannot tell which Nimbalyst session owns this OpenCode session.');
    }
    if (isHarnessStopped(rootId)) {
      return denyAnswer('harness:stopped', 'The user stopped this session. No tool call may run.');
    }
    try {
      if ((await getSessionHarness(rootId)).layers.length === 0) return NO_DECISION_ANSWER;
      this.harnessedRoots.add(rootId);
      return await this.decideForHarnessedStack(rootId, call);
    } catch (error) {
      if (!this.harnessedRoots.has(rootId)) return NO_DECISION_ANSWER;
      return denyAnswer('harness:error', `The harness check failed: ${messageOf(error)}`);
    }
  }

  /**
   * Tells if any registered root session has a harness. An OpenCode session id that no root owns
   * is denied only when this is true. A root counts when this host saw it with a layer, or when
   * its stored stack has a layer now. A root whose stack cannot be read does not count.
   *
   * Returns:
   *     Promise<boolean>
   *         True when at least one registered root session has a harness. It does not throw.
   */
  private async anyRootHarnessed(): Promise<boolean> {
    if (this.harnessedRoots.size > 0) return true;
    for (const rootId of new Set(this.rootByOpenCodeId.values())) {
      try {
        if ((await getSessionHarness(rootId)).layers.length === 0) continue;
        this.harnessedRoots.add(rootId);
        return true;
      } catch {
        // A root with an unreadable stack is not known to have a harness.
      }
    }
    return false;
  }

  /**
   * The second half of `decide`, for a session whose stack has at least one layer: the tool
   * name map, the one-time allow, the gate and the approval request.
   *
   * Args:
   *     rootId::string
   *         The Nimbalyst session that owns the root OpenCode session.
   *     call::PluginCall
   *         The call that OpenCode wants to run.
   *
   * Returns:
   *     Promise<EndpointAnswer>
   *         The answer for the plugin.
   *
   * Throws:
   *     Error
   *         When the session row, the one-time allow, the gate or the approval request throws.
   *         The caller turns this into deny `harness:error`.
   */
  private async decideForHarnessedStack(rootId: string, call: PluginCall): Promise<EndpointAnswer> {
    const session = await AISessionsRepository.get(rootId);
    const cwd = session?.workspacePath;
    if (!cwd) throw new Error(`The session has no workspace folder: ${rootId}`);

    const normalized = normalizeToolCall('opencode', call.tool, call.args, cwd);
    if (normalized === null) {
      return denyAnswer('harness:error', `The harness does not know the tool "${call.tool}", so it denies the call.`);
    }
    if (takeOneTimeAllow(rootId, harnessInputHash(normalized))) return { decision: 'allow-once' };

    const decision = await decideWithGate(
      { sessionId: rootId, provider: 'opencode', toolName: call.tool, toolInput: call.args, cwd, harnessed: true },
      getSessionHarness,
    );
    if (decision.kind === 'deny') return denyAnswer(decision.ruleId, decision.reason);
    if (decision.kind === 'ask') {
      // The prompt opens in the background. The answer must not wait for a person.
      requestHarnessApproval(rootId, normalized, decision);
      return { decision: 'deny', reason: WAITING_FOR_HUMAN_TEXT };
    }
    return NO_DECISION_ANSWER;
  }

  /**
   * Finds the Nimbalyst session that owns an OpenCode session. A known id answers at once. An
   * unknown id is read from OpenCode and followed up its `parentID` chain to a registered root.
   * Each id on the way is remembered. It does not throw.
   *
   * Args:
   *     openCodeSessionId::string
   *         The OpenCode session id from the plugin.
   *
   * Returns:
   *     Promise<string | null>
   *         The Nimbalyst session id, or `null` when no registered root is found, the chain is
   *         longer than 16 steps, or OpenCode cannot be read.
   */
  async resolveRoot(openCodeSessionId: string): Promise<string | null> {
    const known = this.rootByOpenCodeId.get(openCodeSessionId);
    if (known !== undefined) return known;
    const chain: string[] = [];
    let current = openCodeSessionId;
    try {
      for (let step = 0; step < MAX_PARENT_STEPS; step++) {
        const owner = this.rootByOpenCodeId.get(current);
        if (owner !== undefined) {
          for (const id of chain) this.rootByOpenCodeId.set(id, owner);
          return owner;
        }
        chain.push(current);
        const { parentID } = await this.readSession(current);
        if (!parentID) return null;
        current = parentID;
      }
    } catch (error) {
      logger.main.warn('[OpenCodeHarness] Could not read an OpenCode session:', error);
    }
    return null;
  }
}

/** The host that `configureOpenCodeHarnessHost` made. `null` until that call runs. */
let configuredHost: OpenCodeHarnessHostImpl | null = null;

/**
 * Gives the OpenCode provider the harness host, gives the MCP server the lookup of the calling
 * chat, and starts the endpoint. A failed start is
 * logged; the provider then starts the server without the plugin, and a session that has a
 * harness is refused by `assertPluginLoaded`.
 *
 * Returns:
 *     void
 *         Nothing. The OpenCode provider keeps the host.
 */
export function configureOpenCodeHarnessHost(): void {
  const host = new OpenCodeHarnessHostImpl();
  configuredHost = host;
  OpenCodeProvider.setHarnessHost(host);
  setOpenCodeSessionResolver((openCodeSessionId) => host.resolveRoot(openCodeSessionId));
  host.start().catch((error) => {
    logger.main.warn('[OpenCodeHarness] The endpoint could not start:', error);
  });
}

/**
 * Gives the host that `configureOpenCodeHarnessHost` made. Only the test-only IPC handlers in
 * `SessionHandlers.ts` call it.
 *
 * Returns:
 *     OpenCodeHarnessHostImpl
 *         The one app-wide host.
 *
 * Throws:
 *     Error
 *         When `configureOpenCodeHarnessHost` has not run yet.
 */
export function getOpenCodeHarnessHost(): OpenCodeHarnessHostImpl {
  if (configuredHost === null) throw new Error('The OpenCode harness host is not configured yet');
  return configuredHost;
}
