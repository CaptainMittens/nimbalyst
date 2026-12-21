// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentProviderContribution, ExtensionManifest } from '@nimbalyst/extension-sdk';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import {
  configureDetectedModelCatalog,
  getCatalogState,
  recordReportedList,
  registerDetectionSource,
  resetDetectedModelCatalogForTests,
  RUN_TIMEOUT_MS,
  runDetection,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import type { DetectedModelRecord, DetectionSource } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { LMSTUDIO_DEFAULT_BASE_URL } from '@nimbalyst/runtime/ai/server/providers/lmStudioDefaults';
import { SAVED_CREDENTIAL } from '../../../../shared/providerCredentials';
import type { SettingKey } from '../../../../shared/settings/keys';
import { getAgentProviderRegistry, type AgentProviderStatus } from '../../../extensions/AgentProviderRegistry';
import {
  checkNow,
  createModelChecksDeps,
  createSettingReader,
  installModelCheckTriggers,
  runStartupChecks,
  type ModelChecksDeps,
} from '../modelChecks';

/**
 * These tests run the real catalog. A fake vendor stands behind each provider,
 * so a test sees whether a check reached the vendor, which is what a user cares
 * about. A provider with a source is checked by the catalog. A provider without
 * one is checked through the registry, so its fake `refreshRegistryProvider`
 * does what a provider's model lookup does: it asks the catalog to run a check.
 */

let autoCheck = true;

