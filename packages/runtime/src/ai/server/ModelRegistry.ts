/**
 * Registry of available AI models with dynamic fetching
 */

import { isDeepStrictEqual } from 'node:util';
import { claudeCustomModelNameFromId, toClaudeCustomModelSegment } from '../claudeCustomModels';
import { isFullClaudeModelId, normalizeClaudeCodeVariant } from '../modelConstants';
import { getCatalogState, getRecordedScan, getUsedModelIds, recordScan } from './modelCatalog/detectedModelCatalog';
import { effortLevelsOf } from './providers/claudeCode/claudeDetectedRows';
import { LMSTUDIO_DEFAULT_BASE_URL } from './providers/lmStudioDefaults';
import { registerModelEffortLevels } from './effortLevels';
import {
  AIModel,
  AIProviderType,
  AI_PROVIDER_TYPES,
  ModelIdentifier,
  assertExhaustiveProvider,
  isClaudeCodeFamily,
} from './types';

interface ModelCatalogCacheEntry {
  provider: AIProviderType;
  apiKey: string | undefined;
  models: AIModel[];
  refreshedAt: number;
}

/** What a Settings scan of Claude found. Reads merge it into each fresh list. */
interface ClaudeScan {
  apiKey: string | undefined;
  discovered?: AIModel[];
  windows?: ReadonlyMap<string, number>;
}

/** The last Claude Agent scan. The model catalog keeps it, also after a restart. */
function recordedAgentScan(scope: string): ClaudeScan | undefined {
  const scan = getRecordedScan(scope);
  return scan && {
    apiKey: undefined,
    discovered: scan.models.map(({ id, name, effortLevels }) => ({
      id, name, provider: 'claude-code' as const, effortLevels: effortLevelsOf({ effortLevels }),
    })),
    windows: new Map(Object.entries(scan.windows)),
  };
}

interface CatalogOptions {
  awaitRefresh?: boolean;
  forceRefresh?: boolean;
  discoverClaude?: (provider: 'claude' | 'claude-code', apiKey?: string) => Promise<AIModel[]>;
  discoverClaudeWindows?: (models: string[]) => Promise<ReadonlyMap<string, number>>;
  onFallback?: (provider: AIProviderType) => void;
}

function withClaudeWindow(model: AIModel, contextWindow: number): AIModel {
  const name = contextWindow === 1_000_000 && !/\b1m\b/i.test(model.name)
    ? model.name + ' (1M)' : model.name;
  return { ...model, name, contextWindow };
}

/** The model name to measure for a Claude Agent row, or null when the variant tables already know its window. */
function unlistedClaudeModelName(rowId: string): string | null {
  const custom = claudeCustomModelNameFromId(rowId);
  if (custom) return custom;
  const model = rowId.slice(rowId.indexOf(':') + 1);
  return isFullClaudeModelId(model) && !normalizeClaudeCodeVariant(model) ? model : null;
}

/**
 * Add the models of a Settings scan to the Claude Agent rows. The scan and the
 * model detection ask the same tool, so a scanned model that a detected row
 * already offers gets no second row. A custom row that the user uses stays, also
 * after a restart, when only the saved detected list is left.
 */
function addScannedAgentRows(rows: AIModel[], scanned: readonly AIModel[]): AIModel[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  const detected = getCatalogState('claude-code').models ?? [];
  const offered = new Set(detected.flatMap(record => [record.model, record.resolvedModel ?? record.model]));
  const used = new Set(getUsedModelIds('claude-code'));
  for (const model of scanned) {
    const name = claudeCustomModelNameFromId(model.id);
    if (byId.has(model.id) || (name && offered.has(name) && !used.has(model.id))) continue;
    byId.set(model.id, model);
  }
  for (const record of detected) {
    const id = `claude-code:${toClaudeCustomModelSegment(record.resolvedModel ?? record.model)}`;
    const row = byId.get(record.rowId);
    if (row && used.has(id) && !byId.has(id)) byId.set(id, { ...row, id });
  }
  return [...byId.values()];
}

