import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  getAvailableEffortLevels,
  registerModelEffortLevels,
  type EffortLevel,
} from '@nimbalyst/runtime/ai/server/effortLevels';
import type { Model } from '../../Settings/SettingsView';
import { supportsEffortLevel } from '../../../utils/modelUtils';
import { useModelEffortLevelsVersion } from '../../../hooks/useModelEffortLevelsVersion';
import { useModelSourceStatuses } from '../../../hooks/useModelSourceStatuses';
import { dismissedNewModelsAtom } from '../../../store/atoms/modelCatalogAtoms';
import { ModelFilterBar, filterModelsByText } from './ModelFilterBar';
import {
  ModelSourceStatusStrip,
  NewModelPill,
  NewModelsBanner,
  UnavailableModelPill,
  toolNameOf,
} from './ModelSourceStatusStrip';

export interface ModelEffortDefaultsProps {
  /** Pinned default effort per model id. A model with no entry uses its last-used effort. */
  effortDefaults: Record<string, EffortLevel>;
  /** `null` clears the pin. */
  onEffortDefaultChange: (modelId: string, level: EffortLevel | null) => void;
}

/**
 * Checkbox list that trims which of a provider's models reach the session picker,
 * with an optional default effort per model.
 *
 * A model is checked when it is visible (i.e. NOT in the provider's `hiddenModels`
 * denylist). Unchecking hides it; future new variants appear checked by default.
 * A hidden model keeps its pinned effort, so showing it again restores it.
 *
 * Above the list, a strip says where the list comes from and when the tool was
 * last asked, and a banner names the models that are new.
 */
