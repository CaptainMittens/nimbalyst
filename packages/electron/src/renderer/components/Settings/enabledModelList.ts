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