interface ModelCatalogRefresh {
  apiKey: string | undefined;
  scanning: boolean;
  promise: Promise<AIModel[]>;
}

/**
 * Which `apiKeys` entry (if any) a provider's catalog fetch needs.
 *
 * `null` means the provider authenticates through its own CLI or vendor app
 * login and Nimbalyst holds no key for it — which is most agent providers, and
 * is deliberate: reading a key from anywhere but explicit settings is the
 * standing no-env-fallback rule.
 *
 * Exhaustive on purpose. This table is what makes `getAllModels` total.
 */
const PROVIDER_API_KEY_SOURCE: Readonly<Record<AIProviderType, string | null>> = Object.freeze({
  claude: 'anthropic',
  openai: 'openai',
  'openai-codex': 'openai',
  'openai-codex-acp': 'openai',

  // Its base URL travels separately, as the fourth argument.
  lmstudio: null,
  // Each endpoint's optional key is read by the provider's endpoint source.
  'openai-compatible': null,

  'claude-code': null,
  'claude-code-cli': null,
  opencode: null,
  'copilot-cli': null,
  'grok-build': null,
  'cursor-agent': null,
  'antigravity-gemini-agent': null,
});

export class ModelRegistry {
  /** Latest successful catalog by provider, for synchronous display-name reads. */
  private static cachedModels: Map<AIProviderType, AIModel[]> = new Map();
  /** Request-scoped catalogs. OpenCode varies by workspace; LM Studio by URL. */
  private static catalogCache: Map<string, ModelCatalogCacheEntry> = new Map();
  private static inFlightRefreshes: Map<string, ModelCatalogRefresh> = new Map();
  private static latestRequestIds: Map<string, number> = new Map();
  /**
   * Claude API scan results by cache scope. They live apart from the cache, because "Check
   * now" and a Settings read clear the cache, and only a scan can measure again.
   */
  private static claudeScans: Map<string, ClaudeScan> = new Map();
  /** The request that stored the last scan of a scope, so an older scan that ends later does not replace it. */
  private static lastScanIds: Map<string, number> = new Map();
  private static nextRequestId = 0;
  private static readonly CACHE_DURATION = 60 * 60 * 1000;

  /**
   * Get models for a specific provider (with caching).
   *
   * `workspacePath` is required but accepts `undefined`: OpenCode resolves its
   * provider set from project config, so omitting the workspace silently
   * downgrades that lane to hardcoded presets. Making it a required positional
   * turns "I forgot" into a compile error and leaves "I genuinely have no
   * project here" as something a caller has to write down (#1382).
   */
  static async getModelsForProvider(
    provider: AIProviderType,
    workspacePath: string | undefined,
    apiKey?: string,
    baseUrl?: string,
    options?: CatalogOptions,
  ): Promise<AIModel[]> {
    const cacheScope = this.getCacheScope(provider, workspacePath, baseUrl);
    const entry = this.catalogCache.get(cacheScope);
    const cached = entry?.apiKey === apiKey ? entry : undefined;
    // Re-read Claude Agent's local options on each request. Explicit scans
    // also bypass the TTL without discarding other projects' catalogs.
    if (options?.forceRefresh || options?.discoverClaude || isClaudeCodeFamily(provider)) {
      return this.refreshModelsForProvider(cacheScope, provider, workspacePath, apiKey, baseUrl, cached, options);
    }

    if (cached) {
      if (Date.now() - cached.refreshedAt >= this.CACHE_DURATION) {
        // Stale-while-revalidate: the picker gets a complete known-good catalog
        // now, while one shared refresh updates the next read in the background.
        const refresh = this.refreshModelsForProvider(
          cacheScope,
          provider,
          workspacePath,
          apiKey,
          baseUrl,
          cached,
        );
        // Launching a family must see the refreshed catalog on this run.
        if (options?.awaitRefresh) return refresh;
      }
      return cached.models;
    }

    // A changed credential is not allowed to read the previous credential's
    // catalog as stale. The first request for the new identity is a cold read.
    return this.refreshModelsForProvider(
      cacheScope,
      provider,
      workspacePath,
      apiKey,
      baseUrl,
      undefined,
    );
  }

