// @vitest-environment node
/**
 * Every enabled provider's catalog must actually be fetched.
 *
 * `getAllModels` used to be an if-per-provider list, and it had silently fallen
 * behind: `grok-build` and `cursor-agent` were both absent. The failure mode is
 * the quiet kind — the provider appears in Settings, its toggle works, it lands
 * in `enabledProviders`, and its model picker is simply empty, with no error
 * logged anywhere. It is now driven off `AI_PROVIDER_TYPES`, and this pins that
 * so a future provider cannot be added to the union and forgotten here.
 */
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';

import { getAvailableEffortLevels, getRegisteredEffortLevels, resetModelEffortLevelsForTests } from '../effortLevels';
import { ModelRegistry } from '../ModelRegistry';
import { LMStudioProvider } from '../providers/LMStudioProvider';
import { AI_PROVIDER_TYPES, type AIModel, type AIProviderType } from '../types';

type ModelRegistryInternals = {
  fetchFreshModels: (
    provider: AIProviderType,
    workspacePath: string | undefined,
    apiKey: string | undefined,
    baseUrl: string | undefined,
  ) => Promise<AIModel[]>;
};

const registryInternals = ModelRegistry as unknown as ModelRegistryInternals;

afterEach(() => {
  ModelRegistry.clearCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ModelRegistry.getAllModels', () => {
  it('fetches a catalog for every provider in the union', async () => {
    const asked: string[] = [];
    vi.spyOn(ModelRegistry, 'getModelsForProvider').mockImplementation(
      async (provider: AIProviderType) => {
        asked.push(provider);
        return [];
      },
    );

    await ModelRegistry.getAllModels({}, undefined);

    expect([...asked].sort()).toEqual([...AI_PROVIDER_TYPES].sort());
  });

  it('fetches only the enabled subset', async () => {
    const asked: string[] = [];
    vi.spyOn(ModelRegistry, 'getModelsForProvider').mockImplementation(
      async (provider: AIProviderType) => {
        asked.push(provider);
        return [];
      },
    );

    await ModelRegistry.getAllModels(
      {},
      undefined,
      new Set<AIProviderType>(['antigravity-gemini-agent', 'grok-build']),
    );

    expect([...asked].sort()).toEqual(['antigravity-gemini-agent', 'grok-build']);
  });

  it('passes each provider the API key it needs, and no key to the ones that have none', async () => {
    const calls = new Map<string, string | undefined>();
    vi.spyOn(ModelRegistry, 'getModelsForProvider').mockImplementation(
      async (provider: AIProviderType, _workspacePath, apiKey) => {
        calls.set(provider, apiKey);
        return [];
      },
    );

    await ModelRegistry.getAllModels({ anthropic: 'sk-ant', openai: 'sk-oai' }, undefined);

    expect(calls.get('claude')).toBe('sk-ant');
    expect(calls.get('openai')).toBe('sk-oai');
    expect(calls.get('openai-codex')).toBe('sk-oai');
    // Vendor-login providers must never be handed a key — the no-env-fallback
    // rule is about where keys come from, and silently passing an unrelated
    // one is the same class of mistake.
    expect(calls.get('antigravity-gemini-agent')).toBeUndefined();
    expect(calls.get('grok-build')).toBeUndefined();
    expect(calls.get('claude-code')).toBeUndefined();
  });
});

