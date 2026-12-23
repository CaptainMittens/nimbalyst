// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentProviderContribution, ExtensionManifest } from '@nimbalyst/extension-sdk';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import {
  recordReportedList,
  resetDetectedModelCatalogForTests,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import type { AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { getAgentProviderRegistry } from '../../../extensions/AgentProviderRegistry';
import { getProviderCredentials } from '../../credentials/providerCredentials';
import { listEnabledModels, readKnownProviderModels, readProviderModels } from '../enabledModelCatalog';
import { resolveModelForRun } from '../resolveModelForRun';

// Grok Build, Cursor Agent and Antigravity ask the machine whether their tool is installed,
// unless the settings say so. No provider in these tests leaves its setting open.
vi.mock('../headlessAgentAvailability', () => ({ isHeadlessAgentAvailable: () => false }));

/**
 * The registry keeps one cache slot per provider and serves it only to a read with an equal
 * key and base URL. A read of one provider that passes another key replaces the slot of the
 * pickers, and the next picker read asks the vendor again. These tests use the real registry
 * and replace only the vendor fetch, so they count the questions that reach the vendor.
 */
const globalKeys = { anthropic: 'sk-ant-global', openai: 'sk-openai-global' };

/**
 * The vendor fetch of the registry takes the provider, workspace, key and base URL. The
 * method is private, so the test names its shape here.
 */
type VendorFetch = (provider: string, ...rest: unknown[]) => Promise<unknown[]>;

const vendor = vi.fn(async (provider: string, ..._rest: unknown[]) => [
  { id: `${provider}:model`, name: 'Model', provider },
]);

beforeEach(() => {
  // A reset, not a clear: a test can make the vendor never answer, and the next test must not inherit that.
  vendor.mockReset();
  ModelRegistry.clearCache();
  vi.spyOn(ModelRegistry as unknown as { fetchFreshModels: VendorFetch }, 'fetchFreshModels')
    .mockImplementation(vendor);
});

afterEach(() => {
  vi.restoreAllMocks();
  ModelRegistry.clearCache();
});

// The registry adds a callback of its own as the last argument, which is not part of the question.
const asked = (provider: string) => vendor.mock.calls.filter(([name]) => name === provider).map(call => call.slice(0, 4));

interface PickerCase {
  name: string;
  provider: AIProviderType;
  providerSettings: Record<string, unknown>;
  workspacePath?: string;
  /** What the picker passes to the vendor fetch: provider, workspace, key, base URL. */
  fetched: [string, string | undefined, string | undefined, string | undefined];
}

// Claude Chat and OpenAI have a global key. A project key can replace it in the key of a run.
// LM Studio, an OpenAI-compatible endpoint and Antigravity have no key in the picker's read,
// and the key of a run is the text "not-required" for all three.
const CASES: PickerCase[] = [
  {
    name: 'Claude Chat',
    provider: 'claude',
    providerSettings: { claude: { enabled: true } },
    fetched: ['claude', undefined, 'sk-ant-global', undefined],
  },
  {
    name: 'OpenAI',
    provider: 'openai',
    providerSettings: { openai: { enabled: true } },
    fetched: ['openai', undefined, 'sk-openai-global', undefined],
  },
  {
    name: 'LM Studio with a base URL',
    provider: 'lmstudio',
    providerSettings: { lmstudio: { enabled: true, baseUrl: 'http://127.0.0.1:9999' } },
    fetched: ['lmstudio', undefined, undefined, 'http://127.0.0.1:9999'],
  },
  {
    name: 'LM Studio with no base URL',
    provider: 'lmstudio',
    providerSettings: { lmstudio: { enabled: true } },
    fetched: ['lmstudio', undefined, undefined, 'http://127.0.0.1:8234'],
  },
  {
    name: 'an OpenAI-compatible endpoint',
    provider: 'openai-compatible',
    providerSettings: { 'openai-compatible': { enabled: true } },
    fetched: ['openai-compatible', undefined, undefined, undefined],
  },
  {
    name: 'Antigravity',
    provider: 'antigravity-gemini-agent',
    providerSettings: { 'antigravity-gemini-agent': { enabled: true } },
    fetched: ['antigravity-gemini-agent', undefined, undefined, undefined],
  },
  {
    name: 'OpenCode in a project',
    provider: 'opencode',
    providerSettings: { opencode: { enabled: true } },
    workspacePath: '/project',
    fetched: ['opencode', '/project', undefined, undefined],
  },
];

describe('readProviderModels', () => {
  it.each(CASES)(
    'asks the vendor once for $name when a picker read, this read and a picker read follow in turn',
    async ({ provider, providerSettings, workspacePath, fetched }) => {
      const pick = () => listEnabledModels({ providerSettings, apiKeys: globalKeys, workspacePath });

      await pick();
      const models = await readProviderModels({ provider, providerSettings, apiKeys: globalKeys, workspacePath });
      await pick();

      expect(models.map(model => model.id)).toEqual([`${provider}:model`]);
      expect(asked(provider)).toEqual([fetched]);
    },
  );

  it('reads a provider that the settings turn off, because a lookup of a model id needs every provider', async () => {
    const models = await readProviderModels({
      provider: 'openai',
      providerSettings: { openai: { enabled: false } },
      apiKeys: globalKeys,
    });

    expect(models.map(model => model.id)).toEqual(['openai:model']);
    expect(asked('openai')).toEqual([['openai', undefined, 'sk-openai-global', undefined]]);
  });

  it('reads only the provider that it is given', async () => {
    await readProviderModels({
      provider: 'claude',
      providerSettings: { claude: { enabled: true }, openai: { enabled: true } },
      apiKeys: globalKeys,
    });

    expect(vendor.mock.calls.map(([name]) => name)).toEqual(['claude']);
  });
});

/**
 * A message must not wait for a model check. This read serves what the app knows now: the list
 * of the last picker read, else the saved or built-in list. It never starts a vendor read.
 */
describe('readKnownProviderModels', () => {
  /**
   * The result of the read, or 'waited' when it has not come back after two seconds. The vendor
   * never answers in these tests, so a read that waits for it never comes back. The limit is
   * long because the first read of a provider loads its module, and that is slow on a busy machine.
   */
  const comesBackAtOnce = (read: Promise<unknown>) =>
    Promise.race([read, new Promise(resolve => setTimeout(() => resolve('waited'), 2000))]);

  afterEach(() => {
    resetDetectedModelCatalogForTests();
  });

  it('serves the list of the last picker read and asks the vendor no more', async () => {
    const providerSettings = { openai: { enabled: true } };
    await listEnabledModels({ providerSettings, apiKeys: globalKeys });

    const models = await readKnownProviderModels({ provider: 'openai', providerSettings, apiKeys: globalKeys });

    expect(models.map(model => model.id)).toEqual(['openai:model']);
    expect(asked('openai')).toHaveLength(1);
  });

  it.each(CASES)(
    'comes back at once for $name when nothing is cached and the vendor never answers',
    async ({ provider, providerSettings, workspacePath }) => {
      vendor.mockImplementation(() => new Promise(() => undefined));

      const read = readKnownProviderModels({ provider, providerSettings, apiKeys: globalKeys, workspacePath });

      expect(await comesBackAtOnce(read)).not.toBe('waited');
      expect(asked(provider)).toEqual([]);
    },
  );

  it('gives a provider with built-in sizes those sizes when nothing is cached', async () => {
    vendor.mockImplementation(() => new Promise(() => undefined));

    const models = await readKnownProviderModels({
      provider: 'claude',
      providerSettings: { claude: { enabled: true } },
      apiKeys: globalKeys,
    });

    expect(models.length).toBeGreaterThan(0);
    expect(models.every(model => model.provider === 'claude' && model.contextWindow! > 0)).toBe(true);
  });

  it('gives Codex the fast flag and the size from its saved list when nothing is cached', async () => {
    vendor.mockImplementation(() => new Promise(() => undefined));
    recordReportedList(
      'openai-codex',
      [{ rowId: 'openai-codex:gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', supportsCodexFast: true }],
      { cacheKey: 'key', persist: false },
    );

    const models = await readKnownProviderModels({
      provider: 'openai-codex',
      providerSettings: { 'openai-codex': { enabled: true } },
      apiKeys: globalKeys,
    });

    expect(models.map(model => [model.id, model.supportsCodexFast, model.contextWindow]))
      .toEqual([['openai-codex:gpt-6.2-sol', true, 500000]]);
    expect(asked('openai-codex')).toEqual([]);
  });

  it('keeps the normal read for the Claude family, which never waits for a check', async () => {
    const models = await readKnownProviderModels({
      provider: 'claude-code',
      providerSettings: {},
      apiKeys: globalKeys,
      workspacePath: '/project',
    });

    expect(models.map(model => model.id)).toEqual(['claude-code:model']);
    expect(asked('claude-code')).toEqual([['claude-code', '/project', undefined, undefined]]);
  });
});

describe('resolveModelForRun', () => {
  const run = (provider: AIProviderType, model: string, runKey: (workspacePath?: string) => string | undefined) =>
    resolveModelForRun({
      getNormalizedProviderSettings: () => ({ [provider]: { enabled: true } }),
      getApiKeyForProvider: (_provider, workspacePath) => runKey(workspacePath),
    }, provider, model, '/project');

  beforeEach(() => {
    vi.spyOn(getProviderCredentials(), 'availableKeys').mockReturnValue(globalKeys);
    vendor.mockImplementation(async (provider: string) => [{ id: `${provider}:gpt-6-sol`, name: 'Sol', provider }]);
  });

  // Codex looks up its run key under another name than the picker does, so the two keys differ.
  it('shares the list of the picker, so a run between two picker reads asks the vendor once', async () => {
    const pick = () => listEnabledModels({ providerSettings: { 'openai-codex': { enabled: true } }, apiKeys: globalKeys });

    await pick();
    const resolved = await run('openai-codex', 'openai-codex:gpt-sol', () => undefined);
    await pick();

    expect(resolved).toBe('openai-codex:gpt-6-sol');
    expect(asked('openai-codex')).toHaveLength(1);
  });

  it('keeps the key of the project, because that account can offer other models', async () => {
    const resolved = await run('openai', 'openai:gpt-sol', workspacePath => (workspacePath ? 'sk-project' : 'sk-openai-global'));

    expect(resolved).toBe('openai:gpt-6-sol');
    expect(asked('openai')).toEqual([['openai', '/project', 'sk-project', undefined]]);
  });
});

/**
 * An extension agent that lists its own models (`dynamic`) gets its picker rows from the list
 * that the catalog detected. The registry and the catalog are the real ones.
 */
describe('listEnabledModels with an extension agent', () => {
  const register = (contribution: Record<string, unknown>) =>
    getAgentProviderRegistry().register({
      extensionId: 'com.acme.agents',
      contributionId: 'acme-agent',
      manifest: { id: 'com.acme.agents', version: '1.0.0' } as unknown as ExtensionManifest,
      contribution: {
        id: 'acme-agent',
        displayName: 'Acme Agent',
        modelDiscovery: 'dynamic',
        models: [],
        ...contribution,
      } as unknown as AiAgentProviderContribution,
      backendModuleId: 'acme-server',
      extensionPath: '/extensions/acme',
      status: 'active',
    });

  const agentRows = async () => {
    const { models } = await listEnabledModels({ providerSettings: {}, apiKeys: {} });
    // The registry types only the built-in provider ids. An extension id is valid at runtime.
    return models.filter(model => (model.provider as string) === 'acme-agent').map(({ id, name }) => ({ id, name }));
  };

  afterEach(() => {
    getAgentProviderRegistry().__resetForTests();
    resetDetectedModelCatalogForTests();
  });

  it('lists the detected models of a dynamic agent, not its manifest models', async () => {
    register({ models: [{ id: 'acme-agent:manifest', name: 'From the manifest' }] });
    recordReportedList(
      'acme-agent',
      [{ rowId: 'acme-agent:live', model: 'live', displayName: 'Live' }],
      { cacheKey: 'com.acme.agents@1.0.0', persist: false }
    );

    expect(await agentRows()).toEqual([{ id: 'acme-agent:live', name: 'Live' }]);
  });

  it('lists the manifest models of a dynamic agent before its first check, and one default row when it has none', async () => {
    register({ models: [{ id: 'acme-agent:manifest', name: 'From the manifest' }] });
    expect(await agentRows()).toEqual([{ id: 'acme-agent:manifest', name: 'From the manifest' }]);

    register({ models: [] });
    expect(await agentRows()).toEqual([{ id: 'acme-agent:default', name: 'Acme Agent (default)' }]);
  });

  it('lists the manifest models of a static agent, although the catalog holds a list under its id', async () => {
    register({ modelDiscovery: 'static', models: [{ id: 'acme-agent:manifest', name: 'From the manifest' }] });
    recordReportedList(
      'acme-agent',
      [{ rowId: 'acme-agent:live', model: 'live', displayName: 'Live' }],
      { cacheKey: 'com.acme.agents@1.0.0', persist: false }
    );

    expect(await agentRows()).toEqual([{ id: 'acme-agent:manifest', name: 'From the manifest' }]);
  });
});
