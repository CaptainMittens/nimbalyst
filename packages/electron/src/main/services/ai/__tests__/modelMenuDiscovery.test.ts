// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveClaudeCodeModelVariant } from '@nimbalyst/runtime/ai/server/types';
import { discoverClaudeModels, discoverClaudeWindows } from '../claudeModelDiscovery';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));
vi.mock('../claudeCliEnvironment', () => ({ buildLayeredClaudeCliEnvironment: async () => ({ PATH: '/app' }) }));
vi.mock('@nimbalyst/runtime/electron/claudeCodeEnvironment', () => ({ resolveClaudeCodeExecutablePath: () => '/app/claude' }));

const { windows } = vi.hoisted(() => ({ windows: [] as Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows } }));
const { settingsSubscribers } = vi.hoisted(() => ({ settingsSubscribers: [] as Array<(key: string, value: unknown) => void> }));
vi.mock('../../SettingsService', () => ({
  getSettingsService: () => ({
    subscribe: (fn: (key: string, value: unknown) => void) => {
      settingsSubscribers.push(fn);
      return () => {};
    },
  }),
}));

import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { OpenAICodexACPProvider } from '@nimbalyst/runtime/ai/server/providers/OpenAICodexACPProvider';
import {
  MODEL_CATALOG_CHANGED_CHANNEL,
  MODEL_SOURCE_STATUS_CHANGED_CHANNEL,
  broadcastModelSourceStatusChanged,
  installModelCatalogBroadcast,
} from '../modelMenuDiscovery';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  windows.length = 0;
});

describe('Claude catalog probes', () => {
  it('reads every Anthropic SDK page with the configured API key, retaining individual versions', async () => {
    const fetch = vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      expect(new Headers(init?.headers).get('x-api-key')).toBe('test-key');
      const first = !url.searchParams.has('after_id');
      const id = first ? 'claude-mythos-a' : 'claude-mythos-b';
      return Response.json({
        data: [{ id, display_name: id, max_input_tokens: 100000, max_tokens: 8000 }],
        has_more: first, first_id: id, last_id: id,
      });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(discoverClaudeModels('claude')).rejects.toThrow('key missing');
    expect(fetch).not.toHaveBeenCalled();
    const models = await discoverClaudeModels('claude', 'test-key');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(models.map(m => m.id)).toEqual(['claude:claude-mythos-a', 'claude:claude-mythos-b']);
    expect(models[1]).toMatchObject({ contextWindow: 100000, maxTokens: 8000 });
  });

  it('uses a local summary for each exact model and closes probes even on a partial failure', async () => {
    const close = vi.fn();
    const getContextUsage = vi.fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ model: 'claude-mythos-5-2', rawMaxTokens: 1_000_000, maxTokens: 800_000 })
      .mockResolvedValueOnce({ model: 'different', rawMaxTokens: 1_000_000 })
      .mockResolvedValueOnce({ model: 'small', maxTokens: 200_000 });
    query.mockReturnValue({ getContextUsage, close });
    const windows = await discoverClaudeWindows(['failed', 'claude-mythos-5-2', 'unknown', 'small']);
    expect(windows).toEqual(new Map([['claude-mythos-5-2', 1_000_000], ['small', 200_000]]));
    expect(query).toHaveBeenCalledWith({ prompt: '', options: expect.objectContaining({
      model: 'claude-mythos-5-2', persistSession: false, tools: [], strictMcpConfig: true,
    }) });
    expect(getContextUsage).toHaveBeenCalledWith({ detail: 'summary' });
    expect(close).toHaveBeenCalledTimes(4);
  });

  it('preserves runnable SDK identifiers, skips known aliases and closes the probe on success or failure', async () => {
    const close = vi.fn();
    const supportedModels = vi.fn().mockResolvedValueOnce([
      { value: 'default' }, { value: 'opus', resolvedModel: 'claude-opus-5-5' },
      { value: 'claude-mythos-a', displayName: 'Mythos A' },
      { value: 'claude-mythos-b', displayName: 'Mythos B' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-next' },
    ]).mockRejectedValueOnce(new Error('not signed in'));
    query.mockReturnValue({ supportedModels, close });
    const models = await discoverClaudeModels('claude-code');
    expect(query).toHaveBeenCalledWith({
      prompt: '', options: expect.objectContaining({ tools: [], persistSession: false, strictMcpConfig: true }),
    });
    expect(models.map(m => resolveClaudeCodeModelVariant(m.id, 'opus'))).toEqual([
      'claude-mythos-a', 'claude-mythos-b', 'claude-sonnet-next',
    ]);
    await expect(discoverClaudeModels('claude-code')).rejects.toThrow('not signed in');
    expect(close).toHaveBeenCalledTimes(2);
  });
});

