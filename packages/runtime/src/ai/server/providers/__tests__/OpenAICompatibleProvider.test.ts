// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../OpenAICompatibleProvider';
import { ModelIdentifier } from '../../ModelIdentifier';
import { ModelRegistry } from '../../ModelRegistry';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
} from '../../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord, SavedModelList } from '../../modelCatalog/types';
import {
  formatOpenAICompatibleModelId,
  parseOpenAICompatibleModelId,
  resolveApiRoot,
  type ResolvedOpenAICompatibleEndpoint,
} from '../openAICompatible/openAICompatibleEndpoints';

function sseResponse(payloads: unknown[]): Response {
  const body = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200 });
}

const textReply = () => sseResponse([{ choices: [{ delta: { content: 'hi' } }] }]);

async function drain(iter: AsyncIterableIterator<any>) {
  const chunks: any[] = [];
  for await (const chunk of iter) chunks.push(chunk);
  return chunks;
}

describe('OpenAI-compatible model ids', () => {
  it('splits on the first slash so server ids may contain slashes and colons', () => {
    expect(parseOpenAICompatibleModelId('openai-compatible:ep_abc/meta-llama/Llama-3-70b')).toEqual({
      endpointId: 'ep_abc',
      modelId: 'meta-llama/Llama-3-70b',
    });
    // The session stores the full id; the provider receives the part after
    // the first colon, which itself contains a colon.
    const modelPart = ModelIdentifier.parse(formatOpenAICompatibleModelId('ep_abc', 'qwen2.5:14b')).model;
    expect(modelPart).toBe('ep_abc/qwen2.5:14b');
    expect(parseOpenAICompatibleModelId(modelPart)).toEqual({ endpointId: 'ep_abc', modelId: 'qwen2.5:14b' });
    expect(parseOpenAICompatibleModelId('no-slash')).toBeNull();
  });

  it('adds /v1 only to a bare host', () => {
    expect(resolveApiRoot('http://localhost:11434/')).toBe('http://localhost:11434/v1');
    expect(resolveApiRoot('https://openrouter.ai/api/v1')).toBe('https://openrouter.ai/api/v1');
    expect(resolveApiRoot('https://host/openai/v1beta/')).toBe('https://host/openai/v1beta');
  });
});