beforeEach(() => {
  autoCheck = true;
  resetDetectedModelCatalogForTests();
  configureDetectedModelCatalog({
    persistence: { loadAll: () => ({ lists: [], firstSeen: [] }), saveList: vi.fn(), saveFirstSeen: vi.fn() },
    getRetainedModelIds: () => [],
    isAutoCheckEnabled: () => autoCheck,
    onNewModels: vi.fn(),
    onListChanged: vi.fn(),
    onStatusChanged: vi.fn(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetDetectedModelCatalogForTests();
});

// The deadline timers of the code under test never fire here, so one macrotask lets every pending promise step finish.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

type FakeVendor = DetectionSource & { detect: ReturnType<typeof vi.fn> };

function fakeVendor(provider: string): FakeVendor {
  const models: DetectedModelRecord[] = [{ rowId: `${provider}:m1`, model: 'm1', displayName: 'M1' }];
  return { provider, getCacheKey: () => 'key', detect: vi.fn(async () => models) };
}

/** Give a provider a source, as Claude Code does. */
function withSource(provider: string): FakeVendor {
  const vendor = fakeVendor(provider);
  registerDetectionSource(provider, () => vendor);
  return vendor;
}

function makeDeps(enabled: string[]) {
  const vendors = new Map<string, FakeVendor>();
  const vendorOf = (provider: string) => {
    if (!vendors.has(provider)) vendors.set(provider, fakeVendor(provider));
    return vendors.get(provider)!;
  };
  const deps = {
    enabledProviders: () => enabled,
    isAutoCheckEnabled: () => autoCheck,
    refreshRegistryProvider: vi.fn(async (provider: string) => {
      await runDetection(vendorOf(provider));
    }),
  } satisfies ModelChecksDeps;
  return { deps, vendorOf };
}

const refreshed = (deps: { refreshRegistryProvider: { mock: { calls: unknown[][] } } }) =>
  deps.refreshRegistryProvider.mock.calls.map(([provider]) => provider);

describe('runStartupChecks', () => {
  it('runs start-up checks one after another', async () => {
    const finishers: Array<() => void> = [];
    const started: string[] = [];
    const deps: ModelChecksDeps = {
      enabledProviders: () => ['openai', 'lmstudio', 'opencode'],
      isAutoCheckEnabled: () => true,
      refreshRegistryProvider: (provider) => {
        started.push(provider);
        return new Promise<void>((resolve) => finishers.push(resolve));
      },
    };

    const done = runStartupChecks(deps);
    await settle();
    expect(started).toEqual(['openai']);

    finishers[0]();
    await settle();
    expect(started).toEqual(['openai', 'lmstudio']);

    finishers[1]();
    await settle();
    finishers[2]();
    await done;
    expect(started).toEqual(['openai', 'lmstudio', 'opencode']);
  });

  it('skips start-up checks when auto-check is off', async () => {
    autoCheck = false;
    const claude = withSource('claude-code');
    const { deps, vendorOf } = makeDeps(['claude-code', 'openai']);

    await runStartupChecks(deps);

    expect(claude.detect).not.toHaveBeenCalled();
    expect(deps.refreshRegistryProvider).not.toHaveBeenCalled();
    expect(vendorOf('openai').detect).not.toHaveBeenCalled();
  });

  it('stops when auto-check is switched off while the loop runs', async () => {
    const { deps } = makeDeps(['openai', 'lmstudio']);
    deps.refreshRegistryProvider.mockImplementationOnce(async () => {
      autoCheck = false;
    });

    await runStartupChecks(deps);

    expect(refreshed(deps)).toEqual(['openai']);
  });

  it('checks a provider with a source through the catalog only, and a provider without one through the registry only', async () => {
    const claude = withSource('claude-code');
    const { deps, vendorOf } = makeDeps(['claude-code', 'openai']);

    await runStartupChecks(deps);

    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(refreshed(deps)).toEqual(['openai']);
    expect(vendorOf('openai').detect).toHaveBeenCalledTimes(1);
  });

  it('gives a provider that a menu load already checked no second check', async () => {
    recordReportedList('openai', [{ rowId: 'openai:m1', model: 'm1', displayName: 'M1' }], {
      cacheKey: 'key',
      persist: false,
    });
    const { deps } = makeDeps(['openai', 'lmstudio']);

    await runStartupChecks(deps);

    expect(refreshed(deps)).toEqual(['lmstudio']);
  });

  it('runs no check of its own for copilot-cli', async () => {
    const { deps } = makeDeps(['copilot-cli', 'openai']);

    await runStartupChecks(deps);
    await checkNow(deps, 'copilot-cli');

    expect(refreshed(deps)).toEqual(['openai']);
  });

  it('checks an extension provider only while it has a source', async () => {
    const { deps } = makeDeps(['acme.agent']);
    await runStartupChecks(deps);
    expect(deps.refreshRegistryProvider).not.toHaveBeenCalled();

    const extension = withSource('acme.agent');
    await runStartupChecks(deps);

    expect(extension.detect).toHaveBeenCalledTimes(1);
    expect(deps.refreshRegistryProvider).not.toHaveBeenCalled();
  });

  it('never rejects: a failure of the loop itself is logged with its message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deps: ModelChecksDeps = {
      enabledProviders: () => {
        throw new Error('the settings could not be read');
      },
      isAutoCheckEnabled: () => true,
      refreshRegistryProvider: vi.fn(async () => {}),
    };

    await expect(runStartupChecks(deps)).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('the settings could not be read'));
    expect(deps.refreshRegistryProvider).not.toHaveBeenCalled();
  });

  it('goes on to the next provider when the read of one fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { deps } = makeDeps(['openai', 'lmstudio']);
    deps.refreshRegistryProvider.mockImplementationOnce(async () => {
      throw new Error('the vendor refused');
    });

    await runStartupChecks(deps);

    expect(refreshed(deps)).toEqual(['openai', 'lmstudio']);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/openai.*the vendor refused/));
  });

  it('goes on to the next provider when a read does not end within the run limit of the catalog', async () => {
    // Only the timers of the limit are faked, so `settle` still works.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { deps } = makeDeps(['openai', 'lmstudio']);
    deps.refreshRegistryProvider.mockImplementationOnce(() => new Promise<void>(() => {}));

    const done = runStartupChecks(deps);
    await settle();
    expect(refreshed(deps)).toEqual(['openai']);

    // One millisecond before the limit the loop still waits. At the limit it goes on. So a
    // deadline that is shorter or longer than the limit of the catalog fails this test.
    await vi.advanceTimersByTimeAsync(RUN_TIMEOUT_MS - 1);
    expect(refreshed(deps)).toEqual(['openai']);

    await vi.advanceTimersByTimeAsync(1);
    expect(refreshed(deps)).toEqual(['openai', 'lmstudio']);
    await done;

    expect(log).toHaveBeenCalledWith(expect.stringContaining('openai'));
  });
});

