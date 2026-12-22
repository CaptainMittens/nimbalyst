/**
 * GitHub Copilot ACP Protocol Adapter
 *
 * Wraps `copilot --acp --stdio` to provide a normalized protocol interface
 * for the CopilotCLIProvider.
 *
 * This adapter isolates all ACP-specific details:
 * - Process spawning and stdio transport
 * - JSON-RPC message framing
 * - Session create/resume lifecycle
 * - Event parsing and conversion to ProtocolEvent
 *
 * ACP is in public preview; this adapter should absorb any protocol churn
 * so the provider layer stays stable.
 */

import { spawn, ChildProcess } from 'child_process';
import { createInterface, Interface as ReadlineInterface } from 'readline';
import type {
  NewSessionResponse,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionModelRequest,
} from '@agentclientprotocol/sdk';
import {
  AgentProtocol,
  ProtocolSession,
  SessionOptions,
  ProtocolMessage,
  ProtocolEvent,
  ToolResult,
} from './ProtocolInterface';
import { readSelectOptionEntries, toSelectOptionEntry, type SelectOptionEntry } from './acpSelectOptions';
import { scrubProviderApiKeys } from '../providerApiKeyScrub';

interface ACPRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface ACPNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

interface ACPResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * The longest wait for Copilot to answer a model pick. A Copilot that answers
 * `session/new` but never answers the pick must not hold the start of a turn.
 */
const MODEL_PICK_TIMEOUT_MS = 10_000;

/** The models that one Copilot session reply lists, and the model that the session runs now. */
export interface CopilotModelOptions {
  /** The `configOptions` entry that holds the models. Null when only the unstable `models` field exists. */
  configId: string | null;
  currentValue: string | null;
  models: SelectOptionEntry[];
}

/** Keep the choices that have a value, and keep one choice for each value: the first. */
function usableModels(choices: Array<SelectOptionEntry | null>): SelectOptionEntry[] {
  const seen = new Set<string>();
  const models: SelectOptionEntry[] = [];
  for (const choice of choices) {
    if (!choice || !choice.value || seen.has(choice.value)) continue;
    seen.add(choice.value);
    models.push(choice);
  }
  return models;
}

/**
 * Read the models that a `session/new` or `session/load` reply lists. Returns
 * null when the reply has no model list. The `configOptions` select for models
 * comes first: the entry with category `model`, else the entry with id `model`.
 * The unstable `models` field is the fallback. The reply comes from another
 * program, so this function never throws.
 *
 * This is a narrow check by hand. The schemas of `@agentclientprotocol/sdk`
 * need `zod`, and `packages/runtime` does not declare it. The SDK types
 * describe the reply.
 */
export function readCopilotModelOptions(result: unknown): CopilotModelOptions | null {
  if (typeof result !== 'object' || result === null) return null;
  const reply = result as Partial<NewSessionResponse>;

  const isSelect = (option: unknown): option is SessionConfigOption =>
    typeof option === 'object' && option !== null
    && (option as { type?: unknown }).type === 'select'
    && typeof (option as { id?: unknown }).id === 'string';
  const selects = Array.isArray(reply.configOptions) ? reply.configOptions.filter(isSelect) : [];
  const modelSelect = selects.find((option) => option.category === 'model')
    ?? selects.find((option) => option.id === 'model');
  if (modelSelect) {
    return {
      configId: modelSelect.id,
      currentValue: typeof modelSelect.currentValue === 'string' ? modelSelect.currentValue : null,
      models: usableModels(readSelectOptionEntries(modelSelect)),
    };
  }

  const state = reply.models;
  if (!Array.isArray(state?.availableModels)) return null;
  return {
    configId: null,
    currentValue: typeof state.currentModelId === 'string' ? state.currentModelId : null,
    models: usableModels(state.availableModels.map((model) => toSelectOptionEntry({
      value: model?.modelId,
      name: model?.name,
      description: model?.description,
    }))),
  };
}