describe('OpenAICompatibleProvider', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let endpoints: Record<string, ResolvedOpenAICompatibleEndpoint>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    endpoints = {
      ep_keyed: { id: 'ep_keyed', name: 'Router', baseUrl: 'https://router.example/api/v1', apiKey: 'sk-test' },
      ep_open: { id: 'ep_open', name: 'Local vLLM', baseUrl: 'http://127.0.0.1:8000', manualModelIds: ['manual-model'] },
    };
    OpenAICompatibleProvider.configureEndpoints({
      list: async () => Object.values(endpoints),
      resolve: async (id) => endpoints[id] ?? null,
    });
  });

  afterEach(() => {
    OpenAICompatibleProvider.configureEndpoints(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function createProvider(model: string) {
    const provider = new OpenAICompatibleProvider();
    vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
    await provider.initialize({ model });
    return provider;
  }

  it('sends the bearer key to the endpoint API root and the server model id', async () => {
    fetchMock.mockResolvedValue(textReply());
    const provider = await createProvider('ep_keyed/meta-llama/Llama-3-70b');

    await drain(provider.sendMessage('hello', undefined, 's1'));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://router.example/api/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(init.body as string).model).toBe('meta-llama/Llama-3-70b');
  });

  it('sends no Authorization header for an endpoint without a key', async () => {
    fetchMock.mockResolvedValue(textReply());
    const provider = await createProvider('ep_open/qwen2.5:14b');

    await drain(provider.sendMessage('hello', undefined, 's1'));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8000/v1/chat/completions');
    expect(init.headers as Record<string, string>).not.toHaveProperty('Authorization');
  });

  it('applies an edited URL on the next turn', async () => {
    fetchMock.mockImplementation(async () => textReply());
    const provider = await createProvider('ep_open/m');
    await drain(provider.sendMessage('one', undefined, 's1'));

    endpoints.ep_open = { ...endpoints.ep_open, baseUrl: 'http://10.0.0.5:9000/v1' };
    await drain(provider.sendMessage('two', undefined, 's1'));

    expect(fetchMock.mock.calls[1][0]).toBe('http://10.0.0.5:9000/v1/chat/completions');
  });

  it('fails clearly, naming the endpoint, when the endpoint was removed', async () => {
    await expect(createProvider('ep_gone/some-model')).rejects.toThrow(/endpoint "ep_gone".*some-model.*removed/);

    const provider = await createProvider('ep_open/m');
    delete endpoints.ep_open;
    const chunks = await drain(provider.sendMessage('hello', undefined, 's1'));

    expect(chunks).toEqual([{ type: 'error', error: expect.stringMatching(/endpoint "ep_open".*removed/) }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never fetches a stored base URL that is not http or https', async () => {
    endpoints.ep_bad = { id: 'ep_bad', name: 'Bad', baseUrl: 'data:text/plain,hi', manualModelIds: ['m'] };

    await expect(createProvider('ep_bad/m')).rejects.toThrow(/http:\/\/ or https:\/\//);
    await expect(OpenAICompatibleProvider.fetchEndpointModelIds(endpoints.ep_bad)).rejects.toThrow(/http:\/\/ or https:\/\//);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    await OpenAICompatibleProvider.listModels();
    expect(fetchMock.mock.calls.map((c) => c[0])).not.toContain('data:text/plain,hi/models');
    expect(fetchMock.mock.calls.every((c) => /^https?:/.test(c[0] as string))).toBe(true);
  });

  // The real `fetch` refuses an address with a login, and its error text holds the whole address.
  it('says where the key goes, without the login, when a base URL has a login in it', async () => {
    vi.unstubAllGlobals();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    endpoints = { ep_login: { id: 'ep_login', name: 'Private', baseUrl: 'https://user:secret-pass@example.invalid/v1' } };
    const refusal = 'Private has a login in its base URL. Remove the login from the URL and use the API key field.';

    await expect(OpenAICompatibleProvider.fetchEndpointModelIds(endpoints.ep_login)).rejects.toThrow(refusal);
    await expect(createProvider('ep_login/m')).rejects.toThrow(refusal);
    await OpenAICompatibleProvider.listModels();
    expect(JSON.stringify(warn.mock.calls)).toContain(refusal);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-pass');
  });

  it('lists each endpoint models plus manual ids, keeping manual ids when listing fails', async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === 'https://router.example/api/v1/models') {
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
        return new Response(JSON.stringify({ data: [{ id: 'meta-llama/Llama-3-70b' }] }), { status: 200 });
      }
      return new Response('nope', { status: 404, statusText: 'Not Found' });
    });

    const models = await OpenAICompatibleProvider.listModels();

    expect(models.map((m) => m.id)).toEqual([
      'openai-compatible:ep_keyed/meta-llama/Llama-3-70b',
      'openai-compatible:ep_open/manual-model',
    ]);
    expect(models[0]).toEqual(expect.objectContaining({ provider: 'openai-compatible', name: 'Router / meta-llama/Llama-3-70b' }));
  });

  // The picker reads the endpoints through the shared catalog. A failed check serves
  // the saved list, then the manual ids of each endpoint (the rows from before the catalog).
  describe('getModels', () => {
    const ROUTER_URL = 'https://router.example/api/v1/models';
    const LOCAL_URL = 'http://127.0.0.1:8000/v1/models';
    const CACHE_KEY = 'http://127.0.0.1:8000/v1|https://router.example/api/v1';
    const saveList = vi.fn<(record: SavedModelList) => void>();
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    const record = (endpointId: string, modelId: string, displayName = modelId): DetectedModelRecord => ({
      rowId: `openai-compatible:${endpointId}/${modelId}`, model: modelId, displayName,
    });
    const savedList = (models: DetectedModelRecord[], cacheKey = CACHE_KEY): SavedModelList =>
      ({ version: 1, provider: 'openai-compatible', cacheKey, refreshedAt: Date.now() - 1000, models });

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

    /** What each `/models` URL answers: model ids, an HTTP status, or the error that `fetch` throws. */
    function answerWith(byUrl: Record<string, string[] | number | Error>) {
      fetchMock.mockImplementation(async (url: string) => {
        const answer = byUrl[url];
        if (answer instanceof Error) throw answer;
        if (typeof answer === 'number') return new Response('no', { status: answer, statusText: 'Refused' });
        return new Response(JSON.stringify({ data: (answer ?? []).map((id) => ({ id })) }), { status: 200 });
      });
    }
    const connectionRefused = () => new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });

    beforeEach(() => {
      configureCatalog();
    });
    afterEach(() => {
      ModelRegistry.clearCache();
      resetDetectedModelCatalogForTests();
    });

    it('lists what each endpoint reports plus the manual ids, in a fixed order, and saves the list under the endpoint URLs', async () => {
      answerWith({ [ROUTER_URL]: ['meta-llama/Llama-3-70b', 'alpha'], [LOCAL_URL]: ['qwen'] });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual([
        'openai-compatible:ep_keyed/alpha',
        'openai-compatible:ep_keyed/meta-llama/Llama-3-70b',
        'openai-compatible:ep_open/qwen',
        'openai-compatible:ep_open/manual-model',
      ]);
      expect(rows[0]).toEqual({ id: 'openai-compatible:ep_keyed/alpha', name: 'Router / alpha', provider: 'openai-compatible' });
      expect(saveList).toHaveBeenCalledOnce();
      const [saved] = saveList.mock.calls[0];
      expect(saved).toMatchObject({
        provider: 'openai-compatible',
        cacheKey: CACHE_KEY,
        // The manual ids come from the settings every time, so the list does not hold them.
        models: [
          record('ep_keyed', 'alpha', 'Router / alpha'),
          record('ep_keyed', 'meta-llama/Llama-3-70b', 'Router / meta-llama/Llama-3-70b'),
          record('ep_open', 'qwen', 'Local vLLM / qwen'),
        ],
      });
      expect(JSON.stringify(saved)).not.toContain('sk-test');
      expect(getCatalogState('openai-compatible').status).toMatchObject({ state: 'up-to-date', modelCount: 3 });
    });

    it('keeps the saved list and sets the status when every endpoint fails', async () => {
      configureCatalog({ lists: [savedList([record('ep_keyed', 'gpt-saved')])] });
      answerWith({ [ROUTER_URL]: connectionRefused(), [LOCAL_URL]: connectionRefused() });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual(['openai-compatible:ep_keyed/gpt-saved', 'openai-compatible:ep_open/manual-model']);
      expect(getCatalogState('openai-compatible').status).toMatchObject({
        state: 'cannot-reach',
        origin: 'saved',
        message: 'Cannot reach Router; Cannot reach Local vLLM',
      });
      expect(saveList).not.toHaveBeenCalled();
    });

    it('offers only the manual ids when every endpoint fails and nothing is saved', async () => {
      answerWith({ [ROUTER_URL]: connectionRefused(), [LOCAL_URL]: connectionRefused() });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual(['openai-compatible:ep_open/manual-model']);
      expect(getCatalogState('openai-compatible').status).toMatchObject({ state: 'cannot-reach', origin: 'built-in' });
    });

    it('takes the answer of the endpoints that answer, reports the one that does not, and keeps its manual ids', async () => {
      answerWith({ [ROUTER_URL]: ['alpha'], [LOCAL_URL]: connectionRefused() });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual(['openai-compatible:ep_keyed/alpha', 'openai-compatible:ep_open/manual-model']);
      expect(getCatalogState('openai-compatible').status).toMatchObject({ state: 'cannot-reach', message: 'Cannot reach Local vLLM' });
    });

    it('keeps the saved models of an endpoint that is down, saves them with the new list, and tags only the new ones', async () => {
      answerWith({ [ROUTER_URL]: ['alpha'], [LOCAL_URL]: ['qwen'] });
      await OpenAICompatibleProvider.getModels();
      saveList.mockClear();
      answerWith({ [ROUTER_URL]: ['alpha', 'beta'], [LOCAL_URL]: connectionRefused() });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual([
        'openai-compatible:ep_keyed/alpha',
        'openai-compatible:ep_keyed/beta',
        'openai-compatible:ep_open/qwen',
        'openai-compatible:ep_open/manual-model',
      ]);
      expect(saveList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        cacheKey: CACHE_KEY,
        models: [
          record('ep_keyed', 'alpha', 'Router / alpha'),
          record('ep_keyed', 'beta', 'Router / beta'),
          record('ep_open', 'qwen', 'Local vLLM / qwen'),
        ],
      }));
      const { status } = getCatalogState('openai-compatible');
      expect(status).toMatchObject({ state: 'cannot-reach', message: 'Cannot reach Local vLLM', modelCount: 3 });
      // Only beta is new. The kept model of the endpoint that is down is not.
      expect(status.newModelIds).toEqual(['openai-compatible:ep_keyed/beta']);
    });

    it('shows a key that one endpoint rejects as a sign-in problem, and keeps the saved models of that endpoint', async () => {
      configureCatalog({ lists: [savedList([record('ep_keyed', 'gpt-saved', 'Router / gpt-saved')])] });
      answerWith({ [ROUTER_URL]: 401, [LOCAL_URL]: ['qwen'] });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual([
        'openai-compatible:ep_keyed/gpt-saved',
        'openai-compatible:ep_open/qwen',
        'openai-compatible:ep_open/manual-model',
      ]);
      expect(getCatalogState('openai-compatible').status).toMatchObject({
        state: 'needs-sign-in',
        message: 'Router returned 401 Refused for https://router.example/api/v1/models',
      });
    });

    it('does not keep the saved models of an endpoint that is down when the saved list is for other URLs', async () => {
      configureCatalog({ lists: [savedList([record('ep_keyed', 'gpt-old')], 'https://old.example/v1')] });
      answerWith({ [ROUTER_URL]: connectionRefused(), [LOCAL_URL]: ['qwen'] });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual(['openai-compatible:ep_open/qwen', 'openai-compatible:ep_open/manual-model']);
      expect(saveList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        cacheKey: CACHE_KEY,
        models: [record('ep_open', 'qwen', 'Local vLLM / qwen')],
      }));
      expect(getCatalogState('openai-compatible').status).toMatchObject({ state: 'cannot-reach', message: 'Cannot reach Router' });
    });

    it('reports several endpoints that are down in one status', async () => {
      endpoints.ep_third = { id: 'ep_third', name: 'Third', baseUrl: 'http://10.0.0.9:9000/v1' };
      answerWith({ [ROUTER_URL]: ['alpha'], [LOCAL_URL]: connectionRefused(), 'http://10.0.0.9:9000/v1/models': 403 });

      await OpenAICompatibleProvider.getModels();

      expect(getCatalogState('openai-compatible').status).toMatchObject({
        state: 'check-failed',
        message: 'Cannot reach Local vLLM; Third returned 403 Refused for http://10.0.0.9:9000/v1/models',
      });
    });

    it('gives two reads that share one check the same rows when an endpoint is down', async () => {
      configureCatalog({ lists: [savedList([record('ep_open', 'qwen', 'Local vLLM / qwen')])] });
      answerWith({ [ROUTER_URL]: ['alpha'], [LOCAL_URL]: connectionRefused() });

      const [first, second] = await Promise.all([OpenAICompatibleProvider.getModels(), OpenAICompatibleProvider.getModels()]);

      const expected = [
        'openai-compatible:ep_keyed/alpha',
        'openai-compatible:ep_open/qwen',
        'openai-compatible:ep_open/manual-model',
      ];
      expect(ids(first)).toEqual(expected);
      expect(ids(second)).toEqual(expected);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(saveList).toHaveBeenCalledOnce();
    });

    it('checks the new URL when an endpoint is edited while a check runs', async () => {
      const NEW_URL = 'http://new.example:9000/v1';
      answerWith({ [ROUTER_URL]: ['alpha'], [LOCAL_URL]: ['old'], [`${NEW_URL}/models`]: ['fresh'] });

      const answer = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      fetchMock.mockImplementation(async (url: string) => {
        await held;
        return answer(url);
      });

      const before = OpenAICompatibleProvider.getModels();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      endpoints.ep_open = { ...endpoints.ep_open, baseUrl: NEW_URL };
      const after = OpenAICompatibleProvider.getModels();
      // Let the second read reach the check that still runs.
      await new Promise((resolve) => setImmediate(resolve));
      release();

      expect(ids(await before)).toContain('openai-compatible:ep_open/old');
      expect(ids(await after)).toContain('openai-compatible:ep_open/fresh');
      expect(ids(await after)).not.toContain('openai-compatible:ep_open/old');
    });

    it('builds each row from the endpoints as they are now, so a rename shows and a removed endpoint does not', async () => {
      configureCatalog({
        autoCheck: false,
        lists: [savedList([
          record('ep_keyed', 'gpt-saved', 'Old name / gpt-saved'),
          record('ep_gone', 'zzz', 'Gone / zzz'),
        ])],
      });
      endpoints.ep_keyed = { ...endpoints.ep_keyed, name: 'Renamed' };

      const rows = await OpenAICompatibleProvider.getModels();

      expect(rows.map((row) => [row.id, row.name])).toEqual([
        ['openai-compatible:ep_keyed/gpt-saved', 'Renamed / gpt-saved'],
        ['openai-compatible:ep_open/manual-model', 'Local vLLM / manual-model'],
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('counts a check that every endpoint answers with no models as a failure and keeps the saved list', async () => {
      configureCatalog({ lists: [savedList([record('ep_keyed', 'gpt-saved')])] });
      answerWith({ [ROUTER_URL]: [], [LOCAL_URL]: [] });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows)).toEqual(['openai-compatible:ep_keyed/gpt-saved', 'openai-compatible:ep_open/manual-model']);
      expect(getCatalogState('openai-compatible').status).toMatchObject({ state: 'check-failed', message: 'The tool listed no models' });
    });

    it('does not serve a list that other endpoint URLs saved after a failed check', async () => {
      configureCatalog({ lists: [savedList([record('ep_keyed', 'gpt-old')], 'https://old.example/v1')] });
      answerWith({ [ROUTER_URL]: connectionRefused(), [LOCAL_URL]: connectionRefused() });

      expect(ids(await OpenAICompatibleProvider.getModels())).toEqual(['openai-compatible:ep_open/manual-model']);
    });

    it('leaves a login and a query in an endpoint URL out of the saved key', async () => {
      endpoints.ep_keyed = { ...endpoints.ep_keyed, baseUrl: 'https://user:secret-token@router.example/api/v1?key=secret-token' };
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'alpha' }] }), { status: 200 }));

      await OpenAICompatibleProvider.getModels();

      const [saved] = saveList.mock.calls[0];
      expect(saved.cacheKey).toBe(CACHE_KEY);
      expect(JSON.stringify(saved)).not.toContain('secret-token');
    });

    it('leaves a login and a query in an endpoint URL out of the failure text', async () => {
      endpoints.ep_keyed = { ...endpoints.ep_keyed, baseUrl: 'https://user:secret-pass@router.example/api/v1?key=secret-token' };
      delete endpoints.ep_open;
      fetchMock.mockImplementation(async () => new Response('no', { status: 404, statusText: 'Not Found' }));

      await OpenAICompatibleProvider.getModels();

      const { message } = getCatalogState('openai-compatible').status;
      expect(message).toBe('Router returned 404 Not Found for https://router.example/api/v1/models');
      expect(message).not.toMatch(/secret/);
    });

    it('counts the same models in another order as no change', async () => {
      answerWith({ [ROUTER_URL]: ['beta', 'alpha'], [LOCAL_URL]: [] });
      await OpenAICompatibleProvider.getModels();
      answerWith({ [ROUTER_URL]: ['alpha', 'beta'], [LOCAL_URL]: [] });

      const rows = await OpenAICompatibleProvider.getModels();

      expect(ids(rows).slice(0, 2)).toEqual(['openai-compatible:ep_keyed/alpha', 'openai-compatible:ep_keyed/beta']);
      expect(saveList).toHaveBeenCalledOnce();
    });

    it('calls the endpoints with auto-check off only after a click', async () => {
      configureCatalog({ autoCheck: false });
      answerWith({ [ROUTER_URL]: ['alpha'], [LOCAL_URL]: [] });

      expect(ids(await OpenAICompatibleProvider.getModels())).toEqual(['openai-compatible:ep_open/manual-model']);
      expect(fetchMock).not.toHaveBeenCalled();

      requestExplicitCheck('openai-compatible');

      expect(ids(await OpenAICompatibleProvider.getModels())).toEqual(['openai-compatible:ep_keyed/alpha', 'openai-compatible:ep_open/manual-model']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('asks no endpoint and records no check when none is configured', async () => {
      endpoints = {};

      expect(await OpenAICompatibleProvider.getModels()).toEqual([]);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(getCatalogState('openai-compatible').status).toMatchObject({ state: 'built-in', checkedAt: null });
    });

    it.each([
      ['401', 'needs-sign-in', 'Router returned 401 Refused for https://router.example/api/v1/models', 401],
      ['403', 'needs-sign-in', 'Router returned 403 Refused for https://router.example/api/v1/models', 403],
      ['500', 'check-failed', 'Router returned 500 Refused for https://router.example/api/v1/models', 500],
      ['a dropped connection', 'cannot-reach', 'Cannot reach Router', connectionRefused()],
      ['a timeout', 'cannot-reach', 'Router did not answer within 5 seconds', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
      ['a body that is not JSON', 'check-failed', expect.stringContaining('Router'), new Response('<html>', { status: 200 })],
    ])('reports %s as "%s"', async (_label, state, message, answer) => {
      delete endpoints.ep_open;
      if (answer instanceof Response) fetchMock.mockImplementation(async () => answer.clone());
      else answerWith({ [ROUTER_URL]: answer });

      await OpenAICompatibleProvider.getModels();

      expect(getCatalogState('openai-compatible').status).toMatchObject({ state, message });
    });

    // "Test connection" in Settings reads `listModels`. It must show what the endpoints
    // answer now, so it never reads a saved list.
    it('keeps the raw read, which "Test connection" uses, free of the saved list', async () => {
      configureCatalog({ lists: [savedList([record('ep_keyed', 'gpt-saved')])] });
      endpoints.ep_open = { ...endpoints.ep_open, manualModelIds: [] };
      answerWith({ [ROUTER_URL]: connectionRefused(), [LOCAL_URL]: connectionRefused() });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(await OpenAICompatibleProvider.listModels()).toEqual([]);
      expect(ids(await OpenAICompatibleProvider.getModels())).toEqual(['openai-compatible:ep_keyed/gpt-saved']);
    });

    it('reaches the catalog through the registry', async () => {
      configureCatalog({ autoCheck: false, lists: [savedList([record('ep_keyed', 'gpt-saved')])] });

      const rows = await ModelRegistry.getModelsForProvider('openai-compatible', undefined);

      expect(ids(rows)).toEqual(['openai-compatible:ep_keyed/gpt-saved', 'openai-compatible:ep_open/manual-model']);
    });
  });
});
