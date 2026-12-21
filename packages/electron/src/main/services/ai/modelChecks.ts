import { isDeepStrictEqual } from 'node:util';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import {
  checkProvider,
  getCatalogState,
  getModelSourceStatuses,
  hasDetectionSource,
  requestExplicitCheck,
  RUN_TIMEOUT_MS,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { LMSTUDIO_DEFAULT_BASE_URL } from '@nimbalyst/runtime/ai/server/providers/lmStudioDefaults';
import { AI_PROVIDER_TYPES, type AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { isProviderCredentialKey } from '../../../shared/providerCredentials';
import type { SettingKey } from '../../../shared/settings/keys';
import { getAgentProviderRegistry } from '../../extensions/AgentProviderRegistry';
import { withTimeout } from '../../utils/gitUncommittedFiles';
import { buildEnabledProviders } from './enabledModelCatalog';

/**
 * When the model checks of the providers run: once at app start, on a click, and
 * when a login or a setting changes what a check reads. The checks themselves
 * live in the shared catalog (`detectedModelCatalog.ts`). This file only decides
 * when to ask for one.
 *
 * Provider ids are plain strings here. An extension provider id is valid at
 * runtime, but the registry types only the built-in ids.
 */

export interface ModelChecksDeps {
  /** The providers that are on now, in the order that the start-up loop checks them. */
  enabledProviders(): string[];
  /** The setting "Check for new models automatically". */
  isAutoCheckEnabled(): boolean;
  /**
   * Read the provider's models again from scratch, through the registry. A
   * provider with no source of its own runs its check this way: its model
   * lookup asks the catalog for one.
   */
  refreshRegistryProvider(provider: string): Promise<void>;
}

/** The provider's list comes from the replies of its sessions, so it has no check of its own. */
const PROVIDERS_WITHOUT_OWN_CHECK: ReadonlySet<string> = new Set(['copilot-cli']);

const BUILT_IN_PROVIDERS: ReadonlySet<string> = new Set<string>(AI_PROVIDER_TYPES);

// Log the message only. The error object of a vendor call can carry the request, and a request can carry a key.
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Check one provider and never throw, so one provider that fails does not stop
 * the next.
 *
 * - A provider with a source is checked by the catalog, at once, whatever the
 *   auto-check setting says.
 * - Another built-in provider runs its check when the registry reads its models.
 *   A click marks that read, so it runs even when auto-check is off.
 * - An extension provider has no check until it registers a source.
 */
async function checkOne(deps: ModelChecksDeps, provider: string, options: { click: boolean }): Promise<void> {
  try {
    if (PROVIDERS_WITHOUT_OWN_CHECK.has(provider)) return;
    if (hasDetectionSource(provider)) {
      await checkProvider(provider);
      return;
    }
    if (!BUILT_IN_PROVIDERS.has(provider)) return;
    if (options.click) requestExplicitCheck(provider);
    // A read can stall before it reaches the catalog, for example a fetch with no
    // timeout of its own. The deadline is the run limit of the catalog. A read that
    // goes over it is not cancelled: the caller goes on without it.
    await withTimeout(
      deps.refreshRegistryProvider(provider),
      RUN_TIMEOUT_MS,
      `The read of the models did not end within ${RUN_TIMEOUT_MS / 1000} seconds`
    );
  } catch (error) {
    console.error(`[ModelChecks] The check for ${provider} failed: ${messageOf(error)}`);
  }
}

/**
 * Check each enabled provider once, one after another, to keep start-up light.
 * It does nothing when auto-check is off. A provider whose check already ended
 * in this run is skipped: a menu load can reach a provider before this loop does.
 * It never rejects: nothing waits for it, so a failure is logged instead.
 */
export async function runStartupChecks(deps: ModelChecksDeps): Promise<void> {
  try {
    if (!deps.isAutoCheckEnabled()) return;
    for (const provider of deps.enabledProviders()) {
      // The user may switch auto-check off while the loop runs.
      if (!deps.isAutoCheckEnabled()) return;
      if (getCatalogState(provider).status.checkedAt !== null) continue;
      await checkOne(deps, provider, { click: false });
    }
  } catch (error) {
    console.error(`[ModelChecks] The start-up checks failed: ${messageOf(error)}`);
  }
}

/**
 * A click on "Check now". It ignores the auto-check setting. It checks the named
 * provider, or every enabled provider when none is named, and returns the status
 * of every source.
 */
export async function checkNow(deps: ModelChecksDeps, provider?: string): Promise<ModelSourceStatus[]> {
  for (const id of provider ? [provider] : deps.enabledProviders()) {
    await checkOne(deps, id, { click: true });
  }
  return getModelSourceStatuses();
}

interface WatchedSetting {
  key: string;
  /** Takes the part of the value that a check reads. Without it, the whole value counts. */
  pick?: (value: unknown) => unknown;
}

// The detector reads 'login' for any method other than 'api-key'.
const authMethodOf = (config: unknown): 'login' | 'api-key' =>
  (config as { authMethod?: string } | undefined)?.authMethod === 'api-key' ? 'api-key' : 'login';

/**
 * What each source's check reads. A write to one of these settings can change
 * the list of that source. The key names follow the settings service: an
 * `ai.apiKey.*` key reads as the real key, not as the saved-key marker.
 *
 * Both Claude sources read one "Custom Claude executable path" setting. The
 * Claude Code key is its own credential, apart from the Claude Chat key. The
 * OpenAI key also reaches Codex, which lists its models with it.
 */
const SOURCE_SETTINGS: Readonly<Record<string, readonly WatchedSetting[]>> = {
  'claude-code': [
    { key: 'ai.customClaudeCodePath' },
    { key: 'ai.provider.claude-code', pick: authMethodOf },
    { key: 'ai.apiKey.claude-code' },
  ],
  'claude-code-cli': [{ key: 'ai.customClaudeCodePath' }],
  claude: [{ key: 'ai.apiKey.anthropic' }],
  openai: [{ key: 'ai.apiKey.openai' }],
  'openai-codex': [{ key: 'ai.apiKey.openai' }],
};

/**
 * The providers to check when an agent signs in: the provider with the same id as
 * the agent. Claude is the one exception: both Claude sources use the Claude login.
 * A provider that is not enabled, or that has no check, is skipped later.
 */
const SIGN_IN_SOURCES: Readonly<Record<string, readonly string[]>> = {
  'claude-code': ['claude-code', 'claude-code-cli'],
};

export interface ModelCheckTriggerInputs {
  /** The current value of a setting. A key setting gives the real key. */
  readSetting(key: string): unknown;
  /** Calls `listener` with the agent id when that agent goes from signed out to signed in. Returns a function that stops the listener. */
  onSignedIn(listener: (agentId: string) => void): () => void;
}

/** What `createSettingReader` needs from the running app. */
export interface SettingReaders {
  /** True when the settings registry knows the key. */
  isSettingKey(key: string): key is SettingKey;
  /** The value of a known key. The settings service answers a saved API key with a marker, not with the key. */
  getSetting(key: SettingKey): unknown;
  /** The saved API keys by name, as the vault holds them. */
  availableKeys(): Record<string, string>;
}

// The settings service names a saved API key `ai.apiKey.<name>`. The vault holds it as `<name>`.
const API_KEY_SETTING_PREFIX = 'ai.apiKey.';

/**
 * The `readSetting` of the triggers. A saved API key reads as the real key from
 * the vault, because the settings service gives only a saved-key marker for it.
 * Any other known key reads from the settings. A key that the registry does not
 * know reads as undefined.
 */
export function createSettingReader(readers: SettingReaders): (key: string) => unknown {
  return (key) => {
    if (isProviderCredentialKey(key)) return readers.availableKeys()[key.slice(API_KEY_SETTING_PREFIX.length)];
    return readers.isSettingKey(key) ? readers.getSetting(key) : undefined;
  };
}

/**
 * Check a source again when something it reads changes. `watch` calls `onWrite`
 * after every write to one of the keys, whether or not the value changed. So
 * each source keeps the values it last read, in memory only, and a write that
 * leaves them as they were starts no check. Nothing here stores or logs a key.
 *
 * A trigger is an automatic check. It does nothing while auto-check is off, and
 * it skips a provider that is not enabled. A change that arrives while a check
 * of that provider runs gets one more check after it, because the running check
 * may have read the old value. Returns a function that removes the triggers.
 */
export function installModelCheckTriggers(
  deps: ModelChecksDeps,
  watch: (keys: string[], onWrite: () => void) => () => void,
  inputs: ModelCheckTriggerInputs
): () => void {
  const stops: Array<() => void> = [];

  for (const [provider, settings] of Object.entries(SOURCE_SETTINGS)) {
    const read = () => settings.map(({ key, pick }) => (pick ? pick(inputs.readSetting(key)) : inputs.readSetting(key)));
    let lastRead = read();
    stops.push(
      watch(
        settings.map(({ key }) => key),
        () => {
          const current = read();
          if (isDeepStrictEqual(current, lastRead)) return;
          lastRead = current;
          void checkAfterChange(deps, [provider]);
        }
      )
    );
  }

  stops.push(inputs.onSignedIn((agentId) => void checkAfterChange(deps, SIGN_IN_SOURCES[agentId] ?? [agentId])));

  return () => {
    for (const stop of stops) stop();
  };
}

async function checkAfterChange(deps: ModelChecksDeps, providers: readonly string[]): Promise<void> {
  try {
    if (!deps.isAutoCheckEnabled()) return;
    const enabled = deps.enabledProviders();
    for (const provider of providers) {
      if (!enabled.includes(provider)) continue;
      // Two callers for one provider share one run. A run that is on now may have
      // read the old value, so the call below only joins it. Check once more after
      // it ends: that run reads the new value. A spare check is accepted. The first check
      // may run for a minute, so ask the auto-check setting again before the second one.
      const running = getCatalogState(provider).status.checking;
      await checkOne(deps, provider, { click: false });
      if (running && deps.isAutoCheckEnabled()) await checkOne(deps, provider, { click: false });
    }
  } catch (error) {
    console.error(`[ModelChecks] The check after a change failed: ${messageOf(error)}`);
  }
}

export interface ModelChecksSettings {
  /** The provider settings, as the pickers read them. */
  getProviderSettings(): Record<string, any>;
  /** The saved API keys. A key is read here and never logged. */
  getApiKeys(): Record<string, string>;
  isAutoCheckEnabled(): boolean;
}

/**
 * The extension agents that run now and have registered a source, in id order. The
 * built-in providers come from the settings, and an extension agent has no setting
 * of that kind, so without this the start-up pass and a click on "Check now" would
 * never reach it. An agent that does not run has nothing to list, and a check never
 * starts it.
 */
function activeExtensionProvidersWithSource(): string[] {
  const ids = getAgentProviderRegistry()
    .list()
    .filter((entry) => entry.status === 'active' && hasDetectionSource(entry.contributionId))
    .map((entry) => entry.contributionId);
  return [...new Set(ids)].sort();
}

/** The dependencies of the checks for the running app, built from its settings. */
export function createModelChecksDeps(settings: ModelChecksSettings): ModelChecksDeps {
  return {
    enabledProviders: () => {
      const providers = buildEnabledProviders(settings.getProviderSettings(), settings.getApiKeys());
      const builtIn = (Object.keys(providers) as AIProviderType[]).filter((provider) => providers[provider].enabled);
      return [...builtIn, ...activeExtensionProvidersWithSource()];
    },
    isAutoCheckEnabled: () => settings.isAutoCheckEnabled(),
    refreshRegistryProvider: async (provider) => {
      // The registry types only the built-in ids, and `checkOne` passes no other id here.
      const id = provider as AIProviderType;
      ModelRegistry.clearCache(id);
      // The registry picks this provider's key from the keys. There is no project,
      // because a check is about this install.
      await ModelRegistry.getAllModels(
        {
          ...settings.getApiKeys(),
          lmstudio_url: settings.getProviderSettings()['lmstudio']?.baseUrl || LMSTUDIO_DEFAULT_BASE_URL,
        },
        undefined,
        new Set([id])
      );
    },
  };
}