  private static refreshModelsForProvider(
    cacheScope: string,
    provider: AIProviderType,
    workspacePath: string | undefined,
    apiKey: string | undefined,
    baseUrl: string | undefined,
    previous: ModelCatalogCacheEntry | undefined,
    options?: CatalogOptions,
  ): Promise<AIModel[]> {
    const inFlight = this.inFlightRefreshes.get(cacheScope);
    const scanning = !!(options?.discoverClaude || options?.discoverClaudeWindows);
    if (inFlight && inFlight.apiKey === apiKey && (!scanning || inFlight.scanning)) {
      return inFlight.promise;
    }

    const requestId = ++this.nextRequestId;
    this.latestRequestIds.set(cacheScope, requestId);

    let promise: Promise<AIModel[]>;
    let catalogUnavailable = false;
    promise = this.fetchFreshModels(provider, workspacePath, apiKey, baseUrl, () => { catalogUnavailable = true; })
      .then(async (builtIns) => {
        let models = builtIns;
        const lastScan = provider === 'claude-code' ? recordedAgentScan(cacheScope) : this.claudeScans.get(cacheScope);
        const scan = lastScan && lastScan.apiKey === apiKey ? lastScan : undefined;
        let discovered = scan?.discovered;
        let claudeWindows = scan?.windows;
        if (catalogUnavailable) {
          options?.onFallback?.(provider);
          if (previous?.models.length) return previous.models;
        }
        if (provider === 'claude' || provider === 'claude-code') {
          if (options?.discoverClaude) {
            try {
              discovered = await options.discoverClaude(provider, apiKey);
            } catch {
              // An unavailable provider must not erase a successful prior scan.
              options.onFallback?.(provider);
            }
          }
          // A custom-only modelPicker explicitly replaces the Agent catalog.
          if (provider === 'claude-code') {
            if (builtIns.some(m => !m.id.startsWith('claude-code:custom/'))) models = addScannedAgentRows(builtIns, discovered ?? []);
          } else if (discovered?.length) {
            const byId = new Map(builtIns.map(m => [m.id, m]));
            for (const model of discovered) {
              const existing = byId.get(model.id);
              if (model.contextWindow) {
                byId.set(model.id, withClaudeWindow(existing ?? model, model.contextWindow));
              } else if (!existing) {
                byId.set(model.id, model);
              }
            }
            models = [...byId.values()];
          }
          if (provider === 'claude-code') {
            // Probe the final picker, including local entries absent from supportedModels().
            const ids = models.map(m => unlistedClaudeModelName(m.id)).filter((id): id is string => id !== null);
            if (options?.discoverClaudeWindows && ids.length) {
              try {
                const measured = await options.discoverClaudeWindows(ids);
                if (ids.some(id => !measured.has(id))) options.onFallback?.(provider);
                claudeWindows = new Map([...(claudeWindows ?? []), ...measured]);
              } catch {
                options.onFallback?.(provider);
              }
            }
            // Reapply measurements to fresh local labels without changing the runnable ID.
            if (claudeWindows?.size) {
              models = models.map(model => {
                const id = unlistedClaudeModelName(model.id);
                const limit = id && claudeWindows?.get(id);
                return limit ? withClaudeWindow(model, limit) : model;
              });
            }
          }
        }
        if (scanning && (discovered || claudeWindows) && requestId > (this.lastScanIds.get(cacheScope) ?? 0)) {
          this.lastScanIds.set(cacheScope, requestId);
          // A clear during the scan makes this refresh obsolete, but its findings stay true for this key.
          // The API lists its models again at each start. The Agent detection skips ids such as `opus[1m]`.
          if (provider === 'claude-code') {
            recordScan({
              provider,
              scope: cacheScope,
              models: (discovered ?? []).map(({ id, name, effortLevels }) => ({ id, name, ...(effortLevels && { effortLevels }) })),
              windows: Object.fromEntries(claudeWindows ?? []),
            });
          } else {
            this.claudeScans.set(cacheScope, { apiKey, discovered, windows: claudeWindows });
          }
          // A list that was read in the meantime lacks them, so the next read builds it again.
          if (this.latestRequestIds.get(cacheScope) !== requestId) this.catalogCache.delete(cacheScope);
        }
        // A settings change or explicit clear may supersede this refresh while
        // the network/CLI request is in flight. Never let the old answer win.
        if (this.latestRequestIds.get(cacheScope) === requestId) {
          this.catalogCache.set(cacheScope, {
            provider,
            apiKey,
            models,
            refreshedAt: Date.now(),
          });
          this.cachedModels.set(provider, models);
          if (provider === 'openai-codex' || isClaudeCodeFamily(provider)) registerModelEffortLevels(models);
          // A refresh that replaced a served list with a different one tells the
          // open menus. A cold read has no list to differ from, so it stays quiet.
          // Every Claude Agent read is a refresh, and its detection announces by itself.
          const staleModels = isClaudeCodeFamily(provider) ? undefined : previous?.models;
          if (staleModels && !isDeepStrictEqual(this.pickerRows(staleModels), this.pickerRows(models))) {
            this.announceCatalogChanged(provider);
          }
        }
        return models;
      })
      .catch((error) => {
        console.error(`Failed to fetch models for ${provider}:`, error);
        options?.onFallback?.(provider);
        return previous?.models ?? [];
      })
      .finally(() => {
        if (this.inFlightRefreshes.get(cacheScope)?.promise === promise) {
          this.inFlightRefreshes.delete(cacheScope);
        }
      });

    this.inFlightRefreshes.set(cacheScope, { apiKey, promise, scanning });
    return promise;
  }