describe('ModelRegistry catalog cache', () => {
  const model = (provider: AIProviderType, id: string): AIModel => ({
    id: `${provider}:${id}`,
    name: id,
    provider,
  });

  it('serves an expired catalog immediately while one refresh updates the next read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-28T12:00:00Z'));

    const cached = [model('cursor-agent', 'cached')];
    const refreshed = [model('cursor-agent', 'refreshed')];
    let resolveRefresh!: (models: AIModel[]) => void;
    const pendingRefresh = new Promise<AIModel[]>((resolve) => {
      resolveRefresh = resolve;
    });
    const fetchFresh = vi.spyOn(registryInternals, 'fetchFreshModels')
      .mockResolvedValueOnce(cached)
      .mockReturnValueOnce(pendingRefresh);

    expect(await ModelRegistry.getModelsForProvider('cursor-agent', undefined)).toEqual(cached);
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);

    expect(await ModelRegistry.getModelsForProvider('cursor-agent', undefined)).toEqual(cached);
    expect(await ModelRegistry.getModelsForProvider('cursor-agent', undefined)).toEqual(cached);
    const launch = ModelRegistry.getModelsForProvider('cursor-agent', undefined, undefined, undefined, { awaitRefresh: true });
    expect(fetchFresh).toHaveBeenCalledTimes(2);

    resolveRefresh(refreshed);
    expect(await launch).toEqual(refreshed);
    await pendingRefresh;
    await Promise.resolve();

    expect(await ModelRegistry.getModelsForProvider('cursor-agent', undefined)).toEqual(refreshed);
    expect(fetchFresh).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent cold reads for the same provider identity', async () => {
    const discovered = [model('grok-build', 'grok')];
    let resolveRefresh!: (models: AIModel[]) => void;
    const pendingRefresh = new Promise<AIModel[]>((resolve) => {
      resolveRefresh = resolve;
    });
    const fetchFresh = vi.spyOn(registryInternals, 'fetchFreshModels')
      .mockReturnValue(pendingRefresh);

    const first = ModelRegistry.getModelsForProvider('grok-build', undefined);
    const second = ModelRegistry.getModelsForProvider('grok-build', undefined);
    expect(fetchFresh).toHaveBeenCalledTimes(1);

    resolveRefresh(discovered);
    await expect(Promise.all([first, second])).resolves.toEqual([discovered, discovered]);
  });

  it('keeps the stale catalog when a background refresh fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-28T12:00:00Z'));
    const cached = [model('cursor-agent', 'cached')];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(registryInternals, 'fetchFreshModels')
      .mockResolvedValueOnce(cached)
      .mockRejectedValueOnce(new Error('catalog unavailable'));

    expect(await ModelRegistry.getModelsForProvider('cursor-agent', undefined)).toEqual(cached);
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    expect(await ModelRegistry.getModelsForProvider('cursor-agent', undefined)).toEqual(cached);
    await Promise.resolve();
    await Promise.resolve();

    expect(ModelRegistry.getCachedModels('cursor-agent')).toEqual(cached);
  });

  it('isolates OpenCode catalogs by workspace', async () => {
    const fetchFresh = vi.spyOn(registryInternals, 'fetchFreshModels')
      .mockImplementation(async (_provider, workspacePath) => [
        model('opencode', workspacePath ?? 'none'),
      ]);

    const projectA = await ModelRegistry.getModelsForProvider('opencode', '/project-a');
    const projectB = await ModelRegistry.getModelsForProvider('opencode', '/project-b');

    expect(projectA).toEqual([model('opencode', '/project-a')]);
    expect(projectB).toEqual([model('opencode', '/project-b')]);
    expect(await ModelRegistry.getModelsForProvider('opencode', '/project-a')).toEqual(projectA);
    expect(fetchFresh).toHaveBeenCalledTimes(2);
  });

  it('does not serve a catalog fetched with a different API key', async () => {
    const fetchFresh = vi.spyOn(registryInternals, 'fetchFreshModels')
      .mockImplementation(async (provider, _workspacePath, apiKey) => [
        model(provider, apiKey === 'new-key' ? 'new' : 'old'),
      ]);

    expect(await ModelRegistry.getModelsForProvider('openai', undefined, 'old-key'))
      .toEqual([model('openai', 'old')]);
    expect(await ModelRegistry.getModelsForProvider('openai', undefined, 'new-key'))
      .toEqual([model('openai', 'new')]);
    expect(fetchFresh).toHaveBeenCalledTimes(2);
  });

  describe('announcing a changed list', () => {
    let seen: string[];
    let stopListening: () => void;

    beforeEach(() => {
      seen = [];
      stopListening = ModelRegistry.onCatalogChanged((provider) => seen.push(provider));
    });

    afterEach(() => {
      stopListening();
    });

    // A cold read, then a second read after the cache expired. The second read
    // serves the old list and refreshes in the background.
    async function readThenRefresh(refreshed: AIModel[]): Promise<AIModel[]> {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
      vi.spyOn(registryInternals, 'fetchFreshModels')
        .mockResolvedValueOnce([model('openai', 'gpt-6')])
        .mockResolvedValueOnce(refreshed);

      await ModelRegistry.getModelsForProvider('openai', undefined, 'key');
      expect(seen).toEqual([]);

      vi.advanceTimersByTime(60 * 60 * 1000);
      return ModelRegistry.getModelsForProvider('openai', undefined, 'key', undefined, { awaitRefresh: true });
    }

    it('announces once when a background refresh changes the list', async () => {
      const refreshed = await readThenRefresh([model('openai', 'gpt-6'), model('openai', 'gpt-7')]);

      expect(refreshed.map((m) => m.id)).toEqual(['openai:gpt-6', 'openai:gpt-7']);
      expect(seen).toEqual(['openai']);
      // The cache already holds the new list when the announcement goes out.
      expect(ModelRegistry.getCachedModels('openai')).toEqual(refreshed);
    });

    it.each([
      ['a renamed model', [{ ...model('openai', 'gpt-6'), name: 'GPT 6 (new name)' }]],
      ['a model that is no longer offered', [{ ...model('openai', 'gpt-6'), unavailable: true }]],
      ['a model that left the list', [model('openai', 'gpt-5')]],
    ])('announces for %s', async (_label, refreshed) => {
      await readThenRefresh(refreshed);

      expect(seen).toEqual(['openai']);
    });

    it('does not announce when the refreshed list shows the same rows', async () => {
      // New row objects, and a field that the picker does not show.
      await readThenRefresh([{ ...model('openai', 'gpt-6'), maxTokens: 400_000 }]);

      expect(seen).toEqual([]);
    });

    it('does not announce when a newer clear made the refresh obsolete', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
      let resolveRefresh!: (models: AIModel[]) => void;
      const pendingRefresh = new Promise<AIModel[]>((resolve) => {
        resolveRefresh = resolve;
      });
      vi.spyOn(registryInternals, 'fetchFreshModels')
        .mockResolvedValueOnce([model('openai', 'gpt-6')])
        .mockReturnValueOnce(pendingRefresh);

      await ModelRegistry.getModelsForProvider('openai', undefined, 'key');
      vi.advanceTimersByTime(60 * 60 * 1000);
      await ModelRegistry.getModelsForProvider('openai', undefined, 'key');
      ModelRegistry.clearCache('openai');
      resolveRefresh([model('openai', 'gpt-6'), model('openai', 'gpt-7')]);
      await pendingRefresh;
      await Promise.resolve();
      await Promise.resolve();

      expect(seen).toEqual([]);
      expect(ModelRegistry.getCachedModels('openai')).toBeUndefined();
    });

    it('announceCatalogChanged tells the listeners and keeps the cache, and notifyCatalogChanged still clears it', async () => {
      const fetchFresh = vi.spyOn(registryInternals, 'fetchFreshModels')
        .mockResolvedValue([model('openai', 'gpt-6')]);
      await ModelRegistry.getModelsForProvider('openai', undefined, 'key');

      ModelRegistry.announceCatalogChanged('openai');

      expect(seen).toEqual(['openai']);
      expect(ModelRegistry.getCachedModels('openai')).toEqual([model('openai', 'gpt-6')]);
      await ModelRegistry.getModelsForProvider('openai', undefined, 'key');
      expect(fetchFresh).toHaveBeenCalledTimes(1);

      // Copilot relies on the older method: its old rows sit in the cache.
      ModelRegistry.notifyCatalogChanged('openai');

      expect(seen).toEqual(['openai', 'openai']);
      expect(ModelRegistry.getCachedModels('openai')).toBeUndefined();
    });
  });
});