describe('checkNow', () => {
  it('checks on a click even when auto-check is off, and returns statuses', async () => {
    autoCheck = false;
    const { deps, vendorOf } = makeDeps([]);

    const statuses = await checkNow(deps, 'openai');

    expect(vendorOf('openai').detect).toHaveBeenCalledTimes(1);
    expect(statuses).toContainEqual(expect.objectContaining({ provider: 'openai', origin: 'fresh', checking: false }));
  });

  it('checks a provider with a source through the catalog, even when auto-check is off', async () => {
    autoCheck = false;
    const claude = withSource('claude-code');
    const { deps } = makeDeps([]);

    const statuses = await checkNow(deps, 'claude-code');

    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(deps.refreshRegistryProvider).not.toHaveBeenCalled();
    expect(statuses).toContainEqual(expect.objectContaining({ provider: 'claude-code', origin: 'fresh' }));
  });

  it('checks every enabled provider when no provider is named', async () => {
    autoCheck = false;
    const claude = withSource('claude-code');
    const { deps, vendorOf } = makeDeps(['claude-code', 'openai']);

    await checkNow(deps);

    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(vendorOf('openai').detect).toHaveBeenCalledTimes(1);
  });
});

describe('installModelCheckTriggers', () => {
  /**
   * The settings service tells a watcher about every write to a key, changed or
   * not. `write` does the same: it stores the value, then calls every active
   * watcher of that key.
   */
  function harness(initial: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = { ...initial };
    const watchers: Array<{ keys: string[]; onWrite: () => void; active: boolean }> = [];
    const signInListeners: Array<(agentId: string) => void> = [];
    return {
      watch: (keys: string[], onWrite: () => void) => {
        const watcher = { keys, onWrite, active: true };
        watchers.push(watcher);
        return () => {
          watcher.active = false;
        };
      },
      inputs: {
        readSetting: (key: string) => values[key],
        onSignedIn: (listener: (agentId: string) => void) => {
          signInListeners.push(listener);
          return () => {
            signInListeners.splice(signInListeners.indexOf(listener), 1);
          };
        },
      },
      write: (key: string, ...value: [] | [unknown]) => {
        if (value.length > 0) values[key] = value[0];
        for (const watcher of watchers) if (watcher.active && watcher.keys.includes(key)) watcher.onWrite();
      },
      signIn: (agentId: string) => signInListeners.forEach((listener) => listener(agentId)),
    };
  }

  it('checks only the Claude source when its CLI path changes', async () => {
    const claude = withSource('claude-code');
    const claudeCli = withSource('claude-code-cli');
    const { deps, vendorOf } = makeDeps(['claude-code', 'openai']);
    const bus = harness({ 'ai.customClaudeCodePath': '/old/claude' });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    bus.write('ai.customClaudeCodePath', '/new/claude');
    await settle();

    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(claudeCli.detect).not.toHaveBeenCalled();
    expect(vendorOf('openai').detect).not.toHaveBeenCalled();
    expect(deps.refreshRegistryProvider).not.toHaveBeenCalled();
  });

  it('checks both Claude sources when both are enabled, because they share one path setting', async () => {
    const claude = withSource('claude-code');
    const claudeCli = withSource('claude-code-cli');
    const { deps } = makeDeps(['claude-code', 'claude-code-cli']);
    const bus = harness({ 'ai.customClaudeCodePath': '' });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    bus.write('ai.customClaudeCodePath', '/new/claude');
    await settle();

    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(claudeCli.detect).toHaveBeenCalledTimes(1);
  });

  it('ignores a write that leaves the value as it was, and a provider write that keeps the auth method', async () => {
    const claude = withSource('claude-code');
    const { deps } = makeDeps(['claude-code']);
    const bus = harness({ 'ai.customClaudeCodePath': '/same/claude', 'ai.provider.claude-code': { enabled: true } });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    bus.write('ai.customClaudeCodePath');
    bus.write('ai.provider.claude-code', { enabled: true, hiddenModels: ['claude-code:opus'] });
    bus.write('ai.provider.claude-code', { enabled: true, authMethod: 'login' });
    await settle();
    expect(claude.detect).not.toHaveBeenCalled();

    bus.write('ai.provider.claude-code', { enabled: true, authMethod: 'api-key' });
    await settle();
    expect(claude.detect).toHaveBeenCalledTimes(1);
  });

  it('checks nothing while auto-check is off, and skips a source that is not enabled', async () => {
    const claude = withSource('claude-code');
    const claudeCli = withSource('claude-code-cli');
    const { deps } = makeDeps(['claude-code']);
    const bus = harness({ 'ai.customClaudeCodePath': '' });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    autoCheck = false;
    bus.write('ai.customClaudeCodePath', '/a/claude');
    await settle();
    expect(claude.detect).not.toHaveBeenCalled();

    autoCheck = true;
    bus.write('ai.customClaudeCodePath', '/b/claude');
    await settle();
    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(claudeCli.detect).not.toHaveBeenCalled();
  });

  it('checks the sources that use a key when the key changes', async () => {
    const claudeCode = withSource('claude-code');
    const { deps } = makeDeps(['claude', 'claude-code', 'openai', 'openai-codex']);
    const bus = harness({
      'ai.apiKey.anthropic': 'old-a',
      'ai.apiKey.claude-code': 'old-c',
      'ai.apiKey.openai': 'old-o',
    });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    bus.write('ai.apiKey.anthropic', 'new-a');
    await settle();
    expect(refreshed(deps)).toEqual(['claude']);

    bus.write('ai.apiKey.claude-code', 'new-c');
    await settle();
    expect(claudeCode.detect).toHaveBeenCalledTimes(1);

    bus.write('ai.apiKey.openai', 'new-o');
    await settle();
    expect(refreshed(deps).sort()).toEqual(['claude', 'openai', 'openai-codex']);
  });

  it('checks both Claude sources when Claude signs in', async () => {
    const claude = withSource('claude-code');
    const claudeCli = withSource('claude-code-cli');
    const { deps } = makeDeps(['claude-code', 'claude-code-cli']);
    const bus = harness();
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    bus.signIn('claude-code');
    await settle();

    expect(claude.detect).toHaveBeenCalledTimes(1);
    expect(claudeCli.detect).toHaveBeenCalledTimes(1);
  });

  it('checks the provider of any other agent that signs in, while it is enabled and auto-check is on', async () => {
    const claude = withSource('claude-code');
    const { deps } = makeDeps(['openai-codex', 'claude-code', 'copilot-cli']);
    const bus = harness();
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    bus.signIn('openai-codex');
    await settle();
    expect(refreshed(deps)).toEqual(['openai-codex']);
    expect(claude.detect).not.toHaveBeenCalled();

    // Copilot runs no check of its own, and Cursor is not enabled here.
    bus.signIn('copilot-cli');
    bus.signIn('cursor-agent');
    await settle();
    expect(refreshed(deps)).toEqual(['openai-codex']);

    autoCheck = false;
    bus.signIn('openai-codex');
    await settle();
    expect(refreshed(deps)).toEqual(['openai-codex']);
  });

  // The running check read the old value, and a second caller only joins that
  // run. So a change that arrives meanwhile needs one more check, after the run.
  it('checks a source once more when its setting changes while a check of it runs', async () => {
    let cliPath = '/old/claude';
    const readAtCheck: string[] = [];
    const held: Array<() => void> = [];
    // As the real source does, take the setting when the check starts.
    registerDetectionSource('claude-code', () => {
      const path = cliPath;
      return {
        provider: 'claude-code',
        getCacheKey: () => 'key',
        detect: async () => {
          readAtCheck.push(path);
          await new Promise<void>((resolve) => held.push(resolve));
          return [{ rowId: 'claude-code:m1', model: 'm1', displayName: 'M1' }];
        },
      };
    });
    const { deps } = makeDeps(['claude-code']);
    const bus = harness({ 'ai.customClaudeCodePath': cliPath });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    const startUp = runStartupChecks(deps);
    await settle();
    expect(readAtCheck).toEqual(['/old/claude']);

    cliPath = '/new/claude';
    bus.write('ai.customClaudeCodePath', cliPath);
    await settle();
    expect(readAtCheck).toEqual(['/old/claude']);

    held[0]();
    await settle();
    expect(readAtCheck).toEqual(['/old/claude', '/new/claude']);

    held[1]();
    await startUp;
    await settle();
    expect(readAtCheck).toHaveLength(2);
    expect(getCatalogState('claude-code').status.checking).toBe(false);
  });

  it('reads a provider of the registry once more when its key changes while a read of it runs', async () => {
    let apiKey = 'old-key';
    const readAtCheck: string[] = [];
    const held: Array<() => void> = [];
    const deps: ModelChecksDeps = {
      enabledProviders: () => ['openai'],
      isAutoCheckEnabled: () => autoCheck,
      // As the registry does: take the key when the read starts, then run the check through the catalog.
      refreshRegistryProvider: vi.fn(async (provider: string) => {
        const key = apiKey;
        await runDetection({
          provider,
          getCacheKey: () => 'key',
          detect: async () => {
            readAtCheck.push(key);
            await new Promise<void>((resolve) => held.push(resolve));
            return [{ rowId: `${provider}:m1`, model: 'm1', displayName: 'M1' }];
          },
        });
      }),
    };
    const bus = harness({ 'ai.apiKey.openai': apiKey });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    const startUp = runStartupChecks(deps);
    await settle();
    expect(readAtCheck).toEqual(['old-key']);

    apiKey = 'new-key';
    bus.write('ai.apiKey.openai', apiKey);
    await settle();
    expect(readAtCheck).toEqual(['old-key']);

    held[0]();
    await settle();
    expect(readAtCheck).toEqual(['old-key', 'new-key']);

    held[1]();
    await startUp;
    await settle();
    expect(readAtCheck).toHaveLength(2);
    expect(getCatalogState('openai').status.checking).toBe(false);
  });

  // A source is built before its vendor runs, and the build can take seconds (the shell
  // environment of Claude). A change that arrives meanwhile finds no vendor run, but the
  // check is on, and it took the old value. It needs one more check, after this one.
  it('checks a source once more when its setting changes while the source is still being built', async () => {
    let cliPath = '/old/claude';
    const readAtCheck: string[] = [];
    const building: Array<() => void> = [];
    registerDetectionSource('claude-code', async () => {
      // As the real source does, take the setting first, then wait for the slow part of the build.
      const path = cliPath;
      await new Promise<void>((resolve) => building.push(resolve));
      return {
        provider: 'claude-code',
        getCacheKey: () => 'key',
        detect: async () => {
          readAtCheck.push(path);
          return [{ rowId: 'claude-code:m1', model: 'm1', displayName: 'M1' }];
        },
      };
    });
    const { deps } = makeDeps(['claude-code']);
    const bus = harness({ 'ai.customClaudeCodePath': cliPath });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    const startUp = runStartupChecks(deps);
    await settle();
    expect(building).toHaveLength(1);

    cliPath = '/new/claude';
    bus.write('ai.customClaudeCodePath', cliPath);
    await settle();
    // The change joined the check that is on. It did not start a build of its own.
    expect(building).toHaveLength(1);

    building[0]();
    await settle();
    expect(readAtCheck).toEqual(['/old/claude']);
    // The first check ended with the old path, so a second check builds the source again.
    expect(building).toHaveLength(2);

    building[1]();
    await startUp;
    await settle();
    expect(readAtCheck).toEqual(['/old/claude', '/new/claude']);
    expect(getCatalogState('claude-code').status.checking).toBe(false);
  });

  // A check can run for a minute, and the user can turn auto-check off in that time. The
  // second check is an automatic one too, so it asks the setting again before it starts.
  it('does not check once more when auto-check is turned off while the first check runs', async () => {
    let cliPath = '/old/claude';
    const readAtCheck: string[] = [];
    const held: Array<() => void> = [];
    registerDetectionSource('claude-code', () => {
      const path = cliPath;
      return {
        provider: 'claude-code',
        getCacheKey: () => 'key',
        detect: async () => {
          readAtCheck.push(path);
          await new Promise<void>((resolve) => held.push(resolve));
          return [{ rowId: 'claude-code:m1', model: 'm1', displayName: 'M1' }];
        },
      };
    });
    const { deps } = makeDeps(['claude-code']);
    const bus = harness({ 'ai.customClaudeCodePath': cliPath });
    installModelCheckTriggers(deps, bus.watch, bus.inputs);

    const startUp = runStartupChecks(deps);
    await settle();
    expect(readAtCheck).toEqual(['/old/claude']);

    cliPath = '/new/claude';
    bus.write('ai.customClaudeCodePath', cliPath);
    await settle();
    autoCheck = false;

    held[0]();
    await startUp;
    await settle();
    expect(readAtCheck).toEqual(['/old/claude']);
    expect(getCatalogState('claude-code').status.checking).toBe(false);
  });

  it('stops listening when it is removed', async () => {
    const claude = withSource('claude-code');
    const { deps } = makeDeps(['claude-code']);
    const bus = harness({ 'ai.customClaudeCodePath': '' });
    const remove = installModelCheckTriggers(deps, bus.watch, bus.inputs);

    remove();
    bus.write('ai.customClaudeCodePath', '/new/claude');
    bus.signIn('claude-code');
    await settle();

    expect(claude.detect).not.toHaveBeenCalled();
  });
});

