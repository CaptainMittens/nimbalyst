// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OpenAI from 'openai';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
} from '../../modelCatalog/detectedModelCatalog';
import { ModelDetectionError, type DetectedModelRecord, type SavedModelList } from '../../modelCatalog/types';
import { OpenAIProvider, listOpenAIChatModelsForKey } from '../OpenAIProvider';

describe('OpenAIProvider config', () => {
  it('offers Astra and streams its canonical id with reasoning-compatible request parameters', async () => {
    const id = 'openai:gpt-6.3-astra';
    expect(OpenAIProvider.getDefaultModels()).toContainEqual(expect.objectContaining({ id, contextWindow: 1050000, maxTokens: 128000 }));
    expect(OpenAIProvider.isModelAllowed(id)).toBe(true);
    const provider = new OpenAIProvider();
    await provider.initialize({ apiKey: 'test-openai-key', model: id });
    const create = vi.spyOn(OpenAI.Chat.Completions.prototype, 'create').mockResolvedValue([] as never);
    try {
      for await (const _chunk of provider.sendMessage('hello')) { /* consume the stream */ }
      const request = create.mock.calls[0][0];
      expect(request).toMatchObject({ model: 'gpt-6.3-astra', stream: true, max_completion_tokens: 4000 });
      expect(request).not.toHaveProperty('temperature');
    } finally {
      create.mockRestore();
    }
  });

  it('falls back to the default model when initialized without one', async () => {
    const provider = new OpenAIProvider();

    await provider.initialize({ apiKey: 'test-openai-key' });

    expect((provider as any).config.model).toBe(OpenAIProvider.DEFAULT_MODEL);
  });

  it('preserves the selected model when initialized with one', async () => {
    const provider = new OpenAIProvider();

    await provider.initialize({ apiKey: 'test-openai-key', model: 'gpt-5-mini' });

    expect((provider as any).config.model).toBe('gpt-5-mini');
  });
});

