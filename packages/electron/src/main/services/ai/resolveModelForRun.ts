import { canSelectFamily, modelFamilies } from '@nimbalyst/runtime/ai/modelFamilies';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { ModelIdentifier, type AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { getAgentProviderRegistry } from '../../extensions/AgentProviderRegistry';
import { getAgentProviderModels } from '../../extensions/agentProviderModels';
import type { AIServiceContext } from './ipc/AIServiceContext';
import { isModelEnabled } from './modelEnablementFilter';

/** The models of an extension agent, as the pickers read them (its detected list for a `dynamic` agent). */
function extensionAgentCatalog(provider: AIProviderType) {
  const entry = getAgentProviderRegistry().findByContributionId(provider);
  return (entry ? getAgentProviderModels(entry) : []).map(({ id, name }) => ({ id, name, provider }));
}

/** Keep stored selections stable. Only the provider request needs a concrete version. */
export async function resolveModelForRun(
  ctx: Pick<AIServiceContext, 'getNormalizedProviderSettings' | 'getApiKeyForProvider'>,
  provider: AIProviderType,
  model: string,
  workspacePath?: string,
): Promise<string> {
  if (!canSelectFamily(provider, model)) return model;
  const prefix = provider + ':';
  const qualified = model.startsWith(prefix);
  const id = qualified ? model : prefix + model;
  const settings = ctx.getNormalizedProviderSettings()[provider];
  const catalog = ModelIdentifier.isExtensionProvider(provider)
    ? extensionAgentCatalog(provider)
    : await ModelRegistry.getModelsForProvider(
      provider, workspacePath, ctx.getApiKeyForProvider(provider, workspacePath),
      settings?.baseUrl, { awaitRefresh: true },
    );
  const families = modelFamilies(catalog, m => isModelEnabled(m, {
    enabled: true, models: settings?.models, hiddenModels: settings?.hiddenModels,
  }));
  // Preserve provider-specific and custom IDs the catalog doesn't enumerate.
  if (!families.has(id)) return model;
  const match = families.get(id);
  if (!match) throw new Error(`No enabled model matches ${id}.`);
  return qualified ? match.model.id : match.model.id.slice(prefix.length);
}