describe('createModelChecksDeps', () => {
  it('lists the providers that settings and keys enable', () => {
    const deps = createModelChecksDeps({
      getProviderSettings: () => ({
        'claude-code': { enabled: true },
        // On, but with no key it is not offered, as in the pickers.
        openai: { enabled: true },
        'openai-codex': { enabled: true },
        lmstudio: { enabled: false },
      }),
      getApiKeys: () => ({}),
      isAutoCheckEnabled: () => true,
    });

    const enabled = deps.enabledProviders();

    expect(enabled).toEqual(expect.arrayContaining(['claude-code', 'openai-codex']));
    expect(enabled).not.toContain('openai');
    expect(enabled).not.toContain('lmstudio');
  });

  it('reads one provider again from scratch, with its key and the LM Studio address, and with no project', async () => {
    const clear = vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const read = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);
    const deps = createModelChecksDeps({
      getProviderSettings: () => ({ lmstudio: { baseUrl: 'http://lm.test:1' } }),
      getApiKeys: () => ({ openai: 'key-for-test' }),
      isAutoCheckEnabled: () => true,
    });

    await deps.refreshRegistryProvider('openai-codex');

    expect(clear).toHaveBeenCalledWith('openai-codex');
    expect(read).toHaveBeenCalledWith(
      { openai: 'key-for-test', lmstudio_url: 'http://lm.test:1' },
      undefined,
      new Set(['openai-codex'])
    );
    expect(clear.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]);
  });

  // A check that read with another address would replace the cache slot of the pickers.
  it('reads with the default LM Studio address when the user set none', async () => {
    vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const read = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);
    const deps = createModelChecksDeps({
      getProviderSettings: () => ({}),
      getApiKeys: () => ({ openai: 'key-for-test' }),
      isAutoCheckEnabled: () => true,
    });

    await deps.refreshRegistryProvider('lmstudio');

    expect(read).toHaveBeenCalledWith(
      { openai: 'key-for-test', lmstudio_url: LMSTUDIO_DEFAULT_BASE_URL },
      undefined,
      new Set(['lmstudio'])
    );
  });
});

