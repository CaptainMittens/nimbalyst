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
import { describe, expect, it, vi, afterEach } from 'vitest';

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

  it('scans only on request, keeps custom names and isolates live models by project and API key', async () => {
    const user = model('claude-code', 'custom/claude-mythos-5-2');
    const next = model('claude-code', 'custom/claude-mythos-next');
    const api = model('claude', 'claude-mythos-api');
    vi.spyOn(registryInternals, 'fetchFreshModels').mockImplementation(async provider =>
      provider === 'claude-code' ? [user, model(provider, 'opus')] : [model(provider, 'claude-opus')]);
    const discoverClaude = vi.fn(async (provider: AIProviderType) =>
      provider === 'claude' ? [api] : [{ ...user, name: 'SDK label' }, next, next]);
    const enabled = new Set<AIProviderType>(['claude', 'claude-code']);
    const read = () => ModelRegistry.getAllModels({ anthropic: 'first' }, '/a', enabled);
    expect(await read()).not.toContainEqual(next);
    const scanned = await ModelRegistry.getAllModels({ anthropic: 'first' }, '/a', enabled, { discoverClaude });
    expect(scanned.filter(m => m.id.includes('mythos'))).toEqual(expect.arrayContaining([user, next, api]));
    expect(scanned.filter(m => m.id.includes('mythos'))).toHaveLength(3);
    expect(await read()).toEqual(scanned);
    expect(discoverClaude).toHaveBeenCalledTimes(2);
    expect(await ModelRegistry.getModelsForProvider('claude-code', '/b')).not.toContainEqual(next);
    const onFallback = vi.fn();
    const retry = await ModelRegistry.getAllModels({ anthropic: 'first' }, '/a', enabled, {
      discoverClaude: vi.fn().mockRejectedValue(new Error('offline')), onFallback,
    });
    expect(retry).toEqual(scanned);
    expect(onFallback).toHaveBeenCalledWith('claude');
    expect(onFallback).toHaveBeenCalledWith('claude-code');
    expect(await ModelRegistry.getModelsForProvider('claude', '/a', 'second')).not.toContainEqual(api);
  });

  it('uses the Claude API limit on a matching model without replacing the local name', async () => {
    const local = { ...model('claude', 'claude-mythos-api'), name: 'Mythos', contextWindow: 200_000 };
    vi.spyOn(registryInternals, 'fetchFreshModels').mockResolvedValue([local]);
    const result = await ModelRegistry.getModelsForProvider('claude', '/a', 'key', undefined, {
      discoverClaude: async () => [{ ...local, name: 'remote', contextWindow: 1_000_000 }],
    });
    expect(result).toEqual([{ ...local, name: 'Mythos (1M)', contextWindow: 1_000_000 }]);
  });

  it('measures a configured-only Agent model, keeps its ID and reuses the window for the meter', async () => {
    const custom = { ...model('claude-code', 'custom/claude-mythos-5-2'), name: 'Mythos 5.2', contextWindow: 200_000 };
    const measured = { ...custom, name: 'Mythos 5.2 (1M)', contextWindow: 1_000_000 };
    let configured = [custom];
    vi.spyOn(registryInternals, 'fetchFreshModels').mockImplementation(async () => configured);
    const discoverClaudeWindows = vi.fn().mockResolvedValueOnce(new Map([['claude-mythos-5-2', 1_000_000]]))
      .mockResolvedValueOnce(new Map());
    const scan = () => ModelRegistry.getAllModels({}, '/a', new Set(['claude-code']), {
      discoverClaude: async () => [model('claude-code', 'custom/unrelated')],
      discoverClaudeWindows,
    });
    const read = (path = '/a') => ModelRegistry.getModelsForProvider('claude-code', path);
    expect(await read()).toEqual([custom]);
    expect(await scan()).toEqual([measured]);
    expect(discoverClaudeWindows).toHaveBeenCalledWith(['claude-mythos-5-2']);
    expect(await read()).toEqual([measured]);
    expect(await read('/b')).toEqual([custom]);
    expect(discoverClaudeWindows).toHaveBeenCalledOnce();
    expect(await scan()).toEqual([measured]);
    configured = [{ ...custom, name: 'My alias (1M)' }];
    expect(await read()).toEqual([{ ...measured, name: 'My alias (1M)' }]);
    configured = [];
    expect(await read()).toEqual([]);
  });

  it('forces a fresh Codex catalog on scan and keeps the last live rows on fallback', async () => {
    const { OpenAICodexProvider } = await import('../providers/OpenAICodexProvider');
    const live = [model('openai-codex', 'gpt-new')];
    const fetch = vi.spyOn(OpenAICodexProvider, 'getModels')
      .mockResolvedValueOnce([model('openai-codex', 'old')])
      .mockResolvedValueOnce(live)
      .mockImplementationOnce(async (_, deps) => {
        deps?.onCatalogUnavailable?.();
        return [model('openai-codex', 'fallback')];
      });
    const onFallback = vi.fn();
    await ModelRegistry.getModelsForProvider('openai-codex', undefined);
    const scan = () => ModelRegistry.getAllModels({}, undefined, new Set(['openai-codex']), {
      forceRefresh: true, onFallback,
    });
    expect(await scan()).toEqual(live);
    expect(await scan()).toEqual(live);
    expect(onFallback).toHaveBeenCalledWith('openai-codex');
    expect(fetch).toHaveBeenCalledTimes(3);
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

describe('Gemini catalog', () => {
  // Gemini runs only on the Antigravity CLI: without agy there is nothing to offer.
  it('lists no Gemini models when the Antigravity CLI is not installed', async () => {
    const { GeminiCodingAgentProvider } = await import('../providers/GeminiCodingAgentProvider');
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue(null);

    expect(await GeminiCodingAgentProvider.getModels()).toEqual([]);
  });
});
