import type { DetectedModelCatalogDeps } from '@nimbalyst/runtime/ai/server/modelCatalog/detectedModelCatalog';
import { normalizeCodexProviderConfig } from '@nimbalyst/runtime/ai/server/utils/modelConfigUtils';
import type { ProviderConfig } from '../../../shared/settings/keys';
import { isModelEnabled } from './modelEnablementFilter';

/**
 * The model ids that the user uses and that the picker would show. These are the
 * explicit enabled list of the provider, and the default model when it belongs to
 * this provider and the lists of the provider let it through (`isModelEnabled`:
 * a hidden id never passes, and a non-empty enabled list passes only its own
 * models). When a tool stops listing one of them, the picker keeps its row and
 * marks it unavailable. The result never holds a hidden id.
 *
 * A default model that a non-empty list leaves out is not in the picker while the
 * tool offers it. So it must not come back as a "no longer offered" row when the
 * tool drops it.
 *
 * Each id appears once. The default model comes first. An id belongs to a
 * provider when it starts with `<provider>:`. The list of a Claude provider can
 * hold the provider id itself, which means "all models". That entry is not a
 * model, so it does not count.
 */
export function getRetainedModelIds(
  provider: string,
  settings: {
    defaultModel: string | undefined;
    providerSettings: Record<string, ProviderConfig | undefined>;
  }
): string[] {
  const config = settings.providerSettings[provider];
  // The on/off switch of the provider is not the question here. A provider that
  // is off lists no rows, so the catalog has nothing to decorate for it.
  const lists = { enabled: true, models: config?.models, hiddenModels: config?.hiddenModels };
  const ids = [settings.defaultModel, ...(config?.models ?? [])].filter(
    (id): id is string =>
      typeof id === 'string' && id.startsWith(`${provider}:`) && isModelEnabled({ id, provider }, lists)
  );
  return [...new Set(ids)];
}

/**
 * The explicit enabled list after the new model ids join it. Returns null when
 * the list needs no write: it is empty (an empty list means "all enabled"), or it
 * already holds every id. The list that comes in stays as it was.
 *
 * A hidden id joins like the others. `isModelEnabled` lets `hiddenModels` win, so
 * the id stays hidden, and it shows when the user unhides it.
 */
export function joinNewModels(
  provider: string,
  rowIds: string[],
  config: ProviderConfig | undefined
): string[] | null {
  const list = config?.models;
  if (!list || list.length === 0) return null;
  const held = new Set(list);
  const added = [...new Set(rowIds)].filter((id) => id.startsWith(`${provider}:`) && !held.has(id));
  return added.length > 0 ? [...list, ...added] : null;
}

/** What the two catalog hooks below need from the host. Main supplies the real settings. */
export interface CatalogSettingsAccess {
  /** The default model as a combined id, `provider:model`. */
  getDefaultModel(): string | undefined;
  /** The saved settings of one provider. Undefined when it has none. */
  getProviderConfig(provider: string): ProviderConfig | undefined;
  saveProviderConfig(provider: string, config: ProviderConfig): void;
}

/**
 * The two catalog hooks that read or write the user's model settings. Every
 * provider uses the same route, the Claude providers too. A new id joins an
 * explicit list only; an empty list means "all enabled" and stays empty. The
 * catalog calls `onNewModels` only for ids that it never saw before, so a model
 * that the user removed from the list does not come back.
 *
 * Both hooks read the settings as the picker does: a provider that finds its
 * own models has no explicit list. A list that the picker ignores must not bring
 * back rows, and must not get new ids written into it.
 *
 * The default model sits in a settings file that is slow to read. One picker read
 * asks for the retained ids of every provider in one run of code with no wait in
 * between, so the first ask reads the default model and the rest of that run reuse
 * it. The next run reads again. A new default model, or one that a startup
 * migration wrote straight into the store, shows at once.
 */
export function createModelCatalogSettingsHooks(
  access: CatalogSettingsAccess
): Pick<DetectedModelCatalogDeps, 'getRetainedModelIds' | 'onNewModels'> {
  const readConfig = (provider: string): ProviderConfig | undefined => {
    const config = access.getProviderConfig(provider);
    return config && normalizeCodexProviderConfig({ [provider]: config })[provider];
  };
  let defaultModelOfThisRun: { value: string | undefined } | null = null;
  const readDefaultModel = (): string | undefined => {
    if (defaultModelOfThisRun === null) {
      defaultModelOfThisRun = { value: access.getDefaultModel() };
      queueMicrotask(() => {
        defaultModelOfThisRun = null;
      });
    }
    return defaultModelOfThisRun.value;
  };
  return {
    getRetainedModelIds: (provider) =>
      getRetainedModelIds(provider, {
        defaultModel: readDefaultModel(),
        providerSettings: { [provider]: readConfig(provider) },
      }),
    onNewModels: (provider, rowIds) => {
      const config = readConfig(provider);
      const joined = joinNewModels(provider, rowIds, config);
      if (config && joined) access.saveProviderConfig(provider, { ...config, models: joined });
    },
  };
}
