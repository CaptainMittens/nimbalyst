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
import os from 'os';
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';

import { getAvailableEffortLevels, getRegisteredEffortLevels, resetModelEffortLevelsForTests } from '../effortLevels';
import { ModelRegistry } from '../ModelRegistry';
import { CLAUDE_MODELS, OPENAI_MODELS } from '../../modelConstants';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  recordReportedList,
  registerDetectionSource,
  requestExplicitCheck,
  resetDetectedModelCatalogForTests,
  runDetection,
} from '../modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord, FirstSeenRecord, SavedModelList, SavedModelScan } from '../modelCatalog/types';
import { BaseAgentProvider } from '../providers/BaseAgentProvider';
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
  ModelRegistry.resetClaudeScansForTests();
  resetDetectedModelCatalogForTests();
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

  // "Check now" clears the cache, and only a Settings scan can measure a window again.
  it('keeps the scan results when a check clears the cache, for the same key only', async () => {
    const local = { ...model('claude', 'claude-mythos-api'), contextWindow: 200_000 };
    vi.spyOn(registryInternals, 'fetchFreshModels').mockResolvedValue([local]);
    const read = (key: string) => ModelRegistry.getModelsForProvider('claude', undefined, key);
    const scanned = await ModelRegistry.getModelsForProvider('claude', undefined, 'key', undefined, {
      discoverClaude: async () => [{ ...local, contextWindow: 1_000_000 }],
    });
    expect(scanned[0].contextWindow).toBe(1_000_000);

    ModelRegistry.clearCache('claude');
    expect(await read('key')).toEqual(scanned);
    ModelRegistry.clearCache();
    expect(await read('key')).toEqual(scanned);
    expect(await read('other-key')).toEqual([local]);
  });

  it('keeps the results of a scan when the cache is cleared and read again during the scan', async () => {
    const local = { ...model('claude', 'claude-mythos-api'), contextWindow: 200_000 };
    vi.spyOn(registryInternals, 'fetchFreshModels').mockResolvedValue([local]);
    const read = () => ModelRegistry.getModelsForProvider('claude', undefined, 'key');
    let finishScan!: (models: AIModel[]) => void;
    const discoverClaude = vi.fn(() => new Promise<AIModel[]>(resolve => { finishScan = resolve; }));
    const scan = ModelRegistry.getModelsForProvider('claude', undefined, 'key', undefined, { discoverClaude });
    await vi.waitFor(() => expect(discoverClaude).toHaveBeenCalled());

    ModelRegistry.clearCache('claude');
    expect(await read()).toEqual([local]);
    finishScan([{ ...local, contextWindow: 1_000_000 }]);

    const scanned = await scan;
    expect(await read()).toEqual(scanned);
    expect((await read())[0].contextWindow).toBe(1_000_000);
  });

  describe('a Settings scan beside a detected Claude Agent list', () => {
    const used: string[] = [];
    const records: DetectedModelRecord[] = [
      { rowId: 'claude-code:opus', model: 'opus', displayName: 'Opus 9', resolvedModel: 'claude-opus-9' },
      { rowId: 'claude-code:claude-mythos-5-2', model: 'claude-mythos-5-2', displayName: 'Mythos 5.2' },
    ];
    const scanned = ['claude-opus-9', 'claude-mythos-5-2', 'claude-only-in-scan'].map(id => model('claude-code', `custom/${id}`));
    const read = (path = '/a') => ModelRegistry.getModelsForProvider('claude-code', path);
    const savedScans = new Map<string, SavedModelScan>();
    const start = () => {
      ModelRegistry.clearCache();
      ModelRegistry.resetClaudeScansForTests();
      configureDetectedModelCatalog({
        persistence: {
          loadAll: () => ({ lists: [], firstSeen: [] }), saveList: vi.fn(), saveFirstSeen: vi.fn(),
          loadScans: () => [...savedScans.values()], saveScan: scan => { savedScans.set(scan.scope, scan); },
        },
        getRetainedModelIds: () => used,
        isAutoCheckEnabled: () => false,
        onNewModels: vi.fn(), onListChanged: vi.fn(), onStatusChanged: vi.fn(),
      });
    };

    beforeEach(() => {
      used.length = 0;
      savedScans.clear();
      start();
      recordReportedList('claude-code', records, { cacheKey: 'k', persist: false });
    });

    afterEach(() => resetDetectedModelCatalogForTests());

    it('keeps a model that only the scan found, with its size, after a restart', async () => {
      const id = 'claude-code:custom/claude-only-in-scan';
      const scan = await ModelRegistry.getModelsForProvider('claude-code', '/a', undefined, undefined, {
        discoverClaude: async () => scanned,
        discoverClaudeWindows: async () => new Map([['claude-only-in-scan', 1_000_000]]),
      });
      const found = scan.find(row => row.id === id);
      expect(found).toMatchObject({ contextWindow: 1_000_000 });

      start();
      expect(await read()).toContainEqual(found);
      recordReportedList('claude-code', records, { cacheKey: 'k', persist: false });
      expect(await read()).toContainEqual(found);
      expect((await read('/b')).map(row => row.id)).not.toContain(id);

    });

    it('hides a scan once a check reads another login, also in the same run and after a failed check', async () => {
      const id = 'claude-code:custom/claude-only-in-scan';
      const ids = async () => (await read()).map(row => row.id);
      const check = (cacheKey: string, detect: () => Promise<DetectedModelRecord[]>) =>
        runDetection({ provider: 'claude-code', getCacheKey: () => cacheKey, detect }, undefined, { explicit: true });
      const offline = async () => { throw new Error('offline'); };
      const scan = (discoverClaude = async () => scanned) =>
        ModelRegistry.getModelsForProvider('claude-code', '/a', undefined, undefined, { discoverClaude });

      await scan();
      expect(await ids()).toContain(id);
      await check('other', async () => records);
      expect(await ids()).not.toContain(id);
      // A scan that fails under the new login does not take over the old rows.
      await scan(offline);
      expect(await ids()).not.toContain(id);

      // The check fails, but it did read which login it used.
      await check('third', offline);
      await scan();
      expect(await ids()).toContain(id);
      await check('fourth', async () => records);
      expect(await ids()).not.toContain(id);
    });

    it('keeps the newer of two scans when the older one ends last', async () => {
      let finishOld!: (models: AIModel[]) => void;
      const discoverOld = vi.fn(() => new Promise<AIModel[]>(resolve => { finishOld = resolve; }));
      const scan = (discoverClaude: () => Promise<AIModel[]>) =>
        ModelRegistry.getModelsForProvider('claude-code', '/a', undefined, undefined, { discoverClaude });
      const old = scan(discoverOld);
      await vi.waitFor(() => expect(discoverOld).toHaveBeenCalled());
      ModelRegistry.clearCache('claude-code');
      await scan(async () => [model('claude-code', 'custom/claude-newer')]);
      finishOld([model('claude-code', 'custom/claude-older')]);
      await old;

      const ids = (await read()).map(row => row.id);
      expect(ids).toContain('claude-code:custom/claude-newer');
      expect(ids).not.toContain('claude-code:custom/claude-older');
    });

    it('lists each model once and measures the detected rows that the variant tables lack', async () => {
      const discoverClaudeWindows = vi.fn(async () => new Map([['claude-mythos-5-2', 1_000_000], ['claude-only-in-scan', 200_000]]));
      const rows = await ModelRegistry.getModelsForProvider('claude-code', '/a', undefined, undefined, {
        discoverClaude: async () => scanned, discoverClaudeWindows,
      });

      const ids = rows.map(row => row.id);
      expect(ids).toContain('claude-code:custom/claude-only-in-scan');
      expect(ids).not.toContain('claude-code:custom/claude-opus-9');
      expect(ids).not.toContain('claude-code:custom/claude-mythos-5-2');
      expect(discoverClaudeWindows).toHaveBeenCalledWith(['claude-mythos-5-2', 'claude-only-in-scan']);
      expect(rows.find(row => row.id === 'claude-code:claude-mythos-5-2')).toMatchObject({ contextWindow: 1_000_000 });
    });

    // After a restart there is no scan, only the saved detected list.
    it('keeps a scanned row that the user uses, with no scan in this run', async () => {
      expect((await read()).map(row => row.id)).not.toContain('claude-code:custom/claude-opus-9');
      used.push('claude-code:custom/claude-opus-9');
      expect(await read()).toContainEqual(expect.objectContaining({
        id: 'claude-code:custom/claude-opus-9', name: 'Claude Agent · Opus 9', contextWindow: expect.any(Number),
      }));
    });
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
  it('waits for the API list, passes the key, and keeps every concrete version', async () => {
    const { ClaudeProvider } = await import('../providers/ClaudeProvider');
    const row = (id: string): AIModel => ({ id: `claude:${id}`, name: id, provider: 'claude' });
    const getModels = vi.spyOn(ClaudeProvider, 'getModels').mockResolvedValue([
      row('claude-opus-4-1-20250805'),
      row('claude-opus-4-5-20251101'),
      row('claude-sonnet-4-5-20250929'),
    ]);

    const rows = await ModelRegistry.getModelsForProvider('claude', undefined, 'sk-ant-test');

    expect(getModels).toHaveBeenCalledExactlyOnceWith('sk-ant-test');
    expect(rows.map((model) => model.id)).toEqual([
      'claude:claude-opus-4-1-20250805',
      'claude:claude-opus-4-5-20251101',
      'claude:claude-sonnet-4-5-20250929',
    ]);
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

describe('Copilot catalog', () => {
  const COPILOT_PATH = '/opt/homebrew/bin/copilot';
  const MODEL_SELECT = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gpt-6',
    options: [
      { value: 'gpt-6', name: 'GPT-6' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Anthropic' },
    ],
  };
  // What a `session/new` reply carries when Copilot lists its models.
  const REPLY = { sessionId: 's1', configOptions: [MODEL_SELECT] };
  const ids = (rows: AIModel[]) => rows.map((row) => row.id);
  const loadProvider = async () => (await import('../providers/CopilotCLIProvider')).CopilotCLIProvider;

  // The catalog comes from the host. A test host has none, so this gives it an in-memory store.
  function useCatalog() {
    const persistence = {
      loadAll: vi.fn(() => ({ lists: [] as SavedModelList[], firstSeen: [] as FirstSeenRecord[] })),
      saveList: vi.fn<(record: SavedModelList) => void>(),
      saveFirstSeen: vi.fn<(record: FirstSeenRecord) => void>(),
    };
    resetDetectedModelCatalogForTests();
    configureDetectedModelCatalog({
      persistence,
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => false,
      onNewModels: () => undefined,
      onListChanged: () => undefined,
      onStatusChanged: () => undefined,
    });
    return persistence;
  }

  afterEach(() => {
    resetDetectedModelCatalogForTests();
  });

  it('lists a reported Copilot model after the default row', async () => {
    useCatalog();
    recordReportedList(
      'copilot-cli',
      [{ rowId: 'copilot-cli:gpt-6', model: 'gpt-6', displayName: 'GPT-6' }],
      { cacheKey: COPILOT_PATH, persist: false },
    );

    const rows = await ModelRegistry.getModelsForProvider('copilot-cli', undefined);

    expect(ids(rows)).toEqual(['copilot-cli:default', 'copilot-cli:gpt-6']);
    expect(rows[1]).toMatchObject({ name: 'GPT-6', provider: 'copilot-cli' });
  });

  it('lists only the default row until a session has reported', async () => {
    useCatalog();

    expect(ids(await ModelRegistry.getModelsForProvider('copilot-cli', undefined))).toEqual(['copilot-cli:default']);
  });

  it('lists the default row once when the reported list carries it too', async () => {
    useCatalog();
    recordReportedList('copilot-cli', [
      { rowId: 'copilot-cli:default', model: 'default', displayName: 'Default' },
      { rowId: 'copilot-cli:gpt-6', model: 'gpt-6', displayName: 'GPT-6' },
    ], { cacheKey: COPILOT_PATH, persist: false });

    const rows = await ModelRegistry.getModelsForProvider('copilot-cli', undefined);

    expect(ids(rows)).toEqual(['copilot-cli:default', 'copilot-cli:gpt-6']);
    expect(rows[0].name).toBe('Copilot (default)');
  });

  it('saves the models of a session reply under the Copilot path and reports a change once', async () => {
    const persistence = useCatalog();
    const CopilotCLIProvider = await loadProvider();

    expect(CopilotCLIProvider.recordReportedModels(REPLY, COPILOT_PATH)).toBe(true);

    expect(persistence.saveList).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'copilot-cli',
      cacheKey: COPILOT_PATH,
      models: [
        { rowId: 'copilot-cli:gpt-6', model: 'gpt-6', displayName: 'GPT-6' },
        { rowId: 'copilot-cli:claude-opus-5-5', model: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', description: 'Anthropic' },
      ],
    }));
    expect(CopilotCLIProvider.recordReportedModels(REPLY, COPILOT_PATH)).toBe(false);
  });

  it('records nothing for a reply without a model list', async () => {
    const persistence = useCatalog();
    const CopilotCLIProvider = await loadProvider();

    expect(CopilotCLIProvider.recordReportedModels({ sessionId: 's1' }, COPILOT_PATH)).toBe(false);
    expect(CopilotCLIProvider.recordReportedModels(undefined, COPILOT_PATH)).toBe(false);

    expect(persistence.saveList).not.toHaveBeenCalled();
    expect(getCatalogState('copilot-cli').status).toMatchObject({ state: 'built-in', checkedAt: null });
  });

  it('counts a reply that lists no models as a failed report and keeps the list in use', async () => {
    useCatalog();
    const CopilotCLIProvider = await loadProvider();
    CopilotCLIProvider.recordReportedModels(REPLY, COPILOT_PATH);
    const noModels = { sessionId: 's2', configOptions: [{ ...MODEL_SELECT, options: [] }] };

    expect(CopilotCLIProvider.recordReportedModels(noModels, COPILOT_PATH)).toBe(false);

    const { models, status } = getCatalogState('copilot-cli');
    expect(models?.map((record) => record.rowId)).toEqual(['copilot-cli:gpt-6', 'copilot-cli:claude-opus-5-5']);
    expect(status.state).toBe('check-failed');
  });

  it('turns the reply of a new session into menu rows and tells the open menus', async () => {
    const persistence = useCatalog();
    const CopilotCLIProvider = await loadProvider();
    const protocol = {
      setCopilotPath: vi.fn(),
      setProcessEnv: vi.fn(),
      createSession: vi.fn().mockResolvedValue({ id: 's1', platform: 'copilot-acp', raw: { result: REPLY } }),
      sendMessage: async function* () {
        yield { type: 'complete', content: 'done', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
      },
      destroy: vi.fn(),
    };
    vi.spyOn(CopilotCLIProvider as unknown as { isCopilotInstalled: () => boolean }, 'isCopilotInstalled').mockReturnValue(true);
    CopilotCLIProvider.setCopilotPathLoader(() => COPILOT_PATH);
    // Copilot runs only in a project that allows edits. The test setup resets this before each test.
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' }));
    const seen: string[] = [];
    const stopListening = ModelRegistry.onCatalogChanged((provider) => seen.push(provider));
    try {
      // A menu read before any session caches the default row alone.
      expect(ids(await ModelRegistry.getModelsForProvider('copilot-cli', undefined))).toEqual(['copilot-cli:default']);

      const provider = new CopilotCLIProvider({ protocol: protocol as never });
      const chunks = [];
      for await (const chunk of provider.sendMessage('hello', undefined, undefined, [], os.tmpdir())) {
        chunks.push(chunk);
      }
      // The turn ran to its end: a start-up error would end it before the session exists.
      expect(chunks).toEqual([expect.objectContaining({ type: 'complete' })]);

      await vi.waitFor(() => expect(seen).toEqual(['copilot-cli']));
      // The list is saved under the path that the protocol spawns.
      expect(protocol.setCopilotPath).toHaveBeenCalledWith(COPILOT_PATH);
      expect(persistence.saveList).toHaveBeenCalledWith(expect.objectContaining({ provider: 'copilot-cli', cacheKey: COPILOT_PATH }));
      // The announcement dropped the cached default row, so the next read has the models.
      expect(ids(await ModelRegistry.getModelsForProvider('copilot-cli', undefined))).toEqual([
        'copilot-cli:default',
        'copilot-cli:gpt-6',
        'copilot-cli:claude-opus-5-5',
      ]);
    } finally {
      stopListening();
      CopilotCLIProvider.setCopilotPathLoader(null);
    }
  });
});

describe('LM Studio catalog', () => {
  const BASE_URL = 'http://127.0.0.1:1234';
  const fetchMock = vi.fn();
  const saveList = vi.fn<(record: SavedModelList) => void>();
  const record = (id: string, displayName: string): DetectedModelRecord => ({ rowId: `lmstudio:${id}`, model: id, displayName });
  const row = (id: string, name: string): AIModel => ({ id: `lmstudio:${id}`, name, provider: 'lmstudio', maxTokens: 4096 });
  const savedList = (models: DetectedModelRecord[], cacheKey = BASE_URL): SavedModelList =>
    ({ version: 1, provider: 'lmstudio', cacheKey, refreshedAt: Date.now() - 1000, models });
  const saved = record('saved-model', 'Saved Model');
  const connectionRefused = () => new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });

  function configureCatalog(options: { lists?: SavedModelList[]; autoCheck?: boolean } = {}) {
    resetDetectedModelCatalogForTests();
    saveList.mockClear();
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: options.lists ?? [], firstSeen: [] }), saveList, saveFirstSeen: vi.fn() },
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => options.autoCheck ?? true,
      onNewModels: () => undefined,
      onListChanged: () => undefined,
      onStatusChanged: () => undefined,
    });
  }

  /** The server answers with these ids. */
  function serverLists(...ids: string[]) {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 }));
  }

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    configureCatalog();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetDetectedModelCatalogForTests();
  });

  it('lists what the server reports, in a fixed order, and saves the list under the base URL', async () => {
    serverLists('qwen2.5-7b-instruct-GGUF', 'llama-3-8b');

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([
      row('llama-3-8b', 'Llama 3 8b'),
      row('qwen2.5-7b-instruct-GGUF', 'Qwen2.5 7b Instruct'),
    ]);

    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/v1/models`);
    expect(saveList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: 'lmstudio',
      cacheKey: BASE_URL,
      models: [record('llama-3-8b', 'Llama 3 8b'), record('qwen2.5-7b-instruct-GGUF', 'Qwen2.5 7b Instruct')],
    }));
    expect(getCatalogState('lmstudio').status).toMatchObject({ state: 'up-to-date', origin: 'fresh', modelCount: 2 });
  });

  it('gives the list request 5 seconds', async () => {
    serverLists('llama-3-8b');
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await LMStudioProvider.getModels(BASE_URL);

    expect(timeout).toHaveBeenCalledExactlyOnceWith(5_000);
    expect(fetchMock.mock.calls[0][1].signal).toBe(timeout.mock.results[0].value);
  });

  it('keeps the saved list and sets the status when the call fails', async () => {
    configureCatalog({ lists: [savedList([saved])] });
    fetchMock.mockRejectedValue(connectionRefused());

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([row('saved-model', 'Saved Model')]);

    expect(getCatalogState('lmstudio').status).toMatchObject({ state: 'cannot-reach', origin: 'saved', message: 'Cannot reach LM Studio' });
    expect(saveList).not.toHaveBeenCalled();
  });

  it('lists no models when the call fails and nothing is saved', async () => {
    fetchMock.mockRejectedValue(connectionRefused());

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([]);

    expect(getCatalogState('lmstudio').status).toMatchObject({ state: 'cannot-reach', origin: 'built-in' });
  });

  it.each([
    ['a timeout', 'cannot-reach', 'LM Studio did not answer within 5 seconds',
      () => { fetchMock.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); }],
    ['an HTTP error', 'check-failed', 'LM Studio returned 500',
      () => { fetchMock.mockResolvedValue(new Response('no', { status: 500 })); }],
    ['a reply that is not a model list', 'check-failed', 'LM Studio returned a model list that the app cannot read',
      () => { fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'no' }), { status: 200 })); }],
    ['a list with no models', 'check-failed', 'The tool listed no models',
      () => { serverLists(); }],
  ])('keeps the saved list and reports %s', async (_label, state, message, failWith) => {
    configureCatalog({ lists: [savedList([saved])] });
    failWith();

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([row('saved-model', 'Saved Model')]);

    expect(getCatalogState('lmstudio').status).toMatchObject({ state, message });
    expect(saveList).not.toHaveBeenCalled();
  });

  it('does not serve a list that another URL saved after a failed check', async () => {
    configureCatalog({ lists: [savedList([saved], 'http://127.0.0.1:8234')] });
    fetchMock.mockRejectedValue(connectionRefused());

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([]);
  });

  it('counts the same models in another order as no change', async () => {
    serverLists('model-b', 'model-a');
    await LMStudioProvider.getModels(BASE_URL);
    serverLists('model-a', 'model-b');

    const rows = await LMStudioProvider.getModels(BASE_URL);

    expect(rows.map((model) => model.id)).toEqual(['lmstudio:model-a', 'lmstudio:model-b']);
    expect(saveList).toHaveBeenCalledOnce();
  });

  it('calls the server with auto-check off only after a click', async () => {
    configureCatalog({ autoCheck: false });
    serverLists('llama-3-8b');

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    requestExplicitCheck('lmstudio');

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([row('llama-3-8b', 'Llama 3 8b')]);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('gives a loaded model the context size it runs with, and leaves the size of the others unknown', async () => {
    // The shape of `GET /api/v1/models` in the LM Studio docs.
    const native = { models: [
      { key: 'google/gemma-4', max_context_length: 262144, loaded_instances: [{ id: 'gemma-long', config: { context_length: 32768 } }] },
      { key: 'deepseek-r1', max_context_length: 131072, loaded_instances: [] },
    ] };
    const listed = { data: [{ id: 'gemma-long' }, { id: 'google/gemma-4' }, { id: 'deepseek-r1' }] };
    fetchMock.mockImplementation(async (url: string) =>
      new Response(JSON.stringify(url === `${BASE_URL}/api/v1/models` ? native : listed), { status: 200 }));

    const sizes = (rows: AIModel[]) => Object.fromEntries(rows.map((model) => [model.id, model.contextWindow]));
    const expected = { 'lmstudio:gemma-long': 32768, 'lmstudio:google/gemma-4': 32768, 'lmstudio:deepseek-r1': undefined };

    expect(sizes(await LMStudioProvider.getModels(BASE_URL))).toEqual(expected);
    expect(sizes(LMStudioProvider.getKnownModels())).toEqual(expected);
  });

  it.each([
    ['fails', () => Promise.reject(connectionRefused())],
    ['answers with an error status', async () => new Response('no', { status: 404 })],
    ['answers with something else', async () => new Response(JSON.stringify({ models: [null, { loaded_instances: [{ id: 'llama-3-8b' }] }] }), { status: 200 })],
  ])('lists the models without sizes when the size request %s', async (_label, sizeReply) => {
    fetchMock.mockImplementation((url: string) => url.endsWith('/api/v1/models')
      ? sizeReply()
      : Promise.resolve(new Response(JSON.stringify({ data: [{ id: 'llama-3-8b' }] }), { status: 200 })));

    expect(await LMStudioProvider.getModels(BASE_URL)).toEqual([row('llama-3-8b', 'Llama 3 8b')]);
    expect(getCatalogState('lmstudio').status.state).toBe('up-to-date');
  });

  it('gives each of two addresses that are read at once its own list', async () => {
    const OTHER_URL = 'http://host.example:5678';
    fetchMock.mockImplementation(async (url: string) =>
      new Response(JSON.stringify({ data: [{ id: url.startsWith(OTHER_URL) ? 'model-b' : 'model-a' }] }), { status: 200 }));

    const [here, there] = await Promise.all([LMStudioProvider.getModels(BASE_URL), LMStudioProvider.getModels(OTHER_URL)]);

    expect(here.map((model) => model.id)).toEqual(['lmstudio:model-a']);
    expect(there.map((model) => model.id)).toEqual(['lmstudio:model-b']);
  });

  it('reads the URL that the registry passes', async () => {
    serverLists('llama-3-8b');

    const rows = await ModelRegistry.getModelsForProvider('lmstudio', undefined, undefined, 'http://host.example:5678');

    expect(fetchMock.mock.calls[0][0]).toBe('http://host.example:5678/v1/models');
    expect(rows).toEqual([row('llama-3-8b', 'Llama 3 8b')]);
    expect(saveList).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cacheKey: 'http://host.example:5678' }));
  });
});

describe('ModelRegistry.getKnownModels', () => {
  // A message must not wait for a model check. In each test the vendor and every check source
  // never answer, and the read must come back anyway, without asking either of them.
  const never = () => new Promise<never>(() => undefined);
  const detect = vi.fn(never);
  const fetchMock = vi.fn(never);
  const record = (rowId: string, extra: Partial<DetectedModelRecord> = {}): DetectedModelRecord =>
    ({ rowId, model: rowId.slice(rowId.indexOf(':') + 1), displayName: rowId, ...extra });
  const saveList = (provider: string, models: DetectedModelRecord[]) =>
    recordReportedList(provider, models, { cacheKey: 'key', persist: false });
  let fetchFresh: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    detect.mockClear();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    resetDetectedModelCatalogForTests();
    configureDetectedModelCatalog({
      persistence: { loadAll: () => ({ lists: [], firstSeen: [] }), saveList: () => undefined, saveFirstSeen: () => undefined },
      getRetainedModelIds: () => [],
      isAutoCheckEnabled: () => true,
      onNewModels: () => undefined,
      onListChanged: () => undefined,
      onStatusChanged: () => undefined,
    });
    for (const provider of ['claude', 'openai', 'openai-codex', 'lmstudio', 'grok-build']) {
      registerDetectionSource(provider, () => ({ provider, getCacheKey: () => 'key', detect }));
    }
    fetchFresh = vi.spyOn(registryInternals, 'fetchFreshModels').mockImplementation(never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetDetectedModelCatalogForTests();
  });

  const startedNothing = () => {
    expect(fetchFresh).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  };

  it('serves the list of the last read', async () => {
    const cached: AIModel[] = [{ id: 'grok-build:fast', name: 'Fast', provider: 'grok-build' }];
    fetchFresh.mockResolvedValueOnce(cached);
    await ModelRegistry.getModelsForProvider('grok-build', undefined);

    expect(await ModelRegistry.getKnownModels('grok-build')).toEqual(cached);
    expect(fetchFresh).toHaveBeenCalledOnce();
    expect(detect).not.toHaveBeenCalled();
  });

  it('gives Claude Chat the built-in list with its sizes when no list is saved', async () => {
    const rows = await ModelRegistry.getKnownModels('claude');

    expect(rows[0]).toMatchObject({
      id: `claude:${CLAUDE_MODELS[0].id}`,
      provider: 'claude',
      contextWindow: CLAUDE_MODELS[0].contextWindow,
    });
    expect(rows).toHaveLength(CLAUDE_MODELS.length);
    startedNothing();
  });

  it('gives Claude Chat the saved list, with the sizes of the built-in table and the newest sizes for an unknown model', async () => {
    const known = CLAUDE_MODELS[1];
    saveList('claude', [record(`claude:${known.id}`), record('claude:claude-unlisted-9')]);

    const rows = await ModelRegistry.getKnownModels('claude');

    expect(rows.map((row) => [row.id, row.contextWindow])).toEqual([
      [`claude:${known.id}`, known.contextWindow],
      ['claude:claude-unlisted-9', CLAUDE_MODELS[0].contextWindow],
    ]);
    startedNothing();
  });

  it('gives OpenAI the built-in list when no list is saved, and the saved list when one is', async () => {
    const builtIn = await ModelRegistry.getKnownModels('openai');
    expect(builtIn[0]).toMatchObject({ id: `openai:${OPENAI_MODELS[0].id}`, contextWindow: OPENAI_MODELS[0].contextWindow });

    saveList('openai', [record(`openai:${OPENAI_MODELS[1].id}`), record('openai:gpt-unlisted')]);
    const saved = await ModelRegistry.getKnownModels('openai');

    expect(saved.map((row) => [row.id, row.contextWindow])).toEqual([
      [`openai:${OPENAI_MODELS[1].id}`, OPENAI_MODELS[1].contextWindow],
      ['openai:gpt-unlisted', undefined],
    ]);
    startedNothing();
  });

  it('gives Codex the saved list with its fast flag and the built-in sizes', async () => {
    saveList('openai-codex', [
      record('openai-codex:gpt-6.2-sol', { supportsCodexFast: true }),
      record('openai-codex:gpt-6.2-astra'),
    ]);

    const rows = await ModelRegistry.getKnownModels('openai-codex');

    expect(rows.map((row) => [row.id, row.supportsCodexFast, row.contextWindow])).toEqual([
      ['openai-codex:gpt-6.2-sol', true, 500000],
      ['openai-codex:gpt-6.2-astra', undefined, 272000],
    ]);
    startedNothing();
  });

  it('gives Codex the built-in roster when no list is saved', async () => {
    const rows = await ModelRegistry.getKnownModels('openai-codex');

    expect(rows.find((row) => row.id === 'openai-codex:gpt-6.2-sol')).toMatchObject({ contextWindow: 500000 });
    expect(rows.some((row) => row.supportsCodexFast)).toBe(false);
    startedNothing();
  });

  it('gives LM Studio the saved list, and no rows when none is saved', async () => {
    expect(await ModelRegistry.getKnownModels('lmstudio')).toEqual([]);

    saveList('lmstudio', [record('lmstudio:llama-3-8b', { displayName: 'Llama 3 8b' })]);
    expect(await ModelRegistry.getKnownModels('lmstudio')).toEqual([
      { id: 'lmstudio:llama-3-8b', name: 'Llama 3 8b', provider: 'lmstudio', maxTokens: 4096 },
    ]);
    startedNothing();
  });

  it('gives the deprecated Codex ACP provider its own static list', async () => {
    const rows = await ModelRegistry.getKnownModels('openai-codex-acp');

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.provider === 'openai-codex-acp')).toBe(true);
    startedNothing();
  });

  it('gives no rows for a provider whose rows carry no sizes, and for an extension agent', async () => {
    saveList('grok-build', [record('grok-build:fast')]);

    expect(await ModelRegistry.getKnownModels('grok-build')).toEqual([]);
    expect(await ModelRegistry.getKnownModels('acme-agent' as AIProviderType)).toEqual([]);
    startedNothing();
  });

  it('gives no rows, and does not throw, when the provider cannot read its list', async () => {
    const { ClaudeProvider } = await import('../providers/ClaudeProvider');
    vi.spyOn(ClaudeProvider, 'getKnownModels').mockImplementation(() => { throw new Error('unreadable'); });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await ModelRegistry.getKnownModels('claude')).toEqual([]);
    expect(logged).toHaveBeenCalledOnce();
  });
});
