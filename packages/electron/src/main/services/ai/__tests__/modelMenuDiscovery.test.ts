// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  windows.length = 0;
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