  private static async fetchFreshModels(
    provider: AIProviderType,
    workspacePath: string | undefined,
    apiKey: string | undefined,
    baseUrl: string | undefined,
    onCatalogUnavailable: () => void,
  ): Promise<AIModel[]> {
    // Extension-contributed agent providers supply their models via the
    // AgentProviderRegistry (surfaced in AIService.ai:getModels), not this
    // built-in registry. Short-circuit so the exhaustive switch below does not
    // log a spurious "Unhandled provider" error for them.
    if (ModelIdentifier.isExtensionProvider(provider)) {
      return [];
    }

    switch (provider) {
      case 'claude':
        const { ClaudeProvider } = await import('./providers/ClaudeProvider');
        // Keep concrete versions. The chat picker adds its own Latest aliases.
        return ClaudeProvider.getModels(apiKey);
      case 'claude-code':
        const { ClaudeCodeProvider } = await import('./providers/ClaudeCodeProvider');
        return ClaudeCodeProvider.getModels(workspacePath);
      case 'claude-code-cli':
        const { ClaudeCodeCliProvider } = await import('./providers/ClaudeCodeCliProvider');
        return ClaudeCodeCliProvider.getModels(workspacePath);
      case 'openai':
        const { OpenAIProvider } = await import('./providers/OpenAIProvider');
        return OpenAIProvider.getModels(apiKey);
      case 'openai-codex':
        const { OpenAICodexProvider } = await import('./providers/OpenAICodexProvider');
        return OpenAICodexProvider.getModels(apiKey, { onCatalogUnavailable });
      case 'openai-codex-acp':
        const { OpenAICodexACPProvider } = await import('./providers/OpenAICodexACPProvider');
        return OpenAICodexACPProvider.getModels(apiKey);
      case 'opencode':
        const { OpenCodeProvider } = await import('./providers/OpenCodeProvider');
        return OpenCodeProvider.getModels(workspacePath);
      case 'lmstudio':
        const { LMStudioProvider } = await import('./providers/LMStudioProvider');
        return LMStudioProvider.getModels(baseUrl || LMSTUDIO_DEFAULT_BASE_URL);
      case 'openai-compatible':
        const { OpenAICompatibleProvider } = await import('./providers/OpenAICompatibleProvider');
        return OpenAICompatibleProvider.getModels();
      case 'copilot-cli':
        const { CopilotCLIProvider } = await import('./providers/CopilotCLIProvider');
        return CopilotCLIProvider.getModels();
      case 'grok-build':
        const { GrokBuildProvider } = await import('./providers/GrokBuildProvider');
        return GrokBuildProvider.getModels();
      case 'cursor-agent':
        const { CursorAgentProvider } = await import('./providers/CursorAgentProvider');
        return CursorAgentProvider.getModels();
      case 'antigravity-gemini-agent':
        const { GeminiCodingAgentProvider } = await import('./providers/GeminiCodingAgentProvider');
        return GeminiCodingAgentProvider.getModels();
      default:
        return assertExhaustiveProvider(provider);
    }
  }

