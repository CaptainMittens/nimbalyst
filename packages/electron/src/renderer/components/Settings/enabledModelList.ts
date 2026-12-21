/**
 * The provider's explicit enabled list after one id is taken out.
 *
 * An empty list means every model is enabled, so removing the last id leaves
 * `[]` and that keeps its meaning. This never adds an id: toggling a model that
 * is not in an empty list would put it in and switch every other model off.
 * When the id is not in the list, the same list comes back, so the caller can
 * skip the write.
 */
export function withoutEnabledModel(models: string[] | undefined, modelId: string): string[] | undefined {
  if (!models || !models.includes(modelId)) return models;
  return models.filter((id) => id !== modelId);
}

/**
 * The page's model lists, grouped by provider, after one row is dropped from one
 * provider's list. The other providers' lists stay as they are, even when a row
 * there has the same id. When that list has no such row, the same object comes
 * back, so the caller can skip the update.
 */
export function withoutModelRow<M extends { id: string }>(
  lists: Record<string, M[]>,
  providerId: string,
  modelId: string,
): Record<string, M[]> {
  const rows = lists[providerId];
  if (!rows?.some((row) => row.id === modelId)) return lists;
  return { ...lists, [providerId]: rows.filter((row) => row.id !== modelId) };
}