describe('installModelCatalogBroadcast', () => {
  it('tells every open window which provider catalog changed, once per change', () => {
    const live = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    const closed = { isDestroyed: () => true, webContents: { send: vi.fn() } };
    windows.push(live, closed);

    installModelCatalogBroadcast();
    installModelCatalogBroadcast();
    ModelRegistry.notifyCatalogChanged('antigravity-gemini-agent');

    expect(live.webContents.send).toHaveBeenCalledTimes(1);
    expect(live.webContents.send).toHaveBeenCalledWith(MODEL_CATALOG_CHANGED_CHANNEL, { provider: 'antigravity-gemini-agent' });
    expect(closed.webContents.send).not.toHaveBeenCalled();
  });
});

// A status change (a check started or ended) must not clear the model cache. A
// cleared cache makes the menus read again, a read can start a check, and a check
// changes the status. That cycle would never end.
describe('broadcastModelSourceStatusChanged', () => {
  it('tells every open window which provider changed, and leaves the model cache alone', () => {
    const live = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    const closed = { isDestroyed: () => true, webContents: { send: vi.fn() } };
    windows.push(live, closed);
    const clearCache = vi.spyOn(ModelRegistry, 'clearCache');
    const catalogChanges: string[] = [];
    const stopListening = ModelRegistry.onCatalogChanged((provider) => catalogChanges.push(provider));

    broadcastModelSourceStatusChanged('claude-code');
    stopListening();

    expect(live.webContents.send).toHaveBeenCalledTimes(1);
    expect(live.webContents.send).toHaveBeenCalledWith(MODEL_SOURCE_STATUS_CHANGED_CHANNEL, { provider: 'claude-code' });
    expect(closed.webContents.send).not.toHaveBeenCalled();
    expect(clearCache).not.toHaveBeenCalled();
    expect(catalogChanges).toEqual([]);
  });
});

// #1895: the Codex ACP menu lists what the adapter last reported. A change to
// its credential may change what it reports, so the list falls back to the
// built-in one until the next session reports. A write to the provider's own
// settings (hiding a model, an unchanged save) keeps the reported list.
describe('Codex ACP reported list and settings changes', () => {
  it('drops the reported list and announces it when the OpenAI key is written, and keeps it for provider settings writes', async () => {
    installModelCatalogBroadcast();
    expect(settingsSubscribers).toHaveLength(1);
    const notify = vi.spyOn(ModelRegistry, 'notifyCatalogChanged');
    const report = { currentModelId: 'gpt-5.3-codex', availableModels: [{ modelId: 'gpt-5.3-codex', name: 'gpt-5.3-codex' }] };

    OpenAICodexACPProvider.recordReportedModels(report);
    settingsSubscribers[0]('ai.provider.claude-code', {});
    expect((await OpenAICodexACPProvider.getModels()).map((m) => m.id)).toEqual(['openai-codex-acp:gpt-5.3-codex']);
    expect(notify).not.toHaveBeenCalled();

    settingsSubscribers[0]('ai.provider.openai-codex-acp', { enabled: true, hiddenModels: ['gpt-5.3-codex'] });
    expect((await OpenAICodexACPProvider.getModels()).map((m) => m.id)).toEqual(['openai-codex-acp:gpt-5.3-codex']);
    expect(notify).not.toHaveBeenCalled();

    settingsSubscribers[0]('ai.apiKey.openai', 'sk-new');
    expect((await OpenAICodexACPProvider.getModels()).map((m) => m.id)).toContain('openai-codex-acp:gpt-5.6-sol');
    expect(notify).toHaveBeenCalledWith('openai-codex-acp');
  });
});