describe('createModelChecksDeps with extension agents', () => {
  // OpenAI Codex is the one built-in provider that is on. The three that default to "on when
  // installed" are set off, so the test does not look at the machine.
  const settings = {
    getProviderSettings: () => ({
      'claude-code': { enabled: false },
      'claude-code-cli': { enabled: false },
      'openai-codex': { enabled: true },
      'grok-build': { enabled: false },
      'cursor-agent': { enabled: false },
      'antigravity-gemini-agent': { enabled: false },
    }),
    getApiKeys: () => ({}),
    isAutoCheckEnabled: () => true,
  };

  /** An extension agent in the real registry, with a source when it has registered one. */
  function extensionAgent(id: string, status: AgentProviderStatus, hasSource: boolean, extensionId = 'com.acme.agents') {
    getAgentProviderRegistry().register({
      extensionId,
      contributionId: id,
      manifest: {} as unknown as ExtensionManifest,
      contribution: { id } as unknown as AiAgentProviderContribution,
      backendModuleId: 'acme-server',
      extensionPath: '/extensions/acme',
      status,
    });
    return hasSource ? withSource(id) : undefined;
  }

  afterEach(() => getAgentProviderRegistry().__resetForTests());

  it('lists an active extension agent that has a source, after the built-in providers and in id order', () => {
    extensionAgent('zeta-agent', 'active', true);
    extensionAgent('acme-agent', 'active', true);
    extensionAgent('quiet-agent', 'active', false);
    extensionAgent('idle-agent', 'registered', true);
    extensionAgent('asked-agent', 'pending-consent', true);
    extensionAgent('denied-agent', 'denied', true);

    expect(createModelChecksDeps(settings).enabledProviders()).toEqual(['openai-codex', 'acme-agent', 'zeta-agent']);
  });

  it('lists an id once when two extensions contribute it', () => {
    extensionAgent('acme-agent', 'active', true, 'com.acme.one');
    extensionAgent('acme-agent', 'active', true, 'com.acme.two');

    expect(createModelChecksDeps(settings).enabledProviders()).toEqual(['openai-codex', 'acme-agent']);
  });

  it('checks such an agent once when a click names no provider, and leaves an agent with no source alone', async () => {
    autoCheck = false;
    const acme = extensionAgent('acme-agent', 'active', true)!;
    extensionAgent('quiet-agent', 'active', false);
    vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    const read = vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);

    const statuses = await checkNow(createModelChecksDeps(settings));

    expect(acme.detect).toHaveBeenCalledTimes(1);
    // Only the built-in provider read the registry again. No extension agent did.
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.anything(), undefined, new Set(['openai-codex']));
    expect(statuses).toContainEqual(expect.objectContaining({ provider: 'acme-agent', origin: 'fresh' }));
  });

  it('checks such an agent once in the start-up pass', async () => {
    const acme = extensionAgent('acme-agent', 'active', true)!;
    vi.spyOn(ModelRegistry, 'clearCache').mockImplementation(() => undefined);
    vi.spyOn(ModelRegistry, 'getAllModels').mockResolvedValue([]);

    await runStartupChecks(createModelChecksDeps(settings));

    expect(acme.detect).toHaveBeenCalledTimes(1);
  });
});