/**
 * GitHub Copilot ACP Protocol Adapter
 *
 * Spawns `copilot --acp --stdio` and communicates via JSON-RPC over stdin/stdout.
 * Normalizes ACP events into Nimbalyst ProtocolEvent objects.
 */
export class CopilotACPProtocol implements AgentProtocol {
  readonly platform = 'copilot-acp';

  private process: ChildProcess | null = null;
  private onProcessExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  private readline: ReadlineInterface | null = null;
  private nextRequestId = 1;
  private pendingRequests = new Map<number, PendingRequest>();
  private notificationHandlers: Array<(notification: ACPNotification) => void> = [];
  private command: string;
  private baseArgs: string[];
  private processEnv: Record<string, string> | undefined;
  /**
   * The model list of each session, from its last `session/new`, `session/load`
   * or `session/set_config_option` reply. Copilot answers a second turn on a
   * session that it still holds with "already loaded" and no list. The protocol
   * checks a changed pick against this copy.
   */
  private readonly modelOptionsBySession = new Map<string, CopilotModelOptions>();
  /**
   * The model that each session ran when Copilot first reported a list for it.
   * It is the default that "Copilot (default)" goes back to. A later reply never
   * replaces it, so a session that the user switched can return to it.
   */
  private readonly firstModelBySession = new Map<string, string>();
  private initialization: Promise<void> | null = null;

  constructor(copilotPath?: string) {
    this.command = copilotPath || 'copilot';
    this.baseArgs = ['--acp', '--stdio'];
  }

  setCopilotPath(path: string): void {
    this.command = path;
    this.baseArgs = ['--acp', '--stdio'];
  }

  setCommand(command: string, args: string[]): void {
    this.command = command;
    this.baseArgs = args;
  }

  setProcessEnv(env: Record<string, string> | undefined): void {
    this.processEnv = env;
  }

  private ensureProcess(): ChildProcess {
    if (this.process && !this.process.killed) {
      return this.process;
    }
    // kill() can precede the exit event. Retire that child before its late
    // exit can reject requests or clear the handshake of the replacement.
    if (this.process) this.destroy();

    // The `?? process.env` fallback (taken whenever the provider could not
    // build an environment) hands the child the user's shell verbatim, so the
    // scrub has to happen here, on the map actually passed to spawn, rather
    // than upstream where it only covers the authoritative branch.
    const proc = spawn(this.command, this.baseArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: scrubProviderApiKeys({ ...(this.processEnv ?? process.env) }),
    });

    this.process = proc;

    const rl = createInterface({ input: proc.stdout! });
    this.readline = rl;

    rl.on('line', (line) => {
      this.handleLine(line);
    });

    proc.stderr?.on('data', (data: Buffer) => {
      console.warn('[COPILOT-ACP] stderr:', data.toString());
    });

    // Kept on the instance so destroy() can detach it: a deliberately killed
    // child would otherwise report its own exit after the caller has moved on.
    this.onProcessExit = (code, signal) => {
      console.log(`[COPILOT-ACP] Process exited: code=${code}, signal=${signal}`);
      this.rejectAllPending(new Error(`Copilot process exited (code=${code})`));
      this.process = null;
      this.readline = null;
      // The handshake belonged to that process; the next one needs its own.
      this.initialization = null;
    };
    proc.on('exit', this.onProcessExit);

    return proc;
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;

    let parsed: ACPResponse | ACPNotification;
    try {
      parsed = JSON.parse(line);
    } catch {
      console.warn('[COPILOT-ACP] Unparseable line:', line.slice(0, 200));
      return;
    }

