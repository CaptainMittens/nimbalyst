import type { ProviderConfig } from '../../../shared/settings/keys';

/**
 * The model ids that the user uses and has not hidden. These are the default
 * model, when it belongs to this provider, and the explicit enabled list of the
 * provider. When a tool stops listing one of them, the picker keeps its row and
 * marks it unavailable. The result never holds a hidden id.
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
  const hidden = new Set(config?.hiddenModels);
  const ids = [settings.defaultModel, ...(config?.models ?? [])].filter(
    (id): id is string => typeof id === 'string' && id.startsWith(`${provider}:`) && !hidden.has(id)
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