export function AvailableModelsSection({
  provider,
  models,
  hiddenModels,
  loading,
  onVisibilityToggle,
  onSetAllVisible,
  onSetVisibilityForModels,
  onRemoveModel,
  onChecked,
  effort,
}: {
  /** The provider whose models these are. */
  provider: string;
  models: Model[];
  hiddenModels: string[];
  loading: boolean;
  onVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetAllVisible: (visible: boolean) => void;
  /** Hide or show an exact set of models in one write. */
  onSetVisibilityForModels: (modelIds: string[], visible: boolean) => void;
  /** Take a model that the tool no longer lists out of the provider's enabled list. */
  onRemoveModel: (modelId: string) => void;
  /**
   * Read the page's model lists again, after the tool answered a "Check for models"
   * click. A provider with no model source of its own reads its list cold on that
   * click, and main announces nothing for a cold read, so the page asks for the rows
   * itself. The section waits for it, so the statuses it reads next match the rows.
   */
  onChecked: () => Promise<void>;
  effort?: ModelEffortDefaultsProps;
}) {
  // Gemini CLI families report their effort levels with the model catalog.
  // Register them so each row offers that model's own levels, and re-render
  // when the registry changes.
  useEffect(() => {
    registerModelEffortLevels(models as readonly { id: string; effortLevels?: readonly string[] }[]);
  }, [models]);
  useModelEffortLevelsVersion();

  const { statuses, loaded, reload } = useModelSourceStatuses();
  const status = statuses[provider];
  // A click on "Check for models" keeps the checking line up until the tool has
  // answered, the page has read its rows again, and the statuses are read again.
  // The line ends in each case, also when one of them fails.
  const [asking, setAsking] = useState(false);
  const checking = asking || Boolean(status?.checking);
  const checkForModels = useCallback(async () => {
    setAsking(true);
    try {
      await window.electronAPI.aiClearModelCache({ provider });
      await onChecked();
    } catch (error) {
      console.error(`Failed to check ${provider} for models:`, error);
    } finally {
      await reload();
      setAsking(false);
    }
  }, [provider, onChecked, reload]);

  const dismissed = useAtomValue(dismissedNewModelsAtom)[provider];
  const setDismissed = useSetAtom(dismissedNewModelsAtom);
  const dismissNewModels = useCallback(
    (modelIds: string[]) =>
      setDismissed((prev) => ({ ...prev, [provider]: [...new Set([...(prev[provider] ?? []), ...modelIds])] })),
    [provider, setDismissed],
  );
  // The banner names the new models that are in the picker: not hidden, and not already dismissed.
  const newModels = useMemo(() => {
    const newIds = new Set(status?.newModelIds ?? []);
    if (newIds.size === 0) return [];
    return models.filter(
      (model) =>
        newIds.has(model.id) && !model.unavailable && !hiddenModels.includes(model.id) && !dismissed?.includes(model.id),
    );
  }, [status, models, hiddenModels, dismissed]);

  const [filter, setFilter] = useState('');
  const visibleModels = useMemo(() => filterModelsByText(models, filter), [models, filter]);
  const filtering = filter.trim() !== '';
  const toolName = toolNameOf(provider);

  const showEffortColumn = Boolean(effort) && models.some((model) => supportsEffortLevel(model.id));

  return (
    <div className="available-models-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
      <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Available models</h4>
      {/* Wait for the first read of the statuses, so a provider that has one never flashes the built-in line. */}
      {loaded && (
        <div className="flex flex-col gap-2 mb-3">
          <ModelSourceStatusStrip
            provider={provider}
            status={status}
            onCheck={() => void checkForModels()}
            checking={checking}
          />
          <NewModelsBanner
            provider={provider}
            newModelIds={newModels.map((model) => model.id)}
            names={newModels.map((model) => model.name)}
            onHide={(modelIds) => onSetVisibilityForModels(modelIds, false)}
            onDismiss={dismissNewModels}
          />
        </div>
      )}
      {loading && (
        <div className="models-loading text-sm text-[var(--nim-text-muted)] py-2">Loading models...</div>
      )}
      {!loading && models.length > 0 && (
        <div className="models-section">
          <ModelFilterBar
            testIdPrefix="available-models"
            filter={filter}
            onFilterChange={setFilter}
            onShowAll={() =>
              filtering ? onSetVisibilityForModels(visibleModels.map((model) => model.id), true) : onSetAllVisible(true)
            }
            onHideAll={() =>
              filtering ? onSetVisibilityForModels(visibleModels.map((model) => model.id), false) : onSetAllVisible(false)
            }
          />
          {showEffortColumn && (
            <div className="models-effort-column-header flex justify-end pr-3 mb-1">
              <span className="w-[116px] text-[11px] uppercase tracking-wide text-[var(--nim-text-faint)]">Default effort</span>
            </div>
          )}
          <div className="models-grid flex flex-col gap-2">
            {visibleModels.map((model) => {
              const visible = !hiddenModels.includes(model.id);
              return (
                <div
                  key={model.id}
                  className={`model-row flex items-start gap-3 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border hover:bg-[var(--nim-bg-hover)] ${
                    model.unavailable ? 'border-[var(--nim-warning)]' : 'border-[var(--nim-border)]'
                  }`}
                >
                  <label className="model-checkbox flex items-start gap-3 flex-1 min-w-0 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={visible}
                      onChange={(e) => onVisibilityToggle(model.id, e.target.checked)}
                      className="w-4 h-4 mt-0.5 cursor-pointer accent-[var(--nim-primary)]"
                    />
                    <span className="flex-1 min-w-0">
                      <span className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm text-[var(--nim-text)]">{model.name}</span>
                        {model.isNew && <NewModelPill />}
                        {model.unavailable && <UnavailableModelPill />}
                      </span>
                      <span className="block text-[11px] text-[var(--nim-text-faint)]">
                        {model.unavailable
                          ? `${toolName} no longer lists this model. It stays here because your settings still use it.`
                          : <ModelMeta model={model} />}
                      </span>
                    </span>
                  </label>
                  {effort && supportsEffortLevel(model.id) && (
                    <ModelEffortSelect
                      modelId={model.id}
                      modelName={model.name}
                      value={effort.effortDefaults[model.id]}
                      dimmed={!visible}
                      onChange={(level) => effort.onEffortDefaultChange(model.id, level)}
                    />
                  )}
                  {model.unavailable && (
                    <button
                      type="button"
                      className="shrink-0 text-xs py-1 px-2 rounded bg-[var(--nim-bg-tertiary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer transition-all"
                      onClick={() => onRemoveModel(model.id)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              );
            })}
            {visibleModels.length === 0 && (
              <p className="text-[13px] text-[var(--nim-text-muted)] py-2">No models match that filter.</p>
            )}
          </div>
          <p className="text-[11px] text-[var(--nim-text-faint)] leading-relaxed mt-3">
            {showEffortColumn
              ? 'Unchecked models are hidden from the session model picker. A default effort applies to new sessions and when switching to that model; leave it blank to use the last effort you picked for that model.'
              : 'Unchecked models are hidden from the session model picker. New models appear automatically.'}
          </p>
        </div>
      )}
      {!loading && models.length === 0 && (
        <div className="models-loading text-sm text-[var(--nim-text-muted)] py-2">No models available.</div>
      )}
    </div>
  );
}

/** The tool's own id for the model, then the effort range and the 1M context that the tool reports. */
function ModelMeta({ model }: { model: Model }) {
  const levels = model.effortLevels ?? [];
  const parts: string[] = [];
  if (levels.length === 1) parts.push(`effort ${levels[0]}`);
  else if (levels.length > 1) parts.push(`effort ${levels[0]} to ${levels[levels.length - 1]}`);
  if ((model.contextWindow ?? 0) >= 1_000_000) parts.push('1M context');
  return (
    <>
      <span className="font-mono">{model.id.slice(model.id.indexOf(':') + 1)}</span>
      {parts.map((part) => ` · ${part}`).join('')}
    </>
  );
}

function ModelEffortSelect({
  modelId,
  modelName,
  value,
  dimmed,
  onChange,
}: {
  modelId: string;
  modelName: string;
  value: EffortLevel | undefined;
  dimmed: boolean;
  onChange: (level: EffortLevel | null) => void;
}) {
  const levels = getAvailableEffortLevels(modelId);
  // A pin the model no longer offers (its catalog changed) still shows, so the
  // user can see and clear it rather than have it silently disappear.
  const options = value && !levels.some((entry) => entry.key === value)
    ? [...levels, { key: value, label: value }]
    : levels;
  return (
    <select
      aria-label={`Default effort for ${modelName}`}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value ? (e.target.value as EffortLevel) : null)}
      className={`model-effort-select w-[116px] shrink-0 text-xs py-1 px-2 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] cursor-pointer ${
        value ? 'text-[var(--nim-text)]' : 'text-[var(--nim-text-faint)]'
      } ${dimmed ? 'opacity-50' : ''}`}
    >
      <option value="">Last used</option>
      {options.map((entry) => (
        <option key={entry.key} value={entry.key}>{entry.label}</option>
      ))}
    </select>
  );
}
