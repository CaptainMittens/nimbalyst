import React, { useState } from 'react';
import { useAtom, useSetAtom } from 'jotai';
import Button from '@nimbalyst/runtime/editor/ui/Button';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { modelCatalogChangeAtom, modelDiscoveryPendingAtom } from '../../store/atoms/modelCatalogAtoms';

// Use the picker's filtered catalog. "Latest" aliases point to actual models
// and shouldn't inflate the number discovered.
async function readPickerCatalog() {
  const result = await window.electronAPI.aiGetModels();
  if (!result.success || !result.grouped) throw new Error('Model catalog unavailable');
  const ids = new Set(Object.entries(result.grouped).flatMap(([provider, models]) =>
    models.filter(model => !model.resolvedModelId && !model.unavailable)
      .map(model => JSON.stringify([provider, model.id])),
  ));
  return { ids, openCodeEnabled: result.providers?.opencode?.enabled };
}

export function ModelDiscoveryButton({ workspacePath }: { workspacePath: string }) {
  const [pending, setPending] = useAtom(modelDiscoveryPendingAtom);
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
      await window.electronAPI.aiClearModelCache();
      const { ids } = await readPickerCatalog();
      notifyPickers(prev => ({ version: (prev?.version ?? 0) + 1, provider: '' }));
      const added = [...ids].filter(id => !before.ids.has(id)).length;
      const summary = added ? `Added ${added} model${added === 1 ? '' : 's'}` : 'No new models';
      const result = ids.size ? `${summary} · ${ids.size} available` : 'No models found. Check providers in Settings.';
      setMessage(warning ? `${result} · ${warning}` : result);
    } catch {
      setMessage('Could not detect models. Check your providers and try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="model-discovery flex flex-wrap items-center gap-2">
      <Button
        small
        disabled={pending}
        onClick={discover}
        className="model-discovery-button inline-flex items-center gap-1.5"
      >
        <span aria-hidden="true" className="inline-flex">
          <MaterialSymbol icon={pending ? 'sync' : 'manage_search'} size={14} />
        </span>
        {pending ? 'Detecting models…' : 'Detect & Add AI Models'}
      </Button>
      <span role="status" className="select-text empty:hidden">{message}</span>
    </div>
  );
}