// OpenAI lists its models through the shared catalog. The list comes from the
// API with the key from settings, minus the models that are not for chat, and
// a failed call serves the saved list, then the built-in list.
describe('OpenAIProvider.getModels', () => {
  const key = 'test-openai-key';
  const baseUrlKey = 'api|https://api.openai.com/v1';
  const apiModel = (id: string, created = 1_700_000_000): OpenAI.Model => ({ id, created, object: 'model', owned_by: 'openai' });
  const record = (id: string): DetectedModelRecord => ({ rowId: `openai:${id}`, model: id, displayName: id });
  const savedList = (models: DetectedModelRecord[]): SavedModelList =>
    ({ version: 1, provider: 'openai', cacheKey: baseUrlKey, refreshedAt: Date.now() - 1000, models });
  const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);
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

  // `models.list()` answers with a stream of models. A failure shows when the stream is read, as it does in the SDK.
  function stubModelList(result: OpenAI.Model[] | Error) {
    return vi.spyOn(OpenAI.Models.prototype, 'list').mockImplementation((() =>
      (async function* () {
        if (result instanceof Error) throw result;
        yield* result;
      })()) as never);
  }

  beforeEach(() => {
    vi.stubEnv('OPENAI_BASE_URL', undefined);
    configureCatalog();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetDetectedModelCatalogForTests();
  });

  it('keeps chat models and drops embedding, tts, image, audio, realtime, moderation, transcribe and search ids', async () => {
    const dropped = [
      'text-embedding-3-small', 'whisper-1', 'tts-1', 'gpt-4o-mini-tts', 'dall-e-3', 'gpt-image-1', 'omni-moderation-latest',
      'gpt-4o-audio-preview', 'gpt-4o-realtime-preview', 'gpt-4o-transcribe', 'gpt-4o-search-preview',
      'sora-2', 'davinci-002', 'babbage-002', 'gpt-3.5-turbo-instruct',
    ];
    // "research" holds "search", but it is a different word.
    const kept = ['gpt-5', 'gpt-4o', 'o3', 'o4-mini', 'o4-mini-deep-research'];
    stubModelList([...dropped, ...kept].map((id) => apiModel(id)));

    const rows = await OpenAIProvider.getModels(key);

    expect(idsOf(rows).sort()).toEqual(kept.map((id) => `openai:${id}`).sort());
  });

  it('lists the newest model first, and names a known model from the built-in table', async () => {
    stubModelList([apiModel('gpt-4o', 100), apiModel('gpt-future-1', 300), apiModel('gpt-5', 200)]);

    const rows = await OpenAIProvider.getModels(key);

    expect(rows).toEqual([
      { id: 'openai:gpt-future-1', name: 'gpt-future-1', provider: 'openai' },
      { id: 'openai:gpt-5', name: 'GPT-5', provider: 'openai', maxTokens: 128000, contextWindow: 400000 },
      { id: 'openai:gpt-4o', name: 'GPT-4o', provider: 'openai', maxTokens: 16384, contextWindow: 128000 },
    ]);
  });

  it('gives the saved list, then the built-in list, never an empty list, when the call fails', async () => {
    stubModelList(new OpenAI.APIConnectionError({ message: 'Connection error.' }));

    expect(await OpenAIProvider.getModels(key)).toEqual(OpenAIProvider.getDefaultModels());

    configureCatalog({ lists: [savedList([record('gpt-9')])] });

    expect(idsOf(await OpenAIProvider.getModels(key))).toEqual(['openai:gpt-9']);
    expect(getCatalogState('openai').status).toMatchObject({ state: 'cannot-reach', origin: 'saved' });
  });

  it('gives the built-in list when every model is for something other than chat', async () => {
    stubModelList([apiModel('text-embedding-3-small'), apiModel('whisper-1')]);

    expect(await OpenAIProvider.getModels(key)).toEqual(OpenAIProvider.getDefaultModels());
    expect(getCatalogState('openai').status).toMatchObject({ state: 'check-failed', message: 'The tool listed no models' });
    expect(saveList).not.toHaveBeenCalled();
  });

  it('gives the built-in list when no API key is set', async () => {
    const list = stubModelList([apiModel('gpt-5')]);

    expect(await OpenAIProvider.getModels()).toEqual(OpenAIProvider.getDefaultModels());
    expect(list).not.toHaveBeenCalled();
  });

  it('saves the list under a key that names the base URL, never the API key', async () => {
    stubModelList([apiModel('gpt-5')]);

    await OpenAIProvider.getModels(key);

    expect(saveList).toHaveBeenCalledOnce();
    const [saved] = saveList.mock.calls[0];
    expect(saved).toMatchObject({ provider: 'openai', cacheKey: baseUrlKey, models: [{ rowId: 'openai:gpt-5', model: 'gpt-5', displayName: 'GPT-5' }] });
    expect(JSON.stringify(saved)).not.toContain(key);
  });

  it('calls the API with auto-check off only after a click', async () => {
    configureCatalog({ autoCheck: false });
    const list = stubModelList([apiModel('gpt-future-1')]);

    expect(await OpenAIProvider.getModels(key)).toEqual(OpenAIProvider.getDefaultModels());
    expect(list).not.toHaveBeenCalled();

    requestExplicitCheck('openai');

    expect(idsOf(await OpenAIProvider.getModels(key))).toEqual(['openai:gpt-future-1']);
    expect(list).toHaveBeenCalledOnce();
  });

  it('limits the list request to 10 seconds with no retries', async () => {
    const list = stubModelList([apiModel('gpt-5')]);

    await OpenAIProvider.getModels(key);

    expect(list).toHaveBeenCalledExactlyOnceWith({ timeout: 10_000, maxRetries: 0 });
  });

  it.each([
    ['401', 'needs-sign-in', 'The API key was rejected',
      () => OpenAI.APIError.generate(401, { message: 'Incorrect API key provided: sk-test****' }, 'Incorrect API key provided: sk-test****', {})],
    ['403', 'needs-sign-in', 'The API key was rejected',
      () => OpenAI.APIError.generate(403, { message: 'Project access denied' }, 'Project access denied', {})],
    ['a dropped connection', 'cannot-reach', 'Cannot reach the API',
      () => new OpenAI.APIConnectionError({ message: 'Connection error.' })],
    ['a timeout', 'cannot-reach', 'Cannot reach the API',
      () => new OpenAI.APIConnectionTimeoutError()],
    ['a server error', 'check-failed', expect.stringContaining('fixture outage'),
      () => OpenAI.APIError.generate(500, { message: 'fixture outage' }, 'fixture outage', {})],
  ])('reports %s as "%s"', async (_label, state, message, failure) => {
    stubModelList(failure());

    await OpenAIProvider.getModels(key);

    expect(getCatalogState('openai').status).toMatchObject({ state, message });
  });

  // "Test connection" in Settings tries the key as it is. It reads the raw list,
  // so a key that the user has not saved cannot change the catalog or its status.
  describe('listOpenAIChatModelsForKey', () => {
    it('lists the chat models for the key it is given, with the same request limits as getModels', async () => {
      let clientKey: string | undefined;
      const list = vi.spyOn(OpenAI.Models.prototype, 'list').mockImplementation(function (this: { _client: OpenAI }) {
        clientKey = this._client.apiKey;
        return (async function* () {
          yield* [apiModel('text-embedding-3-small'), apiModel('gpt-4o', 100), apiModel('gpt-5', 200)];
        })();
      } as never);

      const records = await listOpenAIChatModelsForKey(key);

      expect(records.map((model) => model.rowId)).toEqual(['openai:gpt-5', 'openai:gpt-4o']);
      expect(clientKey).toBe(key);
      expect(list).toHaveBeenCalledExactlyOnceWith({ timeout: 10_000, maxRetries: 0 });
    });

    it.each([
      ['a rejected key', 'needs-sign-in', 'The API key was rejected',
        () => OpenAI.APIError.generate(401, { message: 'Incorrect API key provided: sk-test****' }, 'Incorrect API key provided: sk-test****', {})],
      ['a lost connection', 'cannot-reach', 'Cannot reach the API',
        () => new OpenAI.APIConnectionError({ message: 'Connection error.' })],
    ])('throws the reason for %s', async (_label, reason, message, failure) => {
      stubModelList(failure());

      const error = await listOpenAIChatModelsForKey(key).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ModelDetectionError);
      expect(error).toMatchObject({ reason, message });
    });

    it.each([
      ['a good key', () => [apiModel('gpt-5')]],
      ['a rejected key', () => OpenAI.APIError.generate(401, { message: 'Incorrect API key provided: sk-test****' }, 'Incorrect API key provided: sk-test****', {})],
    ])('leaves the saved list and the status of the catalog as they are for %s', async (_label, answer) => {
      configureCatalog({ lists: [savedList([record('gpt-9')])] });
      const before = getCatalogState('openai');
      stubModelList(answer());

      await listOpenAIChatModelsForKey(key).catch(() => undefined);

      expect(getCatalogState('openai')).toEqual(before);
      expect(saveList).not.toHaveBeenCalled();
    });
  });
});
