import { getProviderCredentials } from '../../credentials/providerCredentials';
import { getAgentProviderRegistry } from '../../../extensions/AgentProviderRegistry';
import { getAgentProviderModels } from '../../../extensions/agentProviderModels';
import { safeHandle } from '../../../utils/ipcRegistry';
import { getWindowIdForWindow, resolveActiveWorkspacePathForWindowId } from '../../../window/windowState';
import { getAgentWorkflowService } from '../../AgentWorkflowService';
import { safeSend } from '.././aiServiceUtils';
import { claudeCliSessionSupportsPlugins } from '.././claudeCliLauncherSingleton';
import { resolveProviderEnabled } from '.././modelEnablementFilter';
import { listEnabledModels, registryModelsConfig } from '../enabledModelCatalog';
import { discoverClaudeModels, discoverClaudeWindows } from '../claudeModelDiscovery';
import { checkNow } from '../modelChecks';
import { installModelCatalogBroadcast } from '../modelMenuDiscovery';
import { type AIServiceContext } from './AIServiceContext';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import {
  checkProvider,
  decorateCatalogRows,
  getCatalogState,
  getModelSourceStatuses,
  hasDetectionSource,
  markModelPicked,
  requestExplicitCheck,
} from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import type { ModelSourceState } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { getProviderDisplayName } from '@nimbalyst/runtime/ai/modelLabels';
import { modelFamilies } from '@nimbalyst/runtime/ai/modelFamilies';
import { type AIModel, type AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { BrowserWindow } from 'electron';

/**
 * Take out the unavailable row of a "Latest (X)" id that the pickers still offer.
 * Settings lists the rows that the tool reports, so it has no "Latest" rows. A
 * default model that is such a "Latest" id has no row there, and the catalog would
 * mark it as gone. A family with no current model keeps its row.
 */
function withoutOfferedFamilyIds(offered: AIModel[], decorated: AIModel[]): AIModel[] {
  const familyIds = new Set<string>();
  for (const [id, best] of modelFamilies(offered, () => true)) {
    if (best) familyIds.add(id);
  }
  return decorated.filter((model) => !(model.unavailable && familyIds.has(model.id)));
}

/**
 * Group the rows by provider, and pass each provider's rows through the
 * detected-model catalog first. The catalog adds the New tag, and it brings back
 * a model that the user uses but the tool no longer lists, marked unavailable.
 * A provider with no detected list keeps its rows as they are.
 *
 * Only the grouped rows get this. The flat `models` list of each handler stays
 * the list of offered rows, because its readers treat every row as a real model.
 *
 * `listsFamilies` says whether the rows hold the "Latest (X)" rows of the
 * pickers (`ai:getModels` does, `ai:getAllModels` does not).
 */
function groupWithCatalog(models: AIModel[], listsFamilies: boolean): Record<string, AIModel[]> {
  const grouped: Record<string, AIModel[]> = {};
  for (const model of models) {
    (grouped[model.provider] ??= []).push(model);
  }
  for (const [provider, offered] of Object.entries(grouped)) {
    const decorated = decorateCatalogRows(provider, offered);
    grouped[provider] = listsFamilies ? decorated : withoutOfferedFamilyIds(offered, decorated);
  }
  return grouped;
}

const FAILED_CHECKS: ReadonlySet<ModelSourceState> = new Set<ModelSourceState>(['needs-sign-in', 'cannot-reach', 'check-failed']);

/** The provider name in the "Could not refresh" message of a scan. */
function scanLabel(provider: AIProviderType): string {
  if (provider === 'claude') return 'Claude API';
  return provider === 'openai-codex' ? 'Codex' : getProviderDisplayName(provider);
}

/**
 * Model catalog and per-provider capability listings.
 *
 * `ai:getAllModels` is the configuration UI's view (everything the providers
 * report); `ai:getModels` is the enabled subset the pickers actually offer.
 */
export function registerModelHandlers(ctx: AIServiceContext): void {
  installModelCatalogBroadcast();

  // Get ALL available models for configuration UI.
  //
  // Opening the page and saving a setting read fresh: they clear every registry
  // cache first, because an OpenAI-compatible endpoint that the user changed would
  // otherwise answer from its old cache. A page that reads again after a catalog
  // change, or after a "Check for models" click, passes `fresh: false`. It needs
  // only what the caches hold, and a clear there would make every provider ask its
  // tool again for one change.
  //
  // "Detect & Add AI Models" passes `discover: true`. It asks every enabled
  // provider again and measures the Claude windows. It clears nothing, so a
  // provider that fails keeps its last list.
  safeHandle('ai:getAllModels', async (event, options?: { fresh?: boolean; discover?: boolean }) => {
    const discover = options?.discover === true;
    if (!discover && options?.fresh !== false) ModelRegistry.clearCache();

    // Settings lists OpenCode's discovered models as checkboxes, so this read
    // is scoped to the sending window's project too -- see ai:getModels.
    const workspacePath = resolveActiveWorkspacePathForWindowId(
      getWindowIdForWindow(BrowserWindow.fromWebContents(event.sender)),
    ) ?? undefined;
    const providerSettings = ctx.getNormalizedProviderSettings() as Record<AIProviderType, any>;
    const apiKeys = getProviderCredentials().availableKeys();

    // Only fetch from providers that are enabled (skip LMStudio network call when disabled)
    const enabledSet = new Set<AIProviderType>();
    if (providerSettings['claude']?.enabled === true && !!apiKeys['anthropic']) enabledSet.add('claude');
    if (providerSettings['claude-code']?.enabled !== false) enabledSet.add('claude-code');
    // The terminal-CLI provider is off until the user opts in, so its variants
    // only need fetching once the settings toggle is on.
    if (resolveProviderEnabled('claude-code-cli', providerSettings['claude-code-cli'])) enabledSet.add('claude-code-cli');
    if (providerSettings['openai']?.enabled === true && !!apiKeys['openai']) enabledSet.add('openai');
    if (providerSettings['openai-codex']?.enabled === true) enabledSet.add('openai-codex');
    if (providerSettings['opencode']?.enabled === true) enabledSet.add('opencode');
    // Without these the model picker stays empty for an enabled provider:
    // the catalog is only fetched for ids in this set. Both default to
    // "on if their CLI is installed and signed in", so they must go through
    // resolveProviderEnabled rather than reading the flag directly.
    if (resolveProviderEnabled('grok-build', providerSettings['grok-build'])) enabledSet.add('grok-build');
    if (resolveProviderEnabled('cursor-agent', providerSettings['cursor-agent'])) enabledSet.add('cursor-agent');
    if (resolveProviderEnabled('antigravity-gemini-agent', providerSettings['antigravity-gemini-agent'])) {
      enabledSet.add('antigravity-gemini-agent');
    }
    if (providerSettings['lmstudio']?.enabled === true) enabledSet.add('lmstudio');
    if (providerSettings['openai-compatible']?.enabled === true) enabledSet.add('openai-compatible');

    const scanWarnings = new Set<string>();
    if (discover) {
      // A click checks also while the automatic checks are off, as "Check now" does.
      const withSource = [...enabledSet].filter(hasDetectionSource);
      for (const provider of enabledSet) {
        if (!hasDetectionSource(provider)) requestExplicitCheck(provider);
      }
      await Promise.all(withSource.map(provider => checkProvider(provider)));
    }
    const allModels = await ModelRegistry.getAllModels(
      registryModelsConfig(providerSettings, apiKeys),
      workspacePath,
      enabledSet,
      discover ? {
        forceRefresh: true,
        discoverClaude: discoverClaudeModels,
        discoverClaudeWindows,
        onFallback: provider => scanWarnings.add(scanLabel(provider)),
      } : undefined,
    );
    if (discover) {
      // A provider that failed can still answer with its saved list, and then only the status tells.
      for (const provider of enabledSet) {
        if (FAILED_CHECKS.has(getCatalogState(provider).status.state)) scanWarnings.add(scanLabel(provider));
      }
    }

    // Append extension-contributed agent provider models (see ai:getModels).
    for (const agentEntry of getAgentProviderRegistry().list()) {
      if (agentEntry.status === 'denied') continue;
      for (const m of getAgentProviderModels(agentEntry)) {
        allModels.push({
          id: m.id,
          name: m.name,
          provider: agentEntry.contributionId as AIProviderType,
        });
      }
    }

    // Group ALL models by provider (for configuration UI)
    const grouped = groupWithCatalog(allModels, false);

    return {
      success: true,
      models: allModels,
      scanWarnings: [...scanWarnings],
      grouped
    };
  });

  // A click on "Check now", or a successful "Test connection". Clear the cache,
  // then check the named provider, or every enabled provider when none is named.
  // The answer carries the status of every source. The registry types only the
  // built-in provider ids; an extension id is valid here and has no cache entry
  // to clear.
  safeHandle('ai:clearModelCache', async (_event, options?: { provider?: string }) => {
    const provider = typeof options?.provider === 'string' && options.provider ? options.provider : undefined;
    ModelRegistry.clearCache(provider as AIProviderType | undefined);
    const statuses = await checkNow(ctx.getModelChecksDeps(), provider);
    return { success: true, statuses };
  });

  safeHandle('ai:refreshSessionProvider', async (_event, sessionId: string) => {
    ProviderFactory.destroyProvider(sessionId);
    return { success: true };
  });

  safeHandle('ai:getAgentWorkflows', async (
    _event,
    payload?: {
      workspacePath?: string;
      sessionId?: string;
      provider?: string | null;
      model?: string | null;
      /**
       * Where the session's agent actually runs (a worktree session's worktree).
       * A per-workspace native catalog is read from here; workflows still come
       * from `workspacePath`.
       */
      catalogWorkspacePath?: string | null;
    }
  ) => {
    try {
      const request = payload ?? {};
      if (!request.workspacePath) {
        throw new Error('ai:getAgentWorkflows requires workspacePath');
      }

      const resolvedProvider = request.provider ?? 'claude-code';
      const nativeCatalog = ctx.getProviderWorkflowCatalog({
        sessionId: request.sessionId,
        provider: resolvedProvider,
        model: request.model,
        workspacePath: request.catalogWorkspacePath || request.workspacePath,
      });
      const descriptions = nativeCatalog.commandDescriptions ?? {};

      // NIM-845: for a genuine claude-code-cli session, hide extension-plugin
      // (namespaced) commands when the resolved `claude` is too old to accept
      // `--plugin-dir` — those plugins can't load, so the commands would never
      // resolve. The SDK `claude-code` path always loads them in-process.
      const excludePluginCommands =
        resolvedProvider === 'claude-code-cli' && !claudeCliSessionSupportsPlugins();

      const workflows = await getAgentWorkflowService(request.workspacePath).listEntries({
        provider: resolvedProvider,
        nativeCommands: nativeCatalog.commands.map(name =>
          descriptions[name] ? { name, description: descriptions[name] } : name),
        nativeSkills: nativeCatalog.skills,
        excludePluginCommands,
      });

      return { success: true, workflows };
    } catch (error) {
      console.error('[AIService] Error getting agent workflows:', error);
      return {
        success: false,
        workflows: [],
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });

  safeHandle('ai:getSlashCommands', async (
    _event,
    payload?: string | { sessionId?: string; provider?: string | null }
  ) => {
    try {
      const request = typeof payload === 'string'
        ? { sessionId: payload, provider: undefined }
        : payload ?? {};
      const { commands, skills } = ctx.getProviderWorkflowCatalog(request);
      return { success: true, commands, skills };
    } catch (error) {
      console.error('[AIService] Error getting slash commands:', error);
      return { success: false, commands: [], skills: [], error: error instanceof Error ? error.message : 'Unknown error' };
    }
  });

  // Get ENABLED models for actual use
  safeHandle('ai:getModels', async (event) => {
    // console.log('[AIService] ai:getModels called - fetching enabled models');
    // OpenCode resolves its provider set from project config, so this listing
    // is workspace-scoped even though every other provider is global. Resolve
    // the sender's project rather than threading a path through nine renderer
    // call sites -- same approach TrackerSchemaService takes for #1178.
    const workspacePath = resolveActiveWorkspacePathForWindowId(
      getWindowIdForWindow(BrowserWindow.fromWebContents(event.sender)),
    ) ?? undefined;
    const { models: enabledModels, providers: enabledProviders, providerLabels, providerIcons } =
      await listEnabledModels({
        providerSettings: ctx.getNormalizedProviderSettings(),
        apiKeys: getProviderCredentials().availableKeys(),
        workspacePath,
      });

    // Group ENABLED models by provider (not all models). The catalog tags and
    // restores rows after the enabled filter and the "Latest" family rows, so a
    // family id that the user picked is not mistaken for a model that went away.
    const grouped = groupWithCatalog(enabledModels, true);

    // The enabled list of a provider that is on can name only models that the tool
    // no longer lists. The enabled filter then leaves the provider no row, and the
    // grouping above never sees it. Ask the catalog for the models that the user
    // uses, so the picker keeps them marked unavailable. A provider with no
    // detected list gets nothing back, so no empty group appears. The flat list
    // below stays as it is.
    for (const [provider, enablement] of Object.entries(enabledProviders)) {
      if (!enablement.enabled || grouped[provider]) continue;
      const kept = decorateCatalogRows(provider, []);
      if (kept.length > 0) grouped[provider] = kept;
    }

    // Debug logging - uncomment if needed. ai:getModels is called on every
    // model-picker render, and this dumps the whole claude-code model array
    // each time; it was ~14% of main.log by volume.
    // const enabledClaudeCodeModels = enabledModels.filter(m => m.provider === 'claude-code');
    // console.log('[AIService] ai:getModels - returning enabled claude-code models:',
    //   enabledClaudeCodeModels.map(m => ({ id: m.id, name: m.name })));

    return {
      success: true,
      models: enabledModels.map(m => ({
        id: m.id,
        display_name: m.name,
        provider: m.provider,
        maxTokens: m.maxTokens
      })),
      grouped,  // This now contains only enabled models
      providers: enabledProviders,
      // Maps of extension contribution id -> manifest displayName / icon, so
      // the picker labels extension agent groups (e.g. "Gemini" + auto_awesome)
      // instead of prettifying the raw contribution id.
      providerLabels,
      providerIcons
    };
  });

  // What each model source last reported, for Settings and the picker.
  safeHandle('ai:getModelSourceStatuses', async () => {
    return { success: true, statuses: getModelSourceStatuses() };
  });

  // The user picked a model. Clear its New tag, then tell the open menus. The
  // provider id comes from the renderer; extension provider ids are valid at
  // runtime, but the registry types the built-in ones.
  safeHandle('ai:markModelPicked', async (_event, provider: string, rowId: string) => {
    markModelPicked(provider, rowId);
    ModelRegistry.announceCatalogChanged(provider as AIProviderType);
    return { success: true };
  });

  // MCP integration for applyDiff results
  safeHandle('mcp:applyDiff:result', async (event, resultChannel: string, result: any) => {
    // Forward result back through the result channel
    safeSend(event, resultChannel, result);
  });
}