  private static getCacheScope(
    provider: AIProviderType,
    workspacePath: string | undefined,
    baseUrl: string | undefined,
  ): string {
    // Claude providers read project/local `.claude/settings*.json` for custom models.
    if (provider === 'opencode' || isClaudeCodeFamily(provider)) {
      return JSON.stringify([provider, workspacePath ?? null]);
    }
    if (provider === 'lmstudio') {
      return JSON.stringify([provider, baseUrl ?? LMSTUDIO_DEFAULT_BASE_URL]);
    }
    return JSON.stringify([provider]);
  }

  /**
   * Get all available models across all providers.
   * @param apiKeys - API keys and config (e.g., anthropic, openai, lmstudio_url)
   * @param workspacePath - The project this listing is for, or `undefined` for a
   *   host with no project context. Required positionally; see
   *   getModelsForProvider() for why (#1382).
   * @param enabledProviders - Optional set of enabled provider types. If provided, only these providers are fetched.
   */
  static async getAllModels(
    apiKeys: Record<string, string>,
    workspacePath: string | undefined,
    enabledProviders?: Set<AIProviderType>,
    options?: CatalogOptions,
  ): Promise<AIModel[]> {
    const allModels: AIModel[] = [];

    // Iterating AI_PROVIDER_TYPES against an exhaustive key table, rather than
    // an if-per-provider list, because the list silently omitted providers.
    // `grok-build` and `cursor-agent` were both missing: enabling either put it
    // in Settings and in `enabledProviders` while its catalog was never
    // fetched, so its models never reached the picker and nothing anywhere
    // reported a problem. `Record<AIProviderType, ...>` makes the next addition
    // a compile error instead.
    const promises = AI_PROVIDER_TYPES
      .filter((provider) => !enabledProviders || enabledProviders.has(provider))
      .map((provider) => {
        const key = PROVIDER_API_KEY_SOURCE[provider];
        return this.getModelsForProvider(
          provider,
          workspacePath,
          key ? apiKeys[key] : undefined,
          provider === 'lmstudio' ? apiKeys['lmstudio_url'] : undefined,
          options,
        );
      });

    const results = await Promise.allSettled(promises);

    for (const result of results) {
      if (result.status === 'fulfilled') {
        allModels.push(...result.value);
      }
    }

    return allModels;
  }