describe('ModelRegistry effort levels', () => {
  afterEach(() => {
    resetModelEffortLevelsForTests();
  });

  it.each(['claude-code', 'claude-code-cli', 'openai-codex'] as const)(
    'registers the effort levels that the %s catalog reports',
    async (provider) => {
      vi.spyOn(registryInternals, 'fetchFreshModels').mockResolvedValue([
        { id: `${provider}:opus`, name: 'Opus', provider, effortLevels: ['low', 'high'] },
      ]);

      await ModelRegistry.getModelsForProvider(provider, undefined);

      expect(getAvailableEffortLevels(`${provider}:opus`).map((level) => level.key)).toEqual(['low', 'high']);
    },
  );

  it('registers nothing for a provider outside the Claude family and Codex', async () => {
    vi.spyOn(registryInternals, 'fetchFreshModels').mockResolvedValue([
      { id: 'openai:gpt-6', name: 'GPT 6', provider: 'openai', effortLevels: ['low', 'high'] },
    ]);

    await ModelRegistry.getModelsForProvider('openai', undefined, 'key');

    expect(getRegisteredEffortLevels('openai:gpt-6')).toEqual([]);
  });
});

describe('ModelRegistry LM Studio default URL', () => {
  // Model discovery must probe the same server the provider connects to when
  // the user never edited the URL (the provider defaults to 8234).
  it('discovers models at the provider default URL when no URL is saved', async () => {
    const getModels = vi.spyOn(LMStudioProvider, 'getModels').mockResolvedValue([]);

    await ModelRegistry.getModelsForProvider('lmstudio', undefined, undefined, undefined);

    expect(getModels).toHaveBeenCalledWith('http://127.0.0.1:8234');
  });
});

describe('ModelRegistry Claude Chat catalog', () => {
  // `ClaudeProvider.getModels` waits for the API, so the registry must wait for it
  // too, and it must hand over the key from settings.
  it('waits for the API list, passes the key, and keeps the latest model of each kind', async () => {
    const { ClaudeProvider } = await import('../providers/ClaudeProvider');
    const row = (id: string): AIModel => ({ id: `claude:${id}`, name: id, provider: 'claude' });
    const getModels = vi.spyOn(ClaudeProvider, 'getModels').mockResolvedValue([
      row('claude-opus-4-1-20250805'),
      row('claude-opus-4-5-20251101'),
      row('claude-sonnet-4-5-20250929'),
    ]);

    const rows = await ModelRegistry.getModelsForProvider('claude', undefined, 'sk-ant-test');

    expect(getModels).toHaveBeenCalledExactlyOnceWith('sk-ant-test');
    expect(rows.map((model) => model.id)).toEqual(['claude:claude-opus-4-5-20251101', 'claude:claude-sonnet-4-5-20250929']);
  });
});

describe('Gemini catalog', () => {
  // Gemini runs only on the Antigravity CLI: without agy there is nothing to offer.
  it('lists no Gemini models when the Antigravity CLI is not installed', async () => {
    const { GeminiCodingAgentProvider } = await import('../providers/GeminiCodingAgentProvider');
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue(null);

    expect(await GeminiCodingAgentProvider.getModels()).toEqual([]);
  });
});