    if ('id' in parsed && typeof parsed.id === 'number') {
      const pending = this.pendingRequests.get(parsed.id);
      if (pending) {
        this.pendingRequests.delete(parsed.id);
        const response = parsed as ACPResponse;
        if (response.error) {
          const detail = response.error.data ? ` (${JSON.stringify(response.error.data)})` : '';
          pending.reject(new Error(`${response.error.message}${detail}`));
        } else {
          pending.resolve(response.result);
        }
      }
    } else if ('method' in parsed) {
      for (const handler of this.notificationHandlers) {
        handler(parsed as ACPNotification);
      }
    }
  }

  private sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const proc = this.ensureProcess();
    const id = this.nextRequestId++;
    const request: ACPRequest = { jsonrpc: '2.0', id, method, params };

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      proc.stdin!.write(JSON.stringify(request) + '\n');
    });
  }

  /**
   * Send a model pick, and give up on it after `MODEL_PICK_TIMEOUT_MS`. The
   * request stays pending until Copilot answers or the process ends. The caller
   * logs the failure and goes on with the model that Copilot chose.
   */
  private async sendModelPick(method: string, params: Record<string, unknown>): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Copilot did not answer within ${MODEL_PICK_TIMEOUT_MS / 1000} seconds`)),
        MODEL_PICK_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([this.sendRequest(method, params), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    const proc = this.ensureProcess();
    const notification: ACPNotification = { jsonrpc: '2.0', method, params };
    proc.stdin!.write(JSON.stringify(notification) + '\n');
  }

  private rejectAllPending(error: Error): void {
    for (const [, pending] of this.pendingRequests) {
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  private ensureInitialized(): Promise<void> {
    const proc = this.ensureProcess();
    // Concurrent sessions share both the in-flight and completed handshake.
    return this.initialization ??= this.initialize(proc);
  }

  private async initialize(proc: ChildProcess): Promise<void> {
    try {
      await this.sendRequest('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'nimbalyst', version: '1.0.0' },
        capabilities: {},
      });
      console.log('[COPILOT-ACP] Protocol initialized');
    } catch (error) {
      if (this.process === proc) this.initialization = null;
      const msg = error instanceof Error ? error.message : String(error);
      if (/auth|login|token|unauthorized|forbidden/i.test(msg)) {
        throw new Error(
          'GitHub Copilot is not logged in. Run `copilot` in your terminal and use the /login command to authenticate.'
        );
      }
      throw error;
    }
  }

  async createSession(options: SessionOptions): Promise<ProtocolSession> {
    await this.ensureInitialized();

    const params: Record<string, unknown> = {
      cwd: options.workspacePath || process.cwd(),
      mcpServers: options.mcpServers ? this.formatMcpServers(options.mcpServers) : [],
    };

    try {
      const result = await this.sendRequest('session/new', params) as Record<string, unknown>;
      const sessionId = (result?.sessionId as string) || `copilot-${Date.now()}`;
      console.log('[COPILOT-ACP] Session created:', sessionId);
      await this.applyPickedModel(sessionId, result, options.model);

      return {
        id: sessionId,
        platform: this.platform,
        raw: { result },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/auth|login|token|unauthorized|forbidden/i.test(msg)) {
        throw new Error(
          'GitHub Copilot is not logged in. Run `copilot` in your terminal and use the /login command to authenticate.'
        );
      }
      throw error;
    }
  }

  async resumeSession(sessionId: string, options: SessionOptions): Promise<ProtocolSession> {
    await this.ensureInitialized();

    try {
      const result = await this.sendRequest('session/load', {
        sessionId,
        cwd: options.workspacePath || process.cwd(),
        mcpServers: options.mcpServers ? this.formatMcpServers(options.mcpServers) : [],
      }) as Record<string, unknown>;
      console.log('[COPILOT-ACP] Session resumed:', sessionId);
      await this.applyPickedModel(sessionId, result, options.model);

      return {
        id: sessionId,
        platform: this.platform,
        raw: { result },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);

      // The Copilot ACP server keeps sessions live in-process. When the session
      // was created earlier in this same process, `session/load` fails with
      // "Session <id> is already loaded". That is not a real failure -- the
      // session is ready for `session/prompt`. Falling back to createSession
      // here would discard all conversation context, breaking multi-turn chat.
      if (/already loaded/i.test(msg)) {
        console.log('[COPILOT-ACP] Session already loaded, reusing:', sessionId);
        // No reply to read. Check the pick against the list from the last reply.
        await this.applyPickedModel(sessionId, undefined, options.model);
        return {
          id: sessionId,
          platform: this.platform,
          raw: { alreadyLoaded: true },
        };
      }

      console.warn('[COPILOT-ACP] Resume failed, creating new session:', error);
      return this.createSession(options);
    }
  }

  async forkSession(_sessionId: string, options: SessionOptions): Promise<ProtocolSession> {
    console.warn('[COPILOT-ACP] ACP does not support session forking. Creating new session.');
    return this.createSession(options);
  }

  /**
   * Keep the model list of a session reply, then switch the session to the model
   * that the user picked. `reply` is the answer to `session/new` or
   * `session/load`. It is undefined for a session that Copilot already holds.
   *
   * "Copilot (default)" means the model that the session ran when Copilot first
   * reported its list. A session that the user switched goes back to that model.
   * The method sends nothing for the model that the session already runs, for a
   * model that Copilot does not list, or for a default pick of a session that
   * never reported a model. A request that fails, or that Copilot does not answer
   * within `MODEL_PICK_TIMEOUT_MS`, only logs a warning, and the session goes on
   * with the model that Copilot chose. This method never throws, so a pick cannot
   * fail or hold a turn.
   */
  private async applyPickedModel(sessionId: string, reply: unknown, picked: string | undefined): Promise<void> {
    let model = typeof picked === 'string' ? picked.trim().replace(/^copilot-cli:/, '') : '';
    try {
      const listed = readCopilotModelOptions(reply);
      if (listed) {
        this.modelOptionsBySession.set(sessionId, listed);
        if (listed.currentValue && !this.firstModelBySession.has(sessionId)) {
          this.firstModelBySession.set(sessionId, listed.currentValue);
        }
      }
      if (model === 'default') model = this.firstModelBySession.get(sessionId) ?? '';
      if (!model) return;

      const options = this.modelOptionsBySession.get(sessionId);
      if (!options?.models.some((entry) => entry.value === model)) {
        console.warn(`[COPILOT-ACP] Copilot does not list the model "${model}" for this session. The session keeps the model that Copilot chose.`);
        return;
      }
      if (options.currentValue === model) return;

      if (options.configId !== null) {
        const request: SetSessionConfigOptionRequest = { sessionId, configId: options.configId, value: model };
        const answer = await this.sendModelPick('session/set_config_option', request);
        // The answer holds every option with its new value. Without it, trust the accepted request.
        const updated = readCopilotModelOptions(answer);
        this.modelOptionsBySession.set(sessionId, updated?.configId ? updated : { ...options, currentValue: model });
      } else {
        const request: SetSessionModelRequest = { sessionId, modelId: model };
        await this.sendModelPick('session/set_model', request);
        this.modelOptionsBySession.set(sessionId, { ...options, currentValue: model });
      }
    } catch (error) {
      console.warn(`[COPILOT-ACP] Could not switch the session to the model "${model}". The session keeps the model that Copilot chose.`, error);
    }
  }

  async *sendMessage(
    session: ProtocolSession,
    message: ProtocolMessage
  ): AsyncIterable<ProtocolEvent> {
    this.ensureProcess();

    let fullText = '';
    let usage: { input_tokens: number; output_tokens: number; total_tokens: number } | undefined;

    const notificationQueue: ACPNotification[] = [];
    let notificationResolve: (() => void) | null = null;
    let streamComplete = false;

    const onNotification = (notification: ACPNotification) => {
      notificationQueue.push(notification);
      if (notificationResolve) {
        notificationResolve();
        notificationResolve = null;
      }
    };

    this.notificationHandlers.push(onNotification);

    try {
      let sendError: Error | null = null;

      const sendPromise = this.sendRequest('session/prompt', {
        sessionId: session.id,
        prompt: [
          { type: 'text', text: message.content },
        ],
      });

      sendPromise.then(() => {
        streamComplete = true;
        if (notificationResolve) {
          notificationResolve();
          notificationResolve = null;
        }
      }).catch((err) => {
        sendError = err instanceof Error ? err : new Error(String(err));
        streamComplete = true;
        if (notificationResolve) {
          notificationResolve();
          notificationResolve = null;
        }
      });

      while (true) {
        while (notificationQueue.length > 0) {
          const notification = notificationQueue.shift()!;

          yield {
            type: 'raw_event',
            metadata: { rawEvent: notification },
          };

          const events = this.parseNotification(notification);
          for (const event of events) {
            if (event.type === 'text' && event.content) {
              fullText += event.content;
            }
            if (event.usage) {
              usage = event.usage;
            }
            yield event;
          }
        }

        if (streamComplete && notificationQueue.length === 0) {
          break;
        }

        await new Promise<void>((resolve) => {
          notificationResolve = resolve;
        });
      }

      if (sendError && !fullText) {
        yield { type: 'error', error: (sendError as Error).message };
      } else {
        yield {
          type: 'complete',
          content: fullText,
          usage: usage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      yield {
        type: 'error',
        error: errorMessage,
      };
    } finally {
      const idx = this.notificationHandlers.indexOf(onNotification);
      if (idx >= 0) {
        this.notificationHandlers.splice(idx, 1);
      }
    }
  }

  abortSession(_session: ProtocolSession): void {
    this.sendNotification('session/cancel', { sessionId: _session.id });
  }

  cleanupSession(_session: ProtocolSession): void {
    // No-op; ACP process stays alive for reuse
  }

  destroy(): void {
    if (this.process) {
      if (this.onProcessExit) {
        this.process.off('exit', this.onProcessExit);
      }
      if (!this.process.killed) this.process.kill();
    }
    this.onProcessExit = null;
    this.process = null;
    this.readline = null;
    this.initialization = null;
    this.rejectAllPending(new Error('Protocol destroyed'));
    this.notificationHandlers = [];
    this.modelOptionsBySession.clear();
    this.firstModelBySession.clear();
  }

  private formatMcpServers(mcpServers: Record<string, unknown>): unknown[] {
    const servers: unknown[] = [];
    for (const [name, config] of Object.entries(mcpServers)) {
      if (!config || typeof config !== 'object') continue;
      const sc = config as Record<string, unknown>;
      const converted = this.convertToACPMcpServer(name, sc);
      if (converted) servers.push(converted);
    }
    return servers;
  }

  private convertToACPMcpServer(name: string, sc: Record<string, unknown>): Record<string, unknown> | null {
    const type = typeof sc.type === 'string' ? sc.type : (typeof sc.url === 'string' ? 'sse' : 'stdio');

    if (type === 'http' || type === 'sse') {
      if (typeof sc.url !== 'string') return null;
      return {
        name,
        type,
        url: sc.url,
        headers: this.toKeyValueArray(sc.headers ?? sc.http_headers),
      };
    }

    if (typeof sc.command !== 'string') return null;
    return {
      name,
      type: 'stdio',
      command: sc.command,
      args: Array.isArray(sc.args) ? sc.args : [],
      env: this.toKeyValueArray(sc.env),
    };
  }

  private toKeyValueArray(obj: unknown): Array<{ name: string; value: string }> {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
    return Object.entries(obj as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string')
      .map(([k, v]) => ({ name: k, value: v as string }));
  }

  private parseNotification(notification: ACPNotification): ProtocolEvent[] {
    const events: ProtocolEvent[] = [];
    const method = notification.method;
    const params = notification.params || {};

    switch (method) {
      // ACP session/update: params.update.sessionUpdate is the type discriminator,
      // params.update.content carries the payload.
      // Example: {"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello"}}}
      case 'session/update': {
        const update = params.update as Record<string, unknown> | undefined;
        if (!update) break;

        const updateType = update.sessionUpdate as string | undefined;
        const content = update.content as Record<string, unknown> | undefined;

        if (updateType === 'agent_message_chunk' && content) {
          const contentType = content.type as string | undefined;
          switch (contentType) {
            case 'text': {
              const text = typeof content.text === 'string' ? content.text : '';
              if (text) events.push({ type: 'text', content: text });
              break;
            }
            case 'thinking':
            case 'reasoning': {
              const text = typeof content.text === 'string' ? content.text : '';
              if (text) events.push({ type: 'reasoning', content: text });
              break;
            }
            default:
              break;
          }
        } else if (updateType === 'tool_call' || updateType === 'tool_use') {
          events.push({
            type: 'tool_call',
            toolCall: {
              // ACP tool_call updates carry toolCallId / title / kind / rawInput.
              id: typeof update.toolCallId === 'string' ? update.toolCallId :
                  typeof update.id === 'string' ? update.id : (typeof content?.id === 'string' ? content.id : undefined),
              name: typeof update.name === 'string' ? update.name :
                    typeof content?.name === 'string' ? content.name :
                    typeof update.title === 'string' && update.title.trim() ? update.title.trim() :
                    typeof update.kind === 'string' ? update.kind : 'unknown',
              arguments: (update.arguments ?? update.input ?? update.rawInput ?? content?.arguments ?? content?.input) as Record<string, unknown> | undefined,
            },
          });
        } else if (updateType === 'tool_result') {
          events.push({
            type: 'tool_result',
            toolResult: {
              id: typeof update.id === 'string' ? update.id : (typeof content?.id === 'string' ? content.id : undefined),
              name: typeof update.name === 'string' ? update.name : (typeof content?.name === 'string' ? content.name : 'unknown'),
              result: (update.output ?? content?.output) as ToolResult | string | undefined,
            },
          });
        } else if (updateType === 'error') {
          const errorMsg = typeof update.message === 'string' ? update.message :
                           typeof content?.message === 'string' ? content.message : 'Unknown error';
          events.push({ type: 'error', error: errorMsg });
        } else if (updateType === 'request_permission') {
          // Permission requests will be handled in a future phase
        }
        break;
      }

      // Also handle flat notification formats as fallbacks
      case 'stream/text':
      case 'message/text': {
        const content = typeof params.content === 'string' ? params.content : '';
        if (content) events.push({ type: 'text', content });
        break;
      }

      case 'stream/reasoning':
      case 'message/reasoning': {
        const content = typeof params.content === 'string' ? params.content : '';
        if (content) events.push({ type: 'reasoning', content });
        break;
      }

      case 'tool/call':
      case 'stream/toolCall': {
        events.push({
          type: 'tool_call',
          toolCall: {
            id: typeof params.id === 'string' ? params.id : undefined,
            name: typeof params.name === 'string' ? params.name : 'unknown',
            arguments: (params.arguments as Record<string, unknown>) ?? undefined,
          },
        });
        break;
      }

      case 'tool/result':
      case 'stream/toolResult': {
        events.push({
          type: 'tool_result',
          toolResult: {
            id: typeof params.id === 'string' ? params.id : undefined,
            name: typeof params.name === 'string' ? params.name : 'unknown',
            result: params.result as ToolResult | string | undefined,
          },
        });
        break;
      }

      case 'stream/error':
      case 'message/error': {
        const errorMsg = typeof params.message === 'string' ? params.message : 'Unknown error';
        events.push({ type: 'error', error: errorMsg });
        break;
      }

      default:
        break;
    }

    return events;
  }
}