  /**
   * Get the default model for a provider
   */
  static async getDefaultModel(provider: AIProviderType): Promise<string> {
    if (ModelIdentifier.isExtensionProvider(provider)) {
      // Extension providers have no built-in default; the picker uses the
      // provider's own model list from ai:getModels.
      return '';
    }
    switch (provider) {
      case 'claude':
        const { ClaudeProvider } = await import('./providers/ClaudeProvider');
        return ClaudeProvider.getDefaultModel();
      case 'openai':
        const { OpenAIProvider } = await import('./providers/OpenAIProvider');
        return OpenAIProvider.getDefaultModel();
      case 'claude-code':
        const { ClaudeCodeProvider } = await import('./providers/ClaudeCodeProvider');
        return ClaudeCodeProvider.getDefaultModel();
      case 'claude-code-cli':
        const { ClaudeCodeCliProvider } = await import('./providers/ClaudeCodeCliProvider');
        return ClaudeCodeCliProvider.getDefaultModel();
      case 'openai-codex':
        const { OpenAICodexProvider } = await import('./providers/OpenAICodexProvider');
        return OpenAICodexProvider.getDefaultModel();
      case 'openai-codex-acp':
        const { OpenAICodexACPProvider } = await import('./providers/OpenAICodexACPProvider');
        return OpenAICodexACPProvider.getDefaultModel();
      case 'opencode':
        const { OpenCodeProvider: OCP } = await import('./providers/OpenCodeProvider');
        return OCP.DEFAULT_MODEL;
      case 'lmstudio':
        const { LMStudioProvider } = await import('./providers/LMStudioProvider');
        return LMStudioProvider.getDefaultModel();
      case 'openai-compatible':
        const { OpenAICompatibleProvider: OACP } = await import('./providers/OpenAICompatibleProvider');
        return OACP.getDefaultModel();
      case 'copilot-cli':
        const { CopilotCLIProvider: CLP } = await import('./providers/CopilotCLIProvider');
        return CLP.getDefaultModel();
      case 'grok-build':
        const { GrokBuildProvider: GBP } = await import('./providers/GrokBuildProvider');
        return GBP.getDefaultModel();
      case 'cursor-agent':
        const { CursorAgentProvider: CAP } = await import('./providers/CursorAgentProvider');
        return CAP.getDefaultModel();
      case 'antigravity-gemini-agent':
        const { GeminiCodingAgentProvider: GAP } = await import('./providers/GeminiCodingAgentProvider');
        return GAP.getDefaultModel();
      default:
        assertExhaustiveProvider(provider);
    }
  }

  /**
   * Already-fetched catalog for a provider, or undefined if nothing has been
   * fetched yet.
   *
   * Read-only and synchronous on purpose: callers on a hot path (the per-turn
   * system prompt wants a model's display name) must not trigger a network call
   * or a CLI spawn just to prettify a string. An empty cache means "not known
   * yet", and the caller degrades rather than waits.
   */
  static getCachedModels(provider: AIProviderType): AIModel[] | undefined {
    return this.cachedModels.get(provider);
  }

  /**
   * The models of one provider that are known right now, for a caller on the path of
   * a message. Such a caller needs only the size of a model and its Codex fast flag,
   * and must never wait for a model check. This read starts no check, asks no vendor
   * and loads no tool. It gives the list of the last read, else the list that the
   * shared catalog holds (saved at an earlier start or by the last check), else the
   * built-in list. A provider whose rows carry no sizes gives an empty list, and the
   * caller uses its defaults. A read that fails gives an empty list too.
   *
   * The Claude family has no entry here: its own read never waits for a check, so it
   * keeps `getModelsForProvider`.
   */
  static async getKnownModels(provider: AIProviderType): Promise<AIModel[]> {
    const cached = this.getCachedModels(provider);
    if (cached) return cached;
    try {
      return await this.readSavedOrBuiltInModels(provider);
    } catch (error) {
      console.error(`Failed to read the known models for ${provider}:`, error);
      return [];
    }
  }

