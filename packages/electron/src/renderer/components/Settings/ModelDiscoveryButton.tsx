import React, { useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import Button from '@nimbalyst/runtime/editor/ui/Button';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { availableModelsAtom, setAIProviderSettingsAtom } from '../../store/atoms/appSettings';
import { modelCatalogChangeAtom, modelDiscoveryPendingAtom } from '../../store/atoms/modelCatalogAtoms';

// "Latest" aliases point to actual models and shouldn't inflate the count.
function catalogWindows(grouped: Record<string, { id: string; contextWindow?: number; resolvedModelId?: string; unavailable?: boolean }[]>) {
  return new Map(Object.entries(grouped).flatMap(([provider, models]) =>
    models.filter(model => !model.resolvedModelId && !model.unavailable)
      .map(model => [JSON.stringify([provider, model.id]), model.contextWindow] as const),
  ));
}

async function readPickerCatalog() {
  const result = await window.electronAPI.aiGetModels();
  if (!result.success || !result.grouped) throw new Error('Model catalog unavailable');
  return { catalog: catalogWindows(result.grouped), openCodeEnabled: result.providers?.opencode?.enabled };
}

export function ModelDiscoveryButton({ workspacePath }: { workspacePath?: string }) {
  const [pending, setPending] = useAtom(modelDiscoveryPendingAtom);
  const availableModels = useAtomValue(availableModelsAtom);
  const updateSettings = useSetAtom(setAIProviderSettingsAtom);
  const notifyPickers = useSetAtom(modelCatalogChangeAtom);
  const [message, setMessage] = useState('');

  async function discover() {
    setPending(true);
    setMessage('');
    try {
      const before = await readPickerCatalog();
      let warning = '';
      // A normal picker read deliberately never starts the OpenCode server.
      if (before.openCodeEnabled && workspacePath) {
        const result = await window.electronAPI.openCodeModelCatalogRefresh({ workspacePath }).catch(() => null);
        if (!result?.success || result.catalog.error) warning = 'OpenCode could not refresh.';
      }
      // The Settings read refreshes the cache and includes models hidden from chat.
      const settings = await window.electronAPI.aiGetAllModels({ discover: true });
      if (!settings?.success || !settings.grouped) throw new Error('Settings catalog unavailable');
      if (settings.scanWarnings?.length) {
        warning += ` Could not refresh ${settings.scanWarnings.join(', ')}.`;
      }
      updateSettings({ availableModels: settings.grouped });
      const { catalog } = await readPickerCatalog();
      notifyPickers(prev => ({ version: (prev?.version ?? 0) + 1, provider: '' }));
      // Settings can contain unselected models that chat intentionally omits.
      // While the initial Settings read is pending, compare like-for-like picker snapshots.
      const hasBaseline = Object.keys(availableModels).length > 0;
      const previous = hasBaseline ? catalogWindows(availableModels) : before.catalog;
      const current = hasBaseline ? catalogWindows(settings.grouped) : catalog;
      let added = 0;
      let updated = 0;
      for (const [id, limit] of current) {
        if (!previous.has(id)) added++;
        else if (limit && limit !== previous.get(id)) updated++;
      }
      const changes = [];
      if (added) changes.push(`Added ${added} model${added === 1 ? '' : 's'}`);
      if (updated) changes.push(`Updated ${updated} context window${updated === 1 ? '' : 's'}`);
      const summary = changes.join(' · ') || (warning ? 'Partial scan' : 'No new models');
      const result = current.size || catalog.size
        ? `${summary} · ${catalog.size} available${current.size !== catalog.size ? ' in chat' : ''}`
        : 'No models found. Check your enabled providers.';
      setMessage(warning ? `${result} · ${warning.trim()}` : result);
    } catch {
      setMessage('Could not detect models. Check your providers and try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="model-discovery mb-1 flex flex-col gap-1 text-xs text-nim-muted">
      <Button
        small
        disabled={pending}
        onClick={discover}
        className="model-discovery-button inline-flex w-full items-center justify-center gap-1.5"
      >
        <span aria-hidden="true" className="inline-flex">
          <MaterialSymbol icon={pending ? 'sync' : 'manage_search'} size={14} />
        </span>
        {pending ? 'Detecting models…' : 'Detect & Add AI Models'}
      </Button>
      <span role="status" className="select-text px-2 py-1 empty:hidden">{message}</span>
    </div>
  );
}