describe('createSettingReader', () => {
  const values: Record<string, unknown> = {
    'ai.customClaudeCodePath': '/opt/claude',
    // The settings service answers a saved key with this marker. The real key is in the vault.
    'ai.apiKey.openai': SAVED_CREDENTIAL,
    'ai.apiKey.lmstudio_url': 'http://lm.test:1',
  };
  function makeReader() {
    const getSetting = vi.fn((key: SettingKey) => values[key]);
    const read = createSettingReader({
      isSettingKey: (key): key is SettingKey => key in values,
      getSetting,
      availableKeys: () => ({ openai: 'key-from-vault' }),
    });
    return { read, getSetting };
  }

  it('reads a saved API key from the vault, not as the saved-key marker', () => {
    const { read } = makeReader();

    expect(read('ai.apiKey.openai')).toBe('key-from-vault');
    // No key is saved for this provider.
    expect(read('ai.apiKey.anthropic')).toBeUndefined();
  });

  it('reads any other known key from the settings', () => {
    const { read } = makeReader();

    expect(read('ai.customClaudeCodePath')).toBe('/opt/claude');
    // This one starts with the same words as a key, but it is an address, not a credential.
    expect(read('ai.apiKey.lmstudio_url')).toBe('http://lm.test:1');
  });

  it('reads a key that the settings do not know as undefined', () => {
    const { read, getSetting } = makeReader();

    expect(read('ai.noSuchSetting')).toBeUndefined();
    expect(getSetting).not.toHaveBeenCalled();
  });
});