  private static async readSavedOrBuiltInModels(provider: AIProviderType): Promise<AIModel[]> {
    switch (provider) {
      case 'claude': {
        const { ClaudeProvider } = await import('./providers/ClaudeProvider');
        return ClaudeProvider.getKnownModels();
      }
      case 'openai': {
        const { OpenAIProvider } = await import('./providers/OpenAIProvider');
        return OpenAIProvider.getKnownModels();
      }
      case 'openai-codex': {
        const { OpenAICodexProvider } = await import('./providers/OpenAICodexProvider');
        return OpenAICodexProvider.getKnownModels();
      }
      case 'openai-codex-acp': {
        // A static list, or the list that a session reported. It never waits.
        const { OpenAICodexACPProvider } = await import('./providers/OpenAICodexACPProvider');
        return OpenAICodexACPProvider.getModels();
      }
      case 'lmstudio': {
        const { LMStudioProvider } = await import('./providers/LMStudioProvider');
        return LMStudioProvider.getKnownModels();
      }
      default:
        return [];
    }
  }

  private static catalogListeners = new Set<(provider: AIProviderType) => void>();

  /**
   * Run `listener` when a provider learns that its catalog changed outside a
   * read (a Codex ACP session reported its models). The host uses it to tell open model menus to re-read (#1895).
   */
  static onCatalogChanged(listener: (provider: AIProviderType) => void): () => void {
    this.catalogListeners.add(listener);
    return () => this.catalogListeners.delete(listener);
  }

  /** Drop the provider's cached catalog and announce the change. */
  static notifyCatalogChanged(provider: AIProviderType): void {
    this.clearCache(provider);
    this.announceCatalogChanged(provider);
  }

  /**
   * Announce a changed catalog and keep the cache. For a change that the cache
   * already holds: the model detection found a different list, or a background
   * refresh stored one. `notifyCatalogChanged` is for a cache that is wrong.
   */
  static announceCatalogChanged(provider: AIProviderType): void {
    for (const listener of this.catalogListeners) {
      try {
        listener(provider);
      } catch (error) {
        console.error('[ModelRegistry] catalog listener failed:', error);
      }
    }
  }

  /** What a menu shows of each row. Two lists with the same rows here need no re-read. */
  private static pickerRows(models: AIModel[]) {
    return models.map(({ id, name, unavailable }) => ({ id, name, unavailable: unavailable === true }));
  }

  /** Test-only: forget the Claude API scans, which `clearCache` keeps. The model catalog resets the Agent scans. */
  static resetClaudeScansForTests(): void {
    this.claudeScans.clear();
    this.lastScanIds.clear();
  }

  /**
   * Clear the cache to force fresh fetch. The results of a Settings scan stay.
   */
  static clearCache(provider?: AIProviderType): void {
    if (provider) {
      this.cachedModels.delete(provider);
      this.invalidateScopes(entry => entry.provider === provider);
    } else {
      this.cachedModels.clear();
      this.invalidateScopes(() => true);
    }
  }

  private static invalidateScopes(matches: (entry: ModelCatalogCacheEntry) => boolean): void {
    const scopes = new Set([
      ...this.catalogCache.keys(),
      ...this.inFlightRefreshes.keys(),
    ]);
    for (const scope of scopes) {
      const entry = this.catalogCache.get(scope);
      const provider = entry?.provider ?? this.providerFromCacheScope(scope);
      if (!provider || !matches(entry ?? {
        provider,
        apiKey: undefined,
        models: [],
        refreshedAt: 0,
      })) continue;

      this.catalogCache.delete(scope);
      this.inFlightRefreshes.delete(scope);
      this.latestRequestIds.set(scope, ++this.nextRequestId);
    }
  }

  private static providerFromCacheScope(scope: string): AIProviderType | undefined {
    try {
      const [provider] = JSON.parse(scope) as [AIProviderType];
      return provider;
    } catch {
      return undefined;
    }
  }
}
