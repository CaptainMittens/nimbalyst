// @vitest-environment node
import Anthropic from '@anthropic-ai/sdk';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_MODELS } from '../../../modelConstants';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
} from '../../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord, SavedModelList } from '../../modelCatalog/types';

// AIProvider constructs this queue at module load. Keep repository imports out
// before importing the real provider; request and continuation logic stay real.
vi.mock('../../../../storage/repositories/AgentMessageWriteQueue', () => ({
  AgentMessageWriteQueue: class {
    enqueue() { return Promise.resolve(); }
    onBatch() { return () => {}; }
    flush() { return Promise.resolve(); }
  },
}));

let ClaudeProvider: typeof import('../ClaudeProvider').ClaudeProvider;
let respond: (init: RequestInit) => Response;
let requests: { url: string; init: RequestInit; body: any }[];
// The model list is a separate route: `GET /v1/models`.
let respondModels: (url: URL, init: RequestInit) => Response | Promise<Response>;
let modelRequests: { url: URL; init: RequestInit }[];
const key = 'dummy-provider-key';
const modelInfo = (id: string, display_name: string) => ({
  type: 'model', id, display_name, created_at: '2026-01-01T00:00:00Z', capabilities: null, max_input_tokens: null, max_tokens: null,
});
// `nextAfter` is the cursor of the next page. The SDK sends it back as `after_id`.
const modelsPage = (data: ReturnType<typeof modelInfo>[], nextAfter?: string) => Response.json({
  data, has_more: nextAfter !== undefined, first_id: data[0]?.id ?? null, last_id: nextAfter ?? data.at(-1)?.id ?? null,
});
const frame = (data: any) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
function frames(text: string, stop = 'end_turn', tool: boolean | 'streamContent' = false, input = 10, output = 4) {
  const events: any[] = [
    { type: 'message_start', message: { id: 'fixture-message', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, input_tokens: input } } },
    { type: 'ping' },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', future_optional: true } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 2) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(2) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'future_optional_event', tools_changed: true },
  ];
  if (tool) events.push(
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool-1', name: tool === true ? 'fixtureTool' : tool, input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: tool === true ? '{"value":' : '{"content": "buffered' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: tool === true ? '7}' : '"}' } },
    { type: 'content_block_stop', index: 1 },
  );
  events.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: output }, future_optional: true }, { type: 'message_stop' });
  return events.map(frame).join('');
}
const response = (wire: string) => new Response(wire, { headers: { 'content-type': 'text/event-stream' } });
async function collect<T>(iter: AsyncIterable<T>) { const out: T[] = []; for await (const x of iter) out.push(x); return out; }
async function provider() {
  const instance = new ClaudeProvider();
  vi.spyOn(instance as any, 'logAgentMessage').mockResolvedValue(undefined);
  vi.spyOn(instance as any, 'logError').mockImplementation(() => {});
  await instance.initialize({ apiKey: key, model: 'claude:fixture-model', baseUrl: 'https://unforwarded.invalid', maxTokens: 123 });
  return instance;
}

beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init: RequestInit) => {
    const address = String(url);
    const target = new URL(address);
    if (init.method === 'GET' && target.origin + target.pathname === 'https://api.anthropic.com/v1/models') {
      modelRequests.push({ url: target, init });
      return respondModels(target, init);
    }
    if (address !== 'https://api.anthropic.com/v1/messages' || init.method !== 'POST') throw new Error(`Unexpected HTTP ${init.method} ${address}`);
    requests.push({ url: address, init, body: JSON.parse(String(init.body)) });
    return respond(init);
  }));
  ClaudeProvider = (await import('../ClaudeProvider')).ClaudeProvider;
});
// The SDK falls back to ANTHROPIC_BASE_URL, which would send requests past the fetch stub.
beforeEach(() => {
  vi.stubEnv('ANTHROPIC_BASE_URL', undefined);
  requests = [];
  respond = () => response(frames('hello'));
  modelRequests = [];
  respondModels = () => modelsPage([]);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('ClaudeProvider through actual SDK MessageStream', () => {
  it('parses tool JSON, sends its fake result in the next request and completes once with summed usage', async () => {
    const instance = await provider();
    const { toolRegistry } = await import('../../../tools/definitions');
    toolRegistry.register({ name: 'fixtureTool', description: 'in-memory test tool', parameters: { type: 'object', properties: { value: { type: 'number' } } } });
    const executeTool = vi.fn(async () => ({ success: true, content: 'fake result' }));
    instance.registerToolHandler({ executeTool });
    respond = () => requests.length === 1 ? response(frames('checking', 'tool_use', true, 10, 4)) : response(frames('finished', 'end_turn', false, 20, 6));
    const chunks = await collect(instance.sendMessage('hello', { content: 'document', filePath: '/synthetic/document.md' }, 'synthetic-session'));
    expect(executeTool).toHaveBeenCalledExactlyOnceWith('fixtureTool', { value: 7 });
    expect(requests).toHaveLength(2);
    expect(requests[0].body).toMatchObject({ model: 'fixture-model', max_tokens: 123, stream: true });
    expect(requests[0].body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'fixtureTool' })]));
    expect(requests[1].body.messages.slice(-2)).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'tool-1', name: 'fixtureTool', input: { value: 7 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'fake result' }] },
    ]);
    expect(chunks.filter(c => c.type === 'text').map(c => c.content).join('')).toBe('checkingfinished');
    expect(chunks.filter(c => c.type === 'tool_call')).toHaveLength(1);
    expect(chunks.filter(c => c.type === 'complete')).toEqual([expect.objectContaining({ content: 'finished', isComplete: true,
      usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40, cache_read_input_tokens: 6, cache_creation_input_tokens: 4 } })]);
    expect((instance as any).logAgentMessage).toHaveBeenCalled();
    toolRegistry.unregister('fixtureTool');
  });

  it('keeps partial text/usage on context-window stop without model change or automatic retry', async () => {
    const instance = await provider();
    respond = () => response(frames('partial answer', 'model_context_window_exceeded', false, 17, 5));
    const chunks = await collect(instance.sendMessage('hello'));
    expect(chunks.filter(c => c.type === 'text').map(c => c.content).join('')).toBe('partial answer');
    expect(chunks.filter(c => c.type === 'complete')).toEqual([expect.objectContaining({ content: 'partial answer', usage: {
      input_tokens: 17, output_tokens: 5, total_tokens: 22, cache_read_input_tokens: 3, cache_creation_input_tokens: 2,
    } })]);
    expect(requests).toHaveLength(1);
    expect(requests[0].body.model).toBe('fixture-model');
  });

  it('rejects an absent configured key before fetch and reports real API errors without completion', async () => {
    await expect(new ClaudeProvider().initialize({})).rejects.toThrow('API key required');
    expect(requests).toHaveLength(0);
    const instance = await provider();
    respond = () => Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture API error' } }, { status: 400 });
    const chunks = await collect(instance.sendMessage('hello', undefined, 'synthetic-session'));
    expect(chunks).toEqual([{ type: 'error', error: expect.stringContaining('fixture API error') }]);
    expect(requests).toHaveLength(1);
    expect((instance as any).logError).toHaveBeenCalledOnce();
  });

  it('characterizes unforwarded baseURL and closes HTTP on consumer return', async () => {
    const instance = await provider();
    let signal!: AbortSignal;
    let bodyCancelled = false;
    respond = init => {
      signal = init.signal!;
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const abort = () => { bodyCancelled = true; controller.error(new DOMException('Body aborted', 'AbortError')); };
      const body = new ReadableStream<Uint8Array>({ start(c) {
        controller = c;
        const prefix = frames('first').split('event: content_block_stop')[0];
        c.enqueue(new TextEncoder().encode(prefix));
        signal.addEventListener('abort', abort, { once: true });
      }, cancel() { bodyCancelled = true; signal.removeEventListener('abort', abort); } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    };
    const iter = instance.sendMessage('hello');
    expect((await iter.next()).value).toMatchObject({ type: 'text', content: 'fi' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(new Headers(requests[0].init.headers).get('x-api-key')).toBe(key);
    expect(new Headers(requests[0].init.headers).get('anthropic-beta')).toBe('fine-grained-tool-streaming-2025-05-14');
    expect(iter.return).toBeTypeOf('function');
    await iter.return!(undefined);
    await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 500, interval: 1 });
    expect(bodyCancelled).toBe(true);
    expect((instance as any).abortController).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('discards an already buffered tool block on Stop without starting a continuation', async () => {
    const instance = await provider();
    const executeTool = vi.fn(async () => ({ success: true }));
    instance.registerToolHandler({ executeTool });
    respond = () => response(requests.length === 1 ? frames('first', 'tool_use', true) : frames('unexpected'));
    const stream = vi.spyOn((instance as any).anthropic.messages, 'stream');
    const turn = instance.sendMessage('hello');
    expect((await turn.next()).value).toMatchObject({ type: 'text', content: 'fi' });
    // The SDK has received the whole answer while our consumer is paused.
    const firstStream = stream.mock.results[0].value as { finalMessage(): Promise<unknown> };
    await firstStream.finalMessage();
    instance.abort();
    const rest = await collect(turn);
    expect(executeTool).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(rest).toEqual([{ type: 'complete', isComplete: true }]);
  });

  it('streams escaped backslashes, quotes and \\u escapes exactly, even when a fragment splits one', async () => {
    const instance = await provider();
    const json = String.raw`{"content": "Path C:\\new and \\nabla, dash \u2014, quote \" end"}`;
    const cutA = json.indexOf(String.raw`C:\\`) + 3;
    const cutB = json.indexOf(String.raw`\u20`) + 4;
    const toolWire = [
      { type: 'message_start', message: { id: 'fixture-message', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'streamContent', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(0, cutA) } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(cutA, cutB) } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(cutB) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ].map(frame).join('');
    respond = () => response(requests.length === 1 ? toolWire : frames('done'));

    const chunks = await collect(instance.sendMessage('write'));

    const streamed = chunks.filter((c: any) => c.type === 'stream_edit_content').map((c: any) => c.content).join('');
    expect(streamed).toBe(JSON.parse(json).content);
  });

  // The closing quote of `content` can end a delta, be followed by whitespace,
  // or follow a real backslash; none of it may leak a quote or a raw escape.
  it.each([
    ['the closing quote ends a delta', [String.raw`{"content": "one `, String.raw`two\nthree"`, '}']],
    ['whitespace before the next delimiter', [String.raw`{"content": "a\tb" `, '}']],
    ['content ending in a real backslash', [String.raw`{"content": "dir C:\\`, '"}']],
    ['an escaped quote right before the closing quote', [String.raw`{"content": "say \"hi\"`, '", "position": "end"}']],
  ])('streams exactly the content when %s', async (_case, parts) => {
    const instance = await provider();
    const toolWire = [
      { type: 'message_start', message: { id: 'fixture-message', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'streamContent', input: {} } },
      ...parts.map((partial_json) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ].map(frame).join('');
    respond = () => response(requests.length === 1 ? toolWire : frames('done'));

    const chunks = await collect(instance.sendMessage('write'));

    const streamed = chunks.filter((c: any) => c.type === 'stream_edit_content').map((c: any) => c.content).join('');
    expect(streamed).toBe(JSON.parse(parts.join('')).content);
  });

  it('ends an open streaming edit without emitting buffered content after Stop', async () => {
    const instance = await provider();
    respond = () => response(frames('first', 'tool_use', 'streamContent'));
    const turn = instance.sendMessage('hello');
    for (let step = await turn.next(); !step.done; step = await turn.next()) {
      if (step.value.type === 'stream_edit_start') {
        instance.abort();
        expect(await collect(turn)).toEqual([
          expect.objectContaining({ type: 'stream_edit_end' }),
          { type: 'complete', isComplete: true },
        ]);
        return;
      }
    }
    throw new Error('Expected a streaming edit');
  });

  it('does not start another SDK stream when Stop arrives during a tool call', async () => {
    const instance = await provider();
    const executeTool = vi.fn(async () => {
      instance.abort();
      return { success: true };
    });
    instance.registerToolHandler({ executeTool });
    respond = () => response(requests.length === 1 ? frames('first', 'tool_use', true) : frames('unexpected'));
    const stream = vi.spyOn((instance as any).anthropic.messages, 'stream');
    const chunks = await collect(instance.sendMessage('hello'));
    expect(executeTool).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(chunks.at(-1)).toEqual({ type: 'complete', isComplete: true });
  });

  it('keeps the replacement turn cancellable when the stopped turn finishes later', async () => {
    const instance = await provider();
    const first = instance.sendMessage('old');
    await first.next();
    instance.abort();
    const next = instance.sendMessage('new');
    await next.next();
    await collect(first);
    instance.abort();
    expect(await collect(next)).toEqual([{ type: 'complete', isComplete: true }]);
    expect(requests).toHaveLength(2);
  });

  it('cancels the HTTP request on Stop and ends without an error', async () => {
    const instance = await provider();
    let signal!: AbortSignal;
    let bodyCancelled = false;
    respond = init => {
      signal = init.signal!;
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const abort = () => { bodyCancelled = true; controller.error(new DOMException('Body aborted', 'AbortError')); };
      const body = new ReadableStream<Uint8Array>({ start(c) {
        controller = c;
        const prefix = frames('first').split('event: content_block_stop')[0];
        c.enqueue(new TextEncoder().encode(prefix));
        signal.addEventListener('abort', abort, { once: true });
      }, cancel() { bodyCancelled = true; signal.removeEventListener('abort', abort); } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    };
    const iter = instance.sendMessage('hello');
    expect((await iter.next()).value).toMatchObject({ type: 'text', content: 'fi' });

    instance.abort();

    await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 500, interval: 1 });
    expect(bodyCancelled).toBe(true);
    const rest: any[] = [];
    for (let next = await iter.next(); !next.done; next = await iter.next()) rest.push(next.value);
    // Text already received may still arrive; the turn then ends as complete, not as an error.
    expect(rest.at(-1)).toEqual({ type: 'complete', isComplete: true });
    expect(rest.filter(chunk => chunk.type === 'error')).toEqual([]);
    expect((instance as any).logError).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });
});

// Claude Chat lists its models through the shared catalog. The list comes from
// the API with the key from settings, and a failed call serves the saved list.
describe('ClaudeProvider.getModels', () => {
  const baseUrlKey = 'api|https://api.anthropic.com';
  const builtInIds = CLAUDE_MODELS.map((model) => `claude:${model.id}`);
  const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);
  const record = (id: string, displayName: string): DetectedModelRecord => ({ rowId: `claude:${id}`, model: id, displayName });
  const savedList = (models: DetectedModelRecord[]): SavedModelList =>
    ({ version: 1, provider: 'claude', cacheKey: baseUrlKey, refreshedAt: Date.now() - 1000, models });
  const outage = () => Response.json({ type: 'error', error: { type: 'api_error', message: 'fixture outage' } }, { status: 500 });
  const saveList = vi.fn<(record: SavedModelList) => void>();

  function configureCatalog(options: { lists?: SavedModelList[]; autoCheck?: boolean } = {}) {
    resetDetectedModelCatalogForTests();
    saveList.mockClear();
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: options.lists ?? [], firstSeen: [] }), saveList, saveFirstSeen: vi.fn() },
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => options.autoCheck ?? true,
      onNewModels: vi.fn(),
      onListChanged: vi.fn(),
      onStatusChanged: vi.fn(),
    });
  }

  beforeEach(() => configureCatalog());
  afterEach(() => {
    vi.useRealTimers();
    resetDetectedModelCatalogForTests();
  });

  it('lists models from the API with the key from settings', async () => {
    respondModels = () => modelsPage([modelInfo('claude-future-9', 'Claude Future 9'), modelInfo('claude-opus-4-6', 'Claude Opus 4.6')]);

    const rows = await ClaudeProvider.getModels(key);

    expect(modelRequests).toHaveLength(1);
    expect(new Headers(modelRequests[0].init.headers).get('x-api-key')).toBe(key);
    expect(rows).toEqual([
      // An id that the built-in table lacks takes the sizes of its newest row.
      { id: 'claude:claude-future-9', name: 'Claude Future 9', provider: 'claude', maxTokens: 8192, contextWindow: 1_000_000 },
      { id: 'claude:claude-opus-4-6', name: 'Claude Opus 4.6', provider: 'claude', maxTokens: 8192, contextWindow: 200_000 },
    ]);
  });

  it('reads every page of the list', async () => {
    respondModels = (url) => url.searchParams.get('after_id') === 'claude-b'
      ? modelsPage([modelInfo('claude-c', 'C')])
      : modelsPage([modelInfo('claude-a', 'A'), modelInfo('claude-b', 'B')], 'claude-b');

    const rows = await ClaudeProvider.getModels(key);

    expect(idsOf(rows)).toEqual(['claude:claude-a', 'claude:claude-b', 'claude:claude-c']);
    expect(modelRequests).toHaveLength(2);
  });

  it('saves the list under a key that names the base URL, never the API key', async () => {
    respondModels = () => modelsPage([modelInfo('claude-opus-4-6', 'Claude Opus 4.6')]);

    await ClaudeProvider.getModels(key);

    expect(saveList).toHaveBeenCalledOnce();
    const [saved] = saveList.mock.calls[0];
    expect(saved).toMatchObject({ provider: 'claude', cacheKey: baseUrlKey, models: [record('claude-opus-4-6', 'Claude Opus 4.6')] });
    expect(JSON.stringify(saved)).not.toContain(key);
  });

  it('keeps the saved list when the call fails', async () => {
    configureCatalog({ lists: [savedList([record('claude-opus-4-6', 'Claude Opus 4.6')])] });
    respondModels = outage;

    const rows = await ClaudeProvider.getModels(key);

    expect(idsOf(rows)).toEqual(['claude:claude-opus-4-6']);
    expect(getCatalogState('claude').status).toMatchObject({ state: 'check-failed', origin: 'saved' });
    // The SDK retries a server error twice unless a request says otherwise.
    expect(modelRequests).toHaveLength(1);
  });

  it('saves nothing and keeps the built-in list when a later page fails', async () => {
    respondModels = (url) => url.searchParams.has('after_id') ? outage() : modelsPage([modelInfo('claude-a', 'A')], 'claude-a');

    const rows = await ClaudeProvider.getModels(key);

    expect(idsOf(rows)).toEqual(builtInIds);
    expect(saveList).not.toHaveBeenCalled();
    // The request limits apply to every page: the second one is not retried either.
    expect(modelRequests).toHaveLength(2);
  });

  it('gives the built-in list when no API key is set', async () => {
    const rows = await ClaudeProvider.getModels();

    expect(idsOf(rows)).toEqual(builtInIds);
    expect(rows[0]).toEqual({ id: 'claude:claude-fable-5-2', name: 'Claude Fable 5.2 (1M)', provider: 'claude', maxTokens: 8192, contextWindow: 1_000_000 });
    expect(modelRequests).toHaveLength(0);
  });

  it('calls the API with auto-check off only after a click', async () => {
    configureCatalog({ autoCheck: false });
    respondModels = () => modelsPage([modelInfo('claude-opus-4-6', 'Claude Opus 4.6')]);

    expect(idsOf(await ClaudeProvider.getModels(key))).toEqual(builtInIds);
    expect(modelRequests).toHaveLength(0);

    requestExplicitCheck('claude');

    expect(idsOf(await ClaudeProvider.getModels(key))).toEqual(['claude:claude-opus-4-6']);
    expect(modelRequests).toHaveLength(1);
  });

  it('limits each list request to 10 seconds with no retries', async () => {
    const list = vi.spyOn(Anthropic.Models.prototype, 'list');

    await ClaudeProvider.getModels(key);

    expect(list).toHaveBeenCalledOnce();
    expect(list.mock.calls[0][1]).toEqual({ timeout: 10_000, maxRetries: 0 });
  });

  it('gives up on a call that never answers after 10 seconds', async () => {
    vi.useFakeTimers();
    // A real fetch rejects with an AbortError when the SDK aborts the request.
    respondModels = (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
    });

    const rows = ClaudeProvider.getModels(key);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(idsOf(await rows)).toEqual(builtInIds);
    expect(getCatalogState('claude').status).toMatchObject({ state: 'cannot-reach', message: 'Cannot reach the API' });
    expect(modelRequests).toHaveLength(1);
  });

  it('sends no token from the environment', async () => {
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'token-from-environment');

    await ClaudeProvider.getModels(key);

    const headers = new Headers(modelRequests[0].init.headers);
    expect(headers.get('x-api-key')).toBe(key);
    expect(headers.has('authorization')).toBe(false);
  });

  it.each([
    ['401', 'needs-sign-in', 'The API key was rejected',
      () => Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 })],
    ['403', 'needs-sign-in', 'The API key was rejected',
      () => Response.json({ type: 'error', error: { type: 'permission_error', message: 'not allowed' } }, { status: 403 })],
    ['a dropped connection', 'cannot-reach', 'Cannot reach the API', () => { throw new TypeError('fetch failed'); }],
    ['a server error', 'check-failed', expect.stringContaining('fixture outage'), outage],
  ])('reports %s as "%s"', async (_label, state, message, answer) => {
    respondModels = answer;

    await ClaudeProvider.getModels(key);

    expect(getCatalogState('claude').status).toMatchObject({ state, message });
  });
});
